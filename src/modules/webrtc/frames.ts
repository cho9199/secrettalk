import { MAX_MESSAGE_CHARS } from '@/config/appConfig';

/**
 * RTCDataChannel 위의 애플리케이션 프레임.
 *  - 텍스트 프레임: JSON 제어/채팅 메시지
 *  - 바이너리 프레임: [u32 transferId][u32 seq][payload...]  (파일 청크)
 */
export type Frame =
  | { t: 'msg'; id: string; text: string; ts: number }
  | { t: 'presence'; s: 'away' | 'back' }
  | { t: 'bye' }
  | { t: 'file-offer'; id: number; name: string; size: number; mime: string }
  | { t: 'file-accept'; id: number }
  | { t: 'file-reject'; id: number }
  | { t: 'file-end'; id: number; chunks: number }
  | { t: 'file-done'; id: number }
  | { t: 'file-cancel'; id: number } // 송신자 → 수신자: 내가 보내던 id 중단
  | { t: 'file-abort'; id: number }; // 수신자 → 송신자: 상대가 보내던 id 수신 중단

export const CHUNK_HEADER_BYTES = 8;

export const encodeFrame = (f: Frame): string => JSON.stringify(f);

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseFrame(text: string): Frame | null {
  if (text.length > 16_384 + MAX_MESSAGE_CHARS * 2) return null;
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(m)) return null;
  const ID = 0x7fffffff;
  switch (m.t) {
    case 'msg':
      return typeof m.id === 'string' && m.id.length <= 64 && typeof m.text === 'string' && m.text.length > 0 && m.text.length <= MAX_MESSAGE_CHARS
        ? { t: 'msg', id: m.id, text: m.text, ts: typeof m.ts === 'number' ? m.ts : 0 }
        : null;
    case 'presence':
      return m.s === 'away' || m.s === 'back' ? { t: 'presence', s: m.s } : null;
    case 'bye':
      return { t: 'bye' };
    case 'file-offer':
      return isInt(m.id, 1, ID) && typeof m.name === 'string' && m.name.length <= 512 && isInt(m.size, 0, Number.MAX_SAFE_INTEGER) && typeof m.mime === 'string' && m.mime.length <= 128
        ? { t: 'file-offer', id: m.id, name: m.name, size: m.size, mime: m.mime }
        : null;
    case 'file-end':
      return isInt(m.id, 1, ID) && isInt(m.chunks, 0, 0x7fffffff) ? { t: 'file-end', id: m.id, chunks: m.chunks } : null;
    case 'file-accept':
    case 'file-reject':
    case 'file-done':
    case 'file-cancel':
    case 'file-abort':
      return isInt(m.id, 1, ID) ? { t: m.t, id: m.id } : null;
    default:
      return null;
  }
}

export function encodeChunk(id: number, seq: number, payload: ArrayBuffer): ArrayBuffer {
  const out = new Uint8Array(CHUNK_HEADER_BYTES + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, id);
  dv.setUint32(4, seq);
  out.set(new Uint8Array(payload), CHUNK_HEADER_BYTES);
  return out.buffer;
}

export function decodeChunk(buf: ArrayBuffer): { id: number; seq: number; payload: Uint8Array } | null {
  if (buf.byteLength < CHUNK_HEADER_BYTES) return null;
  const dv = new DataView(buf);
  return { id: dv.getUint32(0), seq: dv.getUint32(4), payload: new Uint8Array(buf, CHUNK_HEADER_BYTES) };
}

/** 피어가 보낸 파일명은 표시용으로만 쓰고, 디스크 경로에는 절대 사용하지 않는다. */
export function sanitizeFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\p{C}\u2028\u2029]/gu, '') // 제어문자·bidi 서식문자 제거
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .trim();
  return Array.from(cleaned).slice(0, 100).join('') || 'file';
}

export function sanitizeMime(raw: string): string {
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(raw) && raw.length <= 100 ? raw.toLowerCase() : 'application/octet-stream';
}
