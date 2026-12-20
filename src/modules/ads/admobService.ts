import { Capacitor } from '@capacitor/core';

/**
 * AdMob 광고 서비스 — 2026-12-22 게시자 계정 정지 해제에 맞춰 바로 켤 수 있게 준비해 둔 연동 뼈대.
 *
 * [안전 가드 / No-op]
 * 아래 조건이 **모두** 참일 때만 네이티브 광고 플러그인(@capacitor-community/admob)을 동적 import 하고
 * Google Mobile Ads SDK 를 초기화·노출한다. 하나라도 아니면 모든 메서드가 아무 일도 하지 않는다.
 *   1) VITE_ADMOB_ENABLED === 'true'          (지금 .env 는 false)
 *   2) 앱 ID·광고 단위 ID 가 실제 AdMob ID 형식     (지금 .env 는 플레이스홀더)
 *   3) 네이티브 앱에서 실행 중 (Capacitor.isNativePlatform())  — 웹·테스트(node)에서는 항상 no-op
 *
 * 광고 노출 위치 (12/22 활성화 시):
 *   - 홈 화면 하단 배너: HomePage 진입 시 showBanner(), 페이지를 떠나면 hideBanner()
 *   - 대화방 진입 시: hideBanner() 로 배너를 숨겨 대화방은 광고 없이 유지, 전면 광고는 미리 prepare 만 해 둠
 *   - '나가기 → 끝내고 삭제' 를 사용자가 직접 눌렀을 때만 showInterstitial()
 *     (상대 퇴장 peer-left · 연결 실패 · 오류 종료 등 비의도적 종료에는 호출하지 않는다)
 *
 * 광고 오류는 모두 삼키고 로그만 남기므로 대화·초대 동작에는 어떤 영향도 주지 않는다.
 */

export interface AdmobConfig {
  /** VITE_ADMOB_ENABLED === 'true' 일 때만 true */
  readonly enabled: boolean;
  /** AdMob 앱 ID — ca-app-pub-0000000000000000~0000000000 */
  readonly appId: string;
  /** 홈 화면 하단 배너 광고 단위 ID — ca-app-pub-0000000000000000/0000000000 */
  readonly bannerId: string;
  /** '나가기' 직후 전면 광고 단위 ID — ca-app-pub-0000000000000000/0000000000 */
  readonly interstitialId: string;
}

export interface AdmobEnv {
  readonly VITE_ADMOB_ENABLED?: string;
  readonly VITE_ADMOB_APP_ID?: string;
  readonly VITE_ADMOB_BANNER_ID?: string;
  readonly VITE_ADMOB_INTERSTITIAL_ID?: string;
}

/** AdMob 앱 ID: ca-app-pub-<16자리>~<10자리> */
const APP_ID_RE = /^ca-app-pub-\d{16}~\d{10}$/;
/** AdMob 광고 단위 ID: ca-app-pub-<16자리>/<10자리> */
const AD_UNIT_ID_RE = /^ca-app-pub-\d{16}\/\d{10}$/;

export function readAdmobConfig(env: AdmobEnv = import.meta.env): AdmobConfig {
  const s = (v: string | undefined) => (v ?? '').trim();
  return {
    enabled: s(env.VITE_ADMOB_ENABLED).toLowerCase() === 'true',
    appId: s(env.VITE_ADMOB_APP_ID),
    bannerId: s(env.VITE_ADMOB_BANNER_ID),
    interstitialId: s(env.VITE_ADMOB_INTERSTITIAL_ID),
  };
}

/** env 스위치 + 실제 형식의 앱 ID·배너 ID·전면 ID 가 모두 갖춰졌는지 */
export function isAdmobConfigured(c: AdmobConfig): boolean {
  return c.enabled && APP_ID_RE.test(c.appId) && AD_UNIT_ID_RE.test(c.bannerId) && AD_UNIT_ID_RE.test(c.interstitialId);
}

