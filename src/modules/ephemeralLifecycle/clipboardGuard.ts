export interface ClipboardLike {
  writeText(text: string): Promise<void>;
  readText?(): Promise<string>;
}

/**
 * 앱이 클립보드에 넣은 대화 내용을 파기 시 지우기 위한 임시 상태.
 * - 앱이 복사한 값만 추적한다(마지막 1건, 인메모리).
 * - 지울 때: 현재 값을 읽을 수 있고 다른 값이라면 사용자의 다른 복사본이므로 건드리지 않는다.
 *   읽을 수 없으면(권한/플랫폼) 빈 문자열로 덮어쓴다 — best-effort.
 */
export class ClipboardGuard {
  private last: string | null = null;

  constructor(private readonly clip: ClipboardLike | undefined = typeof navigator !== 'undefined' ? navigator.clipboard : undefined) {}

  get hasPending(): boolean {
    return this.last !== null;
  }

  async copy(text: string): Promise<void> {
    if (!this.clip) throw new Error('clipboard unavailable');
    await this.clip.writeText(text);
    this.last = text;
  }

  async clear(): Promise<void> {
    if (this.last === null) return;
    const mine = this.last;
    this.last = null;
    try {
      if (this.clip?.readText) {
        const cur = await this.clip.readText();
        if (cur !== mine) return;
      }
    } catch {
      /* 읽기 불가 → 덮어쓰기로 진행 */
    }
    try {
      await this.clip?.writeText('');
    } catch {
      /* best-effort */
    }
  }
}
