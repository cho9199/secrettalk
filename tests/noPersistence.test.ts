import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WAKE_NOTIFICATION_TEXT, buildWakePush, isSafeWakePush } from '../shared/push';

const ROOT = join(__dirname, '..');

function walk(dir: string, exts: string[], out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => p.endsWith(e))) out.push(p);
  }
  return out;
}

/** 주석을 제거한 소스(주석에 금지어를 설명 목적으로 쓸 수 있으므로) */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

const clientFiles = walk(join(ROOT, 'src'), ['.ts', '.vue']);
const serverFiles = walk(join(ROOT, 'server/src'), ['.ts']);
const rel = (f: string) => relative(ROOT, f).replace(/\\/g, '/');

describe('무저장 원칙 (정적 가드)', () => {
  it('클라이언트: 브라우저/단말 영속 저장소 API 를 사용하지 않는다', () => {
    const forbidden = /\b(localStorage|sessionStorage|indexedDB|IndexedDB|openDatabase|document\.cookie|CacheStorage|caches\.(open|match)|navigator\.storage)\b|@capacitor-community\/sqlite|@capacitor\/preferences|persistedstate|pinia-plugin-persist|idb-keyval|localforage|dexie/;
    const hits = clientFiles.filter((f) => forbidden.test(code(f))).map(rel);
    expect(hits).toEqual([]);
    expect(clientFiles.length).toBeGreaterThan(20); // 스캔 대상이 비어있지 않음을 확인
  });

  it('Filesystem 은 tempCache.ts 에서만 쓰고, Cache 디렉터리 외 위치는 참조하지 않는다', () => {
    const users = clientFiles.filter((f) => /@capacitor\/filesystem/.test(code(f))).map(rel);
    expect(users).toEqual(['src/modules/fileTransfer/tempCache.ts']);
    const src = code(join(ROOT, 'src/modules/fileTransfer/tempCache.ts'));
    expect(src).not.toMatch(/Directory\.(Documents|Data|External|ExternalStorage|ExternalCache|Library|Temporary)/);
    expect(src.match(/Directory\.\w+/g)!.every((d) => d === 'Directory.Cache')).toBe(true);
  });

  it('Pinia 에는 영속화 플러그인을 붙이지 않는다', () => {
    const main = code(join(ROOT, 'src/main.ts'));
    expect(main).toMatch(/createPinia\(\)/);
    expect(main).not.toMatch(/pinia\.use\(|persist/i);
  });

  it('서버: 파일시스템/DB 모듈을 import 하지 않는다 (프로세스 메모리 전용)', () => {
    const forbidden = /from\s+['"](node:)?fs(\/promises)?['"]|require\(['"](node:)?fs|sqlite|better-sqlite3|\bpg\b|mongodb|mongoose|redis|level(db)?\b|createWriteStream|writeFile|appendFile/;
    const hits = serverFiles.filter((f) => forbidden.test(code(f))).map(rel);
    expect(hits).toEqual([]);
  });

  it('서버 프로토콜 타입에는 채팅/파일 본문을 담을 필드가 없다', () => {
    const proto = code(join(ROOT, 'shared/protocol.ts'));
    expect(proto).not.toMatch(/\b(text|body|content|message|filename|fileName|payload|data:\s*(string|ArrayBuffer|Blob))\s*[:?]/);
  });

  it('의존성 목록에 DB/영속화 계열 패키지가 없다', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const banned = names.filter((n) => /sqlite|indexeddb|idb|dexie|localforage|persist|preferences|mongo|redis|^pg$|typeorm|prisma|firebase/i.test(n));
    expect(banned).toEqual([]);
  });
});

describe('푸시 페이로드', () => {
  it('고정 스키마(v, t)만 허용하며 본문·파일명 필드를 실을 수 없다', () => {
    const p = buildWakePush();
    expect(p).toEqual({ v: 1, t: 'wake' });
    expect(Object.keys(JSON.parse(JSON.stringify(p))).sort()).toEqual(['t', 'v']);
    expect(isSafeWakePush(p)).toBe(true);
    for (const bad of [{ ...p, body: '비밀 메시지' }, { ...p, filename: 'a.pdf' }, { ...p, from: 'bob' }, { v: 1 }, { v: 2, t: 'wake' }, { v: 1, t: 'msg' }, [], null, 'wake']) {
      expect(isSafeWakePush(bad)).toBe(false);
    }
  });

  it('알림 문구는 고정 문자열이다', () => {
    expect(WAKE_NOTIFICATION_TEXT).toEqual({ title: '새 알림', body: '앱을 열어 확인하세요.' });
    expect(Object.isFrozen(WAKE_NOTIFICATION_TEXT)).toBe(true);
  });
});
