import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AdmobService,
  isAdmobConfigured,
  isAdmobEnvReady,
  readAdmobConfig,
  type AdmobConfig,
  type AdmobModuleLike,
} from '../src/modules/ads/admobService';

const ROOT = join(__dirname, '..');

const REAL_APP_ID = 'ca-app-pub-1234567890123456~1234567890';
const REAL_BANNER_ID = 'ca-app-pub-1234567890123456/1111111111';
const REAL_INTERSTITIAL_ID = 'ca-app-pub-1234567890123456/2222222222';

const READY: AdmobConfig = {
  enabled: true,
  appId: REAL_APP_ID,
  bannerId: REAL_BANNER_ID,
  interstitialId: REAL_INTERSTITIAL_ID,
};

function makeFake(overrides: Partial<AdmobConfig> = {}) {
  const mod: AdmobModuleLike = {
    AdMob: {
      initialize: vi.fn(async () => undefined),
      showBanner: vi.fn(async () => undefined),
      hideBanner: vi.fn(async () => undefined),
      resumeBanner: vi.fn(async () => undefined),
      prepareInterstitial: vi.fn(async () => ({ adUnitId: REAL_INTERSTITIAL_ID })),
      showInterstitial: vi.fn(async () => undefined),
    },
    BannerAdSize: { ADAPTIVE_BANNER: 'ADAPTIVE_BANNER' },
    BannerAdPosition: { BOTTOM_CENTER: 'BOTTOM_CENTER' },
  };
  const loadPlugin = vi.fn(async () => mod);
  const logger = vi.fn();
  const service = new AdmobService({
    config: { ...READY, ...overrides },
    isNativePlatform: () => true,
    loadPlugin,
    logger,
  });
  return { service, mod, loadPlugin, logger };
}

describe('AdMob 안전 가드 (기본 비활성 · No-op)', () => {
  it('env 값이 비어 있으면 꺼진 상태로 읽는다', () => {
    const c = readAdmobConfig({});
    expect(c).toEqual({ enabled: false, appId: '', bannerId: '', interstitialId: '' });
    expect(isAdmobConfigured(c)).toBe(false);
    expect(isAdmobEnvReady({})).toBe(false);
  });

  it('플레이스홀더 ID(.env 기본값)는 ENABLED=true 여도 실제 ID 가 아니므로 꺼진 상태다', () => {
    const env = {
      VITE_ADMOB_ENABLED: 'true',
      VITE_ADMOB_APP_ID: 'ca-app-pub-XXXXXXXXXXXXXXXX~YYYYYYYYYY',
      VITE_ADMOB_BANNER_ID: 'ca-app-pub-XXXXXXXXXXXXXXXX/1111111111',
      VITE_ADMOB_INTERSTITIAL_ID: 'ca-app-pub-XXXXXXXXXXXXXXXX/2222222222',
    };
    expect(isAdmobEnvReady(env)).toBe(false);
    // 앱 ID 자리에 광고 단위 ID(/)를, 광고 단위 자리에 앱 ID(~)를 넣어도 거부
    expect(isAdmobEnvReady({ ...env, VITE_ADMOB_APP_ID: REAL_BANNER_ID, VITE_ADMOB_BANNER_ID: REAL_APP_ID })).toBe(false);
  });

  it('실제 형식 ID 라도 ENABLED=false 면 꺼진 상태다', () => {
    expect(isAdmobEnvReady({ VITE_ADMOB_ENABLED: 'false', VITE_ADMOB_APP_ID: REAL_APP_ID, VITE_ADMOB_BANNER_ID: REAL_BANNER_ID, VITE_ADMOB_INTERSTITIAL_ID: REAL_INTERSTITIAL_ID })).toBe(false);
  });

  it('ENABLED=true + 실제 ID 세 개면 설정은 준비 완료로 본다', () => {
    expect(isAdmobEnvReady({ VITE_ADMOB_ENABLED: 'TRUE', VITE_ADMOB_APP_ID: ` ${REAL_APP_ID} `, VITE_ADMOB_BANNER_ID: REAL_BANNER_ID, VITE_ADMOB_INTERSTITIAL_ID: REAL_INTERSTITIAL_ID })).toBe(true);
  });

  it('네이티브 앱이 아니면(웹·node 테스트) 준비된 ID 라도 플러그인을 import·초기화·노출하지 않는다', async () => {
    const loadPlugin = vi.fn(async () => {
      throw new Error('플러그인을 불러오면 안 된다');
    });
    const service = new AdmobService({ config: READY, isNativePlatform: () => false, loadPlugin, logger: vi.fn() });
    expect(service.active).toBe(false);
    expect(service.bannerActive).toBe(false);
    expect(service.interstitialActive).toBe(false);
    await expect(service.showBanner()).resolves.toBe(false);
    await expect(service.hideBanner()).resolves.toBeUndefined();
    await expect(service.prepareInterstitial()).resolves.toBe(false);
    await expect(service.showInterstitial()).resolves.toBe(false);
    expect(loadPlugin).not.toHaveBeenCalled();
  });

  it('기본 인스턴스(현재 .env: VITE_ADMOB_ENABLED=false · node 환경)는 모든 광고 호출이 no-op 이다', async () => {
    const { admob } = await import('../src/modules/ads/admobService');
    // .env 가 false 인 지금은 active=false. (12/22 이후 .env 를 true 로 바꿔도 node 에서는 isNativePlatform=false 라 동일)
    expect(admob.active).toBe(false);
    await expect(admob.showBanner()).resolves.toBe(false);
    await expect(admob.showInterstitial()).resolves.toBe(false);
    await expect(admob.hideBanner()).resolves.toBeUndefined();
  });
});

