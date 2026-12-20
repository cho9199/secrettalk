import { describe, expect, it, vi } from 'vitest';
import type { SignalPayload } from '@shared/protocol';
import { PeerSession, TransportError } from '@/modules/webrtc/peerSession';
import { FakePC, flush, pcFactory } from './helpers/fakes';

function make(role: 'caller' | 'callee', extra: Partial<ConstructorParameters<typeof PeerSession>[0]> = {}) {
  const create = pcFactory();
  const signals: SignalPayload[] = [];
  const peer = new PeerSession({
    role,
    iceServers: [{ urls: 'stun:example.test' }],
    sendSignal: (d) => signals.push(d),
    createPeerConnection: create,
    renegotiateTimeoutMs: 400,
    probeTimeoutMs: 40,
    ...extra,
  });
  return { peer, create, signals, pc: () => FakePC.instances.at(-1)! };
}

describe('PeerSession: 협상', () => {
  it('callee 는 start() 해도 PeerConnection 을 만들지 않고 오퍼가 올 때만 만든다', async () => {
    const t = make('callee');
    await t.peer.start();
    expect(t.create).not.toHaveBeenCalled();

    await t.peer.handleSignal({ kind: 'offer', epoch: 1, sdp: 'remote-offer' });
    expect(t.create).toHaveBeenCalledTimes(1);
    expect(t.pc().log).toEqual(['setRemote:offer', 'setLocal:answer']);
    expect(t.signals).toEqual([{ kind: 'answer', epoch: 1, sdp: expect.stringContaining('answer') }]);
  });

  it('caller 는 start() 에서 DataChannel 을 만들고 epoch 1 오퍼를 보낸다', async () => {
    const t = make('caller');
    await t.peer.start();
    expect(t.pc().dcs).toHaveLength(1);
    expect(t.signals[0]).toMatchObject({ kind: 'offer', epoch: 1 });
    expect(t.create.mock.calls[0][0]).toMatchObject({ iceServers: [{ urls: 'stun:example.test' }] }); // ICE 설정 주입
  });

  it('ICE 설정은 비동기 provider 로도 주입된다 (TURN 단기 자격증명 등)', async () => {
    const provider = vi.fn(async () => [{ urls: 'turn:turn.example.test', username: 'u', credential: 'c' }]);
    const t = make('caller', { iceServers: provider });
    await t.peer.start();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(t.create.mock.calls[0][0]).toMatchObject({ iceServers: [{ urls: 'turn:turn.example.test' }] });
  });

  it('원격 SDP 적용 전에 도착한 ICE 후보는 큐에 두었다가 적용 후에 추가한다', async () => {
    const t = make('caller');
    await t.peer.start();
    await t.peer.handleSignal({ kind: 'ice', epoch: 1, candidate: { candidate: 'cand-1' } });
    expect(t.pc().log).not.toContain('addIce:cand-1');
    await t.peer.handleSignal({ kind: 'answer', epoch: 1, sdp: 'remote-answer' });
    expect(t.pc().log.indexOf('setRemote:answer')).toBeLessThan(t.pc().log.indexOf('addIce:cand-1'));
  });

  it('낡은 epoch 의 신호는 무시한다', async () => {
    const t = make('callee');
    await t.peer.handleSignal({ kind: 'offer', epoch: 3, sdp: 'o3' });
    const pc = t.pc();
    await t.peer.handleSignal({ kind: 'offer', epoch: 2, sdp: 'stale' });
    await t.peer.handleSignal({ kind: 'ice', epoch: 2, candidate: { candidate: 'stale-ice' } });
    expect(FakePC.instances).toHaveLength(1);
    expect(pc.log.filter((l) => l.startsWith('setRemote'))).toHaveLength(1);
    expect(pc.log.some((l) => l.includes('stale'))).toBe(false);
  });

  it('채널이 열리고 연결되면 open 이 되며, 텍스트/바이너리를 구분해 전달한다', async () => {
    const t = make('caller');
    const states: string[] = [];
    const texts: string[] = [];
    const bins: ArrayBuffer[] = [];
    t.peer.onState.on((s) => states.push(s));
    t.peer.onText.on((x) => texts.push(x));
    t.peer.onBinary.on((b) => bins.push(b));
    await t.peer.start();
    await flush();
    expect(states).toContain('open');
    t.pc().dcs[0].receive('{"t":"bye"}');
    t.pc().dcs[0].receive(new ArrayBuffer(4));
    expect(texts).toEqual(['{"t":"bye"}']);
    expect(bins).toHaveLength(1);
  });
});

