import { encodeChunk } from '@/modules/webrtc/frames';
import type { Frame } from '@/modules/webrtc/frames';
import { TransferError } from './types';

/** RTCDataChannel 중 송신 루프가 필요로 하는 최소 면(테스트에서 가짜 채널 주입 가능) */
export interface DataChannelLike {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string | ArrayBuffer): void;
  addEventListener(type: 'bufferedamountlow' | 'close' | 'error', fn: () => void): void;
  removeEventListener(type: 'bufferedamountlow' | 'close' | 'error', fn: () => void): void;
}

export interface SenderConfig {
  chunkSize: number;
  bufferedHigh: number;
  bufferedLow: number;
  transferStallMs: number;
}

export interface SendControl {
  signal: AbortSignal;
  onProgress: (sentBytes: number) => void;
  /** 백그라운드 서스펜드 중이면 복귀할 때까지 대기 */
  gate: () => Promise<void>;
}

/**
 * bufferedAmount 가 high 를 넘으면 bufferedamountlow(= low 이하로 내려감) 이벤트까지 대기한다.
 * 정체(stall) 타임아웃·채널 종료·취소 시 즉시 reject.
 */
export function waitForDrain(ch: DataChannelLike, high: number, signal: AbortSignal, stallMs: number): Promise<void> {
  if (ch.bufferedAmount <= high) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (err?: TransferError) => {
      clearTimeout(timer);
      ch.removeEventListener('bufferedamountlow', onLow);
      ch.removeEventListener('close', onClose);
      signal.removeEventListener('abort', onAbort);
      err ? reject(err) : resolve();
    };
    const onLow = () => finish();
    const onClose = () => finish(new TransferError('channel_closed'));
    const onAbort = () => finish(new TransferError('cancelled'));
    const timer = setTimeout(() => finish(new TransferError('stalled')), stallMs);
    ch.addEventListener('bufferedamountlow', onLow);
    ch.addEventListener('close', onClose);
    signal.addEventListener('abort', onAbort);
  });
}

export class FileSender {
  constructor(
    private readonly getChannel: () => DataChannelLike | null,
    private readonly sendFrame: (f: Frame) => void,
    private readonly cfg: SenderConfig,
  ) {}

  /** 파일을 chunkSize 단위로 읽어(전체를 메모리에 올리지 않음) 백프레셔를 지키며 전송한다. */
  async run(id: number, blob: Blob, ctl: SendControl): Promise<void> {
    const ch = this.getChannel();
    if (!ch || ch.readyState !== 'open') throw new TransferError('channel_closed');
    ch.bufferedAmountLowThreshold = this.cfg.bufferedLow;

    let offset = 0;
    let seq = 0;
    while (offset < blob.size) {
      if (ctl.signal.aborted) throw new TransferError('cancelled');
      await ctl.gate();
      if (this.getChannel() !== ch || ch.readyState !== 'open') throw new TransferError('channel_closed');
      await waitForDrain(ch, this.cfg.bufferedHigh, ctl.signal, this.cfg.transferStallMs);
      const end = Math.min(offset + this.cfg.chunkSize, blob.size);
      const payload = await blob.slice(offset, end).arrayBuffer();
      try {
        ch.send(encodeChunk(id, seq++, payload));
      } catch {
        throw new TransferError('channel_closed');
      }
      offset = end;
      ctl.onProgress(offset);
    }
    this.sendFrame({ t: 'file-end', id, chunks: seq });
  }
}