/** 네이티브 여부와 무관한 설정 검사(테스트·문서용) */
export function isAdmobEnvReady(env: AdmobEnv = import.meta.env): boolean {
  return isAdmobConfigured(readAdmobConfig(env));
}

/** 실제 @capacitor-community/admob 모듈과 구조적으로 호환되는 최소 인터페이스(테스트에서 가짜 모듈 주입) */
export interface AdmobModuleLike {
  AdMob: {
    initialize(options?: { initializeForTesting?: boolean }): Promise<void>;
    showBanner(options: { adId: string; adSize?: string; position?: string; isTesting?: boolean }): Promise<void>;
    hideBanner(): Promise<void>;
    resumeBanner(): Promise<void>;
    prepareInterstitial(options: { adId: string; isTesting?: boolean }): Promise<unknown>;
    showInterstitial(options?: { adId?: string }): Promise<void>;
  };
  BannerAdSize: { ADAPTIVE_BANNER: string };
  BannerAdPosition: { BOTTOM_CENTER: string };
}

export interface AdmobServiceDeps {
  config?: AdmobConfig;
  isNativePlatform?: () => boolean;
  /** 네이티브 플러그인 로더. 기본은 dynamic import (비활성 상태에서는 호출되지 않는다) */
  loadPlugin?: () => Promise<AdmobModuleLike>;
  logger?: (message: string, error?: unknown) => void;
}

type BannerState = 'none' | 'shown' | 'hidden';

const defaultLoadPlugin = (): Promise<AdmobModuleLike> =>
  import('@capacitor-community/admob') as Promise<unknown> as Promise<AdmobModuleLike>;

export class AdmobService {
  private readonly config: AdmobConfig;
  private readonly isNative: () => boolean;
  private readonly loadPlugin: () => Promise<AdmobModuleLike>;
  private readonly log: (message: string, error?: unknown) => void;

  private initPromise: Promise<AdmobModuleLike | null> | null = null;
  private bannerState: BannerState = 'none';
  /** 마지막으로 요청된 배너 표시 의향(비동기 초기화 중 페이지를 떠난 경우를 구분) */
  private wantBanner = false;
  private showingBanner: Promise<boolean> | null = null;
  private interstitialPrepared = false;
  private preparingInterstitial: Promise<boolean> | null = null;

  constructor(deps: AdmobServiceDeps = {}) {
    this.config = deps.config ?? readAdmobConfig();
    this.isNative = deps.isNativePlatform ?? (() => Capacitor.isNativePlatform());
    this.loadPlugin = deps.loadPlugin ?? defaultLoadPlugin;
    this.log = deps.logger ?? ((message, error) => console.warn(`[admob] ${message}`, error ?? ''));
  }

  /** 전체 광고 기능이 실제로 켜져 있는지 (env enabled + 실제 ID + 네이티브 앱) */
  get active(): boolean {
    return isAdmobConfigured(this.config) && this.isNative();
  }

  /** 배너를 표시할 수 있는 상태인지 (전면 ID 가 없어도 배너 ID 가 유효하면 배너는 동작) */
  get bannerActive(): boolean {
    return this.config.enabled && this.isNative() && APP_ID_RE.test(this.config.appId) && AD_UNIT_ID_RE.test(this.config.bannerId);
  }

  /** 전면 광고를 표시할 수 있는 상태인지 */
  get interstitialActive(): boolean {
    return this.config.enabled && this.isNative() && APP_ID_RE.test(this.config.appId) && AD_UNIT_ID_RE.test(this.config.interstitialId);
  }

