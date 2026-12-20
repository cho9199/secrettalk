/**
 * 앱 설정 상수. 값은 한 곳에서만 정의하고 모듈은 AppConfig 를 주입받아 사용한다(테스트에서 override).
 */
export const FILE_MAX_BYTES = 20 * 1024 * 1024; // 파일 크기 상한 (기본 20MB)
export const CHUNK_SIZE = 32 * 1024; // 청크 페이로드 (허용 16~64KB)
export const CHUNK_SIZE_MIN = 16 * 1024;
export const CHUNK_SIZE_MAX = 64 * 1024;
export const BUFFERED_AMOUNT_HIGH = 1024 * 1024; // 이 값을 넘으면 송신 일시정지
export const BUFFERED_AMOUNT_LOW = 256 * 1024; // bufferedAmountLowThreshold
export const CACHE_FLUSH_BYTES = 256 * 1024; // 임시 파일 기록 단위(브리지 호출 횟수 절감)
export const RECEIVE_CACHE_CAP_BYTES = 5 * FILE_MAX_BYTES; // 한 대화에서 동시에 보관 가능한 수신 파일 총량
/**
 * 백그라운드 유지 시간(ms).
 * null = 무제한 — 화면을 꺼거나 다른 앱을 써도 사용자가 '나가기'를 누르기 전까지 대화를 자동 파기하지 않는다.
 * (숫자를 넣으면 그 시간이 지나면 백그라운드에서 파기하는 예전 동작으로 돌아간다 — 테스트/설정용)
 */
export const BACKGROUND_GRACE_MS: number | null = null;
export const MAX_MESSAGE_CHARS = 4_000;

/**
 * Render 시그널링 서버 기본 주소.
 * Render Web Service `secrettalk` (https://secrettalk-8vmw.onrender.com) 이 /i/<token> 랜딩과 wss 시그널링을 함께 서빙한다.
 * `.env` 가 누락되어도 앱이 Render 서버를 바라보도록 fallback 으로 사용한다.
 */
export const DEFAULT_SIGNALING_URL = 'wss://secrettalk-8vmw.onrender.com';
export const DEFAULT_LANDING_BASE_URL = 'https://secrettalk-8vmw.onrender.com';

/** Render 무료 플랜은 15분 미사용 시 슬립하며, 깨어나는 데 최대 50초 이상 걸릴 수 있다. */
export const DEFAULT_SIGNALING_CONNECT_TIMEOUT_MS = 60_000;

export interface AppConfig {
  signalingUrl: string;
  /** Supabase 프로젝트 URL (예: https://xxxx.supabase.co). anonKey 와 둘 다 있으면 Supabase Realtime 시그널링 사용 */
  supabaseUrl: string | null;
  /** Supabase anon(public) key. 비밀 키(service_role)는 절대 넣지 않는다 */
  supabaseAnonKey: string | null;
  /** 공유 링크용 https 랜딩 베이스. null 이면 QR/공유가 딥링크를 사용 */
  landingBaseUrl: string | null;
  inviteScheme: string;
  fileMaxBytes: number;
  chunkSize: number;
  bufferedHigh: number;
  bufferedLow: number;
  cacheFlushBytes: number;
  receiveCacheCapBytes: number;
  /** 전송이 이 시간 동안 진전이 없으면 실패 처리 */
  transferStallMs: number;
  offerTimeoutMs: number;
  ackTimeoutMs: number;
  /** 내보내기(공유 시트) 후 임시 파일을 지우기까지의 지연. 안드로이드는 공유 완료를 알 수 없어 여유를 둔다 */
  exportCleanupDelayMs: number;
  /** 백그라운드 유지 시간(ms). null 이면 무제한(나가기 전까지 유지) */
  graceMs: number | null;
  renegotiateTimeoutMs: number;
  /** 수락 후 최초 P2P 연결 제한시간 */
  connectTimeoutMs: number;
  /** 시그널링 WebSocket 최초 연결(hello 수신까지) 제한시간. Render 무료 플랜 콜드 스타트를 견디도록 길게 둔다 */
  signalingConnectTimeoutMs: number;
  signalingRequestTimeoutMs: number;
  maxMessageChars: number;
  /** 수신 파일 제안을 자동 수락할지(기본: 사용자 확인 필요) */
  autoAcceptFiles: boolean;
}

export const DEFAULT_CONFIG: AppConfig = {
  signalingUrl: import.meta.env.VITE_SIGNALING_URL?.trim() || DEFAULT_SIGNALING_URL,
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL?.trim() || null,
  supabaseAnonKey: import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() || null,
  landingBaseUrl: import.meta.env.VITE_LANDING_BASE_URL?.trim() || DEFAULT_LANDING_BASE_URL,
  inviteScheme: 'myapp',
  fileMaxBytes: FILE_MAX_BYTES,
  chunkSize: CHUNK_SIZE,
  bufferedHigh: BUFFERED_AMOUNT_HIGH,
  bufferedLow: BUFFERED_AMOUNT_LOW,
  cacheFlushBytes: CACHE_FLUSH_BYTES,
  receiveCacheCapBytes: RECEIVE_CACHE_CAP_BYTES,
  transferStallMs: 30_000,
  offerTimeoutMs: 60_000,
  ackTimeoutMs: 15_000,
  exportCleanupDelayMs: 60_000,
  graceMs: BACKGROUND_GRACE_MS,
  renegotiateTimeoutMs: 10_000,
  connectTimeoutMs: 30_000,
  signalingConnectTimeoutMs: DEFAULT_SIGNALING_CONNECT_TIMEOUT_MS,
  signalingRequestTimeoutMs: 15_000,
  maxMessageChars: MAX_MESSAGE_CHARS,
  autoAcceptFiles: false,
};

export function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const c = { ...DEFAULT_CONFIG, ...overrides };
  if (c.chunkSize < CHUNK_SIZE_MIN || c.chunkSize > CHUNK_SIZE_MAX) {
    throw new RangeError(`chunkSize must be within ${CHUNK_SIZE_MIN}..${CHUNK_SIZE_MAX} bytes`);
  }
  if (!(c.bufferedLow > 0 && c.bufferedLow < c.bufferedHigh)) throw new RangeError('0 < bufferedLow < bufferedHigh required');
  if (!(c.fileMaxBytes > 0)) throw new RangeError('fileMaxBytes must be positive');
  if (c.graceMs !== null && c.graceMs < 0) throw new RangeError('graceMs must be >= 0 or null (unlimited)');
  return c;
}
