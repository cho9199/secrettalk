import { defineStore } from 'pinia';
import type { InviteLinks } from './inviteLinks';

export interface HostedInvite extends InviteLinks {
  token: string;
  expiresAt: number;
}

export type IncomingStatus = 'peeking' | 'ready' | 'accepting' | 'invalid';

export interface IncomingInvite {
  token: string;
  status: IncomingStatus;
  expiresAt: number | null;
  inviterAlias: string | null;
  invalidReason: string | null;
  retryAfterMs: number | null;
}

/** 초대 상태(인메모리). 토큰은 화면 표시 중에만 존재하고 파기/수락/거절 시 즉시 제거된다. */
export const useInviteStore = defineStore('invite', {
  state: () => ({
    hosted: null as HostedInvite | null,
    incoming: null as IncomingInvite | null,
    /** 거절당한 뒤 새 초대를 만들 수 있게 되는 시각(ms epoch) */
    cooldownUntil: 0,
  }),
  actions: {
    setHosted(h: HostedInvite) {
      this.hosted = h;
    },
    clearHosted() {
      this.hosted = null;
    },
    setIncoming(token: string) {
      this.incoming = { token, status: 'peeking', expiresAt: null, inviterAlias: null, invalidReason: null, retryAfterMs: null };
    },
    patchIncoming(p: Partial<IncomingInvite>) {
      if (this.incoming) Object.assign(this.incoming, p);
    },
    clearIncoming() {
      this.incoming = null;
    },
    startCooldown(ms: number, now: number) {
      this.cooldownUntil = now + ms;
    },
    reset() {
      this.hosted = null;
      this.incoming = null;
      this.cooldownUntil = 0;
    },
  },
});
