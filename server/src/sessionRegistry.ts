import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ErrorCode, Role, S2C, SignalPayload } from '../../shared/protocol';
import { DEFAULT_RESUME_SECRET } from './config';

export interface Conn {
  readonly id: string;
  send(msg: S2C): void;
}

interface Participant {
  readonly role: Role;
  readonly alias: string | null;
  readonly resumeKey: string;
  conn: Conn | null;
  offlineSince: number | null;
}

interface Session {
  readonly id: string;
  readonly caller: Participant;
  readonly callee: Participant;
}

/** 서버 재시작으로 메모리의 세션 기록이 사라진 뒤, 한쪽이 먼저 재결합을 요청했을 때 상대를 기다리는 자리 */
interface PendingClaim {
  readonly conn: Conn;
  readonly resumeKey: string;
}

/** close()/sweep() 로 종료된 세션 id 보관 상한 (오래된 것부터 밀어냄) */
const MAX_CLOSED_IDS = 2000;

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * 수락 이후의 "세션" — 두 연결을 묶어 SDP/ICE 만 중계한다.
 * 백그라운드 복귀 시 WebSocket 이 끊겼다 다시 붙을 수 있으므로 resumeKey 로 재결합을 허용하되,
 * 한쪽이 sessionGraceMs(기본 24시간) 이상 오프라인이면 세션을 폐기한다.
 *
 * resumeKey 는 (sessionId, role) 에 대한 HMAC 서명 토큰이다. Render 무료 플랜 슬립·재배포로
 * 서버 프로세스가 재시작되어 메모리의 세션이 사라져도, 양쪽이 각자의 서명 토큰을 들고 같은
 * sessionId 로 돌아오면 세션을 복원해 대화를 이어 갈 수 있다. 명시적으로 종료(close/sweep)된
 * 세션 id 는 서버가 살아있는 동안 재결합을 거절한다.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly claims = new Map<string, { caller?: PendingClaim; callee?: PendingClaim }>();
  private readonly closed = new Set<string>();

  constructor(
    private readonly graceMs: number,
    private readonly now: () => number,
    private readonly resumeSecret: string = DEFAULT_RESUME_SECRET,
  ) {}

  private signResumeKey(sessionId: string, role: Role): string {
    const payload = Buffer.from(JSON.stringify({ s: sessionId, r: role })).toString('base64url');
    const sig = createHmac('sha256', this.resumeSecret).update(payload).digest().subarray(0, 16).toString('base64url');
    return `${payload}.${sig}`;
  }

  private verifyResumeKey(token: string, sessionId: string): Role | null {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = createHmac('sha256', this.resumeSecret).update(payload).digest().subarray(0, 16);
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
    try {
      const o = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { s?: unknown; r?: unknown };
      if (o.s !== sessionId) return null;
      if (o.r !== 'caller' && o.r !== 'callee') return null;
      return o.r;
    } catch {
      return null;
    }
  }

  private markClosed(sessionId: string): void {
    this.closed.delete(sessionId);
    this.closed.add(sessionId);
    while (this.closed.size > MAX_CLOSED_IDS) {
      const first = this.closed.values().next().value;
      if (first === undefined) break;
      this.closed.delete(first);
    }
  }

  create(callerConn: Conn, calleeConn: Conn, callerAlias: string | null, calleeAlias: string | null) {
    const id = randomBytes(12).toString('base64url');
    const mk = (role: Role, conn: Conn, alias: string | null): Participant => ({
      role,
      alias,
      conn,
      resumeKey: this.signResumeKey(id, role),
      offlineSince: null,
    });
    const session: Session = {
      id,
      caller: mk('caller', callerConn, callerAlias),
      callee: mk('callee', calleeConn, calleeAlias),
    };
    this.closed.delete(id);
    this.sessions.set(session.id, session);
    return {
      sessionId: session.id,
      caller: { resumeKey: session.caller.resumeKey },
      callee: { resumeKey: session.callee.resumeKey },
    };
  }

  private locate(sessionId: string, conn: Conn): { session: Session; me: Participant; other: Participant } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.caller.conn === conn) return { session, me: session.caller, other: session.callee };
    if (session.callee.conn === conn) return { session, me: session.callee, other: session.caller };
    return null;
  }

  /** SDP/ICE 중계. 본문은 검사만 하고 저장하지 않는다. */
  relay(sessionId: string, from: Conn, data: SignalPayload): 'ok' | Extract<ErrorCode, 'unknown_session' | 'peer_offline'> {
    const loc = this.locate(sessionId, from);
    if (!loc) return 'unknown_session';
    if (!loc.other.conn) return 'peer_offline';
    loc.other.conn.send({ t: 'signal', sessionId, data });
    return 'ok';
  }

  resume(
    sessionId: string,
    resumeKey: string,
    conn: Conn,
  ): { ok: true; role: Role; peerOnline: boolean } | { ok: false } {
    const session = this.sessions.get(sessionId);
    if (session) {
      const me = safeEqual(session.caller.resumeKey, resumeKey)
        ? session.caller
        : safeEqual(session.callee.resumeKey, resumeKey)
          ? session.callee
          : null;
      if (!me) return { ok: false };
      const other = me === session.caller ? session.callee : session.caller;
      me.conn = conn; // 이전 바인딩이 남아 있어도 새 연결이 대체
      me.offlineSince = null;
      other.conn?.send({ t: 'session.peer', sessionId, state: 'online' });
      return { ok: true, role: me.role, peerOnline: other.conn !== null };
    }

    // ── 세션 기록이 없다: 명시적으로 종료된 세션인지, 서버 재시작으로 사라진 것인지 구분 ──
    if (this.closed.has(sessionId)) return { ok: false };
    const role = this.verifyResumeKey(resumeKey, sessionId);
    if (!role) return { ok: false };

    // 서버가 재시작(무료 플랜 슬립·재배포)해 메모리가 비워졌다.
    // 서명이 유효한 양측이 같은 sessionId 로 돌아오면 세션을 복원한다. (먼저 온 쪽은 상대를 기다린다)
    const claim = this.claims.get(sessionId) ?? {};
    claim[role] = { conn, resumeKey };
    const otherRole: Role = role === 'caller' ? 'callee' : 'caller';
    const other = claim[otherRole];
    if (!other) {
      this.claims.set(sessionId, claim);
      return { ok: true, role, peerOnline: false };
    }
    this.claims.delete(sessionId);
    this.sessions.set(sessionId, {
      id: sessionId,
      caller: { role: 'caller', alias: null, conn: claim.caller!.conn, resumeKey: claim.caller!.resumeKey, offlineSince: null },
      callee: { role: 'callee', alias: null, conn: claim.callee!.conn, resumeKey: claim.callee!.resumeKey, offlineSince: null },
    });
    other.conn.send({ t: 'session.peer', sessionId, state: 'online' });
    return { ok: true, role, peerOnline: true };
  }

  /** 연결이 끊긴 참가자를 오프라인 처리하고 상대에게 알린다 (세션은 유예시간 동안 유지). */
  detach(conn: Conn): void {
    for (const s of this.sessions.values()) {
      for (const [me, other] of [[s.caller, s.callee], [s.callee, s.caller]] as const) {
        if (me.conn === conn) {
          me.conn = null;
          me.offlineSince = this.now();
          other.conn?.send({ t: 'session.peer', sessionId: s.id, state: 'offline' });
        }
      }
    }
    for (const [id, claim] of this.claims) {
      if (claim.caller?.conn === conn) delete claim.caller;
      if (claim.callee?.conn === conn) delete claim.callee;
      if (!claim.caller && !claim.callee) this.claims.delete(id);
    }
  }

  close(sessionId: string, by: Conn, reason: 'peer_closed' = 'peer_closed'): boolean {
    const loc = this.locate(sessionId, by);
    if (!loc) {
      // 재시작 후 상대를 기다리던 예약을 취소한다 — 이후 상대가 돌아와도 재결합할 수 없다
      const claim = this.claims.get(sessionId);
      if (!claim) return false;
      const role = claim.caller?.conn === by ? 'caller' : claim.callee?.conn === by ? 'callee' : null;
      if (!role) return false;
      delete claim[role];
      if (!claim.caller && !claim.callee) this.claims.delete(sessionId);
      this.markClosed(sessionId);
      return true;
    }
    this.sessions.delete(sessionId);
    this.markClosed(sessionId);
    loc.other.conn?.send({ t: 'session.closed', sessionId, reason });
    return true;
  }

  /** 유예 초과 세션 폐기. 폐기된 세션 ID 목록을 반환. */
  sweep(): string[] {
    const t = this.now();
    const closed: string[] = [];
    for (const [id, s] of this.sessions) {
      const gone = (p: Participant) => p.offlineSince !== null && t - p.offlineSince >= this.graceMs;
      if (gone(s.caller) || gone(s.callee)) {
        this.sessions.delete(id);
        this.markClosed(id);
        closed.push(id);
        s.caller.conn?.send({ t: 'session.closed', sessionId: id, reason: 'peer_gone' });
        s.callee.conn?.send({ t: 'session.closed', sessionId: id, reason: 'peer_gone' });
      }
    }
    return closed;
  }

  get size(): number {
    return this.sessions.size;
  }
}
