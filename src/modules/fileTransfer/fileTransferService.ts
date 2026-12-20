import type { AppConfig } from '@/config/appConfig';
import { sanitizeFileName, sanitizeMime } from '@/modules/webrtc/frames';
import type { Frame } from '@/modules/webrtc/frames';
import type { FileExporter } from './fileExporter';
import { FileReceiver } from './fileReceiver';
import { FileSender, type DataChannelLike } from './fileSender';
import type { TempCache } from './tempCache';
import { TransferError, type TransferItem, type TransferSink } from './types';

export class FileTooLargeError extends Error {
  constructor(readonly max: number) {
    super('file_too_large');
    this.name = 'FileTooLargeError';
  }
}

export interface FileTransferDeps {
  config: AppConfig;
  sink: TransferSink;
  cache: TempCache;
  exporter: FileExporter;
  getChannel: () => DataChannelLike | null;
  sendFrame: (f: Frame) => void;
  /** 서스펜드(백그라운드) 중이면 복귀까지 대기 */
  gate: () => Promise<void>;
}

interface Outgoing {
  id: number;
  key: string;
  blob: Blob;
  name: string;
  mime: string;
  abort: AbortController;
}

type Decision = 'accept' | 'reject' | 'cancel';

/**
 * 파일 전송 파사드: 송신 큐(인메모리, 한 번에 한 파일) + 수신기.
 * 큐·진행상태는 sink(Pinia)에만 존재하며 어디에도 영속화되지 않는다.
 */
export class FileTransferService {
  private readonly sender: FileSender;
  private readonly receiver: FileReceiver;
  private queue: Outgoing[] = [];
  private current: Outgoing | null = null;
  private pumping = false;
  private disposed = false;
  private nextId = 1;
  private decisions = new Map<number, (d: Decision) => void>();
  private acks = new Map<number, (r: 'done' | 'cancel') => void>();

  constructor(private readonly d: FileTransferDeps) {
    this.sender = new FileSender(d.getChannel, d.sendFrame, d.config);
    this.receiver = new FileReceiver(d.cache, d.sink, d.sendFrame, d.exporter, d.config);
  }

  // ── 송신 ──
  enqueue(file: Blob, name: string, mime?: string): TransferItem {
    if (file.size > this.d.config.fileMaxBytes) throw new FileTooLargeError(this.d.config.fileMaxBytes);
    const id = this.nextId++;
    const out: Outgoing = {
      id,
      key: `out-${id}`,
      blob: file,
      name: sanitizeFileName(name),
      mime: sanitizeMime(mime || file.type || ''),
      abort: new AbortController(),
    };
    const item: TransferItem = { key: out.key, id, direction: 'out', name: out.name, size: file.size, mime: out.mime, state: 'queued', transferred: 0 };
    this.d.sink.upsert(item);
    this.queue.push(out);
    void this.pump();
    return item;
  }

