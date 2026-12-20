<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { IonButton, IonContent, IonFooter, IonHeader, IonIcon, IonPage, IonTextarea, IonToolbar, alertController, onIonViewDidEnter, toastController } from '@ionic/vue';
import { attach, send } from 'ionicons/icons';
import { useRuntime } from '@/app/runtime';
import TransferCard from '@/components/TransferCard.vue';
import { admob } from '@/modules/ads/admobService';
import { useTransferStore } from '@/modules/fileTransfer/transferStore';
import { FileTooLargeError } from '@/modules/fileTransfer/fileTransferService';
import { TransportError } from '@/modules/webrtc/peerSession';
import { useChatStore } from '@/stores/chat';
import { useSessionStore } from '@/stores/session';

const { controller, config } = useRuntime();
const session = useSessionStore();
const chat = useChatStore();
const transfers = useTransferStore();

const text = ref('');
const content = ref<InstanceType<typeof IonContent> | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

// 12/22 AdMob 활성화 시에만 동작한다. 현재(VITE_ADMOB_ENABLED=false)는 no-op.
// 대화방은 광고 없이 깔끔하게 유지: 배너를 숨기고, 사용자가 '나가기'를 누를 때 쓸 전면 광고만 미리 로드해 둔다.
onIonViewDidEnter(() => {
  void admob.hideBanner();
  void admob.prepareInterstitial();
});

const status = computed(() => {
  if (session.phase === 'negotiating') return { label: '연결하는 중…', live: false };
  if (!session.peerOnline) return { label: '상대 연결이 끊겼어요', live: false };
  if (session.phase === 'reconnecting') return { label: '다시 연결하는 중…', live: false };
  if (session.peerAway) return { label: '상대가 앱을 벗어났어요', live: false };
  return { label: '연결됨 · 기기끼리 직접 통신', live: true };
});
const canSend = computed(() => session.phase === 'connected');

async function toast(message: string) {
  await (await toastController.create({ message, duration: 2400, position: 'top' })).present();
}

watch(
  () => [chat.messages.length, transfers.items.length],
  async () => {
    await nextTick();
    content.value?.$el.scrollToBottom?.(150);
  },
);

function onSend() {
  try {
    controller.sendMessage(text.value);
    text.value = '';
  } catch (e) {
    toast(e instanceof TransportError ? '지금은 보낼 수 없어요. 연결을 확인하는 중이에요.' : '메시지를 보내지 못했어요.');
  }
}

/** 한글 IME 조합 중의 Enter 는 전송하지 않는다 */
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    onSend();
  }
}

function onPick(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // 같은 파일을 다시 고를 수 있게
  if (!file) return;
  try {
    controller.attachFile(file);
  } catch (e) {
    toast(e instanceof FileTooLargeError ? `파일은 ${Math.floor(config.fileMaxBytes / 1024 / 1024)}MB까지 보낼 수 있어요.` : '파일을 보낼 수 없어요.');
  }
}

async function leaveAndPurge() {
  try {
    await controller.leave();
  } finally {
    // 사용자가 '나가기 → 끝내고 삭제'를 직접 눌렀을 때만 전면 광고를 노출한다.
    // (상대 퇴장 peer-left · 연결 실패 · 오류 종료에는 호출하지 않는다)
    void admob.showInterstitial();
  }
}

async function confirmLeave() {
  const a = await alertController.create({
    header: '대화를 끝낼까요?',
    message: '대화 내용과 받은 파일이 이 기기에서 모두 삭제되고, 되돌릴 수 없어요.',
    buttons: [
      { text: '계속 대화', role: 'cancel' },
      { text: '끝내고 삭제', role: 'destructive', handler: () => void leaveAndPurge() },
    ],
  });
  await a.present();
}

async function exportFile(id: number) {
  try {
    await controller.exportFile(id);
  } catch {
    toast('파일을 열지 못했어요.');
  }
}
</script>

<template>
  <ion-page>
    <ion-header class="ion-no-border">
      <ion-toolbar>
        <div class="bar">
          <div>
            <strong>{{ session.peerAlias ?? '상대' }}</strong>
            <div class="status" :class="{ live: status.live }" role="status">{{ status.label }}</div>
          </div>
          <ion-button fill="clear" color="danger" @click="confirmLeave">나가기</ion-button>
        </div>
      </ion-toolbar>
    </ion-header>

    <ion-content ref="content" :fullscreen="true">
      <div class="vc-wrap list">
        <p v-if="!chat.messages.length && !transfers.items.length" class="vc-note empty">첫 메시지를 보내 보세요. 이 대화는 나가기를 누르면 사라져요.</p>

        <div v-for="m in chat.messages" :key="m.id" class="msg" :class="m.from">
          <span class="bubble">{{ m.text }}</span>
        </div>

        <TransferCard
          v-for="t in transfers.items"
          :key="t.key"
          :item="t"
          @accept="controller.acceptFile(t.id)"
          @reject="controller.rejectFile(t.id)"
          @cancel="controller.cancelFile(t.id)"
          @export="exportFile(t.id)"
          @discard="controller.discardFile(t.id)"
        />
      </div>
    </ion-content>

    <ion-footer class="ion-no-border">
      <div class="composer">
        <input ref="fileInput" type="file" hidden @change="onPick" />
        <ion-button fill="clear" aria-label="파일 첨부" :disabled="!canSend" @click="fileInput?.click()"><ion-icon slot="icon-only" :icon="attach" /></ion-button>
        <ion-textarea v-model="text" class="vc-field input" placeholder="메시지" :auto-grow="true" :rows="1" :maxlength="config.maxMessageChars" @keydown="onKeydown" />
        <ion-button aria-label="보내기" :disabled="!canSend || !text.trim()" @click="onSend"><ion-icon slot="icon-only" :icon="send" /></ion-button>
      </div>
    </ion-footer>
  </ion-page>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 0.5rem 0 1.25rem;
}
.status {
  color: var(--vc-muted);
  font-size: 0.8125rem;
}
.status.live {
  color: var(--vc-teal);
}
.list {
  display: flex;
  flex-direction: column;
}
.empty {
  margin: 2rem 0;
}
.msg {
  display: flex;
  margin: 0.25rem 0;
}
.msg.me {
  justify-content: flex-end;
}
.bubble {
  max-width: 82%;
  padding: 0.5rem 0.75rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 0.9688rem;
  line-height: 1.5;
}
/* 발화 방향의 모서리만 각지게 */
.me .bubble {
  background: var(--vc-teal);
  color: #fff;
  border-radius: 14px 14px 2px 14px;
}
.peer .bubble {
  background: var(--vc-paper);
  border-radius: 14px 14px 14px 2px;
}
.composer {
  display: flex;
  align-items: flex-end;
  gap: 0.25rem;
  padding: 0.5rem 0.5rem calc(0.5rem + env(safe-area-inset-bottom));
  background: var(--vc-fog);
}
.input {
  flex: 1;
  min-height: 2.5rem;
}
</style>
