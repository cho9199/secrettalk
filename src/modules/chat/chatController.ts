import type { Role, S2C } from '@shared/protocol';
import type { AppConfig } from '@/config/appConfig';
import { randomId, sleep } from '@/lib/bytes';
import { FileTransferService } from '@/modules/fileTransfer/fileTransferService';
import type { FileExporter } from '@/modules/fileTransfer/fileExporter';
import type { TempCache } from '@/modules/fileTransfer/tempCache';
import type { TransferStore } from '@/modules/fileTransfer/transferStore';
import type { ClipboardGuard } from '@/modules/ephemeralLifecycle/clipboardGuard';
import type { ExpireReason, LifecycleHooks } from '@/modules/ephemeralLifecycle/lifecycle';
import { buildInviteLinks, parseInviteInput } from '@/modules/invite/inviteLinks';
import type { useInviteStore } from '@/modules/invite/inviteStore';
import { SignalingError, type SignalingTransport } from '@/modules/signaling/signalingClient';
import { encodeFrame, parseFrame, type Frame } from '@/modules/webrtc/frames';
import { PeerSession, TransportError, type PeerSessionOptions, type PeerState } from '@/modules/webrtc/peerSession';
import type { useChatStore } from '@/stores/chat';
import type { Notice, useSessionStore } from '@/stores/session';

export type PurgeReason = 'user' | ExpireReason | 'peer-left' | 'connect-failed' | 'error';

const PURGE_NOTICE: Record<PurgeReason, Notice | null> = {
  user: null,
  'grace-expired': { kind: 'grace-expired', text: '앱을 벗어난 시간이 길어 대화와 임시 파일이 삭제되었습니다.' },
  'resume-failed': { kind: 'resume-failed', text: '연결을 복구하지 못해 대화가 종료되었습니다.' },
  'peer-left': { kind: 'peer-left', text: '상대가 대화를 종료했습니다.' },
  'connect-failed': { kind: 'connect-failed', text: '상대와 연결하지 못했습니다. 네트워크를 확인하고 다시 초대해 주세요.' },
  error: { kind: 'error', text: '오류가 발생해 대화가 종료되었습니다.' },
};

export class InviteCooldownError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('invite_cooldown');
    this.name = 'InviteCooldownError';
  }
}
export class BusyError extends Error {
  constructor() {
    super('busy');
    this.name = 'BusyError';
  }
}

type SessionStore = ReturnType<typeof useSessionStore>;
type InviteStoreT = ReturnType<typeof useInviteStore>;
type ChatStore = ReturnType<typeof useChatStore>;

export interface ChatControllerDeps {
  config: AppConfig;
  signaling: SignalingTransport;
  stores: { session: SessionStore; invite: InviteStoreT; chat: ChatStore; transfer: TransferStore };
  cache: TempCache;
  exporter: FileExporter;
  clipboard: ClipboardGuard;
  resolveIceServers: () => Promise<RTCIceServer[]>;
  /** 테스트 주입용 */
  createPeer?: (o: PeerSessionOptions) => PeerSession;
  now?: () => number;
  alias?: () => string | undefined;
  /** 프라이버시 마스크 표시 토글(lifecycle 스토어) */
  setMasked: (masked: boolean) => void;
}

interface SessionInfo {
  sessionId: string;
  resumeKey: string;
  role: Role;
  peerAlias: string | null;
}

/**
 * 오케스트레이터: 초대(invite) → 세션(signaling+webrtc) → 채팅/파일(fileTransfer) → 파기(ephemeralLifecycle).
 * 영속 저장소를 가지지 않으며, 모든 상태는 Pinia(인메모리)와 이 객체의 필드에만 있다.
 */
export class ChatController implements LifecycleHooks {
  private peer: PeerSession | null = null;
  private transfer: FileTransferService | null = null;
  private sessionId: string | null = null;
  private resumeKey: string | null = null;
  private suspended = false;
  private purging = false;
  private restoring: Promise<'restored' | 'waiting' | 'failed'> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private peerOnline = true;

