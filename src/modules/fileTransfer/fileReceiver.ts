import type { AppConfig } from '@/config/appConfig';
import { decodeChunk, sanitizeFileName, sanitizeMime } from '@/modules/webrtc/frames';
import type { Frame } from '@/modules/webrtc/frames';
import type { FileExporter } from './fileExporter';
import type { CacheWriter, TempCache } from './tempCache';
import { TransferError, type TransferSink } from './types';

type Offer = Extract<Frame, { t: 'file-offer' }>;
interface Active {
  id: number;
  key: string;
  writer: CacheWriter;
  expected: number;
  received: number;
  nextSeq: number;
  chain: Promise<void>;
  failed: boolean;
}

export type ReceiverConfig = Pick<AppConfig, 'fileMaxBytes' | 'receiveCacheCapBytes' | 'exportCleanupDelayMs' | 'autoAcceptFiles'>;

/**
 * 수신 측: 오퍼 → (사용자 수락) → 청크를 임시 캐시에 스트리밍 기록 → 검증 → 내보내기/폐기.
 * - 청크는 도착 순서대로 직렬 기록하고, seq 불연속·크기 초과는 즉시 중단하고 부분 파일을 삭제한다.
 * - 디스크 경로에는 피어가 보낸 파일명을 쓰지 않는다(키 = `in-<id>`).
 * - 내보내기 이후/폐기/방 이탈 시 임시 파일은 반드시 삭제된다.
 */
