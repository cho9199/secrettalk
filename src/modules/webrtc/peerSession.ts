import type { IceCandidateInit, Role, SignalPayload } from '@shared/protocol';
import { Emitter } from '@/lib/emitter';
import { sleep } from '@/lib/bytes';

export type PeerState = 'new' | 'connecting' | 'open' | 'reconnecting' | 'failed' | 'closed';

/** 전송 계층 생존 확인용(앱 프레임과 구분되는 제어 문자열) */
export const PING_FRAME = '\u0001ping';
export const PONG_FRAME = '\u0001pong';

export class TransportError extends Error {
  constructor(readonly code: 'not_open' | 'suspended' | 'closed') {
    super(code);
    this.name = 'TransportError';
  }
}

export type IceServersInput = RTCIceServer[] | (() => RTCIceServer[] | Promise<RTCIceServer[]>);

export interface PeerSessionOptions {
  role: Role;
  iceServers: IceServersInput;
  sendSignal: (data: SignalPayload) => void;
  /** 테스트/플랫폼별 주입용 */
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  renegotiateTimeoutMs?: number;
  /** 생존 확인(ping/pong) 1회 제한시간 */
  probeTimeoutMs?: number;
  channelLabel?: string;
}

const toInit = (c: RTCIceCandidate): IceCandidateInit => ({
  candidate: c.candidate,
  sdpMid: c.sdpMid,
  sdpMLineIndex: c.sdpMLineIndex,
  usernameFragment: c.usernameFragment,
});

/**
 * 1:1 RTCPeerConnection + RTCDataChannel 래퍼.
 *
 * - 수락 전에는 생성/start() 되지 않는다(호출자 책임: invite.accepted 수신 후에만 new PeerSession).
 * - caller 만 DataChannel/offer 를 만든다. callee 는 오퍼를 기다린다.
 * - epoch: PeerConnection 을 새로 만들 때마다 +1. 낡은 세대의 SDP/ICE 는 버린다.
 * - 모든 시그널 처리는 직렬 큐로 실행되어 offer→ICE 순서가 보장된다.
 */
