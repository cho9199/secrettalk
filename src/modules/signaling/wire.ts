import type { IceCandidateInit, InviteInvalidReason, Role, SignalPayload } from '@shared/protocol';

/**
 * Supabase Realtime Broadcast/Presence 로 오가는 페이로드의 형태와 검증.
 *
 * 서버가 없으므로 "서버가 하던 검증"을 클라이언트가 대신 한다(알려진 필드만 복사, 크기 제한).
 * 어떤 페이로드에도 채팅 본문·파일 내용·파일명은 들어가지 않는다(SDP/ICE/초대 제어만).
 */
export const WIRE_VERSION = 1;

const MAX_ID = 64;
const MAX_REQ_ID = 32;
const MAX_SDP = 20_000;
const MAX_CANDIDATE = 2_000;

export type BroadcastDirection = 'guest' | 'host' | 'sig' | 'ctl';

export interface GuestPayload {
  v: 1;
  reqId: string;
  senderId: string;
  op: 'peek' | 'accept' | 'decline';
  alias?: string;
  block?: boolean;
}

export type HostReply =
  | { v: 1; to: string; senderId: string; reqId: string; t: 'peeked'; expiresAt: number; inviterAlias: string | null }
  | { v: 1; to: string; senderId: string; reqId: string; t: 'invalid'; reason: InviteInvalidReason; retryAfterMs?: number }
  | { v: 1; to: string; senderId: string; reqId: string; t: 'accepted'; sessionId: string; resumeKey: string; role: Role; peerAlias: string | null }
  | { v: 1; to: string; senderId: string; reqId: string; t: 'ok' };

export interface SignalBroadcast {
  v: 1;
  senderId: string;
  sessionId: string;
  data: SignalPayload;
}

export interface ControlBroadcast {
  v: 1;
  senderId: string;
  sessionId: string;
  t: 'close';
}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const INVALID_REASONS: readonly InviteInvalidReason[] = ['not_found', 'expired', 'blocked', 'self_invite', 'rate_limited'];

/** 표시용 별칭: 제어문자 제거, 24자(코드포인트) 제한. 비면 null */
export function sanitizeAlias(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = Array.from(v.replace(/[\p{C}\u2028\u2029]/gu, '').trim()).slice(0, 24).join('');
  return cleaned.length > 0 ? cleaned : null;
}

/** offer/answer/ice 만 허용하고 크기·타입을 검증해 알려진 필드만 복사한다. */
export function parseSignalPayload(v: unknown): SignalPayload | null {
  if (!isObj(v)) return null;
  const epoch = v.epoch;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0 || epoch > 1_000_000) return null;
  if (v.kind === 'offer' || v.kind === 'answer') {
    if (!isStr(v.sdp, MAX_SDP)) return null;
    return { kind: v.kind, epoch, sdp: v.sdp };
  }
  if (v.kind === 'ice') {
    if (v.candidate === null) return { kind: 'ice', epoch, candidate: null };
    if (!isObj(v.candidate)) return null;
    const c = v.candidate;
    if (typeof c.candidate !== 'string' || c.candidate.length > MAX_CANDIDATE) return null;
    const candidateStr: string = c.candidate;
    return {
      kind: 'ice',
      epoch,
      candidate: {
        candidate: candidateStr,
        sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid : null,
        sdpMLineIndex: typeof c.sdpMLineIndex === 'number' ? c.sdpMLineIndex : null,
        usernameFragment: typeof c.usernameFragment === 'string' ? c.usernameFragment : null,
      } satisfies IceCandidateInit,
    };
  }
  return null;
}

