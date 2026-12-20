import type { SupabaseClient } from '@supabase/supabase-js';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TOKEN_PATTERN, type S2C } from '@shared/protocol';
import { createConfig } from '@/config/appConfig';
import { ChatController, InviteCooldownError } from '@/modules/chat/chatController';
import { ClipboardGuard } from '@/modules/ephemeralLifecycle/clipboardGuard';
import { MemoryTempCache } from '@/modules/fileTransfer/tempCache';
import { useTransferStore } from '@/modules/fileTransfer/transferStore';
import { useInviteStore } from '@/modules/invite/inviteStore';
import { SignalingError } from '@/modules/signaling/signalingClient';
import { SupabaseSignalingClient, type SupabaseSignalingOptions } from '@/modules/signaling/supabaseSignalingClient';
import {
  parseGuestPayload,
  parseHostReply,
  parsePresenceMeta,
  parseSignalBroadcast,
  parseSignalPayload,
  sanitizeAlias,
} from '@/modules/signaling/wire';
import { PeerSession } from '@/modules/webrtc/peerSession';
import { useChatStore } from '@/stores/chat';
import { useSessionStore } from '@/stores/session';
import { FakeSupabaseHub } from './helpers/fakeSupabase';
import { all as allPCs, linkedFactory, resetLinked } from './helpers/linkedRtc';

const FAST: SupabaseSignalingOptions = {
  requestTimeoutMs: 600,
  connectTimeoutMs: 600,
  presenceTimeoutMs: 250,
  inviteTtlMs: 2_000,
  sessionGraceMs: 400,
  declineCooldownMs: 250,
  tombstoneMs: 120,
};

let hub: FakeSupabaseHub;
const clients: SupabaseSignalingClient[] = [];

