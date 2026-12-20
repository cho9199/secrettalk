/** 의존성 없는 초소형 이벤트 이미터 */
export class Emitter<T> {
  private handlers = new Set<(v: T) => void>();

  on(fn: (v: T) => void): () => void {
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }

  emit(v: T): void {
    for (const h of [...this.handlers]) {
      try {
        h(v);
      } catch (e) {
        // 핸들러 오류가 다른 구독자를 막지 않게 한다. (내용은 로그에 남기지 않음)
        console.error('[emitter] handler failed', e instanceof Error ? e.name : 'error');
      }
    }
  }

  clear(): void {
    this.handlers.clear();
  }
}
