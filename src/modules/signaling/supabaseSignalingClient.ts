import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import {
  PROTOCOL_VERSION,
  TOKEN_PATTERN,
  type C2S,
  type Role,
  type S2C,
  type SignalPayload,
} from '@shared/protocol';
import { randomId } from '@/lib/bytes';
import { Emitter } from '@/lib/emitter';
import { SignalingError, type SignalingState, type SignalingTransport } from '@/modules/signaling/signalingClient';
import {
  WIRE_VERSION,
  parseControlBroadcast,
  parseGuestPayload,
  parseHostReply,
  parsePresenceMeta,
  parseSignalBroadcast,
  sanitizeAlias,
  type GuestPayload,
  type HostReply,
  type PresenceMeta,
} from '@/modules/signaling/wire';

export interface SupabaseSignalingOptions {
  /** 요청-응답(peek/accept/decline) 제한시간 (기본 10초) */
  requestTimeoutMs?: number;
  /** 채널 구독(연결) 제한시간 (기본 8초) */
  connectTimeoutMs?: number;
  /** 초대 토큰 유효시간 (기본 10분) */
  inviteTtlMs?: number;
  /** 상대(호스트/게스트/피어) presence 를 기다리는 상한 (기본 2.5초) */
  presenceTimeoutMs?: number;
  /** 거절당한 뒤 새 초대까지의 쿨다운 (기본 30초) */
  declineCooldownMs?: number;
  /** 차단된 쌍의 차단 유지 시간 (기본 1시간) */
  blockMs?: number;
  /** 한 초대자가 동시에 대기시킬 수 있는 초대 수 (기본 3) */
  maxPendingInvites?: number;
  /** 세션 한쪽이 오프라인이어도 세션을 유지하는 시간 (기본 60초) */
  sessionGraceMs?: number;
  /** 실패 누적 창/횟수 (기본 1분에 10회 → rate_limited) */
  failureWindowMs?: number;
  maxFailuresPerWindow?: number;
  /** 소비·거절·만료된 토큰 채널을 남겨 두는 시간 (늦게 온 게스트에게 즉시 not_found 응답, 기본 3초) */
  tombstoneMs?: number;
  /** 테스트 주입용 Supabase 클라이언트 팩토리 */
  createClient?: (url: string, anonKey: string) => SupabaseClient;
  /** 테스트 주입용 시계 */
  now?: () => number;
}

interface HostedInvite {
  token: string;
  alias: string | null;
  expiresAt: number;
  status: 'pending' | 'consumed' | 'declined' | 'revoked' | 'expired';
  channel: RealtimeChannel;
  timer: ReturnType<typeof setTimeout> | null;
  tombstoneTimer: ReturnType<typeof setTimeout> | null;
}

interface ReplyWaiter {
  resolve: (r: HostReply) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface GuestInvite {
  token: string;
  channel: RealtimeChannel | null;
  subscribed: Promise<void> | null;
  hostId: string | null;
  hostAlias: string | null;
  hostExpiresAt: number | null;
  hostSeen: boolean;
  presenceWaiters: Array<(present: boolean) => void>;
  replies: Map<string, ReplyWaiter>;
}

interface SessionRecord {
  sessionId: string;
  role: Role;
  resumeKey: string;
  peerAlias: string | null;
  peerId: string | null;
  channel: RealtimeChannel | null;
  subscribed: Promise<void> | null;
  /** 이 채널에 presence 를 올렸는지(track 완료) */
  tracked: boolean;
  /** 마지막으로 관측한 상대 presence */
  lastPeerOnline: boolean | null;
  /** 한 번이라도 상대 presence 를 본 적이 있는지(오프라인 유예 타이머 시작 조건) */
  seenPeer: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
  detachedAt: number | null;
  presenceWaiters: Array<(present: boolean) => void>;
}

const BASE_DEFAULTS = {
  requestTimeoutMs: 10_000,
  connectTimeoutMs: 8_000,
  inviteTtlMs: 10 * 60_000,
  presenceTimeoutMs: 2_500,
  declineCooldownMs: 30_000,
  blockMs: 60 * 60_000,
  maxPendingInvites: 3,
  sessionGraceMs: 24 * 60 * 60_000, // 나가기 전까지 유지 — 상대가 하루 동안 돌아오지 않으면 종료
  failureWindowMs: 60_000,
  maxFailuresPerWindow: 10,
  tombstoneMs: 3_000,
} as const;

type BaseOptions = Record<keyof typeof BASE_DEFAULTS, number>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type HostReplyBody = DistributiveOmit<HostReply, 'v' | 'to' | 'senderId' | 'reqId'>;

function defaultCreateClient(url: string, anonKey: string): SupabaseClient {
  // 인증 세션을 저장하지 않는다(persistSession: false). anon key 만 사용하고 DB 는 쓰지 않는다.
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    realtime: { params: { eventsPerSecond: 10 } },
  });
}

const channelConfig = (selfId: string) => ({
  config: {
    broadcast: { self: false, ack: true },
    presence: { key: selfId },
  },
});

