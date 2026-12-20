import type { C2S, ErrorCode, InviteInvalidReason, Role, S2C, SignalPayload } from '@shared/protocol';
import { Emitter } from '@/lib/emitter';

export type SignalingState = 'idle' | 'connecting' | 'open' | 'closed';

/** Render 무료 플랜 콜드 스타트(최대 50초+)를 견디기 위한 기본 연결 타임아웃 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
/**
 * Render 무료 플랜은 15분 동안 들어오는 HTTP·WebSocket 메시지가 없으면 슬립한다.
 * 채팅 중에는 시그널링 트래픽이 없으므로, 세션을 유지하도록 5분마다 가벼운 ping 을 보낸다.
 * (앱이 백그라운드로 가면 JS 타이머가 멈추므로 그때는 슬립을 허용하고, 복귀 시 재결합한다)
 */
export const DEFAULT_KEEPALIVE_MS = 5 * 60_000;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Req = DistributiveOmit<Extract<C2S, { reqId: string }>, 'reqId'>;

export class SignalingError extends Error {
  constructor(
    readonly code: ErrorCode | InviteInvalidReason | 'timeout' | 'closed' | 'unexpected',
    readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = 'SignalingError';
  }
}

export interface SignalingOptions {
  WebSocketCtor?: typeof WebSocket;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** 슬립 방지용 ping 주기(ms). 0 이면 끔 */
  keepAliveMs?: number;
}

/**
 * 시그널링 전송 계층의 공개 계약. WebSocket 서버(SignalingClient)와 Supabase Realtime(SupabaseSignalingClient)
 * 구현이 모두 이 계약을 만족하므로 ChatController 이하 모듈은 구현을 바꿔 끼워도 그대로 동작한다.
 */
export interface SignalingTransport {
  readonly onMessage: Emitter<S2C>;
  readonly onState: Emitter<SignalingState>;
  readonly state: SignalingState;
  readonly clientId: string | null;
  connect(): Promise<string>;
  send(msg: C2S): void;
  createInvite(alias?: string): Promise<{ token: string; expiresAt: number }>;
  peekInvite(token: string): Promise<{ expiresAt: number; inviterAlias: string | null }>;
  acceptInvite(token: string, alias?: string): Promise<Extract<S2C, { t: 'invite.accepted' }>>;
  declineInvite(token: string, block: boolean): Promise<void>;
  revokeInvite(token: string): Promise<void>;
  resumeSession(sessionId: string, resumeKey: string): Promise<{ role: Role; peerOnline: boolean }>;
  sendSignal(sessionId: string, data: SignalPayload): void;
  closeSession(sessionId: string): void;
  close(): void;
}

interface Pending {
  resolve: (m: S2C) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 시그널링 WebSocket 클라이언트.
 * - 초대/수락/세션 재결합 요청과 SDP/ICE 중계만 다룬다. 채팅·파일 본문은 취급하지 않는다.
 * - 자동 재연결 루프는 없다: 재연결은 라이프사이클이 복귀했을 때 호출자가 명시적으로 connect() 한다.
 */
export class SignalingClient implements SignalingTransport {
  readonly onMessage = new Emitter<S2C>(); // reqId 응답이 아닌 서버 푸시 이벤트
  readonly onState = new Emitter<SignalingState>();
  state: SignalingState = 'idle';
  clientId: string | null = null;

  private ws: WebSocket | null = null;
  private connecting: Promise<string> | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private keepAlive: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly url: string,
    private readonly opts: SignalingOptions = {},
  ) {}

  private setState(s: SignalingState) {
    if (this.state !== s) {
      this.state = s;
      this.onState.emit(s);
    }
  }