describe('PeerSession: 서스펜드/복구', () => {
  async function opened(role: 'caller' | 'callee' = 'caller') {
    const t = make(role);
    await t.peer.start();
    await flush();
    return t;
  }

  it('서스펜드 중에는 송신이 거부되고, whenResumed 는 resume 까지 대기한다', async () => {
    const t = await opened();
    t.peer.sendText('hi');
    t.peer.suspend();
    expect(() => t.peer.sendText('x')).toThrow(TransportError);
    let released = false;
    const w = t.peer.whenResumed().then(() => (released = true));
    await flush();
    expect(released).toBe(false);
    t.peer.resume();
    await w;
    expect(() => t.peer.sendText('y')).not.toThrow();
  });

  it('ping 에는 서스펜드 중이어도 pong 으로 응답한다(생존 확인)', async () => {
    const t = await opened();
    t.peer.suspend();
    const dc = t.pc().dcs[0];
    dc.receive('\u0001ping');
    expect(dc.sent).toContain('\u0001pong');
  });

  it('renegotiate: 채널이 살아있으면 새 오퍼 없이 alive', async () => {
    const t = await opened();
    t.signals.length = 0;
    expect(await t.peer.renegotiate()).toBe('alive');
    expect(t.signals).toHaveLength(0);
  });

  it('renegotiate: 죽은 채널은 ICE restart 오퍼로 복구', async () => {
    const t = await opened();
    const pc = t.pc();
    pc.dcs[0].autoPong = false;
    t.signals.length = 0;
    // restartIce 오퍼가 나가면 회복된 것으로 간주
    const origOffer = pc.createOffer.bind(pc);
    pc.createOffer = async (o?: unknown) => {
      if ((o as { iceRestart?: boolean } | undefined)?.iceRestart) pc.dcs[0].autoPong = true;
      return origOffer(o);
    };
    expect(await t.peer.renegotiate()).toBe('ice-restart');
    expect(pc.log).toContain('restartIce');
    expect(pc.offerOpts.at(-1)).toEqual({ iceRestart: true });
    expect(t.signals[0]).toMatchObject({ kind: 'offer', epoch: 1 });
    expect(FakePC.instances).toHaveLength(1);
  });

  it('renegotiate: ICE restart 가 실패하면 PeerConnection 을 재생성(epoch+1)한다', async () => {
    const t = await opened();
    t.pc().dcs[0].autoPong = false; // 이전 채널은 끝내 응답하지 않음
    t.signals.length = 0;
    expect(await t.peer.renegotiate()).toBe('rebuilt');
    expect(FakePC.instances).toHaveLength(2);
    expect(FakePC.instances[0].log).toContain('close');
    expect(t.signals.filter((s) => s.kind === 'offer').map((s) => s.epoch)).toEqual([1, 2]);
  });

  it('callee 는 renegotiate 를 시작할 수 없고, 새 epoch 오퍼가 오면 PeerConnection 을 새로 만든다', async () => {
    const t = make('callee');
    await expect(t.peer.renegotiate()).rejects.toThrow();
    await t.peer.handleSignal({ kind: 'offer', epoch: 1, sdp: 'o1' });
    await t.peer.handleSignal({ kind: 'offer', epoch: 2, sdp: 'o2' });
    expect(FakePC.instances).toHaveLength(2);
    expect(FakePC.instances[0].log).toContain('close');
  });

  it('close() 는 PC 를 닫고 대기 중인 게이트를 해제하며 이후 신호를 무시한다', async () => {
    const t = await opened();
    t.peer.suspend();
    const w = t.peer.whenResumed();
    t.peer.close();
    await w;
    expect(t.pc().log).toContain('close');
    await t.peer.handleSignal({ kind: 'offer', epoch: 9, sdp: 'late' });
    expect(() => t.peer.sendText('x')).toThrow(TransportError);
  });
});
