import { defineStore } from 'pinia';
import type { TransferItem, TransferSink } from './types';

/** 전송 큐·진행 상태(인메모리). TransferSink 를 구현한다. */
export const useTransferStore = defineStore('transfer', {
  state: () => ({ items: [] as TransferItem[] }),
  getters: {
    incomingPending: (s) => s.items.filter((i) => i.direction === 'in' && i.state === 'awaiting-accept'),
  },
  actions: {
    upsert(item: TransferItem) {
      const i = this.items.findIndex((x) => x.key === item.key);
      if (i >= 0) this.items[i] = item;
      else this.items.push(item);
    },
    patch(key: string, p: Partial<TransferItem>) {
      const it = this.items.find((x) => x.key === key);
      if (it) Object.assign(it, p);
    },
    get(key: string): TransferItem | undefined {
      return this.items.find((x) => x.key === key);
    },
    clear() {
      this.items = [];
    },
  },
});

export type TransferStore = ReturnType<typeof useTransferStore> & TransferSink;