  constructor(private readonly d: ChatControllerDeps) {
    d.signaling.onMessage.on((m) => this.onServerMessage(m));
    d.signaling.onState.on((s) => {
      // 대기 중 초대는 서버가 연결 종료 시 즉시 폐기하므로, 포그라운드에서 끊기면 사용자에게 알린다.
      if (s === 'closed' && !this.suspended && this.d.stores.session.phase === 'hosting') {
        this.d.stores.invite.clearHosted();
        this.d.stores.session.reset({ kind: 'invite-lost', text: '서버와 연결이 끊겨 초대가 취소되었습니다.' });
      }
    });
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** 앱 시작 시 호출: 이전 실행(강제 종료 포함)이 남긴 임시 파일 제거. 대화 복구는 존재하지 않는다. */
  async bootCleanup(): Promise<void> {
    await this.d.cache.clear().catch(() => undefined);
  }

  // ───────────────────────── 초대: 호스트 ─────────────────────────
  async createInvite(): Promise<void> {
    const { session, invite } = this.d.stores;
    if (session.phase !== 'idle') throw new BusyError();
    const wait = invite.cooldownUntil - this.now();
    if (wait > 0) throw new InviteCooldownError(wait);
    try {
      await this.d.signaling.connect();
      const r = await this.d.signaling.createInvite(this.d.alias?.());
      invite.setHosted({
        token: r.token,
        expiresAt: r.expiresAt,
        ...buildInviteLinks(r.token, { scheme: this.d.config.inviteScheme, landingBaseUrl: this.d.config.landingBaseUrl }),
      });
      session.setPhase('hosting');
    } catch (e) {
      if (e instanceof SignalingError && e.code === 'cooldown') invite.startCooldown(e.retryAfterMs ?? 0, this.now());
      this.d.signaling.close();
      throw e;
    }
  }

  async cancelInvite(): Promise<void> {
    const { invite, session } = this.d.stores;
    const h = invite.hosted;
    if (!h) return;
    invite.clearHosted();
    session.reset();
    try {
      await this.d.signaling.revokeInvite(h.token);
    } catch {
      /* 연결 종료 시 서버가 어차피 폐기 */
    }
    this.d.signaling.close();
  }

  // ───────────────────────── 초대: 게스트 ─────────────────────────
  /** 링크/딥링크 처리. 이 단계는 비소비 조회(peek)까지만 한다. */
  handleDeepLink(url: string): 'opened' | 'busy' | 'ignored' {
    const token = parseInviteInput(url, { scheme: this.d.config.inviteScheme });
    if (!token) return 'ignored';
    if (this.d.stores.session.phase !== 'idle') return 'busy';
    void this.openInvite(token);
    return 'opened';
  }

  async openInvite(input: string): Promise<void> {
    const { session, invite } = this.d.stores;
    const token = parseInviteInput(input, { scheme: this.d.config.inviteScheme });
    if (!token) throw new Error('invalid_link');
    if (session.phase !== 'idle') throw new BusyError();
    invite.setIncoming(token);
    session.setPhase('incoming');
    try {
      await this.d.signaling.connect();
      const p = await this.d.signaling.peekInvite(token);
      invite.patchIncoming({ status: 'ready', expiresAt: p.expiresAt, inviterAlias: p.inviterAlias });
    } catch (e) {
      const reason = e instanceof SignalingError ? e.code : 'unreachable';
      invite.patchIncoming({ status: 'invalid', invalidReason: reason, retryAfterMs: e instanceof SignalingError ? (e.retryAfterMs ?? null) : null });
    }
  }

  /** 사용자가 "수락"을 눌렀을 때만 호출 — 토큰이 소비되는 유일한 경로 */
  async acceptInvite(): Promise<void> {
    const { invite } = this.d.stores;
    const inc = invite.incoming;
    if (!inc || inc.status !== 'ready') return;
    invite.patchIncoming({ status: 'accepting' });
    try {
      const r = await this.d.signaling.acceptInvite(inc.token, this.d.alias?.());
      invite.clearIncoming();
      this.beginSession({ sessionId: r.sessionId, resumeKey: r.resumeKey, role: r.role, peerAlias: r.peerAlias });
    } catch (e) {
      invite.patchIncoming({ status: 'invalid', invalidReason: e instanceof SignalingError ? e.code : 'unreachable' });
    }
  }

  /** 거절/차단: 서버가 토큰을 즉시 폐기하고 쿨다운을 건다 */
  async declineInvite(block = false): Promise<void> {
    const { invite, session } = this.d.stores;
    const inc = invite.incoming;
    invite.clearIncoming();
    session.reset();
    if (inc && inc.status !== 'invalid') {
      try {
        await this.d.signaling.declineInvite(inc.token, block);
      } catch {
        /* 이미 만료/폐기 */
      }
    }
    this.d.signaling.close();
  }

  /** 수락도 거절도 하지 않고 화면만 닫기(토큰은 그대로 유효) */
  dismissIncoming(): void {
    this.d.stores.invite.clearIncoming();
    this.d.stores.session.reset();
    this.d.signaling.close();
  }

  // ───────────────────────── 세션 시작 ─────────────────────────
  private beginSession(info: SessionInfo): void {
    const { session, transfer } = this.d.stores;
    this.sessionId = info.sessionId;
    this.resumeKey = info.resumeKey;
    this.peerOnline = true;
    session.begin(info.role, info.peerAlias);

    // ↓ 수락이 확정된 이 시점에서야 PeerConnection/DataChannel 이 만들어진다.
    const make = this.d.createPeer ?? ((o: PeerSessionOptions) => new PeerSession(o));
    const peer = make({
      role: info.role,
      iceServers: this.d.resolveIceServers,
      renegotiateTimeoutMs: this.d.config.renegotiateTimeoutMs,
      sendSignal: (data) => {
        try {
          this.d.signaling.sendSignal(info.sessionId, data);
        } catch {
          /* 시그널링이 끊긴 동안의 ICE 는 복구 단계에서 다시 교환된다 */
        }
      },
    });
    this.peer = peer;
    this.transfer = new FileTransferService({
      config: this.d.config,
      sink: transfer,
      cache: this.d.cache,
      exporter: this.d.exporter,
      getChannel: () => peer.channel,
      sendFrame: (f) => peer.sendText(encodeFrame(f)),
      gate: () => peer.whenResumed(),
    });
    peer.onState.on((s) => this.onPeerState(s));
    peer.onText.on((t) => this.onText(t));
    peer.onBinary.on((b) => this.transfer?.onBinary(b));
    this.connectTimer = setTimeout(() => {
      if (this.d.stores.session.phase === 'negotiating') void this.purgeAll('connect-failed');
    }, this.d.config.connectTimeoutMs);
    void peer.start().catch(() => void this.purgeAll('error'));
  }

  private onPeerState(s: PeerState): void {
    const { session } = this.d.stores;
    if (s === 'open') {
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      session.setPhase('connected');
    } else if (s === 'reconnecting') {
      if (session.phase === 'connected') session.setPhase('reconnecting');
    } else if (s === 'failed') {
      if (session.phase === 'negotiating') void this.purgeAll('connect-failed');
      else if (!this.suspended) void this.recover();
    }
  }

  // ───────────────────────── 서버/피어 이벤트 ─────────────────────────
  private onServerMessage(m: S2C): void {
    const { invite, session } = this.d.stores;
    switch (m.t) {
      case 'invite.accepted': // 초대자 측: 상대가 수락함
        if (session.phase !== 'hosting') return;
        invite.clearHosted();
        this.beginSession({ sessionId: m.sessionId, resumeKey: m.resumeKey, role: m.role, peerAlias: m.peerAlias });
        return;
      case 'invite.declined': // 차단 여부는 알 수 없다
        invite.clearHosted();
        invite.startCooldown(m.cooldownMs, this.now());
        session.reset({ kind: 'declined', text: '상대가 초대를 거절했습니다.' });
        this.d.signaling.close();
        return;
      case 'invite.expired':
        if (invite.hosted?.token === m.token) {
          invite.clearHosted();
          session.reset({ kind: 'invite-expired', text: '초대가 만료되었습니다. 새 초대를 만들어 주세요.' });
          this.d.signaling.close();
        }
        return;
      case 'signal':
        if (m.sessionId === this.sessionId) void this.peer?.handleSignal(m.data);
        return;
      case 'session.peer':
        if (m.sessionId !== this.sessionId) return;
        this.peerOnline = m.state === 'online';
        session.peerOnline = this.peerOnline;
        // 상대가 돌아왔고 내가 caller 이면 채널 복구를 주도한다(살아있으면 probe 만으로 끝남)
        if (this.peerOnline && !this.suspended && this.peer?.role === 'caller' && (session.phase === 'connected' || session.phase === 'reconnecting')) {
          void this.recover();
        }
        return;
      case 'session.closed':
        if (m.sessionId === this.sessionId) void this.purgeAll('peer-left');
        return;
      default:
        return;
    }
  }

  private onText(text: string): void {
    const f = parseFrame(text);
    if (!f) return;
    const { chat, session } = this.d.stores;
    switch (f.t) {
      case 'msg':
        chat.add({ id: f.id, from: 'peer', text: f.text, ts: this.now() }); // 상대 시각은 신뢰하지 않는다
        return;
      case 'presence':
        session.peerAway = f.s === 'away';
        return;
      case 'bye':
        void this.purgeAll('peer-left');
        return;
      default:
        this.transfer?.onFrame(f);
    }
  }

  // ───────────────────────── 채팅/파일 API ─────────────────────────
  sendMessage(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    if (text.length > this.d.config.maxMessageChars) throw new Error('message_too_long');
    if (!this.peer) throw new TransportError('not_open');
    const id = randomId();
    const ts = this.now();
    this.peer.sendText(encodeFrame({ t: 'msg', id, text, ts }));
    this.d.stores.chat.add({ id, from: 'me', text, ts });
  }

  attachFile(file: File): void {
    if (!this.transfer) throw new TransportError('not_open');
    this.transfer.enqueue(file, file.name, file.type);
  }
  acceptFile = (id: number) => this.transfer?.accept(id);
  rejectFile = (id: number) => this.transfer?.reject(id);
  cancelFile = (id: number) => this.transfer?.cancel(id);
  exportFile = (id: number) => this.transfer?.exportFile(id);
  discardFile = (id: number) => this.transfer?.discard(id);

  /** 메시지 복사 — 클립보드에 넣은 값은 파기 시 지울 수 있도록 추적한다 */
  copyText(text: string): Promise<void> {
    return this.d.clipboard.copy(text);
  }

  /** 사용자가 직접 나가기 */
  leave(): Promise<void> {
    return this.purgeAll('user');
  }

  // ───────────────────────── 생명주기 훅 (LifecycleHooks) ─────────────────────────
  hasEphemeralState(): boolean {
    const { session, invite, chat, transfer } = this.d.stores;
    return session.phase !== 'idle' || !!invite.hosted || !!invite.incoming || chat.messages.length > 0 || transfer.items.length > 0 || this.d.clipboard.hasPending;
  }

  setMasked(masked: boolean): void {
    this.d.setMasked(masked);
  }

  suspendTransport(): void {
    this.suspended = true;
    try {
      this.peer?.sendText(encodeFrame({ t: 'presence', s: 'away' }));
    } catch {
      /* 이미 닫힘 */
    }
    this.peer?.suspend();
  }

  /** @returns false 면 복구 불가 → 호출자가 파기 */
  async resumeTransport(): Promise<boolean> {
    this.suspended = false;
    const { session, invite } = this.d.stores;
    switch (session.phase) {
      case 'idle':
        return true;
      case 'hosting': // 연결이 끊겼다면 서버가 토큰을 이미 폐기했다
        return this.d.signaling.state === 'open';
      case 'incoming': {
        if (this.d.signaling.state === 'open' || !invite.incoming) return true;
        try {
          await this.d.signaling.connect();
          const p = await this.d.signaling.peekInvite(invite.incoming.token);
          invite.patchIncoming({ expiresAt: p.expiresAt });
          return true;
        } catch {
          return false;
        }
      }
      default: {
        const r = await this.restoreOnce();
        if (r === 'failed') return false;
        this.peer?.resume();
        try {
          this.peer?.sendText(encodeFrame({ t: 'presence', s: 'back' }));
        } catch {
          /* 상대 복귀 대기 중 */
        }
        return true;
      }
    }
  }

  /** 채널 복구를 시도하고, 복구 불가면 파기 */
  private async recover(): Promise<void> {
    if ((await this.restoreOnce()) === 'failed') await this.purgeAll('resume-failed');
  }

  private restoreOnce() {
    return (this.restoring ??= this.restore().finally(() => (this.restoring = null)));
  }

  private async withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
    let last: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        await sleep(600);
      }
    }
    throw last;
  }

  private async restore(): Promise<'restored' | 'waiting' | 'failed'> {
    const { signaling, config } = this.d;
    const peer = this.peer;
    const sid = this.sessionId;
    const key = this.resumeKey;
    if (!peer || !sid || !key) return 'failed';
    try {
      if (signaling.state !== 'open') {
        await this.withRetry(() => signaling.connect());
        const r = await signaling.resumeSession(sid, key); // 틀린 키/폐기된 세션이면 throw
        this.peerOnline = r.peerOnline;
        this.d.stores.session.peerOnline = r.peerOnline;
      }
    } catch {
      return 'failed';
    }
    if (!this.peerOnline) return 'waiting'; // 상대가 돌아오면 session.peer 이벤트로 이어진다(서버 유예가 상한)
    try {
      if (peer.role === 'caller') {
        await peer.renegotiate();
        return 'restored';
      }
      return (await peer.waitAlive(config.renegotiateTimeoutMs)) ? 'restored' : 'waiting';
    } catch {
      return 'failed';
    }
  }

  /**
   * 전량 파기. 순서: (1) 화면/스토어 메모리 → (2) 전송·임시파일·클립보드 → (3) 전송 계층 → (4) 시그널링.
   * 각 단계는 서로 독립적으로 실패해도 다음 단계를 계속한다.
   */
  async purgeAll(reason: PurgeReason): Promise<void> {
    if (this.purging) return;
    this.purging = true;
    try {
      const { session, invite, chat, transfer } = this.d.stores;
      const peer = this.peer;
      const svc = this.transfer;
      const sid = this.sessionId;
      this.peer = null;
      this.transfer = null;
      this.sessionId = null;
      this.resumeKey = null;
      this.suspended = false;
      this.restoring = null;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;

      if (reason === 'user') {
        try {
          peer?.sendText(encodeFrame({ t: 'bye' } satisfies Frame));
        } catch {
          /* ignore */
        }
      }
      // (1) 인메모리 상태
      chat.clear();
      transfer.clear();
      invite.reset();
      session.reset(PURGE_NOTICE[reason]);
      // (2) 전송 중단·임시 파일·클립보드
      await Promise.allSettled([svc?.disposeAll(), this.d.cache.clear(), this.d.clipboard.clear()]);
      // (3)(4) 전송/시그널링 종료
      peer?.close();
      try {
        if (sid) this.d.signaling.closeSession(sid);
      } catch {
        /* ignore */
      }
      this.d.signaling.close();
    } finally {
      this.purging = false;
    }
  }
}
