import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SERVER_CONFIG } from '../server/src/config';
import { createSignalingServer, type SignalingServer } from '../server/src/server';
import { createConfig } from '@/config/appConfig';
import { ChatController, InviteCooldownError } from '@/modules/chat/chatController';
import { ClipboardGuard } from '@/modules/ephemeralLifecycle/clipboardGuard';
import { MemoryTempCache } from '@/modules/fileTransfer/tempCache';
import { useTransferStore } from '@/modules/fileTransfer/transferStore';
import { useInviteStore } from '@/modules/invite/inviteStore';
import { SignalingClient, SignalingError } from '@/modules/signaling/signalingClient';
import { PeerSession } from '@/modules/webrtc/peerSession';
import { useChatStore } from '@/stores/chat';
import { useSessionStore } from '@/stores/session';
import { all as allPCs, linkedFactory, resetLinked } from './helpers/linkedRtc';

const clock = { t: 0 };
let server: SignalingServer;
let port: number;
const clients: SignalingClient[] = [];

async function until(cond: () => boolean, label: string, ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeUser(name: string) {
  setActivePinia(createPinia());
  const signaling = new SignalingClient(`ws://127.0.0.1:${port}`, { requestTimeoutMs: 2000, connectTimeoutMs: 2000 });
  const wire: string[] = []; // 이 클라이언트가 시그널링 서버로 보낸 모든 프레임
  const orig = signaling.send.bind(signaling);
  signaling.send = (m) => (wire.push(JSON.stringify(m)), orig(m));
  clients.push(signaling);

  const stores = { session: useSessionStore(), invite: useInviteStore(), chat: useChatStore(), transfer: useTransferStore() };
  const cache = new MemoryTempCache();
  const exported: string[] = [];
  const factory = linkedFactory();
  const controller = new ChatController({
    config: createConfig({ signalingUrl: signaling['url' as never], landingBaseUrl: `http://127.0.0.1:${port}`, exportCleanupDelayMs: 30, connectTimeoutMs: 5000, renegotiateTimeoutMs: 300 }),
    signaling,
    stores,
    cache,
    exporter: { exportFile: async (k, n) => void exported.push(`${k}:${n}`) },
    clipboard: new ClipboardGuard(undefined),
    resolveIceServers: async () => [],
    createPeer: (o) => new PeerSession({ ...o, createPeerConnection: factory, probeTimeoutMs: 50 }),
    alias: () => name,
    setMasked: () => {},
  });
  return { name, controller, signaling, stores, cache, wire, exported, factory };
}
type User = ReturnType<typeof makeUser>;

async function pair(): Promise<{ a: User; b: User }> {
  const a = makeUser('Alice');
  const b = makeUser('Bob');
  await a.controller.createInvite();
  b.controller.handleDeepLink(a.stores.invite.hosted!.deepLink);
  await until(() => b.stores.invite.incoming?.status === 'ready', 'B peek');
  await b.controller.acceptInvite();
  await until(() => a.stores.session.phase === 'connected' && b.stores.session.phase === 'connected', 'both connected');
  return { a, b };
}

beforeEach(async () => {
  resetLinked();
  clock.t = Date.now();
  server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port: 0 }, { now: () => clock.t, autoSweep: false });
  port = await server.listen();
});
afterEach(async () => {
  clients.forEach((c) => c.close());
  clients.length = 0;
  await server.close();
});

