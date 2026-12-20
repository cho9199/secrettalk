import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_GRACE_MS, createConfig } from '@/config/appConfig';
import { BusyError, ChatController, InviteCooldownError } from '@/modules/chat/chatController';
import { ClipboardGuard } from '@/modules/ephemeralLifecycle/clipboardGuard';
import { EphemeralLifecycle } from '@/modules/ephemeralLifecycle/lifecycle';
import { MemoryTempCache } from '@/modules/fileTransfer/tempCache';
import { useTransferStore } from '@/modules/fileTransfer/transferStore';
import { useInviteStore } from '@/modules/invite/inviteStore';
import { SignalingError, type SignalingClient } from '@/modules/signaling/signalingClient';
import { PeerSession } from '@/modules/webrtc/peerSession';
import { useChatStore } from '@/stores/chat';
import { useLifecycleStore } from '@/stores/lifecycle';
import { useSessionStore } from '@/stores/session';
import { FakePC, FakeSignaling, flush, pcFactory } from './helpers/fakes';

const TOKEN = 'T'.repeat(22);

function build() {
  setActivePinia(createPinia());
  const signaling = new FakeSignaling();
  const stores = { session: useSessionStore(), invite: useInviteStore(), chat: useChatStore(), transfer: useTransferStore() };
  const lifecycleStore = useLifecycleStore();
  const cache = new MemoryTempCache();
  const clipboardState = { value: '', writes: [] as string[] };
  const clip = {
    writeText: async (t: string) => void (clipboardState.value = t, clipboardState.writes.push(t)),
    readText: async () => clipboardState.value,
  };
  const create = pcFactory();
  const clock = { t: 1_700_000_000_000 };
  const controller = new ChatController({
    config: createConfig({ landingBaseUrl: 'https://l.test', renegotiateTimeoutMs: 400, connectTimeoutMs: 60_000 }),
    signaling: signaling as unknown as SignalingClient,
    stores,
    cache,
    exporter: { exportFile: async () => {} },
    clipboard: new ClipboardGuard(clip),
    resolveIceServers: async () => [],
    createPeer: (o) => new PeerSession({ ...o, createPeerConnection: create, probeTimeoutMs: 40 }),
    now: () => clock.t,
    alias: () => 'me',
    setMasked: (m) => lifecycleStore.setMasked(m),
  });
  return { controller, signaling, stores, lifecycleStore, cache, clipboardState, create, clock };
}

type Ctx = ReturnType<typeof build>;

/** 호스트(caller)로 연결 완료 상태까지 진행 */
async function connectedAsCaller(c: Ctx) {
  await c.controller.createInvite();
  c.signaling.onMessage.emit({ t: 'invite.accepted', sessionId: 'S1', resumeKey: 'K'.repeat(22), role: 'caller', peerAlias: 'Bob' });
  await flush();
  expect(c.stores.session.phase).toBe('connected');
  return FakePC.instances[0].dcs[0];
}

afterEach(() => vi.useRealTimers());

