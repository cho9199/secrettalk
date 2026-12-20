import { onMounted, onUnmounted, ref } from 'vue';

/** 카운트다운 표시용 현재 시각(ms). 화면이 사라지면 타이머도 정리된다. */
export function useNow(intervalMs = 500) {
  const now = ref(Date.now());
  let t: ReturnType<typeof setInterval> | undefined;
  onMounted(() => (t = setInterval(() => (now.value = Date.now()), intervalMs)));
  onUnmounted(() => clearInterval(t));
  return now;
}

export function formatRemaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
