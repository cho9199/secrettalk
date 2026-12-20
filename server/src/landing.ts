import { TOKEN_PATTERN } from '../../shared/protocol';

/**
 * 공유 링크(https://host/i/<token>)의 정적 랜딩 페이지.
 *
 * 링크 미리보기 크롤러/메신저 프리페처가 이 URL을 GET 해도 토큰이 소비되지 않도록,
 * 이 모듈은 토큰 저장소에 접근하지 않는다(문자열 형식만 검증해 링크로 옮긴다).
 * 소비는 앱 안에서 사용자가 "수락"을 눌렀을 때의 WebSocket `invite.accept` 에서만 일어난다.
 */
export function renderLanding(token: string, appScheme: string): string {
  if (!TOKEN_PATTERN.test(token)) throw new Error('invalid token format');
  const deepLink = `${appScheme}://invite?token=${token}`;
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<meta name="referrer" content="no-referrer">
<title>대화 초대</title>
<style>body{font:16px/1.6 system-ui,'Apple SD Gothic Neo','Noto Sans KR',sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#e8eded;color:#23302f}
main{max-width:22rem;padding:2rem}a.btn{display:block;margin-top:1.5rem;padding:.9rem 1rem;border-radius:.5rem;background:#1f4a52;color:#fff;text-align:center;text-decoration:none;font-weight:600}
p{margin:.5rem 0}small{color:#5b6b6a}</style></head>
<body><main>
<h1>대화에 초대되었습니다</h1>
<p>이 페이지를 연 것만으로는 초대가 수락되지 않습니다.</p>
<a class="btn" href="${deepLink}">앱에서 초대 확인하기</a>
<p><small>앱이 없다면 먼저 설치한 뒤 이 링크를 다시 열어주세요. 초대는 짧은 시간 후 만료됩니다.</small></p>
</main></body></html>`;
}

export const LANDING_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
} as const;