export function parseGuestPayload(raw: unknown): GuestPayload | null {
  if (!isObj(raw) || raw.v !== WIRE_VERSION) return null;
  if (!isStr(raw.reqId, MAX_REQ_ID) || !isStr(raw.senderId, MAX_ID)) return null;
  if (raw.op !== 'peek' && raw.op !== 'accept' && raw.op !== 'decline') return null;
  const out: GuestPayload = { v: 1, reqId: raw.reqId, senderId: raw.senderId, op: raw.op };
  if (typeof raw.alias === 'string') out.alias = raw.alias.slice(0, 100);
  if (typeof raw.block === 'boolean') out.block = raw.block;
  return out;
}

export function parseHostReply(raw: unknown): HostReply | null {
  if (!isObj(raw) || raw.v !== WIRE_VERSION) return null;
  if (!isStr(raw.to, MAX_ID) || !isStr(raw.senderId, MAX_ID) || !isStr(raw.reqId, MAX_REQ_ID)) return null;
  const base = { v: 1 as const, to: raw.to, senderId: raw.senderId, reqId: raw.reqId };
  switch (raw.t) {
    case 'peeked': {
      if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return null;
      const inviterAlias = typeof raw.inviterAlias === 'string' ? raw.inviterAlias.slice(0, 24) : null;
      return { ...base, t: 'peeked', expiresAt: raw.expiresAt, inviterAlias };
    }
    case 'invalid': {
      if (typeof raw.reason !== 'string' || !INVALID_REASONS.includes(raw.reason as InviteInvalidReason)) return null;
      const out: HostReply = { ...base, t: 'invalid', reason: raw.reason as InviteInvalidReason };
      if (typeof raw.retryAfterMs === 'number' && Number.isFinite(raw.retryAfterMs) && raw.retryAfterMs > 0) out.retryAfterMs = raw.retryAfterMs;
      return out;
    }
    case 'accepted': {
      if (!isStr(raw.sessionId, MAX_ID) || !isStr(raw.resumeKey, MAX_ID)) return null;
      if (raw.role !== 'caller' && raw.role !== 'callee') return null;
      const peerAlias = typeof raw.peerAlias === 'string' ? raw.peerAlias.slice(0, 24) : null;
      return { ...base, t: 'accepted', sessionId: raw.sessionId, resumeKey: raw.resumeKey, role: raw.role, peerAlias };
    }
    case 'ok':
      return { ...base, t: 'ok' };
    default:
      return null;
  }
}

export function parseSignalBroadcast(raw: unknown): SignalBroadcast | null {
  if (!isObj(raw) || raw.v !== WIRE_VERSION) return null;
  if (!isStr(raw.senderId, MAX_ID) || !isStr(raw.sessionId, MAX_ID)) return null;
  const data = parseSignalPayload(raw.data);
  if (!data) return null;
  return { v: 1, senderId: raw.senderId, sessionId: raw.sessionId, data };
}

export function parseControlBroadcast(raw: unknown): ControlBroadcast | null {
  if (!isObj(raw) || raw.v !== WIRE_VERSION) return null;
  if (!isStr(raw.senderId, MAX_ID) || !isStr(raw.sessionId, MAX_ID)) return null;
  if (raw.t !== 'close') return null;
  return { v: 1, senderId: raw.senderId, sessionId: raw.sessionId, t: 'close' };
}

/** Realtime Presence 메타(채널마다 하나) */
export interface PresenceMeta {
  clientId?: string;
  role?: Role;
  alias?: string | null;
  expiresAt?: number;
  protocol?: number;
}

export function parsePresenceMeta(raw: unknown): PresenceMeta {
  if (!isObj(raw)) return {};
  const out: PresenceMeta = {};
  if (isStr(raw.clientId, MAX_ID)) out.clientId = raw.clientId;
  if (raw.role === 'caller' || raw.role === 'callee') out.role = raw.role;
  if (typeof raw.alias === 'string') out.alias = raw.alias.slice(0, 24);
  else if (raw.alias === null) out.alias = null;
  if (typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt)) out.expiresAt = raw.expiresAt;
  if (typeof raw.protocol === 'number') out.protocol = raw.protocol;
  return out;
}
