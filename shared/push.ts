/**
 * 푸시(웨이크) 페이로드 — 본문·파일명·발신자 등 어떤 콘텐츠도 실을 수 없는 고정 스키마.
 * 서버가 푸시를 보낼 때는 buildWakePush() 결과만 사용하고,
 * 클라이언트는 수신 payload 를 isSafeWakePush() 로 검증한 뒤 고정 문구만 표시한다.
 */
export interface WakePushPayload {
  readonly v: 1;
  readonly t: 'wake';
}

export function buildWakePush(): WakePushPayload {
  return { v: 1, t: 'wake' };
}

export function isSafeWakePush(x: unknown): x is WakePushPayload {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const keys = Object.keys(x).sort();
  const o = x as Record<string, unknown>;
  return keys.length === 2 && keys[0] === 't' && keys[1] === 'v' && o.v === 1 && o.t === 'wake';
}

/** 알림 문구는 항상 클라이언트의 고정 문자열. 서버 payload 의 필드를 문구로 쓰지 않는다. */
export const WAKE_NOTIFICATION_TEXT = Object.freeze({
  title: '새 알림',
  body: '앱을 열어 확인하세요.',
});
