import { defineStore } from 'pinia';

export const useLifecycleStore = defineStore('lifecycle', {
  state: () => ({ masked: false }),
  actions: {
    setMasked(v: boolean) {
      this.masked = v;
    },
  },
});
