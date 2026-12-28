import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  PROTOCOL_VERSION,
  type C2S,
  type InviteInvalidReason,
  type S2C,
} from '../../shared/protocol';
import { assertValidConfig, type ServerConfig } from './config';
import { CooldownRegistry } from './cooldown';
import { InviteStore, type InviteRecord } from './inviteStore';
import { LANDING_HEADERS, renderLanding } from './landing';
import { SessionRegistry, type Conn } from './sessionRegistry';
import { parseC2S, sanitizeAlias } from './validate';
import { attachGroupRooms } from './groupRooms';

export interface ServerDeps {
  /** 테스트용 시계 주입 */
  now?: () => number;
  /** false 이면 sweep/heartbeat 타이머를 돌리지 않는다(테스트에서 sweep() 직접 호출) */
  autoSweep?: boolean;
}

export interface SignalingServer {
  listen(): Promise<number>;
  close(): Promise<void>;
  /** 만료 초대·유예 초과 세션·쿨다운 정리 (타이머가 주기 호출) */
  sweep(): void;
  stats(): { clients: number; pendingInvites: number; sessions: number };
}

class ClientConn implements Conn {
  alive = true;
  private failures: number[] = [];

  constructor(
    readonly id: string,
    readonly ws: WebSocket,
  ) {}

  send(msg: S2C): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  recordFailure(now: number, windowMs: number): void {
    this.failures.push(now);
    this.prune(now, windowMs);
  }

  /** 제한에 걸렸다면 다시 시도 가능해질 때까지 남은 ms, 아니면 0 */
  limitedFor(now: number, windowMs: number, max: number): number {
    this.prune(now, windowMs);
    return this.failures.length >= max ? this.failures[0] + windowMs - now : 0;
  }

  private prune(now: number, windowMs: number): void {
    while (this.failures.length && this.failures[0] <= now - windowMs) this.failures.shift();
  }
}

/**
 * 최소 시그널링 서버.
 * - 디스크/DB 접근 없음. 모든 상태(토큰·세션·쿨다운)는 프로세스 메모리에만 존재.
 * - 채팅/파일 본문은 이 서버를 지나가지 않는다 (SDP/ICE/초대 제어 메시지만 처리).
 * - 로그에는 토큰·SDP를 남기지 않는다.
 */
