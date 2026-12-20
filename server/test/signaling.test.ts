import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SERVER_CONFIG } from '../src/config';
import { createSignalingServer, type SignalingServer } from '../src/server';
import { TestClient, settle } from './helpers';

const TTL = DEFAULT_SERVER_CONFIG.inviteTtlMs;
const OFFER = { kind: 'offer', epoch: 1, sdp: 'v=0\r\n...' } as const;

let clock: { t: number };
let server: SignalingServer;
let port: number;
let open: TestClient[] = [];

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(port);
  open.push(c);
  return c;
}

/** A(초대자) 가 토큰 발급 */
async function invite(a: TestClient): Promise<string> {
  const r = await a.request({ t: 'invite.create', alias: 'Alice' });
  if (r.t !== 'invite.created') throw new Error('create failed: ' + JSON.stringify(r));
  return r.token;
}

beforeEach(async () => {
  clock = { t: 1_700_000_000_000 };
  server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port: 0 }, { now: () => clock.t, autoSweep: false });
  port = await server.listen();
});

afterEach(async () => {
  await Promise.all(open.map((c) => c.close().catch(() => {})));
  open = [];
  await server.close();
});

describe('초대 토큰 수명주기', () => {
  it('peek 는 토큰을 소비하지 않고, accept 에서만 소비된다 (두 번째 수락은 실패)', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    const token = await invite(a);

    for (let i = 0; i < 3; i++) {
      const p = await b.request({ t: 'invite.peek', token });
      expect(p).toMatchObject({ t: 'invite.peeked', inviterAlias: 'Alice' });
    }
    expect(server.stats().pendingInvites).toBe(1);

    const accepted = await b.request({ t: 'invite.accept', token, alias: 'Bob' });
    expect(accepted).toMatchObject({ t: 'invite.accepted', role: 'callee', peerAlias: 'Alice' });
    const aAccepted = await a.next('invite.accepted');
    expect(aAccepted).toMatchObject({ role: 'caller', peerAlias: 'Bob' });
    expect(aAccepted.sessionId).toBe((accepted as { sessionId: string }).sessionId);
    expect(server.stats().pendingInvites).toBe(0);

    expect(await c.request({ t: 'invite.accept', token })).toMatchObject({ t: 'invite.invalid', reason: 'not_found' });
    expect(await c.request({ t: 'invite.peek', token })).toMatchObject({ t: 'invite.invalid', reason: 'not_found' });
  });

  it('링크 미리보기 크롤러의 GET/HEAD 는 토큰을 소비하지 않는다', async () => {
    const [a, b] = [await client(), await client()];
    const token = await invite(a);

    for (const method of ['GET', 'HEAD', 'GET']) {
      const res = await fetch(`http://127.0.0.1:${port}/i/${token}`, { method });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-robots-tag')).toContain('noindex');
      if (method === 'GET') {
        const html = await res.text();
        expect(html).toContain(`myapp://invite?token=${token}`);
        expect(html).toContain('수락되지 않습니다');
      }
    }
    expect((await fetch(`http://127.0.0.1:${port}/i/not-a-token`)).status).toBe(404);

    expect(server.stats().pendingInvites).toBe(1);
    expect(await b.request({ t: 'invite.accept', token })).toMatchObject({ t: 'invite.accepted' });
  });

  it('TTL(10분) 경과 시 수락 불가, sweep 이 초대자에게 만료를 알린다', async () => {
    const [a, b] = [await client(), await client()];
    const token = await invite(a);

    clock.t += TTL - 1;
    expect(await b.request({ t: 'invite.peek', token })).toMatchObject({ t: 'invite.peeked' });

    clock.t += 1;
    expect(await b.request({ t: 'invite.accept', token })).toMatchObject({ t: 'invite.invalid', reason: 'expired' });
    expect(server.stats().sessions).toBe(0);

    server.sweep();
    expect(await a.next('invite.expired')).toEqual({ t: 'invite.expired', token });
    expect(server.stats().pendingInvites).toBe(0);
  });

  it('동시에 두 명이 수락해도 정확히 한 명만 성공한다', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    const token = await invite(a);
    const [rb, rc] = await Promise.all([b.request({ t: 'invite.accept', token }), c.request({ t: 'invite.accept', token })]);
    const results = [rb.t, rc.t].sort();
    expect(results).toEqual(['invite.accepted', 'invite.invalid']);
    expect(server.stats().sessions).toBe(1);
  });

  it('초대자가 연결을 끊으면 대기 중 토큰이 즉시 폐기된다', async () => {
    const [a, b] = [await client(), await client()];
    const token = await invite(a);
    await a.close();
    await settle();
    expect(server.stats().pendingInvites).toBe(0);
    expect(await b.request({ t: 'invite.peek', token })).toMatchObject({ t: 'invite.invalid', reason: 'not_found' });
  });

  it('자기 자신의 초대는 수락할 수 없다', async () => {
    const a = await client();
    const token = await invite(a);
    expect(await a.request({ t: 'invite.accept', token })).toMatchObject({ t: 'invite.invalid', reason: 'self_invite' });
  });

  it('무효 토큰을 반복 시도하면 rate_limited', async () => {
    const b = await client();
    const bogus = 'A'.repeat(22);
    for (let i = 0; i < DEFAULT_SERVER_CONFIG.maxFailuresPerWindow; i++) {
      expect(await b.request({ t: 'invite.peek', token: bogus })).toMatchObject({ reason: 'not_found' });
    }
    expect(await b.request({ t: 'invite.peek', token: bogus })).toMatchObject({ t: 'invite.invalid', reason: 'rate_limited' });
    clock.t += DEFAULT_SERVER_CONFIG.failureWindowMs;
    expect(await b.request({ t: 'invite.peek', token: bogus })).toMatchObject({ reason: 'not_found' });
  });
});

