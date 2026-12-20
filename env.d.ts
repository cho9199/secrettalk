/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Supabase 프로젝트 URL (Settings → API). VITE_SUPABASE_ANON_KEY 와 함께 설정하면 서버 없이 Supabase Realtime 으로 동작 */
  readonly VITE_SUPABASE_URL?: string;
  /** Supabase anon(public) key. service_role 키는 절대 사용하지 않는다 */
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /** 시그널링 WebSocket 서버 URL. Supabase 미설정 시에만 사용. 미설정 시 Render 서버(wss://secrettalk-8vmw.onrender.com) 사용 */
  readonly VITE_SIGNALING_URL?: string;
  /** 초대 랜딩 페이지 베이스 URL. 미설정 시 Render 서버(https://secrettalk-8vmw.onrender.com/i/<token>) 사용 */
  readonly VITE_LANDING_BASE_URL?: string;
  /** ICE 서버 JSON 배열: [{"urls":"stun:..."},{"urls":"turn:...","username":"..","credential":".."}] */
  readonly VITE_ICE_SERVERS?: string;
  /** AdMob 광고 활성화 스위치. 'true' 이고 아래 세 ID 가 실제 AdMob ID 형식이며 네이티브 앱일 때만 광고 SDK 를 초기화한다 (기본·현재 false = 완전 무광고) */
  readonly VITE_ADMOB_ENABLED?: string;
  /** AdMob 앱 ID — ca-app-pub-0000000000000000~0000000000 (AndroidManifest 의 APPLICATION_ID 메타데이터와 같은 값) */
  readonly VITE_ADMOB_APP_ID?: string;
  /** 홈 화면 하단 배너 광고 단위 ID — ca-app-pub-0000000000000000/0000000000 */
  readonly VITE_ADMOB_BANNER_ID?: string;
  /** '나가기' 직후 전면 광고 단위 ID — ca-app-pub-0000000000000000/0000000000 */
  readonly VITE_ADMOB_INTERSTITIAL_ID?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
