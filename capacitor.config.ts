import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.cho.chat',
  appName: '시크릿톡',
  webDir: 'dist',
  server: { androidScheme: 'https' },
  // 푸시 플러그인은 MVP에서 포함하지 않는다. 도입 시 shared/push.ts 의 고정 페이로드만 사용할 것.
};

export default config;