describe('초대 수락 게이트', () => {
  let c: Ctx;
  beforeEach(() => (c = build()));

  it('딥링크로 열면 비소비 조회(peek)만 하고, 수락 전에는 PeerConnection/DataChannel 이 만들어지지 않는다', async () => {
    expect(c.controller.handleDeepLink(`myapp://invite?token=${TOKEN}`)).toBe('opened');
    await flush();
    expect(c.signaling.calls).toEqual(['connect', `peek:${TOKEN}`]); // accept/decline 없음
    expect(c.stores.invite.incoming).toMatchObject({ status: 'ready', inviterAlias: 'Alice', token: TOKEN });
    expect(c.stores.session.phase).toBe('incoming');
    expect(c.create).not.toHaveBeenCalled();
    expect(FakePC.instances).toHaveLength(0);
  });

  it('잘못된 링크는 무시, 진행 중에는 busy', async () => {
    expect(c.controller.handleDeepLink('https://evil.test/x')).toBe('ignored');
    c.controller.handleDeepLink(`myapp://invite?token=${TOKEN}`);
    expect(c.controller.handleDeepLink(`myapp://invite?token=${'U'.repeat(22)}`)).toBe('busy');
    await expect(c.controller.createInvite()).rejects.toBeInstanceOf(BusyError);
  });

  it('수락/거절 없이 화면을 닫으면 토큰은 소비·폐기되지 않는다', async () => {
    c.controller.handleDeepLink(`myapp://invite?token=${TOKEN}`);
    await flush();
    c.controller.dismissIncoming();
    expect(c.signaling.calls.some((x) => x.startsWith('accept') || x.startsWith('decline'))).toBe(false);
    expect(c.stores.session.phase).toBe('idle');
  });

  it('"수락"을 눌러야 accept 가 1회 호출되고, 그 뒤에야 세션이 시작된다 (callee 는 오퍼를 받아야 PC 생성)', async () => {
    c.controller.handleDeepLink(`myapp://invite?token=${TOKEN}`);
    await flush();
    await c.controller.acceptInvite();
    await c.controller.acceptInvite(); // 중복 클릭 방어
    expect(c.signaling.calls.filter((x) => x.startsWith('accept'))).toEqual([`accept:${TOKEN}`]);
    expect(c.stores.session).toMatchObject({ phase: 'negotiating', role: 'callee', peerAlias: 'Alice' });
    expect(c.stores.invite.incoming).toBeNull(); // 토큰 즉시 제거
    expect(c.create).not.toHaveBeenCalled();

    c.signaling.onMessage.emit({ t: 'signal', sessionId: 'S1', data: { kind: 'offer', epoch: 1, sdp: 'o' } });
    await flush();
    expect(c.create).toHaveBeenCalledTimes(1);
    expect(c.signaling.signals.at(-1)!.data.kind).toBe('answer');
    await c.controller.purgeAll('user');
  });

  it('수락이 서버에서 거부되면(만료 등) 세션을 시작하지 않는다', async () => {
    c.controller.handleDeepLink(`myapp://invite?token=${TOKEN}`);
    await flush();
    c.signaling.acceptInvite = async () => {
      throw new SignalingError('expired');
    };
    await c.controller.acceptInvite();
    expect(c.stores.invite.incoming).toMatchObject({ status: 'invalid', invalidReason: 'expired' });
    expect(c.stores.session.phase).toBe('incoming');
    expect(c.create).not.toHaveBeenCalled();
  });

  it('호스트: 상대가 수락(invite.accepted)하기 전에는 PeerConnection 이 없고, 수락 후 caller 가 오퍼를 보낸다', async () => {
    await c.controller.createInvite();
    expect(c.stores.session.phase).toBe('hosting');
    expect(c.stores.invite.hosted).toMatchObject({ token: TOKEN, deepLink: `myapp://invite?token=${TOKEN}`, webLink: `https://l.test/i/${TOKEN}`, qrPayload: `https://l.test/i/${TOKEN}` });
    expect(c.create).not.toHaveBeenCalled();

    c.signaling.onMessage.emit({ t: 'invite.accepted', sessionId: 'S1', resumeKey: 'K'.repeat(22), role: 'caller', peerAlias: 'Bob' });
    await flush();
    expect(c.create).toHaveBeenCalledTimes(1);
    expect(c.signaling.signals[0]).toMatchObject({ sessionId: 'S1', data: { kind: 'offer', epoch: 1 } });
    expect(c.stores.invite.hosted).toBeNull();
    await c.controller.purgeAll('user');
  });

  it('거절 → decline 호출·토큰 제거·연결 종료 / 차단 플래그 전달', async () => {
    c.controller.handleDeepLink(`myapp://invite?token=${TOKEN}`);
    await flush();
    await c.controller.declineInvite(true);
    expect(c.signaling.calls).toContain(`decline:${TOKEN}:true`);
    expect(c.signaling.calls.at(-1)).toBe('close');
    expect(c.stores.invite.incoming).toBeNull();
    expect(c.stores.session.phase).toBe('idle');
  });
});

