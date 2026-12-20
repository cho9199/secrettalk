<script setup lang="ts">
import { IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonModal, IonTitle, IonToolbar } from '@ionic/vue';
import { closeOutline } from 'ionicons/icons';

defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const steps = [
  {
    no: 1,
    title: '초대 만들기',
    lines: [
      '‘초대 만들기’를 누르면 10분간 유효한 QR 코드와 초대 링크가 만들어져요.',
      '‘링크 보내기’(공유)나 ‘링크 복사’로 카카오톡·문자로 전달하세요. 상대가 링크를 열면 앱으로 바로 이어지고, 링크를 붙여넣어 참여할 수도 있어요.',
    ],
  },
  {
    no: 2,
    title: '수락 후 연결',
    lines: ['상대 화면에 초대 확인이 뜨고, 상대가 ‘수락하고 대화 시작’을 누르면 두 기기가 직접(P2P) 암호화 연결돼요.'],
  },
  {
    no: 3,
    title: '대화 및 파일 전송',
    lines: [
      '텍스트와 최대 20MB 파일을 서버에 남기지 않고 바로 주고받아요.',
      '다른 앱으로 잠깐 나가도 화면 가림막으로 보호되고, 돌아오면 자동으로 다시 연결돼요.',
    ],
  },
  {
    no: 4,
    title: '나가기 시 완전 삭제',
    lines: ['‘나가기’를 누르거나 앱을 완전히 종료하면 대화 내역과 임시 파일이 삭제되어 복구할 수 없어요.'],
  },
];

const cautions = [
  '1회성 무저장 대화예요. 중요한 내용은 미리 따로 보관해 두세요.',
  '상대방도 시크릿톡 앱이 설치되어 있어야 대화할 수 있어요.',
  '초대는 10분 뒤 만료되고, 파일은 한 번에 최대 20MB까지 보낼 수 있어요.',
];
</script>

<template>
  <ion-modal :is-open="open" class="guide-modal" aria-label="사용 방법" @didDismiss="emit('close')">
    <ion-header class="ion-no-border">
      <ion-toolbar>
        <ion-title>사용 방법</ion-title>
        <ion-buttons slot="end">
          <ion-button aria-label="닫기" @click="emit('close')">
            <ion-icon slot="icon-only" :icon="closeOutline" />
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>
    <ion-content>
      <div class="guide-wrap">
        <p class="guide-lede">시크릿톡은 서버에 남지 않는 1:1 대화예요. 아래 네 단계만 따라 하면 돼요.</p>

        <ol class="steps">
          <li v-for="s in steps" :key="s.no" class="step">
            <span class="step-no" aria-hidden="true">{{ s.no }}</span>
            <div class="step-body">
              <h2>{{ s.no }}단계 · {{ s.title }}</h2>
              <p v-for="(line, i) in s.lines" :key="i">{{ line }}</p>
            </div>
          </li>
        </ol>

        <section class="cautions" aria-labelledby="guide-cautions-title">
          <h2 id="guide-cautions-title">유의사항</h2>
          <ul>
            <li v-for="(c, i) in cautions" :key="i">{{ c }}</li>
          </ul>
        </section>

        <ion-button expand="block" class="guide-close" @click="emit('close')">확인했어요</ion-button>
      </div>
    </ion-content>
  </ion-modal>
</template>

<style scoped>
.guide-wrap {
  max-width: 30rem;
  margin: 0 auto;
  padding: 0.25rem 1.25rem 2rem;
}
.guide-lede {
  margin: 0 0 1.25rem;
  color: var(--vc-muted);
  font-size: 0.9375rem;
  line-height: 1.6;
}
.steps {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  margin: 0;
  padding: 0;
  list-style: none;
}
.step {
  display: flex;
  gap: 0.875rem;
  padding: 1rem;
  background: var(--vc-paper);
  border: 1px solid rgba(157, 185, 188, 0.45);
  border-radius: 10px;
}
.step-no {
  flex: none;
  display: grid;
  place-items: center;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 999px;
  background: var(--vc-teal);
  color: #fff;
  font-size: 0.875rem;
  font-weight: 700;
  line-height: 1;
}
.step-body {
  min-width: 0;
}
.step-body h2 {
  margin: 0.2rem 0 0.4rem;
  font-size: 1rem;
  font-weight: 700;
  line-height: 1.4;
  color: var(--vc-teal);
}
.step-body p {
  margin: 0.25rem 0 0;
  font-size: 0.9375rem;
  line-height: 1.6;
  color: var(--vc-ink);
  word-break: keep-all;
}
.cautions {
  margin-top: 1.25rem;
  padding: 1rem;
  background: var(--vc-paper);
  border-left: 3px solid var(--vc-ember);
}
.cautions h2 {
  margin: 0 0 0.5rem;
  font-size: 0.9375rem;
  font-weight: 700;
}
.cautions ul {
  margin: 0;
  padding-left: 1.1rem;
  color: var(--vc-muted);
  font-size: 0.875rem;
  line-height: 1.65;
}
.cautions li + li {
  margin-top: 0.35rem;
}
.guide-close {
  margin-top: 1.5rem;
}
</style>
