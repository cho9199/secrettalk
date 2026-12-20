import type { C2S, SignalPayload } from '../../shared/protocol';

const MAX_ID = 64;
/** resumeKey 는 (sessionId, role) HMAC 서명 토큰이다(약 70자) */
const MAX_RESUME_KEY = 128;
const MAX_SDP = 20_000;
const MAX_CANDIDATE = 2_000;

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 표시용 별칭: 제어문자 제거, 24자(코드포인트) 제한. 비면 null */
export function sanitizeAlias(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = Array.from(v.replace(/[\p{C}\u2028\u2029]/gu, '').trim()).slice(0, 24).join('');
  return cleaned.length > 0 ? cleaned : null;
}

export function parseSignal(v: unknown): SignalPayload | null {
  if (!isObj(v)) return null;
  const epoch = v.epoch;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0 || epoch > 1_000_000) return null;
  if (v.kind === 'offer' || v.kind === 'answer') {
    if (!isStr(v.sdp, MAX_SDP)) return null;
    return { kind: v.kind, epoch, sdp: v.sdp };
  }
  if (v.kind === 'ice') {
    if (v.candidate === null) return { kind: 'ice', epoch, candidate: null };
    if (!isObj(v.candidate) || typeof v.candidate.candidate !== 'string' || v.candidate.candidate.length > MAX_CANDIDATE) return null;
    const c = v.candidate;
    return {
      kind: 'ice',
      epoch,
      candidate: {
        candidate: c.candidate as string,
        sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid : null,
        sdpMLineIndex: typeof c.sdpMLineIndex === 'number' ? c.sdpMLineIndex : null,
        usernameFragment: typeof c.usernameFragment === 'string' ? c.usernameFragment : null,
      },
    };
  }
  return null;
}

/** 알려진 필드만 복사해 반환한다(미지의 필드는 버림). 실패 시 null. */
export function parseC2S(raw: string): C2S | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(m) || typeof m.t !== 'string') return null;
  const reqId = m.reqId;
  switch (m.t) {
    case 'ping':
      return { t: 'ping' };
    case 'invite.create':
      return isStr(reqId, 32) ? { t: 'invite.create', reqId, alias: typeof m.alias === 'string' ? m.alias.slice(0, 100) : undefined } : null;
    case 'invite.peek':
    case 'invite.revoke':
      return isStr(reqId, 32) && isStr(m.token, MAX_ID) ? { t: m.t, reqId, token: m.token } : null;
    case 'invite.accept':
      return isStr(reqId, 32) && isStr(m.token, MAX_ID)
        ? { t: 'invite.accept', reqId, token: m.token, alias: typeof m.alias === 'string' ? m.alias.slice(0, 100) : undefined }
        : null;
    case 'invite.decline':
      return isStr(reqId, 32) && isStr(m.token, MAX_ID) ? { t: 'invite.decline', reqId, token: m.token, block: m.block === true } : null;
    case 'session.resume':
      return isStr(reqId, 32) && isStr(m.sessionId, MAX_ID) && isStr(m.resumeKey, MAX_RESUME_KEY)
        ? { t: 'session.resume', reqId, sessionId: m.sessionId, resumeKey: m.resumeKey }
        : null;
    case 'session.close':
      return isStr(m.sessionId, MAX_ID) ? { t: 'session.close', sessionId: m.sessionId } : null;
    case 'signal': {
      const data = parseSignal(m.data);
      return isStr(m.sessionId, MAX_ID) && data ? { t: 'signal', sessionId: m.sessionId, data } : null;
    }
    default:
      return null;
  }
}
