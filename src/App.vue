<script setup lang="ts">
import { watch } from 'vue';
import { useRouter } from 'vue-router';
import { IonApp, IonRouterOutlet } from '@ionic/vue';
import PrivacyMask from '@/components/PrivacyMask.vue';
import { routeForPhase } from '@/router';
import { useSessionStore } from '@/stores/session';

const router = useRouter();
const session = useSessionStore();

// 세션 단계 → 화면 이동 (파기로 idle 이 되면 항상 홈으로)
watch(
  () => session.phase,
  (phase) => {
    const target = routeForPhase(phase);
    if (router.currentRoute.value.path !== target) router.replace(target);
  },
  { immediate: true },
);
</script>

<template>
  <ion-app>
    <ion-router-outlet />
    <PrivacyMask />
  </ion-app>
</template>