describe('거절 쿨다운 / 만료 (초대자 측)', () => {
  it('거절 이벤트 후에는 쿨다운 동안 새 초대를 만들 수 없고, 시간이 지나면 가능하다', async () => {
    const c = build();
    await c.controller.createInvite();
    c.signaling.onMessage.emit({ t: 'invite.declined', token: TOKEN, cooldownMs: 30_000 });
    expect(c.stores.session).toMatchObject({ phase: 'idle', notice: { kind: 'declined' } });
    expect(c.stores.invite.hosted).toBeNull();

    c.signaling.calls.length = 0;
    await expect(c.controller.createInvite()).rejects.toMatchObject({ retryAfterMs: 30_000 });
    await expect(c.controller.createInvite()).rejects.toBeInstanceOf(InviteCooldownError);
    expect(c.signaling.calls).not.toContain('create'); // 서버 호출 전에 클라이언트에서 차단

    c.clock.t += 30_000;
    await expect(c.controller.createInvite()).resolves.toBeUndefined();
  });

  it('서버가 쿨다운 오류를 돌려주면 클라이언트 쿨다운 상태로 반영한다', async () => {
    const c = build();
    c.signaling.createInvite = async () => {
      throw new SignalingError('cooldown', 12_000);
    };
    await expect(c.controller.createInvite()).rejects.toBeInstanceOf(SignalingError);
    expect(c.stores.invite.cooldownUntil).toBe(c.clock.t + 12_000);
  });

  it('초대 만료 이벤트 → 초대 정보 삭제 + 안내', async () => {
    const c = build();
    await c.controller.createInvite();
    c.signaling.onMessage.emit({ t: 'invite.expired', token: TOKEN });
    expect(c.stores.invite.hosted).toBeNull();
    expect(c.stores.session).toMatchObject({ phase: 'idle', notice: { kind: 'invite-expired' } });
  });

  it('초대 대기 중 연결이 끊기면(서버가 토큰 폐기) 안내하고 초기화', async () => {
    const c = build();
    await c.controller.createInvite();
    c.signaling.close();
    expect(c.stores.session).toMatchObject({ phase: 'idle', notice: { kind: 'invite-lost' } });
  });
});

describe('전량 파기 (purgeAll)', () => {
  it('인메모리 대화·파일 큐·임시 파일·클립보드·전송 계층·시그널링을 모두 정리한다', async () => {
    const c = build();
    const dc = await connectedAsCaller(c);

    // 대화/파일/클립보드/임시 파일 상태 만들기
    c.controller.sendMessage('안녕');
    dc.receive(JSON.stringify({ t: 'msg', id: 'm1', text: '반가워', ts: 1 }));
    c.controller.attachFile(new File([new Uint8Array(1000)], 'a.bin'));
    dc.receive(JSON.stringify({ t: 'file-offer', id: 7, name: 'b.bin', size: 10, mime: 'a/b' }));
    await c.controller.acceptFile(7);
    await c.controller.copyText('복사한 대화');
    expect(c.stores.chat.messages).toHaveLength(2);
    expect(c.stores.transfer.items.map((i) => i.key).sort()).toEqual(['in-7', 'out-1']);
    expect(c.cache.keys).toEqual(['in-7']);
    expect(c.clipboardState.value).toBe('복사한 대화');
    expect(c.controller.hasEphemeralState()).toBe(true);
    const binBefore = dc.sent.filter((x) => typeof x !== 'string').length;

    await c.controller.purgeAll('grace-expired');

    expect(c.stores.chat.messages).toEqual([]);
    expect(c.stores.transfer.items).toEqual([]);
    expect(c.stores.invite.$state).toMatchObject({ hosted: null, incoming: null });
    expect(c.stores.session).toMatchObject({ phase: 'idle', role: null, notice: { kind: 'grace-expired' } });
    expect(c.cache.keys).toEqual([]);
    expect(c.clipboardState.value).toBe('');
    expect(FakePC.instances[0].log).toContain('close');
    expect(c.signaling.calls).toEqual(expect.arrayContaining(['closeSession:S1', 'close']));
    expect(dc.sent.filter((x) => typeof x === 'string' && x.includes('"bye"'))).toHaveLength(0); // 사용자 이탈이 아니면 bye 없음
    expect(dc.sent.filter((x) => typeof x !== 'string')).toHaveLength(binBefore); // 이후 추가 전송 없음
    expect(() => c.controller.sendMessage('x')).toThrow();
    expect(c.controller.hasEphemeralState()).toBe(false);
  });

  it('사용자가 나가면 bye 를 보내고, 상대가 bye 를 받으면 상대도 파기한다', async () => {
    const a = build();
    const dcA = await connectedAsCaller(a);
    a.controller.sendMessage('hi');
    await a.controller.leave();
    expect(dcA.sent.some((x) => typeof x === 'string' && x.includes('"bye"'))).toBe(true);
    expect(a.stores.session.notice).toBeNull();

    const b = build();
    const dcB = await connectedAsCaller(b);
    b.controller.sendMessage('hi');
    dcB.receive('{"t":"bye"}');
    await flush();
    expect(b.stores.chat.messages).toEqual([]);
    expect(b.stores.session).toMatchObject({ phase: 'idle', notice: { kind: 'peer-left' } });
  });

  it('서버가 세션 종료(peer_gone)를 알리면 파기한다', async () => {
    const c = build();
    await connectedAsCaller(c);
    c.controller.sendMessage('hi');
    c.signaling.onMessage.emit({ t: 'session.closed', sessionId: 'S1', reason: 'peer_gone' });
    await flush();
    expect(c.stores.chat.messages).toEqual([]);
    expect(c.stores.session.phase).toBe('idle');
  });

  it('전송 서비스가 없는 상태(고아 임시 파일)에서도 파기는 캐시 폴더를 비운다', async () => {
    const c = build();
    const w = await c.cache.open('in-5'); // 이전 세션이 남긴 파일을 가정
    await w.write(new Uint8Array(4));
    await w.finish();
    expect(c.stores.session.phase).toBe('idle');
    await c.controller.purgeAll('error');
    expect(c.cache.keys).toEqual([]);
  });

  it('파기는 멱등: 동시에 두 번 호출해도 안전', async () => {
    const c = build();
    await connectedAsCaller(c);
    await Promise.all([c.controller.purgeAll('user'), c.controller.purgeAll('error')]);
    expect(c.signaling.calls.filter((x) => x === 'close')).toHaveLength(1);
  });

  it('사용자가 클립보드를 다른 값으로 바꿔뒀다면 덮어쓰지 않는다', async () => {
    const c = build();
    await connectedAsCaller(c);
    await c.controller.copyText('대화 내용');
    c.clipboardState.value = '사용자가 나중에 복사한 다른 텍스트';
    await c.controller.purgeAll('user');
    expect(c.clipboardState.value).toBe('사용자가 나중에 복사한 다른 텍스트');
  });
});