describe('AdMob 배너 (홈 화면 하단)', () => {
  it('홈 진입 시 배너를 한 번 표시하고, 다시 호출해도 중복 표시하지 않는다', async () => {
    const { service, mod } = makeFake();
    expect(service.bannerActive).toBe(true);

    await expect(service.showBanner()).resolves.toBe(true);
    expect(mod.AdMob.initialize).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.showBanner).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.showBanner).toHaveBeenCalledWith({
      adId: REAL_BANNER_ID,
      adSize: 'ADAPTIVE_BANNER',
      position: 'BOTTOM_CENTER',
    });

    await expect(service.showBanner()).resolves.toBe(true);
    expect(mod.AdMob.showBanner).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.initialize).toHaveBeenCalledTimes(1);
  });

  it('대화방 진입 시 배너를 숨기고, 돌아오면 다시 표시(resumeBanner)한다', async () => {
    const { service, mod } = makeFake();
    await service.hideBanner(); // 표시 전 숨김은 아무 것도 하지 않는다
    expect(mod.AdMob.hideBanner).not.toHaveBeenCalled();

    await service.showBanner();
    await service.hideBanner();
    expect(mod.AdMob.hideBanner).toHaveBeenCalledTimes(1);

    await service.showBanner();
    expect(mod.AdMob.resumeBanner).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.showBanner).toHaveBeenCalledTimes(1); // 새로 만들지 않고 숨긴 배너를 재사용
    expect(mod.AdMob.initialize).toHaveBeenCalledTimes(1);
  });

  it('초기화가 끝나기 전에 대화방으로 떠나면 배너를 아예 표시하지 않는다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { service, mod } = makeFake();
    vi.mocked(mod.AdMob.initialize).mockImplementation(async () => {
      await gate;
    });

    const showing = service.showBanner();
    const hiding = service.hideBanner(); // 초기화 대기 중 페이지 이탈
    release();
    await hiding;
    await expect(showing).resolves.toBe(false);
    expect(mod.AdMob.showBanner).not.toHaveBeenCalled();
    expect(mod.AdMob.hideBanner).not.toHaveBeenCalled();
  });

  it('네이티브 배너 표시가 끝나기 전에 대화방으로 떠나면 표시 직후 곧바로 숨긴다', async () => {
    let releaseShow!: () => void;
    const showGate = new Promise<void>((r) => (releaseShow = r));
    const { service, mod } = makeFake();
    vi.mocked(mod.AdMob.showBanner).mockImplementation(async () => {
      await showGate;
    });

    const showing = service.showBanner();
    while (!vi.mocked(mod.AdMob.showBanner).mock.calls.length) await Promise.resolve();
    const hiding = service.hideBanner();
    releaseShow();
    await hiding;
    await expect(showing).resolves.toBe(false);
    expect(mod.AdMob.hideBanner).toHaveBeenCalledTimes(1);

    // 다음에 홈으로 돌아오면 숨긴 배너를 재사용(resumeBanner)한다
    await expect(service.showBanner()).resolves.toBe(true);
    expect(mod.AdMob.resumeBanner).toHaveBeenCalledTimes(1);
  });

  it('SDK 초기화가 실패해도 앱 동작을 막지 않고 false 로 끝나며, 다음 호출 때 다시 시도한다', async () => {
    const { service, mod, logger } = makeFake();
    vi.mocked(mod.AdMob.initialize).mockRejectedValueOnce(new Error('no APPLICATION_ID'));
    await expect(service.showBanner()).resolves.toBe(false);
    expect(logger).toHaveBeenCalled();
    expect(mod.AdMob.showBanner).not.toHaveBeenCalled();

    await expect(service.showBanner()).resolves.toBe(true);
    expect(mod.AdMob.initialize).toHaveBeenCalledTimes(2);
  });

  it('배너 ID 가 없으면(빈 값) 전면 ID 가 있어도 배너는 no-op 이다', async () => {
    const { service, loadPlugin } = makeFake({ bannerId: '' });
    await expect(service.showBanner()).resolves.toBe(false);
    expect(loadPlugin).not.toHaveBeenCalled();
  });
});