describe('거절·차단·쿨다운', () => {
  it('거절 → 토큰 즉시 폐기 + 초대자 쿨다운, 시간이 지나면 해제', async () => {
    const [a, b] = [await client(), await client()];
    const token = await invite(a);

    expect(await b.request({ t: 'invite.decline', token })).toMatchObject({ t: 'invite.ok' });
    expect(await a.next('invite.declined')).toEqual({ t: 'invite.declined', token, cooldownMs: DEFAULT_SERVER_CONFIG.declineCooldownMs });
    expect(await b.request({ t: 'invite.accept', token })).toMatchObject({ t: 'invite.invalid', reason: 'not_found' });
    expect(server.stats().pendingInvites).toBe(0);

    const blocked = await a.request({ t: 'invite.create' });
    expect(blocked).toMatchObject({ t: 'error', code: 'cooldown', retryAfterMs: DEFAULT_SERVER_CONFIG.declineCooldownMs });

    clock.t += DEFAULT_SERVER_CONFIG.declineCooldownMs;
    expect(await a.request({ t: 'invite.create' })).toMatchObject({ t: 'invite.created' });
  });

  it('차단 → 같은 초대자의 새 초대는 차단한 사람에게만 막히고, 초대자는 차단 사실을 알 수 없다', async () => {
    const [a, b, c] = [await client(), await client(), await client()];
    const t1 = await invite(a);
    await b.request({ t: 'invite.decline', token: t1, block: true });
    expect(await a.next('invite.declined')).toEqual({ t: 'invite.declined', token: t1, cooldownMs: DEFAULT_SERVER_CONFIG.declineCooldownMs });

    clock.t += DEFAULT_SERVER_CONFIG.declineCooldownMs; // 초대자 쿨다운 경과
    const t2 = await invite(a);
    expect(await b.request({ t: 'invite.peek', token: t2 })).toMatchObject({ t: 'invite.invalid', reason: 'blocked' });
    expect(await b.request({ t: 'invite.accept', token: t2 })).toMatchObject({ t: 'invite.invalid', reason: 'blocked' });
    expect(await c.request({ t: 'invite.peek', token: t2 })).toMatchObject({ t: 'invite.peeked' }); // 다른 사람은 정상

    // blockMs 경과 후에는 차단이 풀려 새 초대를 다시 열 수 있다
    clock.t += DEFAULT_SERVER_CONFIG.blockMs;
    server.sweep();
    const t3 = await invite(a);
    expect(await b.request({ t: 'invite.peek', token: t3 })).toMatchObject({ t: 'invite.peeked' });
  });

  it('동시 대기 초대 수 제한', async () => {
    const a = await client();
    for (let i = 0; i < DEFAULT_SERVER_CONFIG.maxPendingInvitesPerClient; i++) await invite(a);
    expect(await a.request({ t: 'invite.create' })).toMatchObject({ t: 'error', code: 'too_many_invites' });
  });

  it('초대자가 revoke 하면 즉시 폐기, 남의 토큰은 revoke 불가', async () => {
    const [a, b] = [await client(), await client()];
    const token = await invite(a);
    await b.request({ t: 'invite.revoke', token });
    expect(server.stats().pendingInvites).toBe(1);
    await a.request({ t: 'invite.revoke', token });
    expect(server.stats().pendingInvites).toBe(0);
  });
});

