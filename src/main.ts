import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { IonicVue } from '@ionic/vue';

import '@ionic/vue/css/core.css';
import '@ionic/vue/css/normalize.css';
import '@ionic/vue/css/structure.css';
import '@ionic/vue/css/typography.css';
import '@/theme/theme.css';

import App from './App.vue';
import { router } from './router';
import { RUNTIME_KEY, createRuntime } from '@/app/runtime';
import { registerDeepLinks } from '@/modules/invite/deepLink';

async function bootstrap() {
  // Pinia: 영속화 플러그인 없이 인메모리로만 사용한다 (대화 상태는 프로세스 종료와 함께 소멸).
  const pinia = createPinia();
  const app = createApp(App).use(IonicVue).use(pinia).use(router);

  const runtime = createRuntime();
  app.provide(RUNTIME_KEY, runtime);

  // 이전 실행(강제 종료 포함)이 남긴 임시 파일 제거. 대화/세션 복구는 존재하지 않는다.
  await runtime.controller.bootCleanup();
  await runtime.lifecycle.start();
  await registerDeepLinks((url) => runtime.controller.handleDeepLink(url));

  await router.isReady();
  app.mount('#app');
}

void bootstrap();
