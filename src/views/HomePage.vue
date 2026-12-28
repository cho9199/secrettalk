<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { IonButton, IonContent, IonIcon, IonInput, IonPage, IonSpinner, onIonViewDidEnter, onIonViewWillLeave, toastController } from '@ionic/vue';
import { Share } from '@capacitor/share';
import { helpCircleOutline } from 'ionicons/icons';
import QRCode from 'qrcode';
import { useRuntime } from '@/app/runtime';
import DisplayNameField from '@/components/DisplayNameField.vue';
import { displayName } from '@/stores/displayName';
import { useRouter } from 'vue-router';
import UsageGuide from '@/components/UsageGuide.vue';
import { formatRemaining, useNow } from '@/lib/useNow';
import { admob } from '@/modules/ads/admobService';
import { BusyError, InviteCooldownError } from '@/modules/chat/chatController';
import { useInviteStore } from '@/modules/invite/inviteStore';
import { SignalingError } from '@/modules/signaling/signalingClient';
import { useSessionStore } from '@/stores/session';

const { controller } = useRuntime();
const router = useRouter();
const session = useSessionStore();
const invite = useInviteStore();
const now = useNow();

const busy = ref(false);
const pasted = ref('');
const qrSvg = ref('');
const totalMs = ref(1);
const guideOpen = ref(false);
const homeActive = ref(false);

// 12/22 AdMob 활성화 시에만 동작한다. 현재(VITE_ADMOB_ENABLED=false)는 no-op.
// 홈 화면 진입 시 하단 배너를 보여 주고, 다른 화면(대화방 등)으로 떠나면 숨긴다.
onIonViewDidEnter(() => {
  homeActive.value = true;
  if (!guideOpen.value) void admob.showBanner();
});
onIonViewWillLeave(() => {
  homeActive.value = false;
  guideOpen.value = false;
  void admob.hideBanner();
});

function openGuide() {
  guideOpen.value = true;
  void admob.hideBanner(); // 가이드 모달이 열려 있는 동안에는 하단 배너를 숨긴다
}

function onGuideClose() {
  guideOpen.value = false;
  if (homeActive.value) void admob.showBanner();
}

const hosted = computed(() => invite.hosted);
const remainingMs = computed(() => (hosted.value ? hosted.value.expiresAt - now.value : 0));
const ratio = computed(() => Math.min(1, Math.max(0, remainingMs.value / totalMs.value)));
const cooldownMs = computed(() => Math.max(0, invite.cooldownUntil - now.value));

