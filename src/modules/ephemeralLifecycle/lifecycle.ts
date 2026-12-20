import type { App as CapApp, AppState } from '@capacitor/app';

export type ExpireReason = 'grace-expired' | 'resume-failed';

export interface LifecycleHooks {
  /** 파기할 대화/초대/파일 상태가 하나라도 있는가 */
  hasEphemeralState(): boolean;
  /** 데이터 채널 일시 중단(송신 게이트 닫기 + 상대에게 자리비움 알림) */
  suspendTransport(): void;
  /** 포그라운드 복귀: 시그널링 재결합 + 채널 복구 시도. false 면 지금 당장은 복구되지 않음 */
  resumeTransport(): Promise<boolean>;
  /** 인메모리 대화·파일 큐·임시 파일·클립보드 임시 상태 파기 */
  purgeAll(reason: ExpireReason): Promise<void>;
  /** 프라이버시 마스크 on/off */
  setMasked(masked: boolean): void;
}

export interface LifecycleDeps {
  app: Pick<typeof CapApp, 'addListener'>;
  hooks: LifecycleHooks;
  /** null = 무제한(나가기 전까지 유지). 숫자면 그 시간이 지나 백그라운드에서 파기(예전 동작) */
  graceMs: number | null;
  /** 시계 주입(테스트). 기본 Date.now */
  now?: () => number;
}

/**
 * 백그라운드 정책(나가기 전까지 유지 모드).
 *
 *  inactive/background ─▶ 즉시 프라이버시 마스킹 + 채널 서스펜드
 *                         (graceMs 가 null 이면 타이머 없음 — 대화를 자동 삭제하지 않는다)
 *  foreground           ─▶ 마스크 해제 + 세션 재협상 시도
 *                         (graceMs 가 숫자이고 경과 ≥ graceMs 일 때만 파기)
 *
 * 복귀 시 재연결이 바로 안 될 수 있으므로(Render 무료 플랜 콜드 스타트·일시적 네트워크 끊김),
 * 여기서는 복구 실패만으로 파기하지 않는다. 재시도와 최종 종료는 컨트롤러가 맡는다:
 *  - 일시적 실패 → 대화 유지 + 백오프 재시도
 *  - 서버가 세션을 명시적으로 종료(peer-left/peer_gone)했거나 사용자가 '나가기'를 누른 경우에만 종료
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
    if (this.d.graceMs !== null) {
      // 유한 유예가 설정된 경우에만 타이머로 파기한다 (기본값 null = 무제한)
      this.timer = setTimeout(() => void this.expireInBackground(), this.d.graceMs);
    }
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
    if (this.d.graceMs !== null && this.now() - at >= this.d.graceMs) {
      await this.d.hooks.purgeAll('grace-expired'); // 타이머가 멈춰 있던 경우 포함
      this.d.hooks.setMasked(false);
      return;
    }
    this.d.hooks.setMasked(false);
    try {
      // 즉시 복구되지 않아도 파기하지 않는다 — 컨트롤러가 재시도하거나 명시적 종료를 기다린다.
      await this.d.hooks.resumeTransport();
    } catch {
      /* 복구 실패 처리는 컨트롤러 책임 */
    }
  }
}