async function until(cond: () => boolean, label: string, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeUser(name: string, opts: SupabaseSignalingOptions = {}) {
  setActivePinia(createPinia());
  const signaling = new SupabaseSignalingClient('https://proj.supabase.co', 'anon-public-key', {
    ...FAST,
    ...opts,
    createClient: () => hub.client() as unknown as SupabaseClient,
  });
  clients.push(signaling);
  const stores = { session: useSessionStore(), invite: useInviteStore(), chat: useChatStore(), transfer: useTransferStore() };
  const cache = new MemoryTempCache();
  const exported: string[] = [];
  const factory = linkedFactory();
  const controller = new ChatController({
    config: createConfig({ landingBaseUrl: 'https://l.test', exportCleanupDelayMs: 30, connectTimeoutMs: 5000, renegotiateTimeoutMs: 200 }),
    signaling,
    stores,
    cache,
    exporter: { exportFile: async (k, n) => void exported.push(`${k}:${n}`) },
    clipboard: new ClipboardGuard(undefined),
    resolveIceServers: async () => [],
    createPeer: (o) => new PeerSession({ ...o, createPeerConnection: factory, probeTimeoutMs: 40 }),
    alias: () => name,
    setMasked: () => {},
  });
  return { name, controller, signaling, stores, cache, exported, factory };
}
type User = ReturnType<typeof makeUser>;

async function pair(opts: SupabaseSignalingOptions = {}): Promise<{ a: User; b: User }> {
  const a = makeUser('Alice', opts);
  const b = makeUser('Bob', opts);
  await a.controller.createInvite();
  const h = a.stores.invite.hosted!;
  b.controller.handleDeepLink(h.webLink ?? h.deepLink);
  await until(() => b.stores.invite.incoming?.status === 'ready', 'B peek');
  await b.controller.acceptInvite();
  await until(() => a.stores.session.phase === 'connected' && b.stores.session.phase === 'connected', 'both connected');
  return { a, b };
}

const sessionTopic = () => new Set(hub.topicsCreated.filter((t) => t.startsWith('session:'))).values().next().value!;
const sessionId = () => sessionTopic().slice('session:'.length);
const sessionTopicCount = () => new Set(hub.topicsCreated.filter((t) => t.startsWith('session:'))).size;

beforeEach(() => {
  resetLinked();
  hub = new FakeSupabaseHub();
});
afterEach(() => {
  clients.forEach((c) => c.close());
  clients.length = 0;
});

describe('SupabaseSignalingClient E2E: 서버 없이 Broadcast + Presence 만으로', () => {
  it('초대 생성 → peek → 수락(1회 소비) → P2P 연결 → 양방향 채팅 → 종료 시 양쪽 휘발', async () => {
    const a = makeUser('Alice');
    const b = makeUser('Bob');

    await a.controller.createInvite();
    const h = a.stores.invite.hosted!;
    expect(TOKEN_PATTERN.test(h.token)).toBe(true);
    expect(h.expiresAt).toBeGreaterThan(Date.now());
    expect(h.webLink).toBe(`https://l.test/i/${h.token}`);
    expect(hub.topicsCreated).toContain(`invite:${h.token}`);
    expect(hub.topicsCreated.some((t) => t.startsWith('client:'))).toBe(true);

    // 게스트 peek: 호스트가 초대 채널에 있으므로 별칭·만료시각을 받지만 소비되지 않는다
    b.controller.handleDeepLink(h.webLink!);
    await until(() => b.stores.invite.incoming?.status === 'ready', 'B peek');
    expect(b.stores.invite.incoming!.inviterAlias).toBe('Alice');
    expect(b.stores.invite.incoming!.expiresAt).toBe(h.expiresAt);
    expect(a.stores.session.phase).toBe('hosting');
    expect(allPCs).toHaveLength(0); // 수락 전에는 PeerConnection 없음
    expect(a.factory).not.toHaveBeenCalled();

    await b.controller.acceptInvite();
    await until(() => a.stores.session.phase === 'connected' && b.stores.session.phase === 'connected', 'both connected');
    expect(sessionTopicCount()).toBe(1);
    expect(a.stores.session.peerAlias).toBe('Bob');
    expect(b.stores.session.peerAlias).toBe('Alice');
    expect(allPCs).toHaveLength(2);

    // 채팅 양방향 (DataChannel 전용)
    a.controller.sendMessage('안녕하세요 비밀번호는 hunter2');
    await until(() => b.stores.chat.messages.length === 1, 'B receives');
    b.controller.sendMessage('네, 받았어요');
    await until(() => a.stores.chat.messages.length === 2, 'A receives');
    expect(b.stores.chat.messages[0]).toMatchObject({ from: 'peer', text: '안녕하세요 비밀번호는 hunter2' });

    // Broadcast 로 나간 어떤 페이로드에도 대화·파일 내용이 없다
    for (const frame of hub.sent) {
      expect(frame).not.toMatch(/hunter2|안녕|받았어요|secret-plan|\.pdf/);
    }

    // 한쪽이 나가면 양쪽 즉시 휘발
    await b.controller.leave();
    await until(() => a.stores.session.phase === 'idle', 'A purged by bye');
    for (const u of [a, b]) {
      expect(u.stores.chat.messages).toEqual([]);
      expect(u.stores.transfer.items).toEqual([]);
      expect(u.cache.keys).toEqual([]);
    }
    expect(a.stores.session.notice?.kind).toBe('peer-left');
    expect(b.stores.session.notice).toBeNull();
    expect(allPCs.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });

  it('거절+차단: 토큰 즉시 폐기·초대자 쿨다운·늦게 온 사람은 not_found·차단된 사람은 blocked', async () => {
    const a = makeUser('Alice');
    const b = makeUser('Bob');
    await a.controller.createInvite();
    const token = a.stores.invite.hosted!.token;
    b.controller.handleDeepLink(a.stores.invite.hosted!.deepLink);
    await until(() => b.stores.invite.incoming?.status === 'ready', 'peek');

    await b.controller.declineInvite(true);
    await until(() => a.stores.session.notice?.kind === 'declined', 'A notified');
    expect(a.stores.invite.hosted).toBeNull();
    expect(allPCs).toHaveLength(0);

    // 초대자 쿨다운
    await expect(a.controller.createInvite()).rejects.toBeInstanceOf(InviteCooldownError);

    // 호스트가 채널을 내렸으므로 폐기된 토큰은 호스트 없음 → not_found
    const c = makeUser('Carol');
    c.controller.handleDeepLink(`myapp://invite?token=${token}`);
    await until(() => c.stores.invite.incoming?.status === 'invalid', 'C invalid');
    expect(c.stores.invite.incoming!.invalidReason).toBe('not_found');

    // 쿨다운 후 새 초대: 차단한 Bob 에게는 blocked 가 보인다
    await new Promise((r) => setTimeout(r, FAST.declineCooldownMs! + 30));
    await a.controller.createInvite();
    const h2 = a.stores.invite.hosted!;
    expect(h2.token).not.toBe(token);
    b.controller.handleDeepLink(h2.deepLink);
    await until(() => b.stores.invite.incoming?.status === 'invalid', 'B blocked');
    expect(b.stores.invite.incoming!.invalidReason).toBe('blocked');
    expect(b.stores.invite.incoming!.retryAfterMs).toBeGreaterThan(0);
  });

  it('토큰 1회 소비: 두 게스트가 동시에 수락하면 한 명만 세션을 얻는다', async () => {
    const a = makeUser('Alice');
    const b = makeUser('Bob');
    const c = makeUser('Carol');
    await a.controller.createInvite();
    const h = a.stores.invite.hosted!;
    b.controller.handleDeepLink(h.webLink!);
    c.controller.handleDeepLink(h.webLink!);
    await until(() => b.stores.invite.incoming?.status === 'ready' && c.stores.invite.incoming?.status === 'ready', 'both peek');

    await Promise.all([b.controller.acceptInvite(), c.controller.acceptInvite()]);
    await until(
      () => [b, c].some((u) => u.stores.invite.incoming?.status === 'invalid') && [b, c].some((u) => u.stores.invite.incoming === null),
      'one winner',
    );
    const loser = [b, c].find((u) => u.stores.invite.incoming?.status === 'invalid')!;
    const winner = [b, c].find((u) => u !== loser)!;
    expect(loser.stores.invite.incoming).toMatchObject({ status: 'invalid', invalidReason: 'not_found' });
    await until(() => winner.stores.session.phase === 'connected' && a.stores.session.phase === 'connected', 'winner connected');
    expect(sessionTopicCount()).toBe(1);
    expect(allPCs).toHaveLength(2);
  });

  it('토큰 만료: 대기 중 초대자에게 invite.expired, 늦게 수락하면 expired', async () => {
    const opts = { inviteTtlMs: 120 };
    const a = makeUser('Alice', opts);
    const b = makeUser('Bob', opts);
    await a.controller.createInvite();
    const h = a.stores.invite.hosted!;
    b.controller.handleDeepLink(h.webLink!);
    await until(() => b.stores.invite.incoming?.status === 'ready', 'peek');

    await until(() => a.stores.session.notice?.kind === 'invite-expired', 'A expired', 3000);
    expect(a.stores.invite.hosted).toBeNull();

    await b.controller.acceptInvite();
    expect(b.stores.invite.incoming).toMatchObject({ status: 'invalid', invalidReason: 'expired' });
    expect(allPCs).toHaveLength(0);
  });

  it('호스트가 없으면 peek 는 presence 타임아웃 후 not_found, 자기 초대는 self_invite', async () => {
    const d = makeUser('Dave');
    await d.controller.openInvite(`myapp://invite?token=${'A'.repeat(22)}`);
    expect(d.stores.invite.incoming?.status).toBe('invalid');
    expect(d.stores.invite.incoming!.invalidReason).toBe('not_found');

    const a = makeUser('Alice');
    await a.controller.createInvite();
    const token = a.stores.invite.hosted!.token;
    await expect(a.signaling.peekInvite(token)).rejects.toMatchObject({ code: 'self_invite' });
  });

  it('presence: 오프라인 → 유예 내 재결합(resumeKey) → online, 틀린 키는 unknown_session, 유예 초과 시 peer_gone', async () => {
    const { a, b } = await pair();
    const sid = sessionId();
    a.controller.sendMessage('유지');
    await until(() => b.stores.chat.messages.length === 1, 'recv');

    // B 백그라운드 + OS 가 연결을 끊음
    b.controller.suspendTransport();
    b.signaling.close();
    await until(() => a.stores.session.peerOnline === false, 'A sees B offline');
    expect(a.stores.session.peerAway).toBe(true);

    // 유예 안에서 복귀 → connect + resumeSession → presence 재등록
    expect(await b.controller.resumeTransport()).toBe(true);
    await until(() => a.stores.session.peerOnline && !a.stores.session.peerAway, 'A sees B back');
    expect(b.stores.chat.messages.map((m) => m.text)).toEqual(['유지']);

    // 잘못된 resumeKey 는 거부
    await expect(b.signaling.resumeSession(sid, 'X'.repeat(22))).rejects.toMatchObject({ code: 'unknown_session' });

    a.controller.sendMessage('복귀 후');
    await until(() => b.stores.chat.messages.length === 2, 'post-resume message');

    // 다시 끊고 유예 초과 → 남은 쪽(A)도 파기
    b.controller.suspendTransport();
    b.signaling.close();
    await until(() => a.stores.session.peerOnline === false, 'A sees B offline again');
    await until(() => a.stores.session.phase === 'idle', 'A purged after grace', 3000);
    expect(a.stores.chat.messages).toEqual([]);
    expect(a.stores.session.notice?.kind).toBe('peer-left');
  });

  it('연결 실패·닫힌 뒤 send·ping/pong', async () => {
    const bad = new FakeSupabaseHub();
    bad.failSubscribe = true;
    const dead = new SupabaseSignalingClient('https://proj.supabase.co', 'anon-public-key', {
      connectTimeoutMs: 400,
      createClient: () => bad.client() as unknown as SupabaseClient,
    });
    await expect(dead.connect()).rejects.toBeInstanceOf(SignalingError);
    await expect(dead.connect()).rejects.toMatchObject({ code: 'timeout' });
    expect(dead.state).toBe('closed');

    const live = new SupabaseSignalingClient('https://proj.supabase.co', 'anon-public-key', {
      connectTimeoutMs: 600,
      createClient: () => hub.client() as unknown as SupabaseClient,
    });
    clients.push(live);
    const cid = await live.connect();
    expect(cid).toBeTruthy();
    expect(live.clientId).toBe(cid);
    expect(await live.connect()).toBe(cid); // 멱등
    const msgs: S2C[] = [];
    live.onMessage.on((m) => msgs.push(m));
    live.send({ t: 'ping' });
    await until(() => msgs.some((m) => m.t === 'pong'), 'pong');
    live.close();
    expect(live.state).toBe('closed');
    expect(live.clientId).toBeNull();
    expect(() => live.send({ t: 'ping' })).toThrow(SignalingError);
  });

  it('대기 초대는 최대 3개, revoke 하면 다시 만들 수 있다', async () => {
    const a = makeUser('Alice');
    await a.signaling.connect();
    const tokens: string[] = [];
    for (let i = 0; i < 3; i++) tokens.push((await a.signaling.createInvite('Alice')).token);
    expect(new Set(tokens).size).toBe(3);
    expect(tokens.every((t) => TOKEN_PATTERN.test(t))).toBe(true);
    await expect(a.signaling.createInvite('Alice')).rejects.toMatchObject({ code: 'too_many_invites' });
    await a.signaling.revokeInvite(tokens[0]!);
    const next = await a.signaling.createInvite('Alice');
    expect(TOKEN_PATTERN.test(next.token)).toBe(true);
  });
});

describe('wire: 서버가 하던 검증을 클라이언트에서', () => {
  it('sanitizeAlias: 제어문자 제거·24자 제한·빈 값 null', () => {
    expect(sanitizeAlias('  홍\u0000길동  ')).toBe('홍길동');
    expect(sanitizeAlias('가'.repeat(30))).toBe('가'.repeat(24));
    expect(sanitizeAlias('   ')).toBeNull();
    expect(sanitizeAlias(123)).toBeNull();
  });

  it('parseSignalPayload: offer/answer/ice 만 허용하고 epoch·크기를 검증한다', () => {
    expect(parseSignalPayload({ kind: 'offer', epoch: 1, sdp: 'v=0' })).toEqual({ kind: 'offer', epoch: 1, sdp: 'v=0' });
    expect(parseSignalPayload({ kind: 'answer', epoch: 0, sdp: 'v=0' })).toEqual({ kind: 'answer', epoch: 0, sdp: 'v=0' });
    expect(parseSignalPayload({ kind: 'ice', epoch: 2, candidate: null })).toEqual({ kind: 'ice', epoch: 2, candidate: null });
    expect(parseSignalPayload({ kind: 'ice', epoch: 2, candidate: { candidate: 'c:1', sdpMid: '0', extra: 'x' } })).toEqual({
      kind: 'ice',
      epoch: 2,
      candidate: { candidate: 'c:1', sdpMid: '0', sdpMLineIndex: null, usernameFragment: null },
    });
    expect(parseSignalPayload({ kind: 'msg', epoch: 1, text: 'hi' })).toBeNull();
    expect(parseSignalPayload({ kind: 'offer', epoch: -1, sdp: 'v=0' })).toBeNull();
    expect(parseSignalPayload({ kind: 'offer', epoch: 1.5, sdp: 'v=0' })).toBeNull();
    expect(parseSignalPayload({ kind: 'offer', epoch: 1, sdp: 'x'.repeat(20_001) })).toBeNull();
    expect(parseSignalPayload({ kind: 'ice', epoch: 1, candidate: { candidate: 'x'.repeat(2_001) } })).toBeNull();
    expect(parseSignalPayload(null)).toBeNull();
  });

  it('parseGuestPayload/parseHostReply/parseSignalBroadcast: 알 수 없는 형태를 버린다', () => {
    expect(parseGuestPayload({ v: 1, reqId: 'r1', senderId: 'g1', op: 'peek' })).toEqual({ v: 1, reqId: 'r1', senderId: 'g1', op: 'peek' });
    expect(parseGuestPayload({ v: 1, reqId: 'r1', senderId: 'g1', op: 'accept', alias: '밥', extra: 1 })).toEqual({ v: 1, reqId: 'r1', senderId: 'g1', op: 'accept', alias: '밥' });
    expect(parseGuestPayload({ v: 2, reqId: 'r1', senderId: 'g1', op: 'peek' })).toBeNull();
    expect(parseGuestPayload({ v: 1, reqId: 'r1', senderId: 'g1', op: 'hack' })).toBeNull();
    expect(parseGuestPayload({ v: 1, reqId: '', senderId: 'g1', op: 'peek' })).toBeNull();

    expect(parseHostReply({ v: 1, to: 'g1', senderId: 'h1', reqId: 'r1', t: 'peeked', expiresAt: 123, inviterAlias: 'Alice' })).toEqual({
      v: 1,
      to: 'g1',
      senderId: 'h1',
      reqId: 'r1',
      t: 'peeked',
      expiresAt: 123,
      inviterAlias: 'Alice',
    });
    expect(parseHostReply({ v: 1, to: 'g1', senderId: 'h1', reqId: 'r1', t: 'invalid', reason: 'blocked', retryAfterMs: 500 })).toMatchObject({ t: 'invalid', reason: 'blocked', retryAfterMs: 500 });
    expect(parseHostReply({ v: 1, to: 'g1', senderId: 'h1', reqId: 'r1', t: 'invalid', reason: 'whatever' })).toBeNull();
    expect(parseHostReply({ v: 1, to: 'g1', senderId: 'h1', reqId: 'r1', t: 'accepted', sessionId: 's', resumeKey: 'k', role: 'x' })).toBeNull();
    expect(parseHostReply({ v: 1, to: 'g1', senderId: 'h1', reqId: 'r1', t: 'accepted', sessionId: 's', resumeKey: 'k', role: 'callee', peerAlias: null })).toMatchObject({ t: 'accepted', role: 'callee' });
    expect(parseHostReply({ v: 1, to: 'g1', senderId: 'h1', reqId: 'r1', t: 'ok' })).toMatchObject({ t: 'ok' });

    expect(parseSignalBroadcast({ v: 1, senderId: 'a', sessionId: 's', data: { kind: 'offer', epoch: 1, sdp: 'v=0' } })).toMatchObject({ senderId: 'a', sessionId: 's' });
    expect(parseSignalBroadcast({ v: 1, senderId: 'a', sessionId: 's', data: { kind: 'offer', epoch: 1, sdp: 'v=0', filename: 'x.pdf' } })?.data).toEqual({ kind: 'offer', epoch: 1, sdp: 'v=0' });
    expect(parseSignalBroadcast({ v: 1, senderId: 'a', sessionId: 's', data: { text: 'secret' } })).toBeNull();
  });

  it('parsePresenceMeta: 표시용 필드만 추린다', () => {
    expect(parsePresenceMeta({ clientId: 'c1', alias: 'Alice', expiresAt: 100, protocol: 1, hidden: 'x' })).toEqual({
      clientId: 'c1',
      alias: 'Alice',
      expiresAt: 100,
      protocol: 1,
    });
    expect(parsePresenceMeta({ clientId: 5, role: 'boss' })).toEqual({});
    expect(parsePresenceMeta(null)).toEqual({});
  });

  it('createConfig: Supabase 환경값 override', () => {
    const c = createConfig({ supabaseUrl: 'https://x.supabase.co', supabaseAnonKey: 'anon-key' });
    expect(c.supabaseUrl).toBe('https://x.supabase.co');
    expect(c.supabaseAnonKey).toBe('anon-key');
    expect(createConfig().supabaseUrl).toBeNull();
  });
});