watch(
  () => hosted.value?.token,
  async (token) => {
    qrSvg.value = '';
    if (!token || !hosted.value) return;
    totalMs.value = Math.max(1, hosted.value.expiresAt - Date.now());
    qrSvg.value = await QRCode.toString(hosted.value.qrPayload, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#1b4750', light: '#0000' } });
  },
  { immediate: true },
);

async function toast(message: string) {
  await (await toastController.create({ message, duration: 2400, position: 'bottom' })).present();
}

function describe(e: unknown): string {
  if (e instanceof InviteCooldownError) return `${Math.ceil(e.retryAfterMs / 1000)}초 뒤에 다시 초대할 수 있어요.`;
  if (e instanceof BusyError) return '이미 진행 중인 대화나 초대가 있어요.';
  if (e instanceof SignalingError) return e.code === 'cooldown' ? `잠시 후 다시 초대할 수 있어요.` : e.code === 'timeout' || e.code === 'closed' ? '서버에 연결하지 못했어요.' : '요청을 처리하지 못했어요.';
  if (e instanceof Error && e.message === 'invalid_link') return '초대 링크 형식이 올바르지 않아요.';
  return '서버에 연결하지 못했어요.';
}

async function createInvite() {
  if (!displayName.value.trim()) { await toast('내 이름을 입력해 주세요.'); return; }
  busy.value = true;
  try {
    session.clearNotice();
    await controller.createInvite();
  } catch (e) {
    await toast(describe(e));
  } finally {
    busy.value = false;
  }
}

async function openPasted() {
  if (!displayName.value.trim()) { await toast('내 이름을 입력해 주세요.'); return; }
  try {
    session.clearNotice();
    await controller.openInvite(pasted.value);
    pasted.value = '';
  } catch (e) {
    await toast(describe(e));
  }
}

async function shareLink() {
  const h = hosted.value;
  if (!h) return;
  const link = h.webLink ?? h.deepLink;
  try {
    if ((await Share.canShare()).value) {
      await Share.share({ url: link });
      return;
    }
  } catch {
    /* 공유 취소 → 복사로 대체하지 않는다 */
    return;
  }
  await copyLink();
}

async function copyLink() {
  const h = hosted.value;
  if (!h) return;
  try {
    await controller.copyText(h.webLink ?? h.deepLink);
    await toast('링크를 복사했어요. 대화가 끝나면 클립보드에서도 지워져요.');
  } catch {
    await toast('복사하지 못했어요.');
  }
}
</script>

<template>
  <ion-page>
    <ion-content :fullscreen="true">
      <div class="vc-wrap">
        <div class="home-top">
          <ion-button fill="outline" size="small" class="guide-open" @click="openGuide">
            <ion-icon slot="start" :icon="helpCircleOutline" aria-hidden="true" />
            사용 방법
          </ion-button>
        </div>

        <div v-if="session.notice" class="vc-notice" role="status">
          <span>{{ session.notice.text }}</span>
          <ion-button size="small" fill="clear" @click="session.clearNotice()">닫기</ion-button>
        </div>

        <!-- 초대 대기 -->
        <template v-if="hosted">
          <div class="vanish-track"><div class="vanish" :style="{ transform: `scaleX(${ratio})` }"></div></div>
          <h1 class="vc-title">상대가 수락하길 기다리는 중</h1>
          <p class="vc-lede">QR을 보여주거나 링크를 보내세요. 상대가 직접 수락해야 연결됩니다.</p>

          <div class="qr" v-html="qrSvg" aria-label="초대 QR 코드"></div>
          <p class="remaining">남은 시간 {{ formatRemaining(remainingMs) }}</p>

          <div class="row">
            <ion-button @click="shareLink">링크 보내기</ion-button>
            <ion-button fill="outline" @click="copyLink">링크 복사</ion-button>
          </div>
          <ion-button fill="clear" color="danger" @click="controller.cancelInvite()">초대 취소</ion-button>
          <p class="vc-note">초대는 10분 뒤 만료되고, 앱을 벗어나 연결이 끊기면 취소돼요.</p>
        </template>

        <!-- 시작 -->
        <template v-else>
          <h1 class="vc-title">저장되지 않는 대화</h1>
          <p class="vc-lede">두 기기가 직접 연결되고, 대화와 파일은 서버나 기기 어디에도 남지 않아요. 대화는 나가기를 누를 때까지 유지됩니다.</p>

          <display-name-field />
          <ion-button expand="block" :disabled="busy || cooldownMs > 0 || !displayName.trim()" @click="createInvite">
            <ion-spinner v-if="busy" name="dots" />
            <template v-else>초대 만들기</template>
          </ion-button>
          <p v-if="cooldownMs > 0" class="vc-note">상대가 거절했어요. {{ Math.ceil(cooldownMs / 1000) }}초 뒤에 다시 초대할 수 있어요.</p>

          <ion-button expand="block" fill="outline" @click="router.push('/group')">그룹 채팅 · 최대 10명</ion-button>
          <section class="vc-section">
            <h2>받은 초대 링크 열기</h2>
            <ion-input v-model="pasted" class="vc-field" placeholder="링크를 붙여넣으세요" inputmode="url" autocapitalize="off" :spellcheck="false" @keyup.enter="openPasted" />
            <ion-button class="open" fill="outline" :disabled="!pasted.trim() || !displayName.trim()" @click="openPasted">확인하기</ion-button>
            <p class="vc-note">링크를 열어도 수락하기 전에는 아무 연결도 만들어지지 않아요. 카메라 앱으로 QR을 스캔해도 됩니다.</p>
          </section>
        </template>

        <UsageGuide :open="guideOpen" @close="onGuideClose" />
      </div>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.home-top {
  display: flex;
  justify-content: flex-end;
  margin: -0.25rem -0.5rem 0 0;
}
.guide-open {
  --color: var(--vc-teal);
  --border-color: var(--vc-line);
  --border-radius: 999px;
  --padding-start: 0.875rem;
  --padding-end: 0.875rem;
  font-size: 0.875rem;
  font-weight: 600;
}
.qr {
  width: min(16rem, 70vw);
  margin: 1.5rem 0 0.5rem;
  padding: 0.5rem;
  background: var(--vc-paper);
}
.qr :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
}
.remaining {
  margin: 0 0 1rem;
  font-variant-numeric: tabular-nums;
  color: var(--vc-ember);
  font-weight: 600;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.open {
  margin-top: 0.5rem;
}
</style>
