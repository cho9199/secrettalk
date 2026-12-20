export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const STEP = 0x8000; // 스택 오버플로 방지용 분할
  for (let i = 0; i < bytes.length; i += STEP) {
    bin += String.fromCharCode(...bytes.subarray(i, i + STEP));
  }
  return btoa(bin);
}

export function concatBytes(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export function randomId(bytes = 9): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return toBase64(a).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