  connect(): Promise<string> {
    if (this.state === 'open' && this.clientId) return Promise.resolve(this.clientId);
    if (this.connecting) return this.connecting;
    const Ctor = this.opts.WebSocketCtor ?? WebSocket;
    this.setState('connecting');
    const p = new Promise<string>((resolve, reject) => {
      const ws = new Ctor(this.url);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => fail(new SignalingError('timeout')), this.opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(e);
      };
      ws.onmessage = (ev: MessageEvent) => {
        if (typeof ev.data !== 'string') return;
        let msg: S2C;
        try {
          msg = JSON.parse(ev.data) as S2C;
        } catch {
          return;
        }
        if (msg.t === 'hello' && !settled) {
          settled = true;
          clearTimeout(timer);
          this.clientId = msg.clientId;
          this.setState('open');
          this.startKeepAlive();
          resolve(msg.clientId);
          return;
        }
        this.dispatch(msg);
      };
      ws.onclose = () => {
        fail(new SignalingError('closed')); // hello 전 종료
        if (this.ws === ws) this.handleClosed();
      };
      ws.onerror = () => {
        /* close 이벤트가 이어서 발생 */
      };
    });
    this.connecting = p;
    p.then(
      () => (this.connecting = null),
      () => {
        this.connecting = null;
        this.setState('closed');
      },
    );
    return p;
  }

  private startKeepAlive() {
    this.stopKeepAlive();
    const ms = this.opts.keepAliveMs ?? DEFAULT_KEEPALIVE_MS;
    if (!(ms > 0)) return;
    this.keepAlive = setInterval(() => {
      if (this.state !== 'open') return;
      try {
        this.send({ t: 'ping' });
      } catch {
        /* 닫히는 중 */
      }
    }, ms);
    (this.keepAlive as { unref?: () => void }).unref?.();
  }

  private stopKeepAlive() {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  private handleClosed() {
    this.stopKeepAlive();
    this.ws = null;
    this.clientId = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new SignalingError('closed'));
      this.pending.delete(id);
    }
    this.setState('closed');
  }

  private dispatch(msg: S2C) {
    const reqId = 'reqId' in msg ? msg.reqId : undefined;
    const p = reqId ? this.pending.get(reqId) : undefined;
    if (reqId && p) {
      this.pending.delete(reqId);
      clearTimeout(p.timer);
      if (msg.t === 'error') p.reject(new SignalingError(msg.code, msg.retryAfterMs));
      else if (msg.t === 'invite.invalid') p.reject(new SignalingError(msg.reason, msg.retryAfterMs));
      else p.resolve(msg);
      return;
    }
    this.onMessage.emit(msg);
  }

  send(msg: C2S): void {
    if (this.state !== 'open' || !this.ws) throw new SignalingError('closed');
    this.ws.send(JSON.stringify(msg));
  }

  private request<T extends S2C['t']>(msg: Req, expected: T): Promise<Extract<S2C, { t: T }>> {
    const reqId = `r${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new SignalingError('timeout'));
      }, this.opts.requestTimeoutMs ?? 10_000);
      this.pending.set(reqId, {
        timer,
        reject,
        resolve: (m) => (m.t === expected ? resolve(m as Extract<S2C, { t: T }>) : reject(new SignalingError('unexpected'))),
      });
      try {
        this.send({ ...msg, reqId } as C2S);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(e as Error);
      }
    });
  }

  // ── 타입이 있는 API ──
  async createInvite(alias?: string) {
    const r = await this.request({ t: 'invite.create', alias }, 'invite.created');
    return { token: r.token, expiresAt: r.expiresAt };
  }

  /** 비소비 조회: 수락 전 확인 화면용 */
  async peekInvite(token: string) {
    const r = await this.request({ t: 'invite.peek', token }, 'invite.peeked');
    return { expiresAt: r.expiresAt, inviterAlias: r.inviterAlias };
  }

  /** 토큰이 소비되는 유일한 호출 */
  acceptInvite(token: string, alias?: string) {
    return this.request({ t: 'invite.accept', token, alias }, 'invite.accepted');
  }

  async declineInvite(token: string, block: boolean): Promise<void> {
    await this.request({ t: 'invite.decline', token, block }, 'invite.ok');
  }

  async revokeInvite(token: string): Promise<void> {
    await this.request({ t: 'invite.revoke', token }, 'invite.ok');
  }

  async resumeSession(sessionId: string, resumeKey: string): Promise<{ role: Role; peerOnline: boolean }> {
    const r = await this.request({ t: 'session.resume', sessionId, resumeKey }, 'session.resumed');
    return { role: r.role, peerOnline: r.peerOnline };
  }

  sendSignal(sessionId: string, data: SignalPayload): void {
    this.send({ t: 'signal', sessionId, data });
  }

  closeSession(sessionId: string): void {
    if (this.state === 'open') this.send({ t: 'session.close', sessionId });
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    this.connecting = null;
    if (ws) {
      ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.handleClosed();
  }
}
