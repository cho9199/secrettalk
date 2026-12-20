import { describe, expect, it } from 'vitest';
import { buildInviteLinks, parseInviteInput } from '@/modules/invite/inviteLinks';

const TOKEN = 'abcdefghijklmnopqrstuv'; // 22자
const opts = { scheme: 'myapp', landingBaseUrl: 'https://chat.example.com/' };

describe('invite links', () => {
  it('딥링크와 https 랜딩 링크를 만들고, QR 은 일반 카메라 앱이 열 수 있는 https 를 우선한다', () => {
    const l = buildInviteLinks(TOKEN, opts);
    expect(l.deepLink).toBe(`myapp://invite?token=${TOKEN}`);
    expect(l.webLink).toBe(`https://chat.example.com/i/${TOKEN}`);
    expect(l.qrPayload).toBe(l.webLink);
    expect(buildInviteLinks(TOKEN, { scheme: 'myapp', landingBaseUrl: null }).qrPayload).toBe(l.deepLink);
  });

  it('딥링크 / https 링크 / 토큰 문자열에서 토큰을 추출한다', () => {
    expect(parseInviteInput(`myapp://invite?token=${TOKEN}`, opts)).toBe(TOKEN);
    expect(parseInviteInput(`https://chat.example.com/i/${TOKEN}`, opts)).toBe(TOKEN);
    expect(parseInviteInput(`  ${TOKEN}  `, opts)).toBe(TOKEN);
  });

  it('형식이 다르거나 다른 스킴/경로면 null', () => {
    expect(parseInviteInput('myapp://invite?token=short', opts)).toBeNull();
    expect(parseInviteInput(`otherapp://invite?token=${TOKEN}`, opts)).toBeNull();
    expect(parseInviteInput(`myapp://settings?token=${TOKEN}`, opts)).toBeNull();
    expect(parseInviteInput(`https://x.example/profile/${TOKEN}`, opts)).toBeNull();
    expect(parseInviteInput('javascript:alert(1)', opts)).toBeNull();
    expect(parseInviteInput('', opts)).toBeNull();
    expect(() => buildInviteLinks('bad', opts)).toThrow();
  });
});