  /** SDK 초기화(최초 1회). 활성 상태가 아니면 플러그인을 import 조차 하지 않는다. */
  private async ensureInitialized(need: 'banner' | 'interstitial'): Promise<AdmobModuleLike | null> {
    if (need === 'banner' ? !this.bannerActive : !this.interstitialActive) return null;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          const mod = await this.loadPlugin();
          await mod.AdMob.initialize();
          return mod;
        } catch (e) {
          this.log('SDK 초기화 실패 — 광고를 건너뜁니다.', e);
          this.initPromise = null;
          return null;
        }
      })();
    }
    return this.initPromise;
  }

  /** 홈 화면 진입 시 하단 배너 표시. 비활성이면 아무 것도 하지 않고 false. */
  async showBanner(): Promise<boolean> {
    if (!this.bannerActive) return false;
    this.wantBanner = true;
    if (this.bannerState === 'shown') return true;
    // 초기화·표시가 진행 중이면 같은 작업을 공유한다 (중복 showBanner 호출 방지)
    if (this.showingBanner) return this.showingBanner;
    this.showingBanner = this.doShowBanner().finally(() => {
      this.showingBanner = null;
    });
    return this.showingBanner;
  }

  private async doShowBanner(): Promise<boolean> {
    const mod = await this.ensureInitialized('banner');
    if (!mod || !this.wantBanner) return false;
    if (this.bannerState === 'shown') return true;
    try {
      if (this.bannerState === 'hidden') {
        await mod.AdMob.resumeBanner();
      } else {
        await mod.AdMob.showBanner({
          adId: this.config.bannerId,
          adSize: mod.BannerAdSize.ADAPTIVE_BANNER,
          position: mod.BannerAdPosition.BOTTOM_CENTER,
        });
      }
      this.bannerState = 'shown';
      if (!this.wantBanner) {
        // 표시되는 사이 페이지를 떠났다면 곧바로 숨긴다
        await mod.AdMob.hideBanner();
        this.bannerState = 'hidden';
        return false;
      }
      return true;
    } catch (e) {
      this.log('배너 표시 실패', e);
      return false;
    }
  }

  /** 대화방 등 홈이 아닌 화면 진입 시 배너 숨김 (표시된 적 없으면 no-op) */
  async hideBanner(): Promise<void> {
    this.wantBanner = false;
    if (this.bannerState !== 'shown') return;
    this.bannerState = 'hidden';
    try {
      const mod = await this.initPromise;
      await mod?.AdMob.hideBanner();
    } catch (e) {
      this.log('배너 숨김 실패', e);
    }
  }

  /** 대화방 진입 시 전면 광고를 미리 로드만 해 둔다 (표시하지 않음) */
  async prepareInterstitial(): Promise<boolean> {
    if (!this.interstitialActive) return false;
    if (this.interstitialPrepared) return true;
    if (!this.preparingInterstitial) {
      this.preparingInterstitial = (async () => {
        const mod = await this.ensureInitialized('interstitial');
        if (!mod) return false;
        try {
          await mod.AdMob.prepareInterstitial({ adId: this.config.interstitialId });
          this.interstitialPrepared = true;
          return true;
        } catch (e) {
          this.log('전면 광고 준비 실패', e);
          return false;
        } finally {
          this.preparingInterstitial = null;
        }
      })();
    }
    return this.preparingInterstitial;
  }

  /**
   * 대화 종료 직후 전면 광고 표시.
   * ChatPage 에서 사용자가 '나가기 → 끝내고 삭제'를 직접 눌렀을 때만 호출한다.
   * (상대 퇴장 peer-left · 연결 실패 · 오류 종료 등 비의도적 종료에는 호출하지 않는다)
   */
  async showInterstitial(): Promise<boolean> {
    if (!this.interstitialActive) return false;
    const mod = await this.ensureInitialized('interstitial');
    if (!mod) return false;
    try {
      if (this.preparingInterstitial) await this.preparingInterstitial;
      if (!this.interstitialPrepared) {
        await mod.AdMob.prepareInterstitial({ adId: this.config.interstitialId });
      }
      this.interstitialPrepared = false; // 한 번 표시하면 소비된다
      await mod.AdMob.showInterstitial({ adId: this.config.interstitialId });
      return true;
    } catch (e) {
      this.interstitialPrepared = false;
      this.log('전면 광고 표시 실패', e);
      return false;
    }
  }
}

/** 앱 전역에서 쓰는 기본 인스턴스 (import.meta.env 기반) */
export const admob = new AdmobService();
