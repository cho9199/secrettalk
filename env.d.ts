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
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
