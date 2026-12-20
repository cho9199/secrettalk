<script setup lang="ts">
import { useLifecycleStore } from '@/stores/lifecycle';
const lifecycle = useLifecycleStore();
</script>

<template>
  <!-- 백그라운드/비활성 진입 즉시 화면 전체를 덮어 앱 전환기 스냅샷에 대화가 남지 않게 한다 -->
  <div v-if="lifecycle.masked" class="mask" role="presentation">
    <div class="mark" aria-hidden="true"></div>
    <p>보호 중</p>
  </div>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 0.75rem;
  background: var(--vc-fog);
  color: var(--vc-muted);
  font-size: 0.9375rem;
}
.mark {
  width: 2.5rem;
  height: 2px;
  background: var(--vc-ember);
}
p {
  margin: 0;
}
</style>
