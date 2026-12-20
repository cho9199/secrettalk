import { TOKEN_PATTERN } from '@shared/protocol';

export interface InviteLinks {
  /** myapp://invite?token=... */
  deepLink: string;
  /** https://landing/i/<token> (설정된 경우). 크롤러가 열어도 소비되지 않는 정적 랜딩 */
  webLink: string | null;
  /** QR 에 넣을 값: https 랜딩이 있으면 그것(일반 카메라 앱 호환), 없으면 딥링크 */
  qrPayload: string;
}

export interface LinkOptions {
  scheme: string;
  landingBaseUrl: string | null;
}

export function buildInviteLinks(token: string, opts: LinkOptions): InviteLinks {
  if (!TOKEN_PATTERN.test(token)) throw new Error('invalid token');
  const deepLink = `${opts.scheme}://invite?token=${token}`;
  const webLink = opts.landingBaseUrl ? `${opts.landingBaseUrl.replace(/\/+$/, '')}/i/${token}` : null;
  return { deepLink, webLink, qrPayload: webLink ?? deepLink };
}

/** 딥링크/https 랜딩 URL/토큰 문자열에서 토큰만 추출. 형식이 틀리면 null. 이 함수는 어떤 네트워크 호출도 하지 않는다. */
export function parseInviteInput(input: string, opts: Pick<LinkOptions, 'scheme'>): string | null {
  const raw = input.trim();
  if (TOKEN_PATTERN.test(raw)) return raw;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  let candidate: string | null = null;
  if (u.protocol === `${opts.scheme}:`) {
    if (u.hostname === 'invite' || u.pathname.replace(/^\/+/, '') === 'invite') candidate = u.searchParams.get('token');
  } else if (u.protocol === 'https:' || u.protocol === 'http:') {
    const m = /^\/i\/([^/]+)\/?$/.exec(u.pathname);
    candidate = m ? m[1] : null;
  }
  return candidate && TOKEN_PATTERN.test(candidate) ? candidate : null;
}
