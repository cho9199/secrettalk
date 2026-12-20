import { describe, expect, it } from 'vitest';
import { CHUNK_SIZE, CHUNK_SIZE_MAX, CHUNK_SIZE_MIN, FILE_MAX_BYTES, createConfig } from '@/config/appConfig';
import { FileSender } from '@/modules/fileTransfer/fileSender';
import { FileTooLargeError, FileTransferService } from '@/modules/fileTransfer/fileTransferService';
import { CACHE_SUBDIR, MemoryTempCache, NativeTempCache } from '@/modules/fileTransfer/tempCache';
import { TransferError, type TransferItem, type TransferSink } from '@/modules/fileTransfer/types';
import { CHUNK_HEADER_BYTES, decodeChunk, encodeFrame, parseFrame, type Frame } from '@/modules/webrtc/frames';
import { Directory } from '@capacitor/filesystem';
import { FakeDataChannel, LoopbackChannel, flush } from './helpers/fakes';

class MemSink implements TransferSink {
  items = new Map<string, TransferItem>();
  upsert(i: TransferItem) {
    this.items.set(i.key, { ...i });
  }
  patch(k: string, p: Partial<TransferItem>) {
    const it = this.items.get(k);
    if (it) Object.assign(it, p);
  }
  get(k: string) {
    return this.items.get(k);
  }
  clear() {
    this.items.clear();
  }
}

const bytes = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const noGate = async () => {};
const senderCfg = { chunkSize: CHUNK_SIZE, bufferedHigh: 256 * 1024, bufferedLow: 64 * 1024, transferStallMs: 2_000 };

