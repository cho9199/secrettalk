import { vi } from 'vitest';

/**
 * 두 PeerSession 을 SDP 문자열로 짝지어 주는 가짜 WebRTC.
 * offer 의 sdp 에 caller PC id 를 넣어두고, callee 가 setRemoteDescription 하면 서로의 DataChannel 을 연결한다.
 * answer 가 caller 에 적용되면 양쪽을 connected/open 으로 전환한다.
 */
const registry = new Map<string, LinkedPC>();
let seq = 0;

export class LinkedDC {
  readyState: 'connecting' | 'open' | 'closed' = 'connecting';
  binaryType = '';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  peer: LinkedDC | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  sentBytes = 0;
  send(d: string | ArrayBuffer) {
    if (this.readyState !== 'open' || !this.peer) throw new Error('InvalidStateError');
    if (typeof d !== 'string') this.sentBytes += d.byteLength;
    const p = this.peer;
    queueMicrotask(() => p.readyState === 'open' && p.onmessage?.({ data: d }));
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    this.peer?.close();
  }
}

export class LinkedPC {
  readonly id = String(++seq);
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((e: { channel: LinkedDC }) => void) | null = null;
  dc: LinkedDC | null = null;
  remote: LinkedPC | null = null;

  constructor() {
    registry.set(this.id, this);
    all.push(this);
  }
  createDataChannel() {
    this.dc = new LinkedDC();
    return this.dc;
  }
  async createOffer() {
    return { type: 'offer', sdp: `offer:${this.id}` };
  }
  async createAnswer() {
    return { type: 'answer', sdp: `answer:${this.id}` };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
    // 후보 하나쯤은 흘려 ICE 신호 경로도 지나가게 한다
    if (d.type === 'offer' || d.type === 'answer') {
      const init = { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'u' };
      queueMicrotask(() => this.onicecandidate?.({ candidate: { ...init, toJSON: () => init } }));
    }
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remoteDescription = d;
    if (d.type === 'offer') {
      const caller = registry.get(d.sdp.split(':')[1])!;
      this.remote = caller;
      caller.remote = this;
      const mine = new LinkedDC();
      mine.peer = caller.dc;
      caller.dc!.peer = mine;
      this.dc = mine;
      this.ondatachannel?.({ channel: mine });
    } else if (d.type === 'answer' && this.remote) {
      for (const pc of [this, this.remote]) {
        pc.connectionState = 'connected';
        pc.onconnectionstatechange?.();
        pc.dc!.readyState = 'open';
        pc.dc!.onopen?.();
      }
    }
  }
  async addIceCandidate() {}
  restartIce() {}
  close() {
    this.connectionState = 'closed';
    this.dc?.close();
  }
}

export const all: LinkedPC[] = [];
export const resetLinked = () => {
  registry.clear();
  all.length = 0;
};
export const linkedFactory = () => vi.fn(() => new LinkedPC() as unknown as RTCPeerConnection);
