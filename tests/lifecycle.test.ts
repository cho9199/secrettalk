import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EphemeralLifecycle, type LifecycleHooks } from '@/modules/ephemeralLifecycle/lifecycle';
import { BACKGROUND_GRACE_MS } from '@/config/appConfig';

function setup(opts: { hasState?: boolean; resumeOk?: boolean } = {}) {
  let listener: ((s: { isActive: boolean }) => void) | null = null;
  const removed = vi.fn();
  const app = {
    addListener: vi.fn(async (_ev: string, cb: (s: { isActive: boolean }) => void) => {
      listener = cb;
      return { remove: async () => removed() };
    }),
  };
  const log: string[] = [];
  let masked = false;
  const hooks: LifecycleHooks = {
    hasEphemeralState: () => opts.hasState ?? true,
    suspendTransport: () => void log.push('suspend'),
    resumeTransport: async () => (log.push('resume'), opts.resumeOk ?? true),
    purgeAll: async (r) => void log.push(`purge:${r}`),
    setMasked: (m) => {
      masked = m;
      log.push(`mask:${m}`);
    },
  };
  const lc = new EphemeralLifecycle({ app: app as never, hooks, graceMs: BACKGROUND_GRACE_MS });
  return { lc, log, app, removed, isMasked: () => masked, emit: (isActive: boolean) => listener!({ isActive }) };
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
afterEach(() => vi.useRealTimers());

describe('백그라운드 휘발 정책 (기본 유예 45초)', () => {
  it('기본 유예 상수는 45초', () => expect(BACKGROUND_GRACE_MS).toBe(45_000));

  it('appStateChange 구독 → 백그라운드 진입 즉시 마스킹 + 채널 서스펜드', async () => {
    const t = setup();
    await t.lc.start();
    expect(t.app.addListener).toHaveBeenCalledWith('appStateChange', expect.any(Function));
    t.emit(false);
    expect(t.isMasked()).toBe(true);
    expect(t.log).toEqual(['mask:true', 'suspend']);
  });

  it('유예 안(44.9s)에 복귀하면 마스크를 풀고 재협상을 시도하며 파기하지 않는다', async () => {
    const t = setup();
    await t.lc.start();
    t.emit(false);
    await vi.advanceTimersByTimeAsync(44_900);
    t.emit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log).toEqual(['mask:true', 'suspend', 'mask:false', 'resume']);
    await vi.advanceTimersByTimeAsync(120_000); // 타이머가 정리되어 이후에도 파기되지 않음
    expect(t.log.some((l) => l.startsWith('purge'))).toBe(false);
  });

  it('유예 초과 시 백그라운드에 있는 동안 파기되고, 복귀해도 복구를 시도하지 않는다 (마스크는 복귀 때까지 유지)', async () => {
    const t = setup();
    await t.lc.start();
    t.emit(false);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(t.log).not.toContain('purge:grace-expired');
    await vi.advanceTimersByTimeAsync(1);
    expect(t.log).toContain('purge:grace-expired');
    expect(t.isMasked()).toBe(true);

    t.emit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.isMasked()).toBe(false);
    expect(t.log).not.toContain('resume');
    expect(t.log.filter((l) => l.startsWith('purge'))).toHaveLength(1); // 중복 파기 없음
  });

  it('OS 가 JS 타이머를 멈췄더라도 복귀 시 벽시계 경과로 파기한다', async () => {
    const t = setup();
    await t.lc.start();
    t.emit(false);
    vi.setSystemTime(Date.now() + 10 * 60_000); // 타이머는 발화하지 않은 채 시간만 경과
    t.emit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log).toContain('purge:grace-expired');
    expect(t.log).not.toContain('resume');
    expect(t.isMasked()).toBe(false);
  });

  it('유예 경계(정확히 45s)는 만료로 처리', async () => {
    const t = setup();
    await t.lc.start();
    t.emit(false);
    vi.setSystemTime(Date.now() + 45_000);
    t.emit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log).toContain('purge:grace-expired');
  });

  it('재협상 실패 시 즉시 파기', async () => {
    const t = setup({ resumeOk: false });
    await t.lc.start();
    t.emit(false);
    await vi.advanceTimersByTimeAsync(5_000);
    t.emit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log).toEqual(['mask:true', 'suspend', 'mask:false', 'resume', 'purge:resume-failed']);
  });

  it('중복 이벤트는 무시: 연속 background / 연속 foreground', async () => {
    const t = setup();
    await t.lc.start();
    t.emit(false);
    t.emit(false);
    expect(t.log.filter((l) => l === 'suspend')).toHaveLength(1);
    t.emit(true);
    t.emit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter((l) => l === 'resume')).toHaveLength(1);
  });

  it('지킬 상태가 없으면 마스킹/타이머를 만들지 않는다', async () => {
    const t = setup({ hasState: false });
    await t.lc.start();
    t.emit(false);
    await vi.advanceTimersByTimeAsync(60_000);
    t.emit(true);
    expect(t.log).toEqual([]);
  });

  it('유예는 설정 가능하다', async () => {
    const t = setup();
    const lc = new EphemeralLifecycle({ app: t.app as never, graceMs: 5_000, hooks: { hasEphemeralState: () => true, suspendTransport() {}, resumeTransport: async () => true, purgeAll: async (r) => void t.log.push(`purge:${r}`), setMasked() {} } });
    await lc.start();
    t.emit(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.log).toContain('purge:grace-expired');
  });

  it('stop() 은 리스너를 해제하고 타이머를 정리한다', async () => {
    const t = setup();
    await t.lc.start();
    t.emit(false);
    await t.lc.stop();
    expect(t.removed).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.log).not.toContain('purge:grace-expired');
  });
});
