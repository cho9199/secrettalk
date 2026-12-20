export const MIN_INVITE_TTL_MS = 10 * 60_000;
export const MAX_INVITE_TTL_MS = 15 * 60_000;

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
  /** 세션 참가자 한쪽이 오프라인이어도 세션을 유지하는 시간 (클라이언트 유예 45s 보다 길게) */
  sessionGraceMs: number;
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
  sessionGraceMs: 60_000,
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
  };
  assertValidConfig(cfg);
  return cfg;
}
