export type TransferState =
  | 'queued'
  | 'offered'
  | 'awaiting-accept'
  | 'transferring'
  | 'received'
  | 'sent'
  | 'rejected'
  | 'cancelled'
  | 'failed'
  | 'exported'
  | 'discarded';

export interface TransferItem {
  /** `in-<id>` / `out-<id>` — 임시 캐시 키로도 쓰이므로 피어가 정한 문자열을 넣지 않는다 */
  key: string;
  id: number;
  direction: 'in' | 'out';
  /** 표시용(정제됨). 디스크 경로에는 사용하지 않는다 */
  name: string;
  size: number;
  mime: string;
  state: TransferState;
  transferred: number;
  error?: string;
}

/** 전송 상태 저장소(Pinia store 가 구현). 서비스는 구체 구현을 모른다. */
export interface TransferSink {
  upsert(item: TransferItem): void;
  patch(key: string, p: Partial<TransferItem>): void;
  get(key: string): TransferItem | undefined;
  clear(): void;
}

export class TransferError extends Error {
  constructor(
    readonly code: 'too_large' | 'channel_closed' | 'stalled' | 'cancelled' | 'protocol' | 'write_error' | 'cache_full',
  ) {
    super(code);
    this.name = 'TransferError';
  }
}