describe('E2E: 실제 시그널링 서버 + 실제 SignalingClient + 연결된 가짜 RTC', () => {
  it('초대 → 확인(peek) → 수락 → P2P 연결 → 양방향 채팅 → 파일 전송 → 종료 시 양쪽 휘발', async () => {
    const a = makeUser('Alice');
    const b = makeUser('Bob');

    await a.controller.createInvite();
    const h = a.stores.invite.hosted!;
    expect(h.webLink).toBe(`http://127.0.0.1:${port}/i/${h.token}`);

    // 크롤러가 랜딩을 먼저 열어도 토큰은 유지된다
    expect((await fetch(h.webLink!)).status).toBe(200);
    expect(server.stats().pendingInvites).toBe(1);

    b.controller.handleDeepLink(h.webLink!);
    await until(() => b.stores.invite.incoming?.status === 'ready', 'B peek');
    expect(b.stores.invite.incoming!.inviterAlias).toBe('Alice');
    expect(server.stats()).toMatchObject({ pendingInvites: 1, sessions: 0 }); // 아직 소비 안 됨
    expect(allPCs).toHaveLength(0); // 수락 전: PeerConnection 없음
    expect(a.factory).not.toHaveBeenCalled();

    await b.controller.acceptInvite();
    await until(() => a.stores.session.phase === 'connected' && b.stores.session.phase === 'connected', 'both connected');
    expect(server.stats()).toMatchObject({ pendingInvites: 0, sessions: 1 });
    expect(a.stores.session.peerAlias).toBe('Bob');
    expect(b.stores.session.peerAlias).toBe('Alice');
    expect(allPCs).toHaveLength(2);

    // 채팅(양방향)
    a.controller.sendMessage('안녕하세요 비밀번호는 hunter2');
    await until(() => b.stores.chat.messages.length === 1, 'B receives');
    b.controller.sendMessage('네, 받았어요');
    await until(() => a.stores.chat.messages.length === 2, 'A receives');
    expect(b.stores.chat.messages[0]).toMatchObject({ from: 'peer', text: '안녕하세요 비밀번호는 hunter2' });
    expect(a.stores.chat.messages.map((m) => `${m.from}:${m.text}`)).toEqual(['me:안녕하세요 비밀번호는 hunter2', 'peer:네, 받았어요']);

    // 파일(70KB → 청크 3개): 수락 → 수신 → 내보내기 → 자동 삭제
    const payload = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) & 0xff);
    a.controller.attachFile(new File([payload], 'secret-plan.pdf', { type: 'application/pdf' }));
    await until(() => b.stores.transfer.get('in-1')?.state === 'awaiting-accept', 'B offer');
    expect(b.cache.keys).toEqual([]);
    await b.controller.acceptFile(1);
    await until(() => b.stores.transfer.get('in-1')?.state === 'received' && a.stores.transfer.get('out-1')?.state === 'sent', 'file done');
    const got = new Uint8Array(await (await b.cache.prepareExport('in-1')).blob!.arrayBuffer());
    expect(Buffer.compare(got, payload)).toBe(0);
    await b.controller.exportFile(1);
    expect(b.exported).toEqual(['in-1:secret-plan.pdf']);
    await until(() => b.cache.keys.length === 0, 'temp file auto-deleted');

    // 시그널링 서버로 나간 어떤 프레임에도 대화·파일명·파일 내용이 없다
    for (const frame of [...a.wire, ...b.wire]) {
      expect(frame).not.toMatch(/hunter2|안녕|받았어요|secret-plan|\.pdf|"text"|"chunks"/);
    }
    const types = new Set([...a.wire, ...b.wire].map((f) => (JSON.parse(f) as { t: string }).t));
    expect([...types].sort()).toEqual(['invite.accept', 'invite.create', 'invite.peek', 'signal']);

    // 한쪽이 나가면 양쪽 모두 즉시 휘발
    await b.controller.leave();
    await until(() => a.stores.session.phase === 'idle', 'A purged by bye');
    for (const u of [a, b]) {
      expect(u.stores.chat.messages).toEqual([]);
      expect(u.stores.transfer.items).toEqual([]);
      expect(u.cache.keys).toEqual([]);
    }
    expect(a.stores.session.notice?.kind).toBe('peer-left');
    expect(b.stores.session.notice).toBeNull();
    await until(() => server.stats().sessions === 0 && server.stats().clients === 0, 'server cleaned');
    expect(allPCs.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });

  it('거절+차단: 토큰 즉시 폐기, 초대자 쿨다운, 차단은 초대자에게 보이지 않는다', async () => {
    const a = makeUser('Alice');
    const b = makeUser('Bob');
    await a.controller.createInvite();
    const token = a.stores.invite.hosted!.token;
    b.controller.handleDeepLink(a.stores.invite.hosted!.deepLink);
    await until(() => b.stores.invite.incoming?.status === 'ready', 'peek');

    await b.controller.declineInvite(true);
    await until(() => a.stores.session.notice?.kind === 'declined', 'A notified');
    expect(a.stores.invite.hosted).toBeNull();
    expect(server.stats().pendingInvites).toBe(0);
    expect(allPCs).toHaveLength(0);

    await expect(a.controller.createInvite()).rejects.toBeInstanceOf(InviteCooldownError);

    // 폐기된 토큰으로는 아무도 수락할 수 없다
    const c = makeUser('Carol');
    c.controller.handleDeepLink(`myapp://invite?token=${token}`);
    await until(() => c.stores.invite.incoming?.status === 'invalid', 'C invalid');
    expect(c.stores.invite.incoming!.invalidReason).toBe('not_found');
  });

  it('토큰 만료(10분): 대기 중 초대자에게 알리고, 늦게 연 사람은 수락할 수 없다', async () => {
    const a = makeUser('Alice');
    const b = makeUser('Bob');
    await a.controller.createInvite();
    b.controller.handleDeepLink(a.stores.invite.hosted!.deepLink);
    await until(() => b.stores.invite.incoming?.status === 'ready', 'peek');

    clock.t += DEFAULT_SERVER_CONFIG.inviteTtlMs;
    server.sweep();
    await until(() => a.stores.session.notice?.kind === 'invite-expired', 'A expired notice');
    expect(a.stores.invite.hosted).toBeNull();

    await b.controller.acceptInvite();
    expect(b.stores.invite.incoming).toMatchObject({ status: 'invalid' });
    expect(allPCs).toHaveLength(0);
  });

  it('SignalingClient: 연결 실패/종료 시 보류 중 요청이 SignalingError 로 reject 된다', async () => {
    const dead = new SignalingClient('ws://127.0.0.1:1', { connectTimeoutMs: 500 });
    await expect(dead.connect()).rejects.toBeInstanceOf(SignalingError);

    const live = new SignalingClient(`ws://127.0.0.1:${port}`, { requestTimeoutMs: 1000 });
    clients.push(live);
    await live.connect();
    const pending = live.peekInvite('A'.repeat(22));
    const rejected = expect(pending).rejects.toBeInstanceOf(SignalingError);
    await server.close();
    await rejected;
    expect(live.state).toBe('closed');
    expect(() => live.send({ t: 'ping' })).toThrow(SignalingError);
    server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port: 0 }, { autoSweep: false });
    port = await server.listen();
  });

  it('SignalingClient: 슬립 방지용 ping 을 주기적으로 보내고, 연결이 닫히면 타이머를 멈춘다', async () => {
    const live = new SignalingClient(`ws://127.0.0.1:${port}`, { requestTimeoutMs: 1000, keepAliveMs: 30 });
    clients.push(live);
    const wire: string[] = [];
    const orig = live.send.bind(live);
    live.send = (m) => (wire.push(JSON.stringify(m)), orig(m));
    await live.connect();
    await until(() => wire.filter((f) => f.includes('"ping"')).length >= 1, 'keepalive ping');
    live.close();
    const count = wire.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(wire.length).toBe(count); // close 후에는 ping 이 더 나가지 않는다
  });

  it('백그라운드 후 유예 내 복귀: WebSocket 이 끊겨도 resumeKey 로 재결합해 대화가 유지된다', async () => {
    const { a, b } = await pair();
    a.controller.sendMessage('유지');
    await until(() => b.stores.chat.messages.length === 1, 'recv');

    // B 가 백그라운드로 가고 OS 가 소켓을 끊음
    b.controller.suspendTransport();
    b.signaling.close();
    await until(() => !b.stores.session.peerOnline || a.stores.session.peerOnline === false, 'A sees B offline');
    expect(a.stores.session.peerOnline).toBe(false);
    await until(() => a.stores.session.peerAway, 'A sees away presence');

    // 유예 안에서 복귀 → resume
    expect(await b.controller.resumeTransport()).toBe(true);
    await until(() => a.stores.session.peerOnline && !a.stores.session.peerAway, 'A sees B back');
    expect(b.stores.chat.messages.map((m) => m.text)).toEqual(['유지']);
    a.controller.sendMessage('복귀 후');
    await until(() => b.stores.chat.messages.length === 2, 'post-resume message');
  });

  it('서버 유예(sessionGrace) 초과로 세션이 폐기되면 남은 쪽도 파기된다', async () => {
    const { a, b } = await pair();
    a.controller.sendMessage('곧 사라짐');
    await until(() => b.stores.chat.messages.length === 1, 'recv');
    b.signaling.close(); // B 앱이 죽은 상황(복귀 없음)
    await until(() => a.stores.session.peerOnline === false, 'A sees offline');
    clock.t += DEFAULT_SERVER_CONFIG.sessionGraceMs;
    server.sweep();
    await until(() => a.stores.session.phase === 'idle', 'A purged');
    expect(a.stores.chat.messages).toEqual([]);
    expect(a.stores.session.notice?.kind).toBe('peer-left');
  });

  it('서버가 재시작(Render 슬립·재배포)해 세션 메모리가 사라져도 양쪽이 돌아오면 대화가 유지되고 다시 이어진다', async () => {
    const { a, b } = await pair();
    a.controller.sendMessage('재시작을 견딜 메시지');
    await until(() => b.stores.chat.messages.length === 1, 'recv');

    // 양쪽 다 백그라운드 + OS 가 소켓을 끊고, 그 사이 서버가 재시작되어 메모리의 세션이 사라짐
    a.controller.suspendTransport();
    b.controller.suspendTransport();
    a.signaling.close();
    b.signaling.close();
    await server.close();
    server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port }, { now: () => clock.t, autoSweep: false });
    await server.listen();

    // 먼저 돌아온 쪽: 대화를 파기하지 않고 상대를 기다린다
    expect(await a.controller.resumeTransport()).toBe(true);
    expect(a.stores.chat.messages.map((m) => m.text)).toEqual(['재시작을 견딜 메시지']);
    expect(a.stores.session.phase).not.toBe('idle');
    expect(a.stores.session.peerOnline).toBe(false);

    // 다른 쪽이 돌아오면 세션이 복원되고 P2P 가 다시 이어진다
    expect(await b.controller.resumeTransport()).toBe(true);
    await until(() => a.stores.session.peerOnline && a.stores.session.phase === 'connected', 'A reconnected');
    await until(() => b.stores.session.phase === 'connected', 'B connected');
    expect(b.stores.chat.messages.map((m) => m.text)).toEqual(['재시작을 견딜 메시지']);
    a.controller.sendMessage('재시작 후 메시지');
    await until(() => b.stores.chat.messages.length === 2, 'post-restart message');
    expect(b.stores.chat.messages.map((m) => m.text)).toEqual(['재시작을 견딜 메시지', '재시작 후 메시지']);
  });
});
