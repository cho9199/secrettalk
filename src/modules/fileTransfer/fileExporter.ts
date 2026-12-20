import { Capacitor } from '@capacitor/core';
import { Share } from '@capacitor/share';
import type { TempCache } from './tempCache';

/** 받은 파일을 사용자가 "저장/열기"할 수 있게 OS에 넘긴다. 임시 파일 삭제는 호출자(FileReceiver)가 예약한다. */
export interface FileExporter {
  exportFile(key: string, safeName: string): Promise<void>;
}

export class DefaultFileExporter implements FileExporter {
  constructor(private readonly cache: TempCache) {}

  async exportFile(key: string, safeName: string): Promise<void> {
    const h = await this.cache.prepareExport(key, safeName);
    if (Capacitor.isNativePlatform()) {
      if (!h.uri) throw new Error('no uri');
      await Share.share({ title: safeName, files: [h.uri] });
      return;
    }
    if (!h.blob) throw new Error('no blob');
    const url = URL.createObjectURL(h.blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = safeName;
      a.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
  }
}
