import { defineStore } from 'pinia';

export interface ChatMessage {
  id: string;
  from: 'me' | 'peer';
  text: string;
  ts: number;
}

/** 대화 이력 — 인메모리 전용. 파기 시 clear() 로 즉시 비운다. */
export const useChatStore = defineStore('chat', {
  state: () => ({ messages: [] as ChatMessage[] }),
  actions: {
    add(m: ChatMessage) {
      this.messages.push(m);
    },
    clear() {
      this.messages = [];
    },
  },
});
