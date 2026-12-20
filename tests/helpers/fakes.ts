import { vi } from 'vitest';
import type { S2C, SignalPayload } from '@shared/protocol';
import { Emitter } from '@/lib/emitter';
import type { DataChannelLike } from '@/modules/fileTransfer/fileSender';
import type { SignalingState } from '@/modules/signaling/signalingClient';
import { PING_FRAME, PONG_FRAME } from '@/modules/webrtc/peerSession';

type Listener = () => void;

/** bufferedAmount / bufferedamountlow 의미를 흉내내는 가짜 채널 */
export class FakeDataChannel implements DataChannelLike {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  maxBuffered = 0;
  binary: ArrayBuffer[] = [];
  text: string[] = [];
  lowListenerRegistrations = 0;
  private listeners = new Map<string, Set<Listener>>();

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 'open') throw new Error('InvalidStateError');
    if (typeof data === 'string') {
      this.text.push(data);
      return;
    }
    this.binary.push(data);
    this.bufferedAmount += data.byteLength;
    this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
  }
  addEventListener(type: string, fn: Listener): void {
    if (type === 'bufferedamountlow') this.lowListenerRegistrations++;
    (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }
  private emit(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  /** 네트워크가 n 바이트를 내보냈다고 가정. 임계값 아래로 내려가면 bufferedamountlow 발생 */
  drain(n: number): void {
    const before = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, before - n);
    if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.emit('bufferedamountlow');
  }
  close(): void {
    this.readyState = 'closed';
    this.emit('close');
  }
}

/** 보낸 데이터를 상대에게 즉시 전달하는 루프백 채널(전달 후 버퍼는 다음 틱에 비워짐) */
export class LoopbackChannel extends FakeDataChannel {
  peerBinary: (b: ArrayBuffer) => void = () => {};
  override send(data: string | ArrayBuffer): void {
    super.send(data);
    if (typeof data !== 'string') {
      this.peerBinary(data);
      setTimeout(() => this.drain(this.bufferedAmount), 0);
    }
  }
}

// ───────── RTCPeerConnection / RTCDataChannel 가짜 (PeerSession 용) ─────────
export class FakePCDataChannel {
  readyState: 'connecting' | 'open' | 'closed' = 'connecting';
  binaryType = '';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  autoPong = true;
  send(d: string | ArrayBuffer) {
    if (this.readyState !== 'open') throw new Error('InvalidStateError');
    this.sent.push(d);
    if (d === PING_FRAME && this.autoPong) queueMicrotask(() => this.onmessage?.({ data: PONG_FRAME }));
  }
  open() {
    this.readyState = 'open';
    this.onopen?.();
  }
  close() {
    this.readyState = 'closed';
    this.onclose?.();
  }
  /** 상대가 보낸 프레임 수신 */
  receive(data: unknown) {
    this.onmessage?.({ data });
  }
}

export class FakePC {
  static instances: FakePC[] = [];
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((e: { channel: FakePCDataChannel }) => void) | null = null;
  dcs: FakePCDataChannel[] = [];
  log: string[] = [];
  offerOpts: unknown[] = [];
  /** 데이터채널을 만들자마자 open 으로 전환(연결 성립 흉내) */
  autoOpen = true;
  private n = 0;

  constructor(readonly config: unknown) {
    FakePC.instances.push(this);
  }
  createDataChannel() {
    const dc = new FakePCDataChannel();
    this.dcs.push(dc);
    if (this.autoOpen) queueMicrotask(() => this.connect(dc));
    return dc;
  }
  /** 연결 성립: pc connected + dc open */
  connect(dc: FakePCDataChannel = this.dcs[this.dcs.length - 1]) {
    this.connectionState = 'connected';
    this.onconnectionstatechange?.();
    dc.open();
  }
  setState(s: string) {
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }
  async createOffer(opts?: unknown) {
    this.offerOpts.push(opts);
    return { type: 'offer', sdp: `offer-${++this.n}` };
  }
  async createAnswer() {
    return { type: 'answer', sdp: `answer-${++this.n}` };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.log.push(`setLocal:${d.type}`);
    this.localDescription = d;
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.log.push(`setRemote:${d.type}`);
    this.remoteDescription = d;
  }
  async addIceCandidate(c: { candidate: string }) {
    if (!this.remoteDescription) throw new Error('InvalidStateError: remote description not set');
    this.log.push(`addIce:${c.candidate}`);
  }
  restartIce() {
    this.log.push('restartIce');
  }
  close() {
    this.connectionState = 'closed';
    this.log.push('close');
  }
  /** callee: 상대가 만든 채널 도착 */
  deliverChannel() {
    const dc = new FakePCDataChannel();
    this.dcs.push(dc);
    this.ondatachannel?.({ channel: dc });
    return dc;
  }
}

export const pcFactory = () => {
  FakePC.instances = [];
  return vi.fn((cfg: unknown) => new FakePC(cfg) as unknown as RTCPeerConnection);
};

// ───────── 시그널링 클라이언트 가짜 ─────────
export class FakeSignaling {
  readonly onMessage = new Emitter<S2C>();
  readonly onState = new Emitter<SignalingState>();
  state: SignalingState = 'idle';
  calls: string[] = [];
  signals: Array<{ sessionId: string; data: SignalPayload }> = [];
  peekResult: { expiresAt: number; inviterAlias: string | null } = { expiresAt: Date.now() + 600_000, inviterAlias: 'Alice' };
  peekError: Error | null = null;
  acceptResult = { t: 'invite.accepted', sessionId: 'S1', resumeKey: 'K'.repeat(22), role: 'callee', peerAlias: 'Alice' } as Extract<S2C, { t: 'invite.accepted' }>;
  resumeResult = { role: 'caller' as const, peerOnline: true };
  resumeError: Error | null = null;

  async connect() {
    this.calls.push('connect');
    this.state = 'open';
    this.onState.emit('open');
    return 'CID';
  }
  async createInvite() {
    this.calls.push('create');
    return { token: 'T'.repeat(22), expiresAt: Date.now() + 600_000 };
  }
  async peekInvite(token: string) {
    this.calls.push(`peek:${token}`);
    if (this.peekError) throw this.peekError;
    return this.peekResult;
  }
  async acceptInvite(token: string) {
    this.calls.push(`accept:${token}`);
    return this.acceptResult;
  }
  async declineInvite(token: string, block: boolean) {
    this.calls.push(`decline:${token}:${block}`);
  }
  async revokeInvite(token: string) {
    this.calls.push(`revoke:${token}`);
  }
  async resumeSession(sessionId: string) {
    this.calls.push(`resume:${sessionId}`);
    if (this.resumeError) throw this.resumeError;
    return this.resumeResult;
  }
  sendSignal(sessionId: string, data: SignalPayload) {
    this.signals.push({ sessionId, data });
  }
  closeSession(sessionId: string) {
    this.calls.push(`closeSession:${sessionId}`);
  }
  close() {
    this.calls.push('close');
    this.state = 'closed';
    this.onState.emit('closed');
  }
  /** OS 가 백그라운드에서 소켓을 끊은 상황 */
  dropSilently() {
    this.state = 'closed';
  }
}

export const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};