  /** 송신 취소(대기 중/제안 중/전송 중) */
  cancel(id: number): void {
    const queued = this.queue.findIndex((o) => o.id === id);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.d.sink.patch(`out-${id}`, { state: 'cancelled' });
      return;
    }
    if (this.current?.id === id) {
      this.decisions.get(id)?.('cancel');
      this.current.abort.abort();
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.disposed && this.queue.length) {
        this.current = this.queue.shift()!;
        await this.sendOne(this.current).catch(() => undefined);
        this.current = null;
      }
    } finally {
      this.pumping = false;
    }
  }

  private waitFor<T>(map: Map<number, (v: T) => void>, id: number, ms: number, onTimeout: T): Promise<T> {
    return new Promise<T>((resolve) => {
      const t = setTimeout(() => {
        map.delete(id);
        resolve(onTimeout);
      }, ms);
      map.set(id, (v) => {
        clearTimeout(t);
        map.delete(id);
        resolve(v);
      });
    });
  }

  private safeSend(f: Frame) {
    try {
      this.d.sendFrame(f);
    } catch {
      /* 채널 종료 */
    }
  }

  private async sendOne(o: Outgoing): Promise<void> {
    const { sink, config } = this.d;
    try {
      this.d.sendFrame({ t: 'file-offer', id: o.id, name: o.name, size: o.blob.size, mime: o.mime });
    } catch {
      sink.patch(o.key, { state: 'failed', error: 'channel_closed' });
      return;
    }
    sink.patch(o.key, { state: 'offered' });

    const decision = await this.waitFor<Decision>(this.decisions, o.id, config.offerTimeoutMs, 'cancel');
    if (decision !== 'accept') {
      if (decision === 'cancel') this.safeSend({ t: 'file-cancel', id: o.id });
      sink.patch(o.key, { state: decision === 'reject' ? 'rejected' : 'cancelled' });
      return;
    }

    sink.patch(o.key, { state: 'transferring' });
    // file-done 이 file-end 직후 곧바로 도착해도 놓치지 않도록 ACK 수신 대기를 run 이전에 등록한다.
    let ackResolve!: (r: 'done' | 'cancel') => void;
    const ackPromise = new Promise<'done' | 'cancel'>((res) => (ackResolve = res));
    this.acks.set(o.id, ackResolve);
    try {
      await this.sender.run(o.id, o.blob, {
        signal: o.abort.signal,
        gate: this.d.gate,
        onProgress: (n) => sink.patch(o.key, { transferred: n }),
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'cancel'>((res) => (timer = setTimeout(() => res('cancel'), config.ackTimeoutMs)));
      const ack = await Promise.race([ackPromise, timeout]);
      clearTimeout(timer);
      sink.patch(o.key, ack === 'done' ? { state: 'sent', transferred: o.blob.size } : { state: 'failed', error: 'no_ack' });
    } catch (e) {
      const code = e instanceof TransferError ? e.code : 'channel_closed';
      this.safeSend({ t: 'file-cancel', id: o.id });
      sink.patch(o.key, { state: code === 'cancelled' ? 'cancelled' : 'failed', error: code });
    } finally {
      this.acks.delete(o.id);
    }
  }

  // ── 수신/프레임 ──
  onFrame(f: Frame): void {
    switch (f.t) {
      case 'file-offer':
        return this.receiver.onOffer(f);
      case 'file-end':
        void this.receiver.onEnd(f);
        return;
      case 'file-accept':
        return void this.decisions.get(f.id)?.('accept');
      case 'file-reject':
        return void this.decisions.get(f.id)?.('reject');
      case 'file-done':
        return void this.acks.get(f.id)?.('done');
      case 'file-cancel': // 상대가 자신이 보내던 파일을 중단 → 내 수신 측 정리
        void this.receiver.onCancel(f.id);
        return;
      case 'file-abort': // 상대가 내가 보내던 파일의 수신을 중단 → 내 송신 중단
        if (this.current?.id === f.id) {
          this.acks.get(f.id)?.('cancel');
          this.decisions.get(f.id)?.('cancel');
          this.current.abort.abort();
        }
        return;
      default:
        return;
    }
  }

  onBinary(buf: ArrayBuffer): void {
    this.receiver.onBinary(buf);
  }

  accept(id: number) {
    return this.receiver.accept(id);
  }
  reject(id: number) {
    this.receiver.reject(id);
  }
  exportFile(id: number) {
    return this.receiver.exportFile(id);
  }
  discard(id: number) {
    return this.receiver.discard(id);
  }

  /** 대화 파기/방 이탈: 큐 비우기, 전송 중단, 임시 파일 전부 삭제 */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    this.queue = [];
    this.current?.abort.abort();
    this.decisions.forEach((r) => r('cancel'));
    this.acks.forEach((r) => r('cancel'));
    await this.receiver.disposeAll();
  }
}