describe('백그라운드 유지 통합 (lifecycle × controller) — 기본은 나가기 전까지 무제한 유지', () => {
  function withLifecycle(c: Ctx, graceMs: number | null = BACKGROUND_GRACE_MS) {
    let cb: (s: { isActive: boolean }) => void = () => {};
    const lc = new EphemeralLifecycle({
      app: { addListener: async (_e: string, f: typeof cb) => ((cb = f), { remove: async () => {} }) } as never,
      hooks: c.controller,
      graceMs,
    });
    return { lc, emit: (isActive: boolean) => cb({ isActive }) };
  }

  it('유예 내 복귀: 마스크 해제 → 시그널링 재결합 → 채널 확인 후 대화가 그대로 유지된다', async () => {
    const c = build();
    const dc = await connectedAsCaller(c);
    c.controller.sendMessage('유지될 메시지');
    const { lc, emit } = withLifecycle(c);
    await lc.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    emit(false);
    expect(c.lifecycleStore.masked).toBe(true);
    expect(dc.sent.some((x) => typeof x === 'string' && x.includes('"away"'))).toBe(true);
    expect(() => c.controller.sendMessage('x')).toThrow(); // 데이터 채널 일시 중단
    c.signaling.dropSilently(); // OS 가 소켓을 끊음

    await vi.advanceTimersByTimeAsync(30_000);
    emit(true);
    await vi.advanceTimersByTimeAsync(100);

    expect(c.lifecycleStore.masked).toBe(false);
    expect(c.signaling.calls).toEqual(expect.arrayContaining(['resume:S1']));
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['유지될 메시지']);
    expect(c.stores.session.phase).toBe('connected');
    expect(dc.sent.some((x) => typeof x === 'string' && x.includes('"back"'))).toBe(true);
    expect(() => c.controller.sendMessage('복귀 후')).not.toThrow();
    await c.controller.purgeAll('user');
  });

  it('백그라운드에 오래 있어도(45초 초과·12시간) 자동 파기되지 않는다 — 복귀하면 대화·파일·클립보드가 그대로 유지된다', async () => {
    const c = build();
    await connectedAsCaller(c);
    c.controller.sendMessage('유지될 메시지');
    c.controller.attachFile(new File([new Uint8Array(10)], 'f.bin'));
    await c.controller.copyText('유지될 클립보드');
    const { lc, emit } = withLifecycle(c);
    await lc.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    emit(false);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['유지될 메시지']);
    expect(c.stores.transfer.items).toHaveLength(1);
    expect(c.clipboardState.value).toBe('유지될 클립보드');
    expect(c.lifecycleStore.masked).toBe(true); // 복귀 전까지 마스크

    // 12시간 뒤 복귀 (그 사이 OS 가 소켓을 끊었던 상황)
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['유지될 메시지']);
    c.signaling.dropSilently();
    emit(true);
    await vi.advanceTimersByTimeAsync(100);

    expect(c.lifecycleStore.masked).toBe(false);
    expect(c.signaling.calls).toEqual(expect.arrayContaining(['resume:S1']));
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['유지될 메시지']);
    expect(c.clipboardState.value).toBe('유지될 클립보드');
    expect(c.stores.session).toMatchObject({ phase: 'connected', notice: null });
    expect(() => c.controller.sendMessage('복귀 후')).not.toThrow();
    await c.controller.purgeAll('user');
  });

  it('복귀 시 일시적 연결 실패(타임아웃·콜드 스타트)로는 파기하지 않고 대화를 유지한 채 재시도해 복구한다', async () => {
    const c = build();
    await connectedAsCaller(c);
    c.controller.sendMessage('지켜질 메시지');
    const { lc, emit } = withLifecycle(c);
    await lc.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    emit(false);
    c.signaling.dropSilently();
    c.signaling.resumeError = new SignalingError('timeout'); // Render 콜드 스타트·일시적 네트워크 오류
    await vi.advanceTimersByTimeAsync(60_000);
    emit(true);
    await vi.advanceTimersByTimeAsync(100);

    // 성급히 파기하지 않는다: 대화는 그대로, 상태는 재연결 중
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['지켜질 메시지']);
    expect(c.stores.session).toMatchObject({ phase: 'reconnecting', notice: null });
    expect(c.signaling.calls).toContain('resume:S1');

    // 다음 재시도에서 서버가 응답하면 대화를 그대로 이어 간다
    c.signaling.resumeError = null;
    c.signaling.calls.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['지켜질 메시지']);
    expect(c.stores.session).toMatchObject({ phase: 'connected', notice: null });
    expect(c.signaling.calls).toEqual(expect.arrayContaining(['connect', 'resume:S1']));
    await c.controller.purgeAll('user');
  });

  it('복귀 시 서버가 세션을 이미 명시적으로 종료했다면(unknown_session) 그때는 파기한다', async () => {
    const c = build();
    await connectedAsCaller(c);
    c.controller.sendMessage('msg');
    const { lc, emit } = withLifecycle(c);
    await lc.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    emit(false);
    c.signaling.dropSilently();
    c.signaling.resumeError = new SignalingError('unknown_session');
    await vi.advanceTimersByTimeAsync(20_000);
    emit(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.stores.chat.messages).toEqual([]);
    expect(c.stores.session).toMatchObject({ phase: 'idle', notice: { kind: 'resume-failed' } });
  });

  it('포그라운드에서 시그널링이 끊기면(서버 재시작 등) 파기하지 않고 조용히 재연결해 세션을 되찾는다', async () => {
    const c = build();
    await connectedAsCaller(c);
    c.controller.sendMessage('끝까지 남을 메시지');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    c.signaling.close(); // 서버 재시작·Render 슬립으로 소켓이 닫힌 상황 (앱은 포그라운드)
    c.signaling.calls.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(100);

    expect(c.signaling.calls).toEqual(expect.arrayContaining(['connect', 'resume:S1']));
    expect(c.stores.chat.messages.map((m) => m.text)).toEqual(['끝까지 남을 메시지']);
    expect(c.stores.session).toMatchObject({ phase: 'connected', notice: null });
    expect(() => c.controller.sendMessage('복구 후')).not.toThrow();
    await c.controller.purgeAll('user');
  });
});

describe('강제 종료/재시작', () => {
  it('재시작 시 이전 임시 파일을 지우고, 어떤 대화·세션도 복구하지 않는다', async () => {
    const c = build();
    // 이전 실행이 남긴 임시 파일
    const w = await c.cache.open('in-1');
    await w.write(new Uint8Array(10));
    await w.finish();
    expect(c.cache.keys).toEqual(['in-1']);

    // "재시작": 새 Pinia + 새 컨트롤러
    const c2 = build();
    expect(c2.stores.chat.messages).toEqual([]);
    expect(c2.stores.session.phase).toBe('idle');
    await c.controller.bootCleanup();
    expect(c.cache.keys).toEqual([]);
    expect(c2.signaling.calls).toEqual([]); // 세션 재결합 시도 없음
  });
});
