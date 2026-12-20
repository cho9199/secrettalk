/**
 * 시그널링 WebSocket 프로토콜 (클라이언트 ↔ 서버 공유 타입).
 *
 * 서버가 다루는 것: 초대 토큰 수명주기, 세션 매칭, SDP/ICE 중계.
 * 서버가 절대 다루지 않는 것: 채팅 메시지·파일 본문·파일명 (WebRTC DataChannel로만 이동).
 */
export const PROTOCOL_VERSION = 1;

export type Role = 'caller' | 'callee';

/** 128-bit 랜덤을 base64url로 인코딩한 22자 토큰 */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export interface IceCandidateInit {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

/** epoch: 재협상(PeerConnection 재생성) 세대. 낡은 세대의 신호는 무시한다. */
export type SignalPayload =
  | { kind: 'offer'; epoch: number; sdp: string }
  | { kind: 'answer'; epoch: number; sdp: string }
  | { kind: 'ice'; epoch: number; candidate: IceCandidateInit | null };

export type InviteInvalidReason =
  | 'not_found' // 없음/이미 소비/폐기됨 (구분하지 않음)
  | 'expired'
  | 'blocked'
  | 'self_invite'
  | 'rate_limited';

export type ErrorCode =
  | 'bad_request'
  | 'rate_limited'
  | 'cooldown'
  | 'too_many_invites'
  | 'unknown_session'
  | 'peer_offline';

// ───────── client → server ─────────
export type C2S =
  | { t: 'invite.create'; reqId: string; alias?: string }
  | { t: 'invite.peek'; reqId: string; token: string } // 비소비: 수락 전 미리보기
  | { t: 'invite.accept'; reqId: string; token: string; alias?: string } // 유일한 소비 지점
  | { t: 'invite.decline'; reqId: string; token: string; block?: boolean }
  | { t: 'invite.revoke'; reqId: string; token: string }
  /** resumeKey: (sessionId, role) HMAC 서명 토큰. 서버 재시작 후에도 세션 복원에 쓴다. */
  | { t: 'session.resume'; reqId: string; sessionId: string; resumeKey: string }
  | { t: 'session.close'; sessionId: string }
  | { t: 'signal'; sessionId: string; data: SignalPayload }
  | { t: 'ping' };

// ───────── server → client ─────────
export type S2C =
  | { t: 'hello'; clientId: string; protocol: number; inviteTtlMs: number }
  | { t: 'invite.created'; reqId: string; token: string; expiresAt: number }
  | { t: 'invite.peeked'; reqId: string; expiresAt: number; inviterAlias: string | null }
  | { t: 'invite.invalid'; reqId: string; reason: InviteInvalidReason; retryAfterMs?: number }
  | { t: 'invite.accepted'; reqId?: string; sessionId: string; resumeKey: string; role: Role; peerAlias: string | null }
  | { t: 'invite.declined'; token: string; cooldownMs: number } // 차단 여부는 초대자에게 알리지 않는다
  | { t: 'invite.expired'; token: string }
  | { t: 'invite.ok'; reqId: string }
  | { t: 'session.resumed'; reqId: string; role: Role; peerOnline: boolean }
  | { t: 'session.peer'; sessionId: string; state: 'online' | 'offline' }
  | { t: 'session.closed'; sessionId: string; reason: 'peer_closed' | 'peer_gone' }
  | { t: 'signal'; sessionId: string; data: SignalPayload }
  | { t: 'error'; reqId?: string; code: ErrorCode; retryAfterMs?: number } // 자유 텍스트 없이 코드만
  | { t: 'pong' };

export type ClientMessageType = C2S['t'];
