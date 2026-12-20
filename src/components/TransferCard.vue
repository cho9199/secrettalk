<script setup lang="ts">
import { computed } from 'vue';
import { IonButton, IonProgressBar } from '@ionic/vue';
import { formatBytes } from '@/lib/useNow';
import type { TransferItem } from '@/modules/fileTransfer/types';

const props = defineProps<{ item: TransferItem }>();
const emit = defineEmits<{ (e: 'accept'): void; (e: 'reject'): void; (e: 'cancel'): void; (e: 'export'): void; (e: 'discard'): void }>();

const STATE_TEXT: Record<string, string> = {
  queued: '대기 중',
  offered: '상대의 수락을 기다리는 중',
  'awaiting-accept': '받으시겠어요?',
  transferring: '전송 중',
  received: '받음 · 임시 보관 중',
  sent: '보냄',
  rejected: '거절됨',
  cancelled: '취소됨',
  failed: '실패',
  exported: '저장 요청함 · 곧 임시 파일 삭제',
  discarded: '삭제됨',
};
const ERROR_TEXT: Record<string, string> = { too_large: '20MB를 넘는 파일', cache_full: '임시 보관 공간 부족', stalled: '전송이 멈춤', channel_closed: '연결이 끊김', protocol: '전송 오류', write_error: '임시 저장 실패', no_ack: '상대가 완료를 확인하지 않음' };

const label = computed(() => STATE_TEXT[props.item.state] + (props.item.error ? ` · ${ERROR_TEXT[props.item.error] ?? props.item.error}` : ''));
const progress = computed(() => (props.item.size ? props.item.transferred / props.item.size : 1));
const showBar = computed(() => props.item.state === 'transferring');
</script>

<template>
  <article class="card" :class="item.direction">
    <div class="meta">
      <strong class="name">{{ item.name }}</strong>
      <span class="size">{{ formatBytes(item.size) }}</span>
    </div>
    <p class="state">{{ item.direction === 'in' ? '받는 파일' : '보내는 파일' }} · {{ label }}</p>
    <ion-progress-bar v-if="showBar" :value="progress" />
    <div class="actions">
      <ion-button v-if="item.state === 'awaiting-accept'" size="small" @click="emit('accept')">받기</ion-button>
      <ion-button v-if="item.state === 'awaiting-accept'" size="small" fill="outline" @click="emit('reject')">거절</ion-button>
      <ion-button v-if="item.direction === 'out' && ['queued', 'offered', 'transferring'].includes(item.state)" size="small" fill="outline" color="danger" @click="emit('cancel')">취소</ion-button>
      <ion-button v-if="item.state === 'received'" size="small" @click="emit('export')">저장·열기</ion-button>
      <ion-button v-if="item.state === 'received'" size="small" fill="outline" color="danger" @click="emit('discard')">지금 삭제</ion-button>
    </div>
  </article>
</template>

<style scoped>
.card {
  margin: 0.625rem 0;
  padding: 0.75rem 0.875rem;
  background: var(--vc-paper);
  border-left: 3px solid var(--vc-line);
}
.card.out {
  border-left-color: var(--vc-teal);
}
.meta {
  display: flex;
  justify-content: space-between;
  gap: 0.75rem;
}
.name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.9375rem;
}
.size,
.state {
  color: var(--vc-muted);
  font-size: 0.8125rem;
}
.state {
  margin: 0.25rem 0 0.5rem;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}
.actions:empty {
  display: none;
}
</style>