export class PeerSession {
  readonly onState = new Emitter<PeerState>();
  readonly onText = new Emitter<string>();
  readonly onBinary = new Emitter<ArrayBuffer>();
  state: PeerState = 'new';

  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private epoch = 0;
  private remoteSet = false;
  private pendingIce: IceCandidateInit[] = [];
  private suspended = false;
  private resumeWaiters: Array<() => void> = [];
  private pongWaiters = new Set<() => void>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly opts: PeerSessionOptions) {}

  get role(): Role {
    return this.opts.role;
  }
  get channel(): RTCDataChannel | null {
    return this.dc;
  }
  get isSuspended(): boolean {
    return this.suspended;
  }

  private setState(s: PeerState) {
    if (this.state !== s && this.state !== 'closed') {
      this.state = s;
      this.onState.emit(s);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** caller: DataChannel 생성 + 오퍼 전송. callee: 아무것도 열지 않고 오퍼를 기다린다. */
  start(): Promise<void> {
    return this.enqueue(async () => {
      if (this.state === 'closed' || this.opts.role !== 'caller') return;
      this.setState('connecting');
      const pc = await this.buildPc(1);
      this.attachChannel(pc.createDataChannel(this.opts.channelLabel ?? 'chat', { ordered: true }));
      await this.makeOffer(false);
    });
  }

  handleSignal(sig: SignalPayload): Promise<void> {
    return this.enqueue(() => this.onSignal(sig));
  }

  // ───────── 내부: PC 구성 ─────────
  private async buildPc(epoch: number): Promise<RTCPeerConnection> {
    this.teardown();
    const src = this.opts.iceServers;
    const iceServers = typeof src === 'function' ? await src() : src;
    const config: RTCConfiguration = { iceServers, bundlePolicy: 'max-bundle' };
    const pc = this.opts.createPeerConnection ? this.opts.createPeerConnection(config) : new RTCPeerConnection(config);
    this.pc = pc;
    this.epoch = epoch;
    this.remoteSet = false;
    this.pendingIce = [];
    pc.onicecandidate = (e) => {
      if (this.pc !== pc) return;
      this.opts.sendSignal({ kind: 'ice', epoch, candidate: e.candidate ? toInit(e.candidate) : null });
    };
    pc.onconnectionstatechange = () => {
      if (this.pc === pc) this.refreshState();
    };
    pc.ondatachannel = (e) => {
      if (this.pc === pc) this.attachChannel(e.channel);
    };
    return pc;
  }

  private teardown() {
    const dc = this.dc;
    const pc = this.pc;
    this.dc = null;
    this.pc = null;
    if (dc) {
      dc.onopen = dc.onclose = dc.onmessage = dc.onerror = null;
      try {
        dc.close();
      } catch {
        /* ignore */
      }
    }
    if (pc) {
      pc.onicecandidate = pc.onconnectionstatechange = pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        /* ignore */
      }
    }
  }

  private attachChannel(dc: RTCDataChannel) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      if (this.dc === dc) this.refreshState();
    };
    dc.onclose = () => {
      if (this.dc === dc) this.refreshState();
    };
    dc.onmessage = (ev: MessageEvent) => {
      if (this.dc !== dc) return;
      const d: unknown = ev.data;
      if (typeof d === 'string') {
        if (d === PING_FRAME) {
          try {
            dc.send(PONG_FRAME); // 서스펜드 중에도 응답(생존 확인은 내용이 없다)
          } catch {
            /* ignore */
          }
        } else if (d === PONG_FRAME) {
          const ws = [...this.pongWaiters];
          this.pongWaiters.clear();
          ws.forEach((w) => w());
        } else this.onText.emit(d);
      } else if (d instanceof ArrayBuffer) {
        this.onBinary.emit(d);
      }
    };
    if (dc.readyState === 'open') this.refreshState();
  }

  private refreshState() {
    if (this.state === 'closed') return;
    const pc = this.pc;
    const dc = this.dc;
    if (!pc) return;
    const cs = pc.connectionState;
    if (cs === 'failed' || cs === 'closed') return this.setState('failed');
    if (dc?.readyState === 'open' && cs === 'connected') return this.setState('open');
    this.setState(this.state === 'open' || this.state === 'reconnecting' ? 'reconnecting' : 'connecting');
  }

  private async makeOffer(iceRestart: boolean) {
    const pc = this.pc!;
    const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await pc.setLocalDescription(offer);
    this.opts.sendSignal({ kind: 'offer', epoch: this.epoch, sdp: pc.localDescription?.sdp ?? offer.sdp ?? '' });
  }

  private async flushIce(pc: RTCPeerConnection) {
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const c of queued) await pc.addIceCandidate(c).catch(() => undefined);
  }

  private async onSignal(sig: SignalPayload): Promise<void> {
    if (this.state === 'closed') return;
    switch (sig.kind) {
      case 'offer': {
        if (this.opts.role !== 'callee' || sig.epoch < this.epoch) return;
        // 새 세대(재생성)면 PeerConnection 을 새로 만든다. 같은 세대면 ICE restart 재협상.
        const pc = !this.pc || sig.epoch > this.epoch ? await this.buildPc(sig.epoch) : this.pc;
        if (this.state === 'new') this.setState('connecting');
        await pc.setRemoteDescription({ type: 'offer', sdp: sig.sdp });
        this.remoteSet = true;
        await this.flushIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.opts.sendSignal({ kind: 'answer', epoch: this.epoch, sdp: pc.localDescription?.sdp ?? answer.sdp ?? '' });
        return;
      }
      case 'answer': {
        if (this.opts.role !== 'caller' || sig.epoch !== this.epoch || !this.pc) return;
        await this.pc.setRemoteDescription({ type: 'answer', sdp: sig.sdp });
        this.remoteSet = true;
        await this.flushIce(this.pc);
        return;
      }
      case 'ice': {
        if (sig.epoch !== this.epoch || !this.pc || !sig.candidate) return;
        if (!this.remoteSet) this.pendingIce.push(sig.candidate);
        else await this.pc.addIceCandidate(sig.candidate).catch(() => undefined);
        return;
      }
    }
  }

  // ───────── 송신 / 일시중단 ─────────
  private assertSendable() {
    if (this.state === 'closed') throw new TransportError('closed');
    if (this.suspended) throw new TransportError('suspended');
    if (!this.dc || this.dc.readyState !== 'open') throw new TransportError('not_open');
  }

  sendText(text: string): void {
    this.assertSendable();
    this.dc!.send(text);
  }

  sendBinary(buf: ArrayBuffer): void {
    this.assertSendable();
    this.dc!.send(buf);
  }

  /** 백그라운드 진입: 앱 데이터 송신을 막는다(채널은 유지 — 유예 내 복귀를 위해). */
  suspend(): void {
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
    this.resumeWaiters.splice(0).forEach((f) => f());
  }

  /** 전송 루프용 게이트: 서스펜드 중이면 resume 까지 대기 */
  whenResumed(): Promise<void> {
    return this.suspended ? new Promise<void>((r) => this.resumeWaiters.push(r)) : Promise.resolve();
  }

  // ───────── 복구 ─────────
  /** 채널이 실제로 살아있는지 ping/pong 으로 확인 */
  probe(timeoutMs: number): Promise<boolean> {
    const dc = this.dc;
    if (!dc || dc.readyState !== 'open') return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.pongWaiters.delete(onPong);
        resolve(ok);
      };
      const onPong = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.pongWaiters.add(onPong);
      try {
        dc.send(PING_FRAME);
      } catch {
        done(false);
      }
    });
  }

  /** 제한 시간 안에 채널이 살아나길 기다린다 (probe 반복) */
  async waitAlive(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const left = deadline - Date.now();
      if (await this.probe(Math.min(1_500, Math.max(50, left)))) return true;
      if (this.state === 'closed') return false;
      await sleep(100);
    }
    return false;
  }

  /**
   * (caller 전용) 채널 복구: ① 살아있으면 그대로 ② ICE restart ③ PeerConnection 재생성.
   * 대화 상태(Pinia)는 건드리지 않는다. 진행 중이던 파일 전송은 재생성 시 중단된다.
   */
  async renegotiate(): Promise<'alive' | 'ice-restart' | 'rebuilt'> {
    if (this.opts.role !== 'caller') throw new Error('only the caller initiates renegotiation');
    if (this.state === 'closed') throw new TransportError('closed');
    const timeout = this.opts.renegotiateTimeoutMs ?? 10_000;
    if (await this.probe(this.opts.probeTimeoutMs ?? 2_000)) return 'alive';

    const pc = this.pc;
    if (pc && pc.connectionState !== 'closed' && this.dc && this.dc.readyState !== 'closed') {
      try {
        this.setState('reconnecting');
        await this.enqueue(async () => {
          pc.restartIce?.();
          await this.makeOffer(true);
        });
        if (await this.waitAlive(timeout)) return 'ice-restart';
      } catch {
        /* 재생성으로 폴백 */
      }
    }
    await this.enqueue(async () => {
      this.setState('reconnecting');
      const fresh = await this.buildPc(this.epoch + 1);
      this.attachChannel(fresh.createDataChannel(this.opts.channelLabel ?? 'chat', { ordered: true }));
      await this.makeOffer(false);
    });
    if (await this.waitAlive(timeout)) return 'rebuilt';
    throw new Error('renegotiate_failed');
  }

  close(): void {
    if (this.state === 'closed') return;
    this.teardown();
    this.state = 'closed';
    this.onState.emit('closed');
    this.resumeWaiters.splice(0).forEach((f) => f()); // 대기 중인 전송 루프 해제
    this.pongWaiters.clear();
    this.onState.clear();
    this.onText.clear();
    this.onBinary.clear();
  }
}