/**
 * Supabase Realtime (Broadcast + Presence) 만으로 동작하는 시그널링 클라이언트.
 *
 * 별도 Node 서버·DB 없이 동작한다.  서버가 하던 일(토큰 수명주기·1회 소비·쿨다운·차단·세션 presence)을
 * 초대자(호스트) 클라이언트가 해당 초대 채널(`invite:{token}`) 안에서 대신 수행한다.
 *
 *  - 호스트: `invite:{token}` 채널을 Broadcast+Presence 로 구독하고 게스트의 peek/accept/decline Broadcast 에 응답.
 *  - 게스트: 같은 채널에 붙어 호스트 presence 를 확인한 뒤 Broadcast 로 요청하고 응답을 기다린다.
 *  - 수락 후 양측은 `session:{sessionId}` 채널로 옮겨 SDP/ICE(signal)와 close 를 Broadcast,
 *    온라인/오프라인은 Presence 로 판정한다.
 *  - 채팅·파일 본문은 이 계층을 지나지 않는다(WebRTC DataChannel 전용).
 *
 * 공개 API 는 SignalingClient 와 동일(SignalingTransport)하므로 ChatController 이하 모듈은 수정 없이 쓴다.
 */
export class SupabaseSignalingClient implements SignalingTransport {
  readonly onMessage = new Emitter<S2C>();
  readonly onState = new Emitter<SignalingState>();
  state: SignalingState = 'idle';

  private readonly selfId = randomId(9); // 12자 base64url, 인스턴스(앱 실행) 동안 유지
  private readonly o: BaseOptions;
  private supabase: SupabaseClient | null = null;
  private lobby: RealtimeChannel | null = null;
  private connecting: Promise<string> | null = null;
  private seq = 0;