describe('세션: SDP/ICE 중계와 재결합', () => {
  async function paired() {
    const [a, b] = [await client(), await client()];
    const token = await invite(a);
    const bAcc = (await b.request({ t: 'invite.accept', token })) as Extract<import('../../shared/protocol').S2C, { t: 'invite.accepted' }>;
    const aAcc = await a.next('invite.accepted');
    return { a, b, sessionId: aAcc.sessionId, aKey: aAcc.resumeKey, bKey: bAcc.resumeKey };
  }

  it('참가자 사이에서만 신호를 중계하고, 제3자는 거부된다', async () => {
    const { a, b, sessionId } = await paired();
    const eve = await client();

    a.send({ t: 'signal', sessionId, data: OFFER });
    expect(await b.next('signal')).toEqual({ t: 'signal', sessionId, data: OFFER });

    b.send({ t: 'signal', sessionId, data: { kind: 'ice', epoch: 1, candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host' } } });
    expect((await a.next('signal')).data).toMatchObject({ kind: 'ice' });

    eve.send({ t: 'signal', sessionId, data: OFFER });
    expect(await eve.next('error')).toMatchObject({ code: 'unknown_session' });
    await b.expectNone('signal');
  });

  it('SDP/ICE 외의 페이로드(채팅·파일 본문 등)는 중계하지 않는다', async () => {
    const { a, b, sessionId } = await paired();
    a.send({ t: 'signal', sessionId, data: { kind: 'chat', epoch: 1, text: 'hello' } });
    expect(await a.next('error')).toMatchObject({ code: 'bad_request' });
    a.send({ t: 'chat', sessionId, text: 'hello' });
    expect(await a.next('error')).toMatchObject({ code: 'bad_request' });
    a.send({ t: 'signal', sessionId, data: { kind: 'offer', epoch: 1, sdp: 'x'.repeat(30_000) } });
    expect(await a.next('error')).toMatchObject({ code: 'bad_request' });
    await b.expectNone('signal');
  });

  it('바이너리 프레임은 거부(연결 종료)되고, 과대 프레임은 서버가 끊는다', async () => {
    const x = await client();
    const closed = new Promise<number>((res) => x.ws.once('close', (code) => res(code)));
    x.sendRaw(Buffer.from([1, 2, 3]), true);
    expect(await closed).toBe(1003);

    const y = await client();
    const closedY = new Promise<number>((res) => y.ws.once('close', (code) => res(code)));
    y.sendRaw('{"t":"ping","pad":"' + 'x'.repeat(DEFAULT_SERVER_CONFIG.maxPayloadBytes) + '"}');
    expect(await closedY).toBe(1009);
  });

  it('유예 내 resumeKey 재결합 성공, 유예 초과 시 세션 폐기', async () => {
    const { a, b, sessionId, bKey } = await paired();

    await b.close();
    expect(await a.next('session.peer')).toEqual({ t: 'session.peer', sessionId, state: 'offline' });
    a.send({ t: 'signal', sessionId, data: OFFER });
    expect(await a.next('error')).toMatchObject({ code: 'peer_offline' });

    // 틀린 키로는 재결합 불가
    const evil = await client();
    expect(await evil.request({ t: 'session.resume', sessionId, resumeKey: 'x'.repeat(22) })).toMatchObject({ t: 'error', code: 'unknown_session' });

    const b2 = await client();
    expect(await b2.request({ t: 'session.resume', sessionId, resumeKey: bKey })).toMatchObject({ t: 'session.resumed', role: 'callee', peerOnline: true });
    expect(await a.next('session.peer')).toEqual({ t: 'session.peer', sessionId, state: 'online' });
    a.send({ t: 'signal', sessionId, data: OFFER });
    expect((await b2.next('signal')).data.kind).toBe('offer');

    // 다시 끊고 유예 초과
    await b2.close();
    await a.next('session.peer');
    clock.t += DEFAULT_SERVER_CONFIG.sessionGraceMs - 1;
    server.sweep();
    expect(server.stats().sessions).toBe(1);
    clock.t += 1;
    server.sweep();
    expect(server.stats().sessions).toBe(0);
    expect(await a.next('session.closed')).toMatchObject({ reason: 'peer_gone' });

    const b3 = await client();
    expect(await b3.request({ t: 'session.resume', sessionId, resumeKey: bKey })).toMatchObject({ code: 'unknown_session' });
  });

  it('session.close 는 상대에게 알리고 세션을 폐기한다', async () => {
    const { a, b, sessionId, bKey } = await paired();
    a.send({ t: 'session.close', sessionId });
    expect(await b.next('session.closed')).toEqual({ t: 'session.closed', sessionId, reason: 'peer_closed' });
    expect(server.stats().sessions).toBe(0);
    // 명시적으로 종료된 세션은 서버가 살아있는 동안 되살아나지 않는다
    const b2 = await client();
    expect(await b2.request({ t: 'session.resume', sessionId, resumeKey: bKey })).toMatchObject({ t: 'error', code: 'unknown_session' });
  });

  it('서버가 재시작해 메모리 세션이 사라져도, 양쪽의 서명된 resumeKey 로 같은 세션을 복원한다', async () => {
    const { a, b, sessionId, aKey, bKey } = await paired();
    await a.close();
    await b.close();

    // 서버 재시작 (같은 주소·같은 서명 비밀값, 메모리는 비어 있음)
    await server.close();
    server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port }, { now: () => clock.t, autoSweep: false });
    await server.listen();

    const a2 = await client();
    const b2 = await client();

    // 먼저 온 쪽: 세션이 복원될 자리를 잡고 상대를 기다린다
    expect(await a2.request({ t: 'session.resume', sessionId, resumeKey: aKey })).toMatchObject({ t: 'session.resumed', role: 'caller', peerOnline: false });
    // 다른 쪽이 돌아오면 세션이 복원되고 서로 온라인으로 연결된다
    expect(await b2.request({ t: 'session.resume', sessionId, resumeKey: bKey })).toMatchObject({ t: 'session.resumed', role: 'callee', peerOnline: true });
    expect(await a2.next('session.peer')).toEqual({ t: 'session.peer', sessionId, state: 'online' });
    expect(server.stats().sessions).toBe(1);

    a2.send({ t: 'signal', sessionId, data: OFFER });
    expect(await b2.next('signal')).toEqual({ t: 'signal', sessionId, data: OFFER });
  });

  it('재시작 후 기다리던 쪽이 끊기면 예약이 정리되고, 다시 돌아온 연결과 짝지어진다', async () => {
    const { a, b, sessionId, aKey, bKey } = await paired();
    await a.close();
    await b.close();
    await server.close();
    server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port }, { now: () => clock.t, autoSweep: false });
    await server.listen();

    const a2 = await client();
    expect(await a2.request({ t: 'session.resume', sessionId, resumeKey: aKey })).toMatchObject({ t: 'session.resumed', peerOnline: false });
    await a2.close();
    await settle(); // 서버가 연결 종료를 처리해 예약을 비운다

    const b2 = await client();
    expect(await b2.request({ t: 'session.resume', sessionId, resumeKey: bKey })).toMatchObject({ t: 'session.resumed', role: 'callee', peerOnline: false });

    const a3 = await client();
    expect(await a3.request({ t: 'session.resume', sessionId, resumeKey: aKey })).toMatchObject({ t: 'session.resumed', role: 'caller', peerOnline: true });
    expect(await b2.next('session.peer')).toEqual({ t: 'session.peer', sessionId, state: 'online' });
    expect(server.stats().sessions).toBe(1);
  });
});