describe('설정 상수', () => {
  it('기본값: 20MB 상한 / 32KB 청크, 청크 크기는 16~64KB 범위만 허용', () => {
    expect(FILE_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(CHUNK_SIZE).toBe(32 * 1024);
    expect(() => createConfig({ chunkSize: CHUNK_SIZE_MIN - 1 })).toThrow(RangeError);
    expect(() => createConfig({ chunkSize: CHUNK_SIZE_MAX + 1 })).toThrow(RangeError);
    expect(createConfig({ chunkSize: CHUNK_SIZE_MIN }).chunkSize).toBe(16 * 1024);
    expect(createConfig({ chunkSize: CHUNK_SIZE_MAX }).chunkSize).toBe(64 * 1024);
    expect(() => createConfig({ bufferedLow: 10, bufferedHigh: 5 })).toThrow(RangeError);
  });
});

describe('FileSender 백프레셔', () => {
  it('bufferedAmount 상한을 넘기지 않고, 낮아질 때까지 기다린 뒤 모든 청크를 순서대로 전송한다', async () => {
    const ch = new FakeDataChannel();
    const frames: Frame[] = [];
    const sender = new FileSender(() => ch, (f) => frames.push(f), senderCfg);
    const data = bytes(5 * 1024 * 1024);

    // 네트워크: 1ms 마다 96KB 만 내보낸다 → 송신 루프가 반드시 대기해야 한다
    const net = setInterval(() => ch.drain(160 * 1024), 1);
    const progress: number[] = [];
    await sender.run(1, new Blob([data as BlobPart]), { signal: new AbortController().signal, gate: noGate, onProgress: (n) => progress.push(n) });
    clearInterval(net);

    expect(ch.bufferedAmountLowThreshold).toBe(senderCfg.bufferedLow);
    expect(ch.maxBuffered).toBeLessThanOrEqual(senderCfg.bufferedHigh + CHUNK_SIZE + CHUNK_HEADER_BYTES); // high 초과 후 한 청크 이상 쌓이지 않음
    expect(ch.lowListenerRegistrations).toBeGreaterThan(10); // 실제로 bufferedamountlow 를 기다렸다
    expect(ch.binary).toHaveLength(Math.ceil(data.length / CHUNK_SIZE));
    expect(frames).toEqual([{ t: 'file-end', id: 1, chunks: ch.binary.length }]);
    expect(progress.at(-1)).toBe(data.length);

    // 순서·무결성
    const out = new Uint8Array(data.length);
    let o = 0;
    ch.binary.forEach((b, i) => {
      const c = decodeChunk(b)!;
      expect(c.id).toBe(1);
      expect(c.seq).toBe(i);
      expect(c.payload.byteLength).toBeLessThanOrEqual(CHUNK_SIZE);
      out.set(c.payload, o);
      o += c.payload.byteLength;
    });
    expect(Buffer.compare(out, data)).toBe(0);
  });

  it('임계 이하로 내려오지 않으면 stalled 로 실패한다', async () => {
    const ch = new FakeDataChannel();
    const sender = new FileSender(() => ch, () => {}, { ...senderCfg, bufferedHigh: 64 * 1024, bufferedLow: 16 * 1024, transferStallMs: 40 });
    await expect(sender.run(1, new Blob([bytes(1024 * 1024) as BlobPart]), { signal: new AbortController().signal, gate: noGate, onProgress: () => {} })).rejects.toMatchObject({ code: 'stalled' });
    expect(ch.binary.length).toBeLessThanOrEqual(4); // 막힌 뒤로는 더 보내지 않음
  });

  it('대기 중 채널이 닫히면 channel_closed, 취소하면 cancelled', async () => {
    const ch1 = new FakeDataChannel();
    const s1 = new FileSender(() => ch1, () => {}, { ...senderCfg, bufferedHigh: 64 * 1024, bufferedLow: 16 * 1024 });
    const p1 = s1.run(1, new Blob([bytes(1024 * 1024) as BlobPart]), { signal: new AbortController().signal, gate: noGate, onProgress: () => {} });
    setTimeout(() => ch1.close(), 10);
    await expect(p1).rejects.toMatchObject({ code: 'channel_closed' });

    const ch2 = new FakeDataChannel();
    const ac = new AbortController();
    const s2 = new FileSender(() => ch2, () => {}, { ...senderCfg, bufferedHigh: 64 * 1024, bufferedLow: 16 * 1024 });
    const p2 = s2.run(1, new Blob([bytes(1024 * 1024) as BlobPart]), { signal: ac.signal, gate: noGate, onProgress: () => {} });
    setTimeout(() => ac.abort(), 10);
    await expect(p2).rejects.toBeInstanceOf(TransferError);
    await expect(p2).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('게이트(백그라운드 서스펜드)가 닫혀 있는 동안은 한 바이트도 보내지 않는다', async () => {
    const ch = new FakeDataChannel();
    const sender = new FileSender(() => ch, () => {}, senderCfg);
    let open!: () => void;
    const gateP = new Promise<void>((r) => (open = r));
    let closed = true;
    const done = sender.run(1, new Blob([bytes(100_000) as BlobPart]), { signal: new AbortController().signal, gate: () => (closed ? gateP : Promise.resolve()), onProgress: () => {} });
    await flush();
    expect(ch.binary).toHaveLength(0);
    closed = false;
    open();
    await done;
    expect(ch.binary.length).toBeGreaterThan(0);
  });
});

describe('FileTransferService (송신↔수신 루프백)', () => {
  function pair(over: Parameters<typeof createConfig>[0] = {}) {
    const config = createConfig({ exportCleanupDelayMs: 40, offerTimeoutMs: 1_000, ackTimeoutMs: 1_000, transferStallMs: 1_000, ...over });
    const aSink = new MemSink();
    const bSink = new MemSink();
    const aCache = new MemoryTempCache();
    const bCache = new MemoryTempCache();
    const exported: string[] = [];
    const chAB = new LoopbackChannel();
    const framesBtoA: Frame[] = [];
    // 프레임은 JSON 직렬화를 거쳐 전달(실제 DataChannel 과 동일하게 검증)
    const deliver = (to: () => FileTransferService) => (f: Frame) => to().onFrame(parseFrame(encodeFrame(f))!);
    const A: FileTransferService = new FileTransferService({
      config, sink: aSink, cache: aCache, exporter: { exportFile: async () => {} },
      getChannel: () => chAB, sendFrame: deliver(() => B), gate: noGate,
    });
    const B: FileTransferService = new FileTransferService({
      config, sink: bSink, cache: bCache,
      exporter: { exportFile: async (key, name) => void exported.push(`${key}:${name}`) },
      getChannel: () => null, sendFrame: (f) => { framesBtoA.push(f); deliver(() => A)(f); }, gate: noGate,
    });
    chAB.peerBinary = (b) => B.onBinary(b);
    return { A, B, aSink, bSink, aCache, bCache, exported, chAB, framesBtoA, config };
  }

  const waitState = async (sink: MemSink, key: string, state: string) => {
    for (let i = 0; i < 400; i++) {
      if (sink.get(key)?.state === state) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timeout: ${key} expected ${state}, got ${sink.get(key)?.state}`);
  };

  it('오퍼 → 수락 → 스트리밍 수신 → 내보내기 → 지연 후 임시 파일 자동 삭제', async () => {
    const t = pair();
    const data = bytes(300_000);
    t.A.enqueue(new Blob([data as BlobPart]), 'photo.png', 'image/png');

    await waitState(t.bSink, 'in-1', 'awaiting-accept');
    expect(t.bCache.keys).toEqual([]); // 수락 전에는 디스크/캐시에 아무것도 없다
    await t.B.accept(1);
    await waitState(t.bSink, 'in-1', 'received');
    await waitState(t.aSink, 'out-1', 'sent');

    const blob = (await t.bCache.prepareExport('in-1')).blob!;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data);
    expect(t.bCache.keys).toEqual(['in-1']);

    await t.B.exportFile(1);
    expect(t.exported).toEqual(['in-1:photo.png']);
    expect(t.bSink.get('in-1')!.state).toBe('exported');
    await waitState(t.bSink, 'in-1', 'discarded'); // exportCleanupDelayMs 경과
    expect(t.bCache.keys).toEqual([]);
  });

  it('수신 거절하면 청크가 전송되지 않고 캐시도 생기지 않는다', async () => {
    const t = pair();
    t.A.enqueue(new Blob([bytes(100_000) as BlobPart]), 'a.bin');
    await waitState(t.bSink, 'in-1', 'awaiting-accept');
    t.B.reject(1);
    await waitState(t.aSink, 'out-1', 'rejected');
    expect(t.chAB.binary).toHaveLength(0);
    expect(t.bCache.keys).toEqual([]);
  });

  it('20MB 초과 파일은 송신 큐에 들어가기 전에 거부된다', () => {
    const t = pair();
    const big = { size: FILE_MAX_BYTES + 1, type: '' } as Blob;
    expect(() => t.A.enqueue(big, 'big.bin')).toThrow(FileTooLargeError);
    expect(t.aSink.items.size).toBe(0);
    expect(() => t.A.enqueue({ size: FILE_MAX_BYTES, type: '', slice: () => new Blob([]) } as unknown as Blob, 'edge.bin')).not.toThrow();
  });

  it('수신자는 상한을 넘는 오퍼를 자동 거절한다 (송신자가 조작된 경우 방어)', () => {
    const t = pair();
    t.B.onFrame({ t: 'file-offer', id: 9, name: 'x', size: FILE_MAX_BYTES + 1, mime: 'a/b' });
    expect(t.framesBtoA).toContainEqual({ t: 'file-reject', id: 9 });
    expect(t.bSink.get('in-9')).toMatchObject({ state: 'rejected', error: 'too_large' });
    expect(t.bCache.keys).toEqual([]);
  });

  it('보관 총량(대기·수신 중·보관 중 합계) 한도를 넘는 오퍼는 거절하고, 파일을 폐기하면 다시 받을 수 있다', async () => {
    const t = pair({ receiveCacheCapBytes: 150_000 });
    const offer = (id: number, size = 100_000) => t.B.onFrame({ t: 'file-offer', id, name: `f${id}`, size, mime: 'a/b' });
    offer(1);
    offer(2); // 대기 중 100KB + 100KB > 150KB
    expect(t.bSink.get('in-1')!.state).toBe('awaiting-accept');
    expect(t.bSink.get('in-2')).toMatchObject({ state: 'rejected', error: 'cache_full' });
    expect(t.framesBtoA).toContainEqual({ t: 'file-reject', id: 2 });

    // 수락 → 받는 중/보관 중에도 총량에 계속 포함된다
    await t.B.accept(1);
    offer(3);
    expect(t.bSink.get('in-3')).toMatchObject({ state: 'rejected', error: 'cache_full' });

    // 완료된 파일을 폐기하면 공간이 풀린다
    const ch = new Uint8Array(CHUNK_HEADER_BYTES + 100_000);
    new DataView(ch.buffer).setUint32(0, 1);
    t.B.onBinary(ch.buffer);
    await t.B.onFrame({ t: 'file-end', id: 1, chunks: 1 });
    await waitState(t.bSink, 'in-1', 'received');
    offer(4, 60_000); // 보관 중 100KB + 60KB > 150KB
    expect(t.bSink.get('in-4')).toMatchObject({ state: 'rejected', error: 'cache_full' });
    await t.B.discard(1);
    expect(t.bCache.keys).toEqual([]);
    offer(5, 60_000);
    expect(t.bSink.get('in-5')!.state).toBe('awaiting-accept');
  });

  it('seq 불연속/크기 초과 청크는 즉시 중단되고 부분 파일이 삭제된다', async () => {
    const t = pair();
    t.B.onFrame({ t: 'file-offer', id: 1, name: 'x', size: 100_000, mime: 'a/b' });
    await t.B.accept(1);
    const chunk = (seq: number, n: number) => {
      const b = new Uint8Array(CHUNK_HEADER_BYTES + n);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, 1);
      dv.setUint32(4, seq);
      return b.buffer;
    };
    t.B.onBinary(chunk(0, 1000));
    t.B.onBinary(chunk(2, 1000)); // seq 1 누락
    await waitState(t.bSink, 'in-1', 'failed');
    expect(t.bCache.keys).toEqual([]);
    expect(t.framesBtoA).toContainEqual({ t: 'file-abort', id: 1 });

    t.B.onFrame({ t: 'file-offer', id: 2, name: 'y', size: 1000, mime: 'a/b' });
    await t.B.accept(2);
    const c2 = new Uint8Array(CHUNK_HEADER_BYTES + 2000);
    new DataView(c2.buffer).setUint32(0, 2);
    t.B.onBinary(c2.buffer); // 선언(1000B) 초과
    await waitState(t.bSink, 'in-2', 'failed');
    expect(t.bCache.keys).toEqual([]);
  });

  it('피어가 보낸 파일명은 표시용으로만 정제되어 쓰이고 캐시 키에는 영향이 없다', async () => {
    const t = pair();
    t.B.onFrame({ t: 'file-offer', id: 1, name: '../../etc/passwd\u202Egnp.exe', size: 10, mime: 'text/html; x' });
    const item = t.bSink.get('in-1')!;
    expect(item.name).not.toMatch(/[\\/\u202E]/);
    expect(item.name.startsWith('.')).toBe(false);
    expect(item.mime).toBe('application/octet-stream');
    await t.B.accept(1);
    expect(t.bCache.keys).toEqual(['in-1']);
  });

  it('disposeAll(방 이탈/파기): 진행 중 수신 중단 + 모든 임시 파일 삭제 + 송신 큐 비움', async () => {
    const t = pair();
    // ① 이미 받아서 보관 중인 파일
    t.B.onFrame({ t: 'file-offer', id: 3, name: 'kept', size: 5, mime: 'a/b' });
    await t.B.accept(3);
    const c3 = new Uint8Array(CHUNK_HEADER_BYTES + 5);
    new DataView(c3.buffer).setUint32(0, 3);
    t.B.onBinary(c3.buffer);
    t.B.onFrame({ t: 'file-end', id: 3, chunks: 1 });
    await waitState(t.bSink, 'in-3', 'received');
    // ② 수신 중인 파일, ③ 수락 대기 오퍼
    t.B.onFrame({ t: 'file-offer', id: 1, name: 'p', size: 200_000, mime: 'a/b' });
    await t.B.accept(1);
    t.B.onFrame({ t: 'file-offer', id: 2, name: 'q', size: 10, mime: 'a/b' });
    expect(t.bCache.keys.sort()).toEqual(['in-1', 'in-3']);
    await t.B.disposeAll();
    expect(t.bCache.keys).toEqual([]);

    t.A.enqueue(new Blob([bytes(10) as BlobPart]), 'a');
    t.A.enqueue(new Blob([bytes(10) as BlobPart]), 'b');
    await t.A.disposeAll();
    t.A.enqueue(new Blob([bytes(10) as BlobPart]), 'c'); // 파기 후에는 큐가 동작하지 않음
    await flush();
    expect(t.chAB.binary).toHaveLength(0);
  });
});

describe('NativeTempCache (Capacitor Filesystem 모킹)', () => {
  function fakeFs() {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const rec = (fn: string) => async (args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return { uri: `file:///cache/${String(args.path)}` };
    };
    const fs = { mkdir: rec('mkdir'), appendFile: rec('appendFile'), deleteFile: rec('deleteFile'), rmdir: rec('rmdir'), getUri: rec('getUri'), copy: rec('copy') };
    return { fs: fs as unknown as ConstructorParameters<typeof NativeTempCache>[0], calls };
  }

  it('모든 I/O 는 앱 전용 Cache 디렉터리 하위 한 폴더로 한정되고, 기록은 묶어서(flush) 이뤄진다', async () => {
    const { fs, calls } = fakeFs();
    const cache = new NativeTempCache(fs, 100 * 1024);
    const w = await cache.open('in-1');
    const data = bytes(320 * 1024);
    for (let i = 0; i < 10; i++) await w.write(data.subarray(i * 32768, (i + 1) * 32768));
    await w.finish();

    const appends = calls.filter((c) => c.fn === 'appendFile');
    expect(appends).toHaveLength(3); // 128KB, 128KB, 64KB — 10번이 아니라 3번
    expect(calls.every((c) => c.args.directory === Directory.Cache)).toBe(true);
    expect(calls.every((c) => String(c.args.path).startsWith(CACHE_SUBDIR))).toBe(true);
    const joined = Buffer.concat(appends.map((c) => Buffer.from(c.args.data as string, 'base64')));
    expect(new Uint8Array(joined)).toEqual(data);
  });

  it('clear/remove 는 폴더·파일을 삭제하고, 경로 조작 키는 거부한다', async () => {
    const { fs, calls } = fakeFs();
    const cache = new NativeTempCache(fs);
    await cache.clear();
    expect(calls.at(-1)).toMatchObject({ fn: 'rmdir', args: { path: CACHE_SUBDIR, directory: Directory.Cache, recursive: true } });
    await cache.remove('in-3');
    expect(calls.map((c) => c.fn).slice(-2)).toEqual(['deleteFile', 'rmdir']);
    await expect(cache.open('../../Documents/x')).rejects.toThrow('invalid cache key');
    await expect(cache.remove('a/b')).rejects.toThrow('invalid cache key');
  });

  it('abort 하면 부분 파일을 지우고 이후 기록하지 않는다', async () => {
    const { fs, calls } = fakeFs();
    const w = await new NativeTempCache(fs, 1024 * 1024).open('in-2');
    await w.write(bytes(1000));
    await w.abort();
    await w.finish().catch(() => {});
    expect(calls.filter((c) => c.fn === 'appendFile')).toHaveLength(0);
    expect(calls.at(-1)!.fn).toBe('deleteFile');
  });
});
