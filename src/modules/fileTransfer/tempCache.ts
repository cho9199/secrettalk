import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { CACHE_FLUSH_BYTES } from '@/config/appConfig';
import { concatBytes, toBase64 } from '@/lib/bytes';

/**
 * 수신 파일 임시 보관소.
 *  - 네이티브: 앱 전용 Directory.Cache 하위 한 폴더에만 기록 (OS가 언제든 비울 수 있는 영역, 백업 제외)
 *  - 웹/테스트: 메모리에만 보관. (Filesystem 의 웹 구현은 IndexedDB 를 쓰므로 사용하지 않는다)
 * 키는 내부에서 만든 `in-<n>` 형식만 허용해 경로 조작을 차단한다.
 */
export const CACHE_SUBDIR = 'ephemeral-recv';
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface CacheWriter {
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
}

export interface ExportHandle {
  /** 네이티브: 공유 시트에 넘길 file URI */
  uri?: string;
  /** 웹: 다운로드용 Blob */
  blob?: Blob;
}

export interface TempCache {
  open(key: string): Promise<CacheWriter>;
  /** 원래 파일명(정제됨)으로 내보내기용 사본/핸들을 준비 */
  prepareExport(key: string, safeName: string): Promise<ExportHandle>;
  remove(key: string): Promise<void>;
  /** 캐시 폴더 전체 삭제 */
  clear(): Promise<void>;
}

function assertKey(key: string) {
  if (!KEY_PATTERN.test(key)) throw new Error('invalid cache key');
}

type FsLike = Pick<typeof Filesystem, 'mkdir' | 'appendFile' | 'deleteFile' | 'rmdir' | 'getUri' | 'copy'>;

export class NativeTempCache implements TempCache {
  constructor(
    private readonly fs: FsLike = Filesystem,
    private readonly flushBytes = CACHE_FLUSH_BYTES,
  ) {}

  private part(key: string) {
    assertKey(key);
    return `${CACHE_SUBDIR}/${key}.part`;
  }
  private exportDir(key: string) {
    assertKey(key);
    return `${CACHE_SUBDIR}/export-${key}`;
  }

  async open(key: string): Promise<CacheWriter> {
    const path = this.part(key);
    await this.fs.mkdir({ path: CACHE_SUBDIR, directory: Directory.Cache, recursive: true }).catch(() => undefined);
    await this.fs.deleteFile({ path, directory: Directory.Cache }).catch(() => undefined);

    let parts: Uint8Array[] = [];
    let size = 0;
    const flush = async () => {
      if (size === 0) return;
      const data = toBase64(concatBytes(parts, size));
      parts = [];
      size = 0;
      await this.fs.appendFile({ path, directory: Directory.Cache, data }); // encoding 생략 = base64 바이너리
    };
    return {
      write: async (chunk) => {
        parts.push(chunk);
        size += chunk.byteLength;
        if (size >= this.flushBytes) await flush();
      },
      finish: flush,
      abort: async () => {
        parts = [];
        size = 0;
        await this.fs.deleteFile({ path, directory: Directory.Cache }).catch(() => undefined);
      },
    };
  }

  async prepareExport(key: string, safeName: string): Promise<ExportHandle> {
    const dir = this.exportDir(key);
    const to = `${dir}/${safeName}`;
    await this.fs.mkdir({ path: dir, directory: Directory.Cache, recursive: true }).catch(() => undefined);
    await this.fs.copy({ from: this.part(key), directory: Directory.Cache, to, toDirectory: Directory.Cache });
    const { uri } = await this.fs.getUri({ path: to, directory: Directory.Cache });
    return { uri };
  }

  async remove(key: string): Promise<void> {
    await this.fs.deleteFile({ path: this.part(key), directory: Directory.Cache }).catch(() => undefined);
    await this.fs.rmdir({ path: this.exportDir(key), directory: Directory.Cache, recursive: true }).catch(() => undefined);
  }

  async clear(): Promise<void> {
    await this.fs.rmdir({ path: CACHE_SUBDIR, directory: Directory.Cache, recursive: true }).catch(() => undefined);
  }
}

export class MemoryTempCache implements TempCache {
  private readonly files = new Map<string, Uint8Array[]>();
  private readonly open_ = new Map<string, Uint8Array[]>();

  get keys(): string[] {
    return [...this.files.keys(), ...this.open_.keys()];
  }

  async open(key: string): Promise<CacheWriter> {
    assertKey(key);
    const parts: Uint8Array[] = [];
    this.open_.set(key, parts);
    return {
      write: async (c) => void parts.push(c),
      finish: async () => {
        this.open_.delete(key);
        this.files.set(key, parts);
      },
      abort: async () => void this.open_.delete(key),
    };
  }

  async prepareExport(key: string): Promise<ExportHandle> {
    const parts = this.files.get(key);
    if (!parts) throw new Error('not found');
    return { blob: new Blob(parts as BlobPart[]) };
  }

  async remove(key: string): Promise<void> {
    this.files.delete(key);
    this.open_.delete(key);
  }

  async clear(): Promise<void> {
    this.files.clear();
    this.open_.clear();
  }
}

export function createTempCache(): TempCache {
  return Capacitor.isNativePlatform() ? new NativeTempCache() : new MemoryTempCache();
}