describe('AdMob 전면 광고 (사용자가 나가기를 누른 경우)', () => {
  it('대화방 진입 시 prepareInterstitial 로 미리 로드만 하고, 나가기 직후 prepare 없이 바로 표시한다', async () => {
    const { service, mod } = makeFake();
    await expect(service.prepareInterstitial()).resolves.toBe(true);
    await expect(service.prepareInterstitial()).resolves.toBe(true);
    expect(mod.AdMob.prepareInterstitial).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.prepareInterstitial).toHaveBeenCalledWith({ adId: REAL_INTERSTITIAL_ID });
    expect(mod.AdMob.showInterstitial).not.toHaveBeenCalled(); // 준비만 하고 표시하지 않는다

    await expect(service.showInterstitial()).resolves.toBe(true);
    expect(mod.AdMob.prepareInterstitial).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.showInterstitial).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.showInterstitial).toHaveBeenCalledWith({ adId: REAL_INTERSTITIAL_ID });
  });

  it('미리 로드하지 않았으면 준비 후 표시하고, 표시가 끝나면 한 번 소비된다', async () => {
    const { service, mod } = makeFake();
    await expect(service.showInterstitial()).resolves.toBe(true);
    expect(mod.AdMob.prepareInterstitial).toHaveBeenCalledTimes(1);
    expect(mod.AdMob.showInterstitial).toHaveBeenCalledTimes(1);

    await expect(service.showInterstitial()).resolves.toBe(true);
    expect(mod.AdMob.prepareInterstitial).toHaveBeenCalledTimes(2); // 소비 후 다음 요청은 다시 준비
    expect(mod.AdMob.showInterstitial).toHaveBeenCalledTimes(2);
  });

  it('전면 광고가 비활성이면(전면 ID 없음) 플러그인을 import 하지 않는다', async () => {
    const { service, loadPlugin } = makeFake({ interstitialId: '' });
    await expect(service.prepareInterstitial()).resolves.toBe(false);
    await expect(service.showInterstitial()).resolves.toBe(false);
    expect(loadPlugin).not.toHaveBeenCalled();
  });

  it('전면 광고 로드/표시 오류는 삼키고 false 를 반환한다', async () => {
    const { service, mod, logger } = makeFake();
    vi.mocked(mod.AdMob.prepareInterstitial).mockRejectedValueOnce(new Error('no fill'));
    await expect(service.showInterstitial()).resolves.toBe(false);
    expect(logger).toHaveBeenCalled();
    expect(mod.AdMob.showInterstitial).not.toHaveBeenCalled();
  });
});

describe('AdMob 정적 가드', () => {
  function walk(dir: string, exts: string[], out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, exts, out);
      else if (exts.some((e) => p.endsWith(e))) out.push(p);
    }
    return out;
  }
  const clientFiles = walk(join(ROOT, 'src'), ['.ts', '.vue']);
  const rel = (f: string) => relative(ROOT, f).replaceAll('\\', '/');
  const read = (f: string) => readFileSync(f, 'utf8');

  it('네이티브 광고 플러그인은 admobService.ts 에서 dynamic import 로만 불러온다 (정적 import 금지)', () => {
    const staticImport = /(?:from\s+|import\s*)['"]@capacitor-community\/admob['"]/;
    const hits = clientFiles.filter((f) => staticImport.test(read(f))).map(rel);
    expect(hits).toEqual([]);

    const dynamicUsers = clientFiles.filter((f) => /import\(\s*['"]@capacitor-community\/admob['"]\s*\)/.test(read(f))).map(rel);
    expect(dynamicUsers).toEqual(['src/modules/ads/admobService.ts']);
  });

  it('홈 화면은 배너를, 대화방은 배너 숨김·전면 준비를, 나가기(사용자 확인 핸들러)만 전면 광고를 호출한다', () => {
    const home = read(join(ROOT, 'src/views/HomePage.vue'));
    expect(home).toMatch(/admob\.showBanner\(\)/);
    expect(home).toMatch(/admob\.hideBanner\(\)/);
    expect(home).not.toMatch(/showInterstitial/);

    const chat = read(join(ROOT, 'src/views/ChatPage.vue'));
    expect(chat).toMatch(/admob\.hideBanner\(\)/);
    expect(chat).toMatch(/admob\.prepareInterstitial\(\)/);
    const interstitialCalls = chat.match(/admob\.showInterstitial\(\)/g) ?? [];
    expect(interstitialCalls).toHaveLength(1); // '나가기 → 끝내고 삭제' 경로 한 곳에서만 호출
    const leaveFn = chat.slice(chat.indexOf('async function leaveAndPurge'), chat.indexOf('async function confirmLeave'));
    expect(leaveFn).toMatch(/admob\.showInterstitial\(\)/);
    expect(leaveFn).toMatch(/controller\.leave\(\)/);
  });
});
