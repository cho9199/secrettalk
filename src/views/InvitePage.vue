<script setup lang="ts">
import DisplayNameField from '@/components/DisplayNameField.vue';
import { displayName } from '@/stores/displayName';
import { computed } from 'vue';
import { IonButton, IonContent, IonPage, IonSpinner } from '@ionic/vue';
import { useRuntime } from '@/app/runtime';
import { formatRemaining, useNow } from '@/lib/useNow';
import { useInviteStore } from '@/modules/invite/inviteStore';

const { controller } = useRuntime();
const invite = useInviteStore();
const now = useNow();

const inc = computed(() => invite.incoming);
const remainingMs = computed(() => (inc.value?.expiresAt ? inc.value.expiresAt - now.value : 0));
const expired = computed(() => inc.value?.status === 'ready' && remainingMs.value <= 0);
const who = computed(() => inc.value?.inviterAlias ?? '상대');

const REASON: Record<string, string> = {
  not_found: '이미 사용되었거나 취소된 초대예요.',
  expired: '초대가 만료되었어요. 상대에게 새 링크를 요청해 주세요.',
  blocked: '차단한 상대의 초대예요.',
  self_invite: '내가 만든 초대는 내 기기에서 수락할 수 없어요.',
  rate_limited: '시도가 너무 많아요. 잠시 후 다시 해 주세요.',
  unreachable: '서버에 연결하지 못했어요.',
  timeout: '서버에 연결하지 못했어요.',
  closed: '서버와 연결이 끊겼어요.',
};
</script>

<template>
  <ion-page>
    <ion-content :fullscreen="true">
      <div v-if="inc" class="vc-wrap">
        <template v-if="inc.status === 'peeking' || inc.status === 'accepting'">
          <h1 class="vc-title">{{ inc.status === 'peeking' ? '초대를 확인하는 중' : '연결하는 중' }}</h1>
          <ion-spinner name="dots" />
        </template>

        <template v-else-if="inc.status === 'ready'">
          <div class="vanish-track"><div class="vanish" :style="{ transform: `scaleX(${Math.min(1, Math.max(0, remainingMs / 600000))})` }"></div></div>
          <h1 class="vc-title">{{ who }}님이 대화를 요청했어요</h1>
          <p class="vc-lede">수락하기 전에는 어떤 연결도 만들어지지 않아요. 수락하면 두 기기가 직접 연결되고, 대화는 어디에도 저장되지 않습니다.</p>
          <p class="left">남은 시간 {{ formatRemaining(remainingMs) }}</p>

          <display-name-field />
          <ion-button expand="block" :disabled="expired || !displayName.trim()" @click="controller.acceptInvite()">수락하고 대화 시작</ion-button>
          <ion-button expand="block" fill="outline" @click="controller.declineInvite(false)">거절</ion-button>
          <ion-button expand="block" fill="clear" color="danger" @click="controller.declineInvite(true)">거절하고 이 상대 차단</ion-button>
          <ion-button expand="block" fill="clear" @click="controller.dismissIncoming()">나중에 (아무것도 하지 않음)</ion-button>
          <p class="vc-note">차단하면 상대는 거절과 구분할 수 없고, 이 앱을 다시 켜기 전까지 같은 상대의 초대를 열 수 없어요.</p>
        </template>

        <template v-else>
          <h1 class="vc-title">초대를 열 수 없어요</h1>
          <p class="vc-lede">{{ REASON[inc.invalidReason ?? ''] ?? '초대를 처리하지 못했어요.' }}<template v-if="inc.retryAfterMs"> ({{ Math.ceil(inc.retryAfterMs / 1000) }}초 후 재시도)</template></p>
          <ion-button expand="block" @click="controller.dismissIncoming()">닫기</ion-button>
        </template>
      </div>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.left {
  margin: 0 0 1rem;
  color: var(--vc-ember);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
</style>
