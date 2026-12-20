import { defineStore } from 'pinia';
import type { Role } from '@shared/protocol';

export type SessionPhase = 'idle' | 'hosting' | 'incoming' | 'negotiating' | 'connected' | 'reconnecting';

export type NoticeKind =
  | 'grace-expired'
  | 'resume-failed'
  | 'connect-failed'
  | 'peer-left'
  | 'error'
  | 'declined'
  | 'invite-expired'
  | 'invite-lost';

export interface Notice {
  kind: NoticeKind;
  text: string;
}

/** 대화 세션 상태 — 인메모리 전용(영속화 플러그인을 붙이지 않는다) */
export const useSessionStore = defineStore('session', {
  state: () => ({
    phase: 'idle' as SessionPhase,
    role: null as Role | null,
    peerAlias: null as string | null,
    peerAway: false, // 상대가 백그라운드(자리 비움)
    peerOnline: true, // 시그널링 기준 상대 접속 여부
    notice: null as Notice | null,
  }),
  actions: {
    setPhase(p: SessionPhase) {
      this.phase = p;
    },
    begin(role: Role, peerAlias: string | null) {
      this.role = role;
      this.peerAlias = peerAlias;
      this.peerAway = false;
      this.peerOnline = true;
      this.notice = null;
      this.phase = 'negotiating';
    },
    reset(notice: Notice | null = null) {
      this.phase = 'idle';
      this.role = null;
      this.peerAlias = null;
      this.peerAway = false;
      this.peerOnline = true;
      this.notice = notice;
    },
    clearNotice() {
      this.notice = null;
    },
  },
});
