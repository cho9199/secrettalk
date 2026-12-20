export const MIN_INVITE_TTL_MS = 10 * 60_000;
export const MAX_INVITE_TTL_MS = 15 * 60_000;
/**
 * 세션 유예 — 한쪽이 오프라인이어도 서버가 세션을 유지하는 시간.
 * 앱은 사용자가 '나가기'를 누르기 전까지 대화를 유지하므로, 화면을 끄거나 다른 앱을
 * 쓰다 몇 시간 뒤 돌아와도 재결합할 수 있도록 24시간으로 둔다.
 */
export const DEFAULT_SESSION_GRACE_MS = 24 * 60 * 60_000;
/**
 * resumeKey 서명 비밀값. 세션은 프로세스 메모리에만 두지만, Render 무료 플랜 슬립/재배포로
 * 서버가 재시작해도 발급했던 resumeKey 의 서명을 검증해 세션을 복원할 수 있어야 하므로 기본값을 고정한다.
 * 운영에서는 환경변수 `SESSION_SECRET` 으로 덮어쓰는 것을 권장한다.
 */
export const DEFAULT_RESUME_SECRET = 'secrettalk-resume-v1:9c1f4a7e2b6d48a3b0e5d7f16c2a8f04';

export interface ServerConfig {
  host: string;
  port: number;
  /** 커스텀 URL 스킴(랜딩 페이지의 "앱에서 열기" 링크용) */
  appScheme: string;
  /** 초대 토큰 유효시간. 10~15분 범위만 허용 */
  inviteTtlMs: number;
  maxPendingInvitesPerClient: number;
  /** 거절 시 초대자가 새 초대를 만들 수 없는 시간 */
  declineCooldownMs: number;
  /** 차단 시 (초대받은 사람, 초대자) 쌍에 적용되는 시간 */
  blockMs: number;
  /** 세션 참가자 한쪽이 오프라인이어도 세션을 유지하는 시간 (기본 24시간) */
  sessionGraceMs: number;
  /** resumeKey 서명 비밀값 (환경변수 SESSION_SECRET) */
  resumeSecret: string;
  failureWindowMs: number;
  maxFailuresPerWindow: number;
  /** 시그널링 프레임 상한. SDP/ICE 만 다루므로 작다. */
  maxPayloadBytes: number;
  sweepIntervalMs: number;
  heartbeatIntervalMs: number;
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  host: '0.0.0.0',
  port: 8787,
  appScheme: 'myapp',
  inviteTtlMs: MIN_INVITE_TTL_MS,
  maxPendingInvitesPerClient: 3,
  declineCooldownMs: 30_000,
  blockMs: 60 * 60_000,
  sessionGraceMs: DEFAULT_SESSION_GRACE_MS,
  resumeSecret: DEFAULT_RESUME_SECRET,
  failureWindowMs: 60_000,
  maxFailuresPerWindow: 10,
  maxPayloadBytes: 64 * 1024,
  sweepIntervalMs: 5_000,
  heartbeatIntervalMs: 25_000,
};

export function assertValidConfig(cfg: ServerConfig): void {
  if (cfg.inviteTtlMs < MIN_INVITE_TTL_MS || cfg.inviteTtlMs > MAX_INVITE_TTL_MS) {
    throw new Error(`inviteTtlMs must be within ${MIN_INVITE_TTL_MS}..${MAX_INVITE_TTL_MS} ms (10–15 min)`);
  }
  if (!/^[a-z][a-z0-9+.-]*$/i.test(cfg.appScheme)) throw new Error('appScheme is invalid');
  if (typeof cfg.resumeSecret !== 'string' || cfg.resumeSecret.length < 16) throw new Error('resumeSecret must be at least 16 characters');
  for (const k of ['declineCooldownMs', 'blockMs', 'sessionGraceMs', 'maxPayloadBytes', 'sweepIntervalMs'] as const) {
    if (!(cfg[k] > 0)) throw new Error(`${k} must be positive`);
  }
}

function num(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`invalid number: ${v}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const cfg: ServerConfig = {
    ...DEFAULT_SERVER_CONFIG,
    host: env.HOST ?? DEFAULT_SERVER_CONFIG.host,
    port: num(env.PORT, DEFAULT_SERVER_CONFIG.port),
    appScheme: env.APP_SCHEME ?? DEFAULT_SERVER_CONFIG.appScheme,
    inviteTtlMs: num(env.INVITE_TTL_MS, DEFAULT_SERVER_CONFIG.inviteTtlMs),
    declineCooldownMs: num(env.DECLINE_COOLDOWN_MS, DEFAULT_SERVER_CONFIG.declineCooldownMs),
    blockMs: num(env.BLOCK_MS, DEFAULT_SERVER_CONFIG.blockMs),
    sessionGraceMs: num(env.SESSION_GRACE_MS, DEFAULT_SERVER_CONFIG.sessionGraceMs),
    resumeSecret: env.SESSION_SECRET?.trim() || DEFAULT_SERVER_CONFIG.resumeSecret,
  };
  assertValidConfig(cfg);
  return cfg;
}
