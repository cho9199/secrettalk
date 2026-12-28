<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { IonButton, IonContent, IonFooter, IonHeader, IonIcon, IonInput, IonPage, IonTextarea, IonToolbar, alertController, toastController } from '@ionic/vue';
import { send } from 'ionicons/icons';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { useRuntime } from '@/app/runtime';
import DisplayNameField from '@/components/DisplayNameField.vue';
import { displayName } from '@/stores/displayName';
import { enterGroup, group, leaveGroup, sendGroup } from '@/modules/group/groupChat';

const { config, controller } = useRuntime();
const router = useRouter();
const code = ref('');
const text = ref('');
const content = ref<InstanceType<typeof IonContent> | null>(null);
const active = computed(() => !!group.key);
async function toast(message: string) {
  await (await toastController.create({ message, duration: 2200, position: 'top' })).present();
}
function create() { if (displayName.value.trim()) enterGroup(config.signalingUrl, { t: 'create', name: displayName.value }); }
function join() {
  if (displayName.value.trim() && code.value.trim()) enterGroup(config.signalingUrl, { t: 'join', name: displayName.value, code: code.value.trim() });
}
async function copy() {
  try { await controller.copyText(group.code); await toast('방 코드만 복사했어요.'); }
  catch { await toast('복사하지 못했어요.'); }
}
function submit() {
  if (sendGroup(text.value)) text.value = '';
  else void toast('연결을 확인해 주세요.');
}
function keydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
}
async function exit() {
  if (!active.value) { leaveGroup(); await router.replace('/home'); return; }
  const a = await alertController.create({
    header: '그룹에서 나갈까요?',
    message: '이 기기의 그룹 대화 내용이 지워집니다.',
    buttons: [{ text: '계속 대화', role: 'cancel' }, { text: '나가기', role: 'destructive', handler: () => {
      leaveGroup(); text.value = ''; void router.replace('/home');
    } }],
  });
  await a.present();
}
onBeforeRouteLeave(() => !group.key && !group.connecting);
watch(() => group.messages.length, async () => { await nextTick(); content.value?.$el.scrollToBottom?.(150); });
</script>

<template>
  <ion-page>
    <ion-header><ion-toolbar>
      <div class="bar"><strong>그룹 채팅</strong><ion-button fill="clear" @click="exit">{{ active ? '나가기' : '뒤로' }}</ion-button></div>
    </ion-toolbar></ion-header>
    <ion-content ref="content">
      <div v-if="!active" class="vc-wrap">
        <h1 class="vc-title">최대 10명 그룹 채팅</h1>
        <p class="vc-lede">이름을 입력하고 방을 만들거나 받은 방 코드로 참여하세요.</p>
        <display-name-field />
        <ion-button expand="block" :disabled="group.connecting || !displayName.trim()" @click="create">그룹 만들기</ion-button>
        <section class="vc-section">
          <h2>그룹 참여</h2>
          <ion-input v-model="code" class="vc-field" placeholder="방 코드만 입력" :spellcheck="false" autocapitalize="off" />
          <ion-button expand="block" fill="outline" :disabled="group.connecting || !displayName.trim() || !code.trim()" @click="join">참여하기</ion-button>
        </section>
        <p v-if="group.connecting">서버에 연결하는 중…</p>
        <p v-if="group.error" role="alert">{{ group.error }}</p>
        <p class="vc-note">그룹 메시지는 실시간 전달을 위해 서버를 거칩니다. 서버에 대화 기록을 저장하지 않습니다.</p>
      </div>
      <div v-else class="vc-wrap">
        <p class="vc-note">참여 {{ group.members.length }}/10명 · {{ group.connected ? '연결됨' : '다시 연결하는 중' }}</p>
        <p class="vc-note">{{ group.members.map(m => m.name + (m.online ? '' : ' (오프라인)')).join(', ') }}</p>
        <ion-button size="small" fill="outline" @click="copy">방 코드 복사</ion-button>
        <div v-for="m in group.messages" :key="m.senderId + m.id" class="message" :class="{ mine: m.senderId === group.id }">
          <small>{{ m.senderId === group.id ? '나' : m.name }}</small>
          <span>{{ m.text }}</span>
        </div>
      </div>
    </ion-content>
    <ion-footer v-if="active"><div class="composer">
      <ion-textarea v-model="text" class="vc-field input" placeholder="메시지" :auto-grow="true" :rows="1" :maxlength="4000" @keydown="keydown" />
      <ion-button aria-label="보내기" :disabled="!group.connected || !text.trim()" @click="submit"><ion-icon slot="icon-only" :icon="send" /></ion-button>
    </div></ion-footer>
  </ion-page>
</template>

<style scoped>
.bar, .composer { display: flex; align-items: center; justify-content: space-between; gap: .5rem; padding: .5rem 1rem; }
.input { flex: 1; }
.message { display: flex; flex-direction: column; align-items: flex-start; margin: .75rem 0; }
.message.mine { align-items: flex-end; }
.message small { color: var(--vc-muted); }
.message span { background: var(--vc-paper); padding: .5rem .75rem; border-radius: 12px; max-width: 82%; white-space: pre-wrap; overflow-wrap: anywhere; }
.mine span { background: var(--vc-teal); color: white; }
</style>