  private readonly hosted = new Map<string, HostedInvite>();
  private readonly guestInvites = new Map<string, GuestInvite>();
  private readonly sessions = new Map<string, SessionRecord>();
  private cooldownUntil = 0;
  /** 차단한 게스트 id → 차단 만료 시각 */
  private readonly blockedGuests = new Map<string, number>();
  /** 게스트가 차단한 호스트 id → 차단 만료 시각 */
  private readonly blockedInviters = new Map<string, number>();
  /** 게스트 id 별 실패(peek/accept 실패) 시각 목록 */
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly url: string,
    private readonly anonKey: string,
    opts: SupabaseSignalingOptions = {},
  ) {
    this.o = {
      requestTimeoutMs: opts.requestTimeoutMs ?? BASE_DEFAULTS.requestTimeoutMs,
      connectTimeoutMs: opts.connectTimeoutMs ?? BASE_DEFAULTS.connectTimeoutMs,
      inviteTtlMs: opts.inviteTtlMs ?? BASE_DEFAULTS.inviteTtlMs,
      presenceTimeoutMs: opts.presenceTimeoutMs ?? BASE_DEFAULTS.presenceTimeoutMs,
      declineCooldownMs: opts.declineCooldownMs ?? BASE_DEFAULTS.declineCooldownMs,
      blockMs: opts.blockMs ?? BASE_DEFAULTS.blockMs,
      maxPendingInvites: opts.maxPendingInvites ?? BASE_DEFAULTS.maxPendingInvites,
      sessionGraceMs: opts.sessionGraceMs ?? BASE_DEFAULTS.sessionGraceMs,
      failureWindowMs: opts.failureWindowMs ?? BASE_DEFAULTS.failureWindowMs,
      maxFailuresPerWindow: opts.maxFailuresPerWindow ?? BASE_DEFAULTS.maxFailuresPerWindow,
      tombstoneMs: opts.tombstoneMs ?? BASE_DEFAULTS.tombstoneMs,
    };
    this.makeClient = opts.createClient ?? defaultCreateClient;
    this.clock = opts.now ?? Date.now;
  }

  private readonly makeClient: (url: string, anonKey: string) => SupabaseClient;
  private readonly clock: () => number;

  get clientId(): string | null {
    return this.state === 'open' ? this.selfId : null;
  }

  private now(): number {
    return this.clock();
  }

  private setState(s: SignalingState) {
    if (this.state !== s) {
      this.state = s;
      this.onState.emit(s);
    }
  }

  // ───────────────────────── 연결 ─────────────────────────

  connect(): Promise<string> {
    if (this.state === 'open') return Promise.resolve(this.selfId);
    if (this.connecting) return this.connecting;
    this.setState('connecting');
    const p = this.doConnect();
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

  private async doConnect(): Promise<string> {
    if (!this.supabase) {
      try {
        this.supabase = this.makeClient(this.url, this.anonKey);
      } catch {
        throw new SignalingError('closed');
      }
    }
    this.pruneDetachedSessions();
    // client:{selfId} 채널 구독 성공 = Realtime 연결(websocket+채널 join) 확인
    const ch = this.supabase.channel(`client:${this.selfId}`, channelConfig(this.selfId));
    this.lobby = ch;
    try {
      await this.subscribeChannel(ch);
    } catch (e) {
      this.lobby = null;
      void this.removeChannel(ch);
      throw e;
    }
    this.setState('open');
    return this.selfId;
  }

  /** 채널을 구독하고 SUBSCRIBED 될 때까지 기다린다. 실패는 SignalingError 로 통일 */
  private subscribeChannel(ch: RealtimeChannel, timeoutMs = this.o.connectTimeoutMs): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => finish(new SignalingError('timeout')), timeoutMs);
      try {
        ch.subscribe((status) => {
          if (status === 'SUBSCRIBED') finish();
          else if (status === 'TIMED_OUT') finish(new SignalingError('timeout'));
          else if (status === 'CHANNEL_ERROR' || status === 'CLOSED') finish(new SignalingError('closed'));
        });
      } catch (e) {
        finish(e instanceof SignalingError ? e : new SignalingError('closed'));
      }
    });
  }

  private async removeChannel(ch: RealtimeChannel | null): Promise<void> {
    if (!ch) return;
    try {
      await this.supabase?.removeChannel(ch);
    } catch {
      /* 이미 닫힘 */
    }
  }

  private async sendBroadcast(ch: RealtimeChannel, event: string, payload: unknown): Promise<void> {
    let res: string;
    try {
      res = await ch.send({ type: 'broadcast', event, payload: payload as Record<string, unknown> });
    } catch {
      throw new SignalingError('closed');
    }
    if (res !== 'ok') throw new SignalingError('closed');
  }

  // ───────────────────────── 초대: 호스트 ─────────────────────────

  async createInvite(alias?: string): Promise<{ token: string; expiresAt: number }> {
    if (this.state !== 'open' || !this.supabase) throw new SignalingError('closed');
    const t = this.now();
    const cd = this.cooldownUntil - t;
    if (cd > 0) throw new SignalingError('cooldown', cd);
    let pending = 0;
    for (const r of this.hosted.values()) if (r.status === 'pending') pending++;
    if (pending >= this.o.maxPendingInvites) throw new SignalingError('too_many_invites');

    const token = randomId(16); // 128-bit → 22자 base64url
    if (!TOKEN_PATTERN.test(token)) throw new SignalingError('unexpected');
    const expiresAt = t + this.o.inviteTtlMs;
    const cleanAlias = sanitizeAlias(alias);

    const channel = this.supabase.channel(`invite:${token}`, channelConfig(this.selfId));
    const rec: HostedInvite = { token, alias: cleanAlias, expiresAt, status: 'pending', channel, timer: null, tombstoneTimer: null };
    channel.on('broadcast', { event: 'guest' }, (msg: { payload?: unknown }) => {
      void this.onGuestMessage(rec, msg?.payload);
    });
    this.hosted.set(token, rec);
    try {
      await this.subscribeChannel(channel);
      await channel.track({ clientId: this.selfId, alias: cleanAlias, expiresAt, protocol: PROTOCOL_VERSION });
    } catch (e) {
      this.hosted.delete(token);
      void this.removeChannel(channel);
      throw e instanceof SignalingError ? e : new SignalingError('closed');
    }
    rec.timer = setTimeout(() => void this.expireHosted(rec), Math.max(0, expiresAt - this.now()));
    return { token, expiresAt };
  }

  private clearHostTimer(rec: HostedInvite) {
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = null;
  }

  /** 만료: 초대자에게 invite.expired 푸시(서버 sweep 대체) */
  private async expireHosted(rec: HostedInvite) {
    if (rec.status !== 'pending' || this.hosted.get(rec.token) !== rec) return;
    rec.status = 'expired';
    this.clearHostTimer(rec);
    this.onMessage.emit({ t: 'invite.expired', token: rec.token });
    this.scheduleTombstone(rec);
  }

  /** 소비·거절·취소·만료된 채널을 잠시 유지해 늦게 온 게스트에게 즉시 무효를 응답한다 */
  private scheduleTombstone(rec: HostedInvite) {
    if (this.hosted.get(rec.token) !== rec) return;
    if (rec.tombstoneTimer) clearTimeout(rec.tombstoneTimer);
    rec.tombstoneTimer = setTimeout(() => {
      if (this.hosted.get(rec.token) === rec) this.hosted.delete(rec.token);
      void this.removeChannel(rec.channel);
    }, this.o.tombstoneMs);
  }

  // ───────────────────────── 초대: 호스트 측 처리 ─────────────────────────

  private limitedFor(guestId: string): number {
    const now = this.now();
    const list = this.failures.get(guestId) ?? [];
    while (list.length && list[0]! <= now - this.o.failureWindowMs) list.shift();
    this.failures.set(guestId, list);
    return list.length >= this.o.maxFailuresPerWindow ? list[0]! + this.o.failureWindowMs - now : 0;
  }

  private recordFailure(guestId: string) {
    const list = this.failures.get(guestId) ?? [];
    list.push(this.now());
    this.failures.set(guestId, list);
  }

  private async onGuestMessage(rec: HostedInvite, raw: unknown): Promise<void> {
    const p = parseGuestPayload(raw);
    if (!p) return;
    if (p.senderId === this.selfId) return; // 본인 에코 무시
    if (this.hosted.get(rec.token) !== rec) return;

    const reply = async (body: HostReplyBody) => {
      const full = { v: WIRE_VERSION, to: p.senderId, senderId: this.selfId, reqId: p.reqId, ...body } as HostReply;
      try {
        await this.sendBroadcast(rec.channel, 'host', full);
      } catch {
        /* 게스트가 이미 떠났을 수 있다 */
      }
    };

    if (rec.status !== 'pending') {
      await reply({ t: 'invalid', reason: rec.status === 'expired' ? 'expired' : 'not_found' });
      return;
    }
    if (this.now() >= rec.expiresAt) {
      await reply({ t: 'invalid', reason: 'expired' });
      await this.expireHosted(rec);
      return;
    }
    const wait = this.limitedFor(p.senderId);
    if (wait > 0) {
      await reply({ t: 'invalid', reason: 'rate_limited', retryAfterMs: wait });
      return;
    }
    const blockedUntil = this.blockedGuests.get(p.senderId) ?? 0;
    if (blockedUntil > this.now()) {
      await reply({ t: 'invalid', reason: 'blocked', retryAfterMs: blockedUntil - this.now() });
      return;
    }
    // 만료된 토큰으로의 요청은 실패로 기록하지 않는다

    switch (p.op) {
      case 'peek':
        await reply({ t: 'peeked', expiresAt: rec.expiresAt, inviterAlias: rec.alias });
        return;
      case 'accept':
        await this.handleAccept(rec, p);
        return;
      case 'decline':
        await this.handleDecline(rec, p);
        return;
    }
  }

  /** 토큰 1회 소비 지점: 호스트가 원자적으로(동기) 상태를 바꾼 뒤 세션을 만든다 */
  private async handleAccept(rec: HostedInvite, p: GuestPayload): Promise<void> {
    // 1회 소비: 같은 틱에서 두 번째 accept 는 rec.status !== 'pending' 으로 거절된다
    rec.status = 'consumed';
    this.clearHostTimer(rec);
    const calleeAlias = sanitizeAlias(p.alias);
    const sessionId = randomId(12);
    const callerKey = randomId(16);
    const calleeKey = randomId(16);
    const session: SessionRecord = {
      sessionId,
      role: 'caller',
      resumeKey: callerKey,
      peerAlias: calleeAlias,
      peerId: p.senderId,
      channel: null,
      subscribed: null,
      tracked: false,
      lastPeerOnline: null,
      seenPeer: false,
      graceTimer: null,
      detachedAt: null,
      presenceWaiters: [],
    };
    this.sessions.set(sessionId, session);

    // 호스트 세션 채널을 먼저 붙여 둔다
    try {
      await this.joinSession(session);
    } catch {
      this.sessions.delete(sessionId);
      rec.status = 'pending';
      rec.timer = setTimeout(() => void this.expireHosted(rec), Math.max(0, rec.expiresAt - this.now()));
      try {
        await this.sendBroadcast(rec.channel, 'host', {
          v: WIRE_VERSION,
          to: p.senderId,
          senderId: this.selfId,
          reqId: p.reqId,
          t: 'invalid',
          reason: 'not_found',
        } satisfies HostReply);
      } catch {
        /* ignore */
      }
      return;
    }

    // 게스트에게 수락 응답(세션 id, 게스트용 resumeKey)
    try {
      await this.sendBroadcast(rec.channel, 'host', {
        v: WIRE_VERSION,
        to: p.senderId,
        senderId: this.selfId,
        reqId: p.reqId,
        t: 'accepted',
        sessionId,
        resumeKey: calleeKey,
        role: 'callee',
        peerAlias: rec.alias,
      } satisfies HostReply);
    } catch {
      /* 응답이 유실되면 게스트는 타임아웃(not_found) 처리 → 세션 정리 */
      this.dropSession(sessionId, false);
      this.scheduleTombstone(rec);
      return;
    }

    // 게스트가 session:{id} 채널에 presence 를 올릴 때까지 기다린다.
    // 그래야 caller 가 보내는 첫 offer Broadcast 가 유실되지 않는다.
    await this.waitForPeerPresence(session, this.o.presenceTimeoutMs);
    this.scheduleTombstone(rec);

    // 호스트(caller) 컨트롤러에 수락 사실 전달 → 이 시점 이후에 PeerConnection/offer 생성
    this.onMessage.emit({ t: 'invite.accepted', sessionId, resumeKey: callerKey, role: 'caller', peerAlias: calleeAlias });
  }

  private async handleDecline(rec: HostedInvite, p: GuestPayload): Promise<void> {
    rec.status = 'declined';
    this.clearHostTimer(rec);
    const now = this.now();
    this.cooldownUntil = now + this.o.declineCooldownMs;
    if (p.block) this.blockedGuests.set(p.senderId, now + this.o.blockMs);
    try {
      await this.sendBroadcast(rec.channel, 'host', {
        v: WIRE_VERSION,
        to: p.senderId,
        senderId: this.selfId,
        reqId: p.reqId,
        t: 'ok',
      } satisfies HostReply);
    } catch {
      /* ignore */
    }
    this.scheduleTombstone(rec);
    // 차단 여부는 게스트에게 알리지 않는다 — 거절과 동일한 invite.declined 푸시
    this.onMessage.emit({ t: 'invite.declined', token: rec.token, cooldownMs: this.o.declineCooldownMs });
  }

  // ───────────────────────── 초대: 게스트 ─────────────────────────

  private cleanupGuestInvite(token: string) {
    const g = this.guestInvites.get(token);
    if (!g) return;
    this.guestInvites.delete(token);
    for (const [, w] of g.replies) {
      clearTimeout(w.timer);
      w.reject(new SignalingError('closed'));
    }
    g.replies.clear();
    const ws = g.presenceWaiters.splice(0);
    ws.forEach((w) => w(false));
    if (g.channel) void this.removeChannel(g.channel);
    g.channel = null;
    g.subscribed = null;
  }

  private findHostPresence(ch: RealtimeChannel): PresenceMeta | null {
    const state = ch.presenceState() as unknown as Record<string, unknown[]>;
    for (const metas of Object.values(state)) {
      for (const raw of metas ?? []) {
        const meta = parsePresenceMeta(raw);
        if (meta.alias !== undefined || meta.expiresAt !== undefined) return meta;
      }
    }
    return null;
  }

  private async ensureGuestInvite(token: string): Promise<GuestInvite> {
    if (!TOKEN_PATTERN.test(token)) throw new SignalingError('not_found');
    if (this.state !== 'open' || !this.supabase) throw new SignalingError('closed');
    const existing = this.guestInvites.get(token);
    if (existing?.channel && existing.subscribed) {
      await existing.subscribed;
      return existing;
    }
    const channel = this.supabase.channel(`invite:${token}`, channelConfig(this.selfId));
    const g: GuestInvite = existing ?? {
      token,
      channel: null,
      subscribed: null,
      hostId: null,
      hostAlias: null,
      hostExpiresAt: null,
      hostSeen: false,
      presenceWaiters: [],
      replies: new Map(),
    };
    g.channel = channel;
    g.subscribed = null;
    g.hostSeen = false;
    this.guestInvites.set(token, g);

    channel.on('broadcast', { event: 'host' }, (msg: { payload?: unknown }) => this.onHostReply(g, msg?.payload));
    const onPresence = () => {
      const host = this.findHostPresence(channel);
      if (!host) return;
      if (host.clientId) g.hostId = host.clientId;
      if (host.alias !== undefined) g.hostAlias = host.alias;
      if (host.expiresAt !== undefined) g.hostExpiresAt = host.expiresAt;
      g.hostSeen = true;
      const ws = g.presenceWaiters.splice(0);
      ws.forEach((w) => w(true));
    };
    channel.on('presence', { event: 'sync' }, onPresence);
    channel.on('presence', { event: 'join' }, onPresence);

    const p = this.subscribeChannel(channel).then(() => onPresence());
    g.subscribed = p;
    try {
      await p;
    } catch (e) {
      this.cleanupGuestInvite(token);
      throw e;
    }
    return g;
  }

  private onHostReply(g: GuestInvite, raw: unknown) {
    const reply = parseHostReply(raw);
    if (!reply) return;
    if (reply.to !== this.selfId) return; // 다른 게스트에게 가는 응답
    if (reply.senderId === this.selfId) return;
    if (!g.hostId) g.hostId = reply.senderId;
    const waiter = g.replies.get(reply.reqId);
    if (!waiter) return;
    g.replies.delete(reply.reqId);
    clearTimeout(waiter.timer);
    if (reply.t === 'invalid') waiter.reject(new SignalingError(reply.reason, reply.retryAfterMs));
    else waiter.resolve(reply);
  }

  private waitForHost(g: GuestInvite): Promise<boolean> {
    if (g.hostSeen) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = (present: boolean) => {
        clearTimeout(timer);
        resolve(present);
      };
      const timer = setTimeout(() => {
        const i = g.presenceWaiters.indexOf(waiter);
        if (i >= 0) g.presenceWaiters.splice(i, 1);
        resolve(false);
      }, this.o.presenceTimeoutMs);
      g.presenceWaiters.push(waiter);
    });
  }

  private guestRequest(g: GuestInvite, op: GuestPayload['op'], body: { alias?: string; block?: boolean } = {}): Promise<HostReply> {
    const channel = g.channel;
    if (!channel) return Promise.reject(new SignalingError('closed'));
    const reqId = `r${++this.seq}`;
    return new Promise<HostReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        g.replies.delete(reqId);
        // 호스트가 없거나 응답이 없으면 프로토콜상 not_found
        reject(new SignalingError('not_found'));
      }, this.o.requestTimeoutMs);
      g.replies.set(reqId, { resolve, reject, timer });
      const payload = { v: WIRE_VERSION, reqId, senderId: this.selfId, op, ...body };
      channel.send({ type: 'broadcast', event: 'guest', payload }).then(
        (res) => {
          if (res === 'ok') return;
          const w = g.replies.get(reqId);
          if (w) {
            clearTimeout(w.timer);
            g.replies.delete(reqId);
            w.reject(new SignalingError('closed'));
          }
        },
        () => {
          const w = g.replies.get(reqId);
          if (w) {
            clearTimeout(w.timer);
            g.replies.delete(reqId);
            w.reject(new SignalingError('closed'));
          }
        },
      );
    });
  }

  /** 비소비 조회: 호스트 presence 확인 → peek Broadcast → 호스트 검증 응답 */
  async peekInvite(token: string): Promise<{ expiresAt: number; inviterAlias: string | null }> {
    if (!TOKEN_PATTERN.test(token)) throw new SignalingError('not_found');
    if (this.state !== 'open') throw new SignalingError('closed');
    const g = await this.ensureGuestInvite(token);
    const present = await this.waitForHost(g);
    if (!present || !g.hostId) {
      this.cleanupGuestInvite(token);
      throw new SignalingError('not_found');
    }
    if (g.hostId === this.selfId) {
      this.cleanupGuestInvite(token);
      throw new SignalingError('self_invite');
    }
    const blocked = (this.blockedInviters.get(g.hostId) ?? 0) - this.now();
    if (blocked > 0) {
      this.cleanupGuestInvite(token);
      throw new SignalingError('blocked', blocked);
    }
    try {
      const r = await this.guestRequest(g, 'peek');
      if (r.t === 'peeked') {
        g.hostExpiresAt = r.expiresAt;
        g.hostAlias = r.inviterAlias;
        return { expiresAt: r.expiresAt, inviterAlias: r.inviterAlias };
      }
      throw new SignalingError('unexpected');
    } catch (e) {
      this.cleanupGuestInvite(token);
      throw e;
    }
  }

  /** 토큰이 소비되는 유일한 호출. 호스트가 1회성 소비 후 세션을 발급한다. */
  async acceptInvite(token: string, alias?: string): Promise<Extract<S2C, { t: 'invite.accepted' }>> {
    if (!TOKEN_PATTERN.test(token)) throw new SignalingError('not_found');
    if (this.state !== 'open') throw new SignalingError('closed');
    const g = await this.ensureGuestInvite(token);
    // peek 때 받은 만료 시각을 이미 넘겼다면 호스트 응답을 기다리지 않고 만료 처리
    if (g.hostExpiresAt !== null && this.now() >= g.hostExpiresAt) {
      this.cleanupGuestInvite(token);
      throw new SignalingError('expired');
    }
    const present = await this.waitForHost(g);
    if (!present || !g.hostId) {
      this.cleanupGuestInvite(token);
      throw new SignalingError('not_found');
    }
    if (g.hostId === this.selfId) throw new SignalingError('self_invite');
    const blocked = (this.blockedInviters.get(g.hostId) ?? 0) - this.now();
    if (blocked > 0) throw new SignalingError('blocked', blocked);

    let reply: HostReply;
    try {
      reply = await this.guestRequest(g, 'accept', alias ? { alias: sanitizeAlias(alias) ?? undefined } : {});
    } catch (e) {
      throw e;
    }
    if (reply.t === 'invalid') throw new SignalingError(reply.reason, reply.retryAfterMs);
    if (reply.t !== 'accepted') throw new SignalingError('unexpected');

    const session: SessionRecord = {
      sessionId: reply.sessionId,
      role: reply.role,
      resumeKey: reply.resumeKey,
      peerAlias: reply.peerAlias,
      peerId: g.hostId,
      channel: null,
      subscribed: null,
      tracked: false,
      lastPeerOnline: null,
      seenPeer: false,
      graceTimer: null,
      detachedAt: null,
      presenceWaiters: [],
    };
    this.sessions.set(session.sessionId, session);
    this.cleanupGuestInvite(token);
    try {
      await this.joinSession(session);
    } catch (e) {
      this.sessions.delete(session.sessionId);
      throw e instanceof SignalingError ? e : new SignalingError('closed');
    }
    return {
      t: 'invite.accepted',
      sessionId: reply.sessionId,
      resumeKey: reply.resumeKey,
      role: reply.role,
      peerAlias: reply.peerAlias,
    };
  }

  /** 거절(선택적 차단). 서버가 없으므로 호스트가 쿨다운/차단 목록을, 게스트가 차단한 호스트를 기억한다. */
  async declineInvite(token: string, block: boolean): Promise<void> {
    if (!TOKEN_PATTERN.test(token)) throw new SignalingError('not_found');
    if (this.state !== 'open') throw new SignalingError('closed');
    const g = await this.ensureGuestInvite(token);
    const present = await this.waitForHost(g);
    if (!present || !g.hostId) {
      this.cleanupGuestInvite(token);
      throw new SignalingError('not_found');
    }
    if (block) this.blockedInviters.set(g.hostId, this.now() + this.o.blockMs);
    try {
      const r = await this.guestRequest(g, 'decline', { block });
      if (r.t !== 'ok') throw new SignalingError('unexpected');
    } finally {
      this.cleanupGuestInvite(token);
    }
  }

  async revokeInvite(token: string): Promise<void> {
    const rec = this.hosted.get(token);
    if (!rec) return;
    if (rec.status === 'pending') rec.status = 'revoked';
    if (rec.timer) clearTimeout(rec.timer);
    if (rec.tombstoneTimer) clearTimeout(rec.tombstoneTimer);
    rec.timer = null;
    rec.tombstoneTimer = null;
    this.hosted.delete(token);
    await this.removeChannel(rec.channel);
  }

  // ───────────────────────── 세션 ─────────────────────────

  private async joinSession(session: SessionRecord): Promise<void> {
    if (session.channel && session.subscribed) {
      await session.subscribed;
      return;
    }
    if (!this.supabase) throw new SignalingError('closed');
    const channel = this.supabase.channel(`session:${session.sessionId}`, channelConfig(this.selfId));
    session.channel = channel;
    session.tracked = false;
    session.lastPeerOnline = null;
    const update = () => this.refreshPeerPresence(session, channel);
    const track = () => {
      const p = this.trackSelf(session, channel);
      return p;
    };
    channel.on('broadcast', { event: 'sig' }, (msg: { payload?: unknown }) => this.onSessionSignal(session, msg?.payload));
    channel.on('broadcast', { event: 'ctl' }, (msg: { payload?: unknown }) => this.onSessionControl(session, msg?.payload));
    channel.on('presence', { event: 'sync' }, () => {
      // 소켓 재연결 후 내 presence 가 빠져 있으면 다시 올린다(상대가 오프라인으로 오인하지 않게)
      if (session.channel === channel && session.tracked && !this.selfPresentIn(channel)) void track();
      update();
    });
    channel.on('presence', { event: 'join' }, update);
    channel.on('presence', { event: 'leave' }, update);

    const p = this.subscribeChannel(channel).then(async () => {
      await track();
    });
    session.subscribed = p;
    try {
      await p;
    } catch (e) {
      session.channel = null;
      session.subscribed = null;
      void this.removeChannel(channel);
      throw e instanceof SignalingError ? e : new SignalingError('closed');
    }
    update();
  }

  private async trackSelf(session: SessionRecord, channel: RealtimeChannel): Promise<void> {
    await channel.track({ clientId: this.selfId, role: session.role, protocol: PROTOCOL_VERSION });
    if (session.channel === channel) session.tracked = true;
  }

  /** presenceState 에 내 항목이 있는지 */
  private selfPresentIn(channel: RealtimeChannel): boolean {
    const state = channel.presenceState() as unknown as Record<string, unknown[]>;
    for (const [key, metas] of Object.entries(state)) {
      for (const raw of metas ?? []) {
        const meta = parsePresenceMeta(raw);
        if (meta.clientId === this.selfId || key === this.selfId) return true;
      }
    }
    return false;
  }

  private peerPresentIn(channel: RealtimeChannel): boolean {
    const state = channel.presenceState() as unknown as Record<string, unknown[]>;
    for (const [key, metas] of Object.entries(state)) {
      for (const raw of metas ?? []) {
        const meta = parsePresenceMeta(raw);
        if (meta.clientId) {
          if (meta.clientId !== this.selfId) return true;
        } else if (key !== this.selfId) {
          return true;
        }
      }
    }
    return false;
  }

  private refreshPeerPresence(session: SessionRecord, channel: RealtimeChannel) {
    if (session.channel !== channel || this.sessions.get(session.sessionId) !== session) return;
    const present = this.peerPresentIn(channel);
    if (present) {
      session.seenPeer = true;
      const ws = session.presenceWaiters.splice(0);
      ws.forEach((w) => w(true));
    }
    const prev = session.lastPeerOnline;
    session.lastPeerOnline = present;
    if (prev === present) return;
    if (present) {
      this.clearGraceTimer(session);
      if (prev === false) this.onMessage.emit({ t: 'session.peer', sessionId: session.sessionId, state: 'online' });
    } else {
      if (prev === true) this.onMessage.emit({ t: 'session.peer', sessionId: session.sessionId, state: 'offline' });
      // 한 번 상대를 본 세션이라면 유예 타이머 시작 (첫 구독 직후의 빈 presence 로는 시작하지 않는다)
      if (session.seenPeer) this.startGraceTimer(session);
    }
  }

  private waitForPeerPresence(session: SessionRecord, timeoutMs: number): Promise<boolean> {
    if (session.lastPeerOnline) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = (present: boolean) => {
        clearTimeout(timer);
        resolve(present);
      };
      const timer = setTimeout(() => {
        const i = session.presenceWaiters.indexOf(waiter);
        if (i >= 0) session.presenceWaiters.splice(i, 1);
        resolve(false);
      }, timeoutMs);
      session.presenceWaiters.push(waiter);
    });
  }

  private clearGraceTimer(session: SessionRecord) {
    if (session.graceTimer) clearTimeout(session.graceTimer);
    session.graceTimer = null;
  }

  private startGraceTimer(session: SessionRecord) {
    if (session.graceTimer) return;
    session.graceTimer = setTimeout(() => {
      session.graceTimer = null;
      if (this.sessions.get(session.sessionId) !== session) return;
      if (session.lastPeerOnline) return;
      // 상대가 유예 시간 안에 돌아오지 않음 → 세션 폐기(서버 sessionGraceMs sweep 대체)
      this.dropSession(session.sessionId, false);
      this.onMessage.emit({ t: 'session.closed', sessionId: session.sessionId, reason: 'peer_gone' });
    }, this.o.sessionGraceMs);
  }

  private onSessionSignal(session: SessionRecord, raw: unknown) {
    if (this.sessions.get(session.sessionId) !== session) return;
    const p = parseSignalBroadcast(raw);
    if (!p || p.sessionId !== session.sessionId || p.senderId === this.selfId) return;
    this.onMessage.emit({ t: 'signal', sessionId: session.sessionId, data: p.data });
  }

  private onSessionControl(session: SessionRecord, raw: unknown) {
    if (this.sessions.get(session.sessionId) !== session) return;
    const p = parseControlBroadcast(raw);
    if (!p || p.sessionId !== session.sessionId || p.senderId === this.selfId) return;
    if (p.t === 'close') {
      this.dropSession(session.sessionId, false);
      this.onMessage.emit({ t: 'session.closed', sessionId: session.sessionId, reason: 'peer_closed' });
    }
  }

  /** 세션 기록·채널 정리. broadcast=true 면 상대에게 종료를 알린다 */
  private dropSession(sessionId: string, broadcastClose: boolean) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    this.clearGraceTimer(session);
    const ws = session.presenceWaiters.splice(0);
    ws.forEach((w) => w(false));
    const channel = session.channel;
    session.channel = null;
    session.subscribed = null;
    if (!channel) return;
    if (broadcastClose && this.state === 'open') {
      const payload = { v: WIRE_VERSION, senderId: this.selfId, sessionId, t: 'close' };
      void channel
        .send({ type: 'broadcast', event: 'ctl', payload })
        .catch(() => undefined)
        .then(() => this.removeChannel(channel));
    } else {
      void this.removeChannel(channel);
    }
  }

  async resumeSession(sessionId: string, resumeKey: string): Promise<{ role: Role; peerOnline: boolean }> {
    if (this.state !== 'open') throw new SignalingError('closed');
    const session = this.sessions.get(sessionId);
    // 세션 id 와 resumeKey 를 아는 당사자만 재결합할 수 있다(메모리 세션 기록 기준)
    if (!session || session.resumeKey !== resumeKey) throw new SignalingError('unknown_session');
    session.detachedAt = null;
    await this.joinSession(session);
    const present = await this.waitForPeerPresence(session, this.o.presenceTimeoutMs);
    session.lastPeerOnline = present;
    if (present) {
      session.seenPeer = true;
      this.clearGraceTimer(session);
    } else if (session.seenPeer) {
      this.startGraceTimer(session);
    }
    return { role: session.role, peerOnline: present };
  }

  sendSignal(sessionId: string, data: SignalPayload): void {
    if (this.state !== 'open') throw new SignalingError('closed');
    const session = this.sessions.get(sessionId);
    if (!session?.channel) throw new SignalingError('closed');
    const payload = { v: WIRE_VERSION, senderId: this.selfId, sessionId, data };
    void session.channel.send({ type: 'broadcast', event: 'sig', payload }).catch(() => undefined);
  }

  closeSession(sessionId: string): void {
    if (this.state !== 'open') return;
    this.dropSession(sessionId, true);
  }

  private pruneDetachedSessions() {
    const t = this.now();
    for (const [id, s] of this.sessions) {
      if (s.detachedAt !== null && t - s.detachedAt > this.o.sessionGraceMs) this.sessions.delete(id);
    }
  }

  // ───────────────────────── 공용 send / close ─────────────────────────

  /** 저수준 제어 메시지. 요청-응답형(create/peek/accept…)은 타입 있는 메서드를 사용한다. */
  send(msg: C2S): void {
    if (this.state !== 'open') throw new SignalingError('closed');
    switch (msg.t) {
      case 'ping':
        queueMicrotask(() => {
          if (this.state === 'open') this.onMessage.emit({ t: 'pong' });
        });
        return;
      case 'signal':
        return this.sendSignal(msg.sessionId, msg.data);
      case 'session.close':
        return this.closeSession(msg.sessionId);
      default:
        throw new SignalingError('unexpected');
    }
  }

  close(): void {
    // 대기 중 초대는 즉시 폐기(서버 연결 종료 시 revokeAllBy 와 동일)
    for (const rec of this.hosted.values()) {
      this.clearHostTimer(rec);
      if (rec.tombstoneTimer) clearTimeout(rec.tombstoneTimer);
      rec.timer = null;
      rec.tombstoneTimer = null;
      void this.removeChannel(rec.channel);
    }
    this.hosted.clear();
    for (const token of [...this.guestInvites.keys()]) this.cleanupGuestInvite(token);

    // 세션 채널은 해제하지만 기록(resumeKey)은 남겨 둔다 — close() 뒤 connect()+resumeSession 으로 재결합
    for (const s of this.sessions.values()) {
      this.clearGraceTimer(s);
      const ws = s.presenceWaiters.splice(0);
      ws.forEach((w) => w(false));
      const ch = s.channel;
      s.channel = null;
      s.subscribed = null;
      s.tracked = false;
      s.lastPeerOnline = null;
      s.detachedAt = this.now();
      void this.removeChannel(ch);
    }

    const lobby = this.lobby;
    this.lobby = null;
    void this.removeChannel(lobby);

    this.connecting = null;
    this.setState('closed');
  }
}
