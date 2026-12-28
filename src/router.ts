import { createRouter, createWebHistory } from '@ionic/vue-router';
import type { RouteRecordRaw } from 'vue-router';
import { useSessionStore } from '@/stores/session';

/**
 * 화면은 세션 단계(phase)가 결정한다. URL 에 토큰/대화 정보를 싣지 않는다.
 * 직접 접근 방지용 가드: 해당 단계가 아니면 홈으로.
 */
const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/home' },
  { path: '/home', component: () => import('@/views/HomePage.vue') },
  { path: '/group', component: () => import('@/views/GroupPage.vue') },
  { path: '/invite', component: () => import('@/views/InvitePage.vue'), meta: { phases: ['incoming'] } },
  { path: '/chat', component: () => import('@/views/ChatPage.vue'), meta: { phases: ['negotiating', 'connected', 'reconnecting'] } },
];

export const router = createRouter({ history: createWebHistory(), routes });

router.beforeEach((to) => {
  const phases = to.meta.phases as string[] | undefined;
  if (phases && !phases.includes(useSessionStore().phase)) return '/home';
});

export function routeForPhase(phase: string): string {
  if (phase === 'incoming') return '/invite';
  if (phase === 'negotiating' || phase === 'connected' || phase === 'reconnecting') return '/chat';
  return '/home';
}