export function createSignalingServer(cfg: ServerConfig, deps: ServerDeps = {}): SignalingServer {
  assertValidConfig(cfg);
  const now = deps.now ?? Date.now;
  const store = new InviteStore(cfg.inviteTtlMs, now);
  const cooldown = new CooldownRegistry(now);
  const sessions = new SessionRegistry(cfg.sessionGraceMs, now, cfg.resumeSecret);
  const clients = new Map<string, ClientConn>();
  let timers: NodeJS.Timeout[] = [];

  // ── HTTP: 정적 랜딩(토큰 저장소에 접근하지 않음) + 헬스체크 ──
  const http: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (isRead && url.pathname === '/group-version') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ version: 'group10-v1' }));
      return;
    }
    if (isRead && url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(req.method === 'HEAD' ? undefined : 'ok');
      return;
    }
    const m = /^\/i\/([A-Za-z0-9_-]{22})$/.exec(url.pathname);
    if (isRead && m) {
      res.writeHead(200, LANDING_HEADERS).end(req.method === 'HEAD' ? undefined : renderLanding(m[1], cfg.appScheme));
      return;
    }
    res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: cfg.maxPayloadBytes });
  const groups = attachGroupRooms(http, wss);

  // ── 핸들러 ──
  const invalid = (conn: ClientConn, reqId: string, reason: InviteInvalidReason, retryAfterMs?: number) =>
    conn.send({ t: 'invite.invalid', reqId, reason, ...(retryAfterMs ? { retryAfterMs } : {}) });

  /** 수락자 측 공통 검증 (peek/accept 공유). 토큰 상태는 변경하지 않는다. */
  function checkInvitee(conn: ClientConn, token: string):
    | { ok: true; invite: InviteRecord }
    | { ok: false; reason: InviteInvalidReason; retryAfterMs?: number } {
    const wait = conn.limitedFor(now(), cfg.failureWindowMs, cfg.maxFailuresPerWindow);
    if (wait > 0) return { ok: false, reason: 'rate_limited', retryAfterMs: wait };
    const r = store.peek(token);
    if (!r.ok) {
      conn.recordFailure(now(), cfg.failureWindowMs);
      return { ok: false, reason: r.reason };
    }
    if (r.invite.inviterId === conn.id) return { ok: false, reason: 'self_invite' };
    const blocked = cooldown.blockRemaining(conn.id, r.invite.inviterId);
    if (blocked > 0) return { ok: false, reason: 'blocked', retryAfterMs: blocked };
    return { ok: true, invite: r.invite };
  }

  function handle(conn: ClientConn, msg: C2S): void {
    switch (msg.t) {
      case 'ping':
        return conn.send({ t: 'pong' });

      case 'invite.create': {
        const cd = cooldown.inviterRemaining(conn.id);
        if (cd > 0) {
          return conn.send({ t: 'error', reqId: msg.reqId, code: 'cooldown', retryAfterMs: cd });
        }
        if (store.pendingCount(conn.id) >= cfg.maxPendingInvitesPerClient) {
          return conn.send({ t: 'error', reqId: msg.reqId, code: 'too_many_invites' });
        }
        const inv = store.create(conn.id, sanitizeAlias(msg.alias));
        return conn.send({ t: 'invite.created', reqId: msg.reqId, token: inv.token, expiresAt: inv.expiresAt });
      }

      case 'invite.peek': {
        const r = checkInvitee(conn, msg.token);
        if (!r.ok) return invalid(conn, msg.reqId, r.reason, r.retryAfterMs);
        return conn.send({ t: 'invite.peeked', reqId: msg.reqId, expiresAt: r.invite.expiresAt, inviterAlias: r.invite.alias });
      }

      case 'invite.accept': {
        const r = checkInvitee(conn, msg.token);
        if (!r.ok) return invalid(conn, msg.reqId, r.reason, r.retryAfterMs);
        const inviter = clients.get(r.invite.inviterId);
        const consumed = store.consume(msg.token); // ← 토큰이 소비되는 유일한 지점
        if (!consumed.ok || !inviter) return invalid(conn, msg.reqId, 'not_found');
        const calleeAlias = sanitizeAlias(msg.alias);
        const s = sessions.create(inviter, conn, consumed.invite.alias, calleeAlias);
        inviter.send({ t: 'invite.accepted', sessionId: s.sessionId, resumeKey: s.caller.resumeKey, role: 'caller', peerAlias: calleeAlias });
        return conn.send({
          t: 'invite.accepted',
          reqId: msg.reqId,
          sessionId: s.sessionId,
          resumeKey: s.callee.resumeKey,
          role: 'callee',
          peerAlias: consumed.invite.alias,
        });
      }

      case 'invite.decline': {
        const r = store.peek(msg.token);
        if (!r.ok) return invalid(conn, msg.reqId, r.reason);
        const inv = store.discard(msg.token)!; // 즉시 폐기
        cooldown.startInviterCooldown(inv.inviterId, cfg.declineCooldownMs);
        if (msg.block) cooldown.block(conn.id, inv.inviterId, cfg.blockMs);
        clients.get(inv.inviterId)?.send({ t: 'invite.declined', token: inv.token, cooldownMs: cfg.declineCooldownMs });
        return conn.send({ t: 'invite.ok', reqId: msg.reqId });
      }

      case 'invite.revoke':
        store.discard(msg.token, conn.id);
        return conn.send({ t: 'invite.ok', reqId: msg.reqId });

      case 'session.resume': {
        const r = sessions.resume(msg.sessionId, msg.resumeKey, conn);
        if (!r.ok) {
          conn.recordFailure(now(), cfg.failureWindowMs);
          return conn.send({ t: 'error', reqId: msg.reqId, code: 'unknown_session' });
        }
        return conn.send({ t: 'session.resumed', reqId: msg.reqId, role: r.role, peerOnline: r.peerOnline });
      }

      case 'session.close':
        sessions.close(msg.sessionId, conn);
        return;

      case 'signal': {
        const r = sessions.relay(msg.sessionId, conn, msg.data);
        if (r !== 'ok') conn.send({ t: 'error', code: r });
        return;
      }
    }
  }

  wss.on('connection', (ws) => {
    const conn = new ClientConn(randomBytes(9).toString('base64url'), ws);
    clients.set(conn.id, conn);
    conn.send({ t: 'hello', clientId: conn.id, protocol: PROTOCOL_VERSION, inviteTtlMs: cfg.inviteTtlMs });

    ws.on('pong', () => (conn.alive = true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      // 시그널링은 텍스트(JSON) 제어 메시지만 허용. 바이너리(파일 등)는 거부한다.
      if (isBinary) return ws.close(1003, 'text only');
      const msg = parseC2S(data.toString());
      if (!msg) return conn.send({ t: 'error', code: 'bad_request' });
      handle(conn, msg);
    });
    ws.on('close', () => {
      clients.delete(conn.id);
      store.revokeAllBy(conn.id); // 초대자가 떠나면 대기 중 초대는 즉시 폐기
      sessions.detach(conn);
      cooldown.forget(conn.id);
    });
    ws.on('error', () => { /* ws completes the protocol close handshake */ });
  });

  function sweep(): void {
    for (const rec of store.sweepExpired()) clients.get(rec.inviterId)?.send({ t: 'invite.expired', token: rec.token });
    sessions.sweep();
    cooldown.sweep();
  }

  return {
    listen: () =>
      new Promise<number>((resolve, reject) => {
        http.once('error', reject);
        http.listen(cfg.port, cfg.host, () => {
          http.off('error', reject);
          if (deps.autoSweep !== false) {
            timers.push(setInterval(sweep, cfg.sweepIntervalMs).unref());
            timers.push(
              setInterval(() => {
                for (const c of clients.values()) {
                  if (!c.alive) c.ws.terminate();
                  else {
                    c.alive = false;
                    c.ws.ping();
                  }
                }
              }, cfg.heartbeatIntervalMs).unref(),
            );
          }
          const addr = http.address();
          resolve(typeof addr === 'object' && addr ? addr.port : cfg.port);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        timers.forEach(clearInterval);
        groups.close();
        timers = [];
        for (const c of clients.values()) c.ws.terminate();
        wss.close(() => http.close(() => resolve()));
        http.closeAllConnections();
      }),
    sweep,
    stats: () => ({ clients: clients.size, pendingInvites: store.size, sessions: sessions.size }),
  };
}

