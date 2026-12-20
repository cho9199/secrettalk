/**
 * STUN/TURN 설정 주입 지점.
 *  - 기본: 빌드 시 VITE_ICE_SERVERS(JSON) 사용
 *  - 런타임 교체: setIceServersProvider(async () => fetchShortLivedTurnCredentials())
 * TURN 자격증명은 코드/저장소에 넣지 말고 단기 토큰을 발급하는 provider 를 권장한다.
 */
export type IceServersProvider = () => RTCIceServer[] | Promise<RTCIceServer[]>;

const DEV_FALLBACK: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

function fromEnv(): RTCIceServer[] {
  const raw = import.meta.env.VITE_ICE_SERVERS;
  if (!raw) {
    console.warn('[ice] VITE_ICE_SERVERS 미설정: 개발용 공개 STUN 사용 (운영에서는 자체 STUN/TURN 지정)');
    return DEV_FALLBACK;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('VITE_ICE_SERVERS must be a JSON array');
  return parsed as RTCIceServer[];
}

let provider: IceServersProvider = fromEnv;

export function setIceServersProvider(p: IceServersProvider): void {
  provider = p;
}

export async function resolveIceServers(): Promise<RTCIceServer[]> {
  return await provider();
}