export class FileReceiver {
  private offers = new Map<number, Offer>();
  private active = new Map<number, Active>();
  private held = new Map<number, number>(); // id → 보관 중인 완료 파일 크기
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly cache: TempCache,
    private readonly sink: TransferSink,
    private readonly send: (f: Frame) => void,
    private readonly exporter: FileExporter,
    private readonly cfg: ReceiverConfig,
  ) {}

  private heldBytes(): number {
    let n = 0;
    for (const v of this.held.values()) n += v;
    for (const a of this.active.values()) n += a.expected;
    for (const o of this.offers.values()) n += o.size; // 수락 대기 중인 오퍼도 예약분으로 계산
    return n;
  }

  private safeSend(f: Frame) {
    try {
      this.send(f);
    } catch {
      /* 채널이 이미 닫힘 */
    }
  }

  onOffer(f: Offer): void {
    const key = `in-${f.id}`;
    if (this.offers.has(f.id) || this.active.has(f.id) || this.held.has(f.id) || this.sink.get(key)) return; // 중복 id 무시
    const base = {
      key,
      id: f.id,
      direction: 'in' as const,
      name: sanitizeFileName(f.name),
      size: f.size,
      mime: sanitizeMime(f.mime),
      transferred: 0,
    };
    if (f.size > this.cfg.fileMaxBytes) {
      this.sink.upsert({ ...base, state: 'rejected', error: 'too_large' });
      this.safeSend({ t: 'file-reject', id: f.id });
      return;
    }
    if (this.heldBytes() + f.size > this.cfg.receiveCacheCapBytes) {
      this.sink.upsert({ ...base, state: 'rejected', error: 'cache_full' });
      this.safeSend({ t: 'file-reject', id: f.id });
      return;
    }
    this.offers.set(f.id, f);
    this.sink.upsert({ ...base, state: 'awaiting-accept' });
    if (this.cfg.autoAcceptFiles) void this.accept(f.id);
  }

  async accept(id: number): Promise<void> {
    const offer = this.offers.get(id);
    if (!offer) return;
    this.offers.delete(id);
    const key = `in-${id}`;
    try {
      const writer = await this.cache.open(key);
      this.active.set(id, { id, key, writer, expected: offer.size, received: 0, nextSeq: 0, chain: Promise.resolve(), failed: false });
      this.sink.patch(key, { state: 'transferring' });
      this.safeSend({ t: 'file-accept', id });
    } catch {
      this.sink.patch(key, { state: 'failed', error: 'write_error' });
      this.safeSend({ t: 'file-abort', id });
    }
  }

  reject(id: number): void {
    if (!this.offers.delete(id)) return;
    this.sink.patch(`in-${id}`, { state: 'rejected' });
    this.safeSend({ t: 'file-reject', id });
  }

  onBinary(buf: ArrayBuffer): void {
    const c = decodeChunk(buf);
    if (!c) return;
    const a = this.active.get(c.id);
    if (!a || a.failed) return;
    if (c.seq !== a.nextSeq || a.received + c.payload.byteLength > a.expected) {
      void this.fail(a, 'protocol', true);
      return;
    }
    a.nextSeq++;
    a.received += c.payload.byteLength;
    const payload = c.payload;
    a.chain = a.chain.then(() => (a.failed ? undefined : a.writer.write(payload))).catch(() => this.fail(a, 'write_error', true));
    this.sink.patch(a.key, { transferred: a.received });
  }

  async onEnd(f: Extract<Frame, { t: 'file-end' }>): Promise<void> {
    const a = this.active.get(f.id);
    if (!a) return;
    await a.chain;
    if (a.failed) return;
    if (a.received !== a.expected || a.nextSeq !== f.chunks) return this.fail(a, 'protocol', true);
    try {
      await a.writer.finish();
    } catch {
      return this.fail(a, 'write_error', true);
    }
    this.active.delete(f.id);
    this.held.set(f.id, a.expected);
    this.sink.patch(a.key, { state: 'received', transferred: a.expected });
    this.safeSend({ t: 'file-done', id: f.id });
  }

  /** 송신자가 취소 */
  async onCancel(id: number): Promise<void> {
    if (this.offers.delete(id)) {
      this.sink.patch(`in-${id}`, { state: 'cancelled' });
      return;
    }
    const a = this.active.get(id);
    if (a) await this.fail(a, 'cancelled', false);
  }

  private async fail(a: Active, code: TransferError['code'], notifyPeer: boolean): Promise<void> {
    if (a.failed) return;
    a.failed = true;
    this.active.delete(a.id);
    await a.writer.abort().catch(() => undefined);
    await this.cache.remove(a.key).catch(() => undefined); // 부분 파일 삭제
    this.sink.patch(a.key, { state: code === 'cancelled' ? 'cancelled' : 'failed', error: code });
    if (notifyPeer) this.safeSend({ t: 'file-abort', id: a.id });
  }

  /** 사용자가 저장/열기 → 이후 exportCleanupDelayMs 뒤 임시 파일 자동 삭제 */
  async exportFile(id: number): Promise<void> {
    const item = this.sink.get(`in-${id}`);
    if (!item || item.state !== 'received') return;
    await this.exporter.exportFile(item.key, item.name);
    this.sink.patch(item.key, { state: 'exported' });
    const t = setTimeout(() => {
      this.timers.delete(t);
      void this.discard(id);
    }, this.cfg.exportCleanupDelayMs);
    this.timers.add(t);
  }

  async discard(id: number): Promise<void> {
    const key = `in-${id}`;
    this.held.delete(id);
    await this.cache.remove(key).catch(() => undefined);
    const item = this.sink.get(key);
    if (item && item.state !== 'rejected' && item.state !== 'failed' && item.state !== 'cancelled') this.sink.patch(key, { state: 'discarded' });
  }

  /** 채팅방 이탈/파기: 진행 중 쓰기 중단 + 모든 임시 파일 삭제 */
  async disposeAll(): Promise<void> {
    this.timers.forEach(clearTimeout);
    this.timers.clear();
    const actives = [...this.active.values()];
    this.active.clear();
    this.offers.clear();
    this.held.clear();
    for (const a of actives) {
      a.failed = true;
      await a.writer.abort().catch(() => undefined);
    }
    await this.cache.clear().catch(() => undefined);
  }
}
