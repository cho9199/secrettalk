import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

/**
 * 딥링크 진입점. URL 은 "열기"만 한다 — 토큰 소비(accept)는 사용자가 확인 화면에서 수락을 눌렀을 때만.
 * 콜드 스타트의 launch URL 은 이번 실행에만 유효하며 어디에도 저장하지 않는다.
 */
export async function registerDeepLinks(onUrl: (url: string) => void, app: Pick<typeof CapApp, 'getLaunchUrl' | 'addListener'> = CapApp) {
  if (Capacitor.isNativePlatform()) {
    const launch = await app.getLaunchUrl().catch(() => null);
    if (launch?.url) onUrl(launch.url);
  } else if (typeof location !== 'undefined' && /^\/i\/[^/]+\/?$/.test(location.pathname)) {
    onUrl(location.href);
    history.replaceState(null, '', '/'); // 주소창/히스토리에 토큰이 남지 않게
  }
  const handle = await app.addListener('appUrlOpen', (e) => onUrl(e.url));
  return () => void handle.remove();
}
