import type { App as CapApp, AppState } from '@capacitor/app';

export type ExpireReason = 'grace-expired' | 'resume-failed';

export interface LifecycleHooks {
  /** 파기할 대화/초대/파일 상태가 하나라도 있는가 */
  hasEphemeralState(): boolean;
  /** 데이터 채널 일시 중단(송신 게이트 닫기 + 상대에게 자리비움 알림) */
  suspendTransport(): void;
  /** 유예 내 복귀: 시그널링 재결합 + 채널 복구. false 면 복구 불가 */
  resumeTransport(): Promise<boolean>;
  /** 인메모리 대화·파일 큐·임시 파일·클립보드 임시 상태 파기 */
  purgeAll(reason: ExpireReason): Promise<void>;
  /** 프라이버시 마스크 on/off */
  setMasked(masked: boolean): void;
}

export interface LifecycleDeps {
  app: Pick<typeof CapApp, 'addListener'>;
  hooks: LifecycleHooks;
  graceMs: number;
  /** 시계 주입(테스트). 기본 Date.now */
  now?: () => number;
}

/**
 * 백그라운드 휘발 정책(실용 모드).
 *
 *  inactive/background ─▶ 즉시 마스킹 + 채널 서스펜드 + 유예 타이머(graceMs) 시작
 *  foreground
 *    ├ 경과 < graceMs  ─▶ 마스크 해제 + 세션 재협상 시도 (실패 시 파기)
 *    └ 경과 ≥ graceMs  ─▶ 파기 (복구 시도 없음)
 *
 * 모바일 OS 는 백그라운드의 JS 타이머를 멈출 수 있으므로, 타이머와 별개로
 * "복귀 시점의 벽시계 경과시간"을 반드시 다시 검사한다.
 */
export class EphemeralLifecycle {
  private handle: { remove(): Promise<void> } | null = null;
  private backgroundedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private purgedInBackground = false;

  constructor(private readonly d: LifecycleDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  async start(): Promise<void> {
    this.handle = await this.d.app.addListener('appStateChange', (s: AppState) => {
      if (s.isActive) void this.onForeground();
      else this.onBackground();
    });
  }

  async stop(): Promise<void> {
    this.clearTimer();
    await this.handle?.remove();
    this.handle = null;
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  onBackground(): void {
    if (this.backgroundedAt !== null) return; // 중복 이벤트 무시
    if (!this.d.hooks.hasEphemeralState()) return; // 지킬 것이 없으면 마스킹/타이머 불필요
    this.backgroundedAt = this.now();
    this.purgedInBackground = false;
    this.d.hooks.setMasked(true);
    this.d.hooks.suspendTransport();
    this.timer = setTimeout(() => void this.expireInBackground(), this.d.graceMs);
  }

  private async expireInBackground(): Promise<void> {
    this.timer = null;
    if (this.backgroundedAt === null || this.purgedInBackground) return;
    this.purgedInBackground = true;
    await this.d.hooks.purgeAll('grace-expired'); // 마스크는 복귀할 때까지 유지
  }

  async onForeground(): Promise<void> {
    const at = this.backgroundedAt;
    if (at === null) return;
    this.backgroundedAt = null;
    this.clearTimer();

    if (this.purgedInBackground) {
      this.purgedInBackground = false;
      this.d.hooks.setMasked(false);
      return;
    }
    if (this.now() - at >= this.d.graceMs) {
      await this.d.hooks.purgeAll('grace-expired'); // 타이머가 멈춰 있던 경우 포함
      this.d.hooks.setMasked(false);
      return;
    }
    this.d.hooks.setMasked(false);
    let ok = false;
    try {
      ok = await this.d.hooks.resumeTransport();
    } catch {
      ok = false;
    }
    if (!ok) await this.d.hooks.purgeAll('resume-failed');
  }
}
