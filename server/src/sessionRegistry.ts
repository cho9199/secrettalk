import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { ErrorCode, Role, S2C, SignalPayload } from '../../shared/protocol';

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

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * 수락 이후의 "세션" — 두 연결을 묶어 SDP/ICE 만 중계한다.
 * 백그라운드 복귀 시 WebSocket 이 끊겼다 다시 붙을 수 있으므로 resumeKey 로 재결합을 허용하되,
 * 한쪽이 sessionGraceMs 이상 오프라인이면 세션을 폐기한다.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly graceMs: number,
    private readonly now: () => number,
  ) {}

  create(callerConn: Conn, calleeConn: Conn, callerAlias: string | null, calleeAlias: string | null) {
    const mk = (role: Role, conn: Conn, alias: string | null): Participant => ({
      role,
      alias,
      conn,
      resumeKey: randomBytes(16).toString('base64url'),
      offlineSince: null,
    });
    const session: Session = {
      id: randomBytes(12).toString('base64url'),
      caller: mk('caller', callerConn, callerAlias),
      callee: mk('callee', calleeConn, calleeAlias),
    };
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
    if (!session) return { ok: false };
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
  }

  close(sessionId: string, by: Conn, reason: 'peer_closed' = 'peer_closed'): boolean {
    const loc = this.locate(sessionId, by);
    if (!loc) return false;
    this.sessions.delete(sessionId);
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
