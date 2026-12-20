import { describe, expect, it } from 'vitest';
import { TOKEN_PATTERN } from '../../shared/protocol';
import { MAX_INVITE_TTL_MS, MIN_INVITE_TTL_MS, DEFAULT_SERVER_CONFIG, DEFAULT_SESSION_GRACE_MS, assertValidConfig, loadConfig } from '../src/config';
import { CooldownRegistry } from '../src/cooldown';
import { InviteStore } from '../src/inviteStore';

const TTL = 10 * 60_000;

describe('InviteStore', () => {
  it('128-bit URL-safe 토큰을 발급하고 서로 다르다', () => {
    const s = new InviteStore(TTL, () => 0);
    const a = s.create('A', null).token;
    const b = s.create('A', null).token;
    expect(a).toMatch(TOKEN_PATTERN);
    expect(a).not.toBe(b);
  });

  it('peek 는 비소비, consume 은 정확히 한 번만 성공', () => {
    const s = new InviteStore(TTL, () => 0);
    const { token } = s.create('A', 'alice');
    expect(s.peek(token).ok).toBe(true);
    expect(s.peek(token).ok).toBe(true); // 미리보기 크롤러가 여러 번 열어도 그대로
    expect(s.consume(token).ok).toBe(true);
    expect(s.consume(token)).toEqual({ ok: false, reason: 'not_found' });
    expect(s.peek(token).ok).toBe(false);
  });

  it('TTL 경계에서 만료되고 sweep 이 삭제·반환한다', () => {
    let t = 1_000;
    const s = new InviteStore(TTL, () => t);
    const { token } = s.create('A', null);
    t += TTL - 1;
    expect(s.peek(token).ok).toBe(true);
    t += 1;
    expect(s.peek(token)).toEqual({ ok: false, reason: 'expired' });
    expect(s.consume(token)).toEqual({ ok: false, reason: 'expired' });
    expect(s.sweepExpired().map((r) => r.token)).toEqual([token]);
    expect(s.peek(token)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('discard 는 즉시 폐기하며 초대자 소유 검증을 지원한다', () => {
    const s = new InviteStore(TTL, () => 0);
    const { token } = s.create('A', null);
    expect(s.discard(token, 'EVIL')).toBeNull();
    expect(s.discard(token, 'A')).not.toBeNull();
    expect(s.peek(token).ok).toBe(false);
  });

  it('형식이 틀린 토큰은 not_found', () => {
    const s = new InviteStore(TTL, () => 0);
    expect(s.peek('short')).toEqual({ ok: false, reason: 'not_found' });
    expect(s.peek('../../etc/passwd')).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('CooldownRegistry', () => {
  it('초대자 쿨다운과 쌍 차단이 시간에 따라 풀린다', () => {
    let t = 0;
    const c = new CooldownRegistry(() => t);
    c.startInviterCooldown('A', 30_000);
    c.block('B', 'A', 60_000);
    expect(c.inviterRemaining('A')).toBe(30_000);
    expect(c.blockRemaining('B', 'A')).toBe(60_000);
    expect(c.blockRemaining('C', 'A')).toBe(0); // 다른 사람에게는 영향 없음
    t = 30_000;
    expect(c.inviterRemaining('A')).toBe(0);
    expect(c.blockRemaining('B', 'A')).toBe(30_000);
    t = 60_000;
    c.sweep();
    expect(c.blockRemaining('B', 'A')).toBe(0);
  });
});

describe('server config', () => {
  it('토큰 TTL 은 10~15분만 허용', () => {
    expect(() => assertValidConfig({ ...DEFAULT_SERVER_CONFIG, inviteTtlMs: MIN_INVITE_TTL_MS - 1 })).toThrow();
    expect(() => assertValidConfig({ ...DEFAULT_SERVER_CONFIG, inviteTtlMs: MAX_INVITE_TTL_MS + 1 })).toThrow();
    expect(() => assertValidConfig({ ...DEFAULT_SERVER_CONFIG, inviteTtlMs: MAX_INVITE_TTL_MS })).not.toThrow();
    expect(() => loadConfig({ INVITE_TTL_MS: '60000' } as NodeJS.ProcessEnv)).toThrow();
  });

  it('세션 유예 기본값은 24시간 — 환경변수 없이도 긴 유예가 적용된다', () => {
    expect(DEFAULT_SESSION_GRACE_MS).toBe(24 * 60 * 60_000);
    expect(DEFAULT_SERVER_CONFIG.sessionGraceMs).toBe(DEFAULT_SESSION_GRACE_MS);
    const cfg = loadConfig({} as NodeJS.ProcessEnv);
    expect(cfg.sessionGraceMs).toBe(DEFAULT_SESSION_GRACE_MS);
    expect(cfg.resumeSecret.length).toBeGreaterThanOrEqual(16);
    expect(loadConfig({ SESSION_SECRET: 'a-different-secret-for-tests' } as NodeJS.ProcessEnv).resumeSecret).toBe('a-different-secret-for-tests');
    expect(loadConfig({ SESSION_GRACE_MS: '60000' } as NodeJS.ProcessEnv).sessionGraceMs).toBe(60_000);
  });
});
