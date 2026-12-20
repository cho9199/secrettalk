# 시크릿톡 (SecretTalk) — Render WebSocket 시그널링 1:1 P2P 채팅

Capacitor + Ionic Vue(TypeScript, Pinia) 기반의 **서버·DB 무저장 1:1 실시간 채팅 앱**입니다.

- 대화·파일은 **WebRTC DataChannel(P2P)** 로만 오가고, 어디에도 저장되지 않습니다.
- 시그널링(초대 링크 교환, SDP/ICE 중계, 접속 상태)만 **Render Web Service `secrettalk`** 의 Node WebSocket 서버(`server/`)가 처리합니다.
  서버는 토큰·세션을 **프로세스 메모리에만** 두며, 채팅/파일 본문은 서버를 지나가지 않습니다.
- 앱 ID: `com.cho.chat` · 앱 이름: **시크릿톡** (`capacitor.config.ts`)

| 항목 | 값 |
|---|---|
| Render 서비스 | `secrettalk` (Web Service · Node · Free · Oregon) |
| 서비스 URL | `https://secrettalk-8vmw.onrender.com` |
| 시그널링 WebSocket | `wss://secrettalk-8vmw.onrender.com` |
| 초대 랜딩 | `https://secrettalk-8vmw.onrender.com/i/<22자 토큰>` |
| 헬스체크 | `https://secrettalk-8vmw.onrender.com/healthz` → `ok` |
| GitHub 저장소 | `cho9199/secrettalk` · 브랜치 `main` (저장소 루트 = 이 프로젝트 루트) |

이 문서는 **Render 서버 확인/배포 → `.env` → 빌드 → Android `.aab` 생성**까지 순서대로 따라 할 수 있게 정리한 운영 배포 가이드입니다.

---

## 0. 한눈에 보는 흐름

```
[호스트 폰]                                   [게스트 폰]
  앱 실행                                       초대 링크/QR 열기
    │ connect() → wss://secrettalk-8vmw.onrender.com │
    │ invite.create ──▶ Render 서버(메모리)          │ invite.peek ──▶ Render 서버
    │ ◀── 22자 토큰 발급(10분 유효)                   │ ◀── 초대 확인(아직 소비 안 함)
    │                                               │ "수락" 버튼 → invite.accept
    │                                               │ 토큰 1회 소비 → sessionId/resumeKey 발급
    │  ◀════════════ SDP/ICE 중계 (Render WebSocket) ══════════════▶  │
    │  ◀════════════ WebRTC DataChannel: 채팅·파일 ═════════════════▶ │  ← Render 를 지나지 않음
    │ '나가기' → 양쪽 즉시 휘발                     │  화면 꺼짐·다른 앱 사용 → 대화 유지        │
```

---

## 1. 준비물

| 항목 | 설명 |
|---|---|
| Node.js **22 LTS 이상** | 검증 환경: v22.22.0 / npm 10.9.4 (Render 는 기본 Node 런타임 사용) |
| Render 계정(무료) | 이 서비스는 이미 `My project` 안에 생성되어 있습니다 |
| GitHub 저장소 `cho9199/secrettalk` | Render 가 이 저장소의 `main` 브랜치를 빌드/배포합니다 |
| Android Studio (최신) | 포함된 JDK 사용 권장, Android SDK 설치 |
| Google Play 개발자 계정 | `.aab` 업로드용 |

> `tests/` 의 125개 테스트는 Render 없이 로컬에서 `npm test` 로 전부 돌아갑니다.
> (WebSocket 서버 E2E는 테스트가 임시 포트로 `server/` 를 직접 띄워 검증합니다.)

---

## 2. Render 서버 (이미 생성된 서비스)

Render 대시보드 → `My project` → `secrettalk` 의 설정입니다. 대시보드에서 그대로 확인할 수 있습니다.

| 설정 | 값 |
|---|---|
| Type / Runtime / Plan | Web Service · Node · **Free** |
| Region | Oregon (US West) |
| Repository / Branch | `cho9199 / secrettalk` · `main` |
| Root Directory | (비움 = 저장소 루트) |
| **Build Command** | `npm ci --include=dev` |
| **Start Command** | `npm run server` (= `tsx server/src/index.ts`) |
| Auto-Deploy | On Commit |
| Health Check Path | `/healthz` (대시보드 Health Checks 에 입력 권장 — 미설정이어도 동작) |
| Environment Variables | 필요 없음 (Render 가 `PORT` 를 자동 주입, 서버는 `0.0.0.0:$PORT` 로 바인딩) |

### 배포가 시작되지 않는 경우 (중요)

- Render 는 **저장소가 비어 있으면 배포를 만들지 않습니다**:
  `Your service has not been deployed because the repository is empty. Make a commit before retrying.`
- 이때는 이 프로젝트의 **루트 파일들(`package.json`, `package-lock.json`, `server/`, `src/`, …)을 그대로** `cho9199/secrettalk` 의 `main` 브랜치에 푸시하면 커밋이 생기고 자동으로 빌드가 시작됩니다.
  - ⚠️ `ephemeral-chat/` 폴더 같은 하위 폴더째 올리지 말고, **폴더 안의 내용물을 저장소 루트에** 올려야 `npm ci`/`npm run server` 가 동작합니다. (Root Directory 를 비워 두었기 때문)
  - `.env` 는 `.gitignore` 에 있어 커밋되지 않습니다. **서버에는 `.env` 가 필요 없습니다.** (`.env` 는 앱 빌드용)
  - `node_modules/`, `dist/`, `android/` 도 커밋하지 않습니다.
- 푸시 후 Render 대시보드 → `Deploys` / `Logs` 에서 `[signaling] listening on :<port> …` 로그가 뜨면 정상입니다.
- 배포가 끝난 뒤 확인:

```bash
curl https://secrettalk-8vmw.onrender.com/healthz     # → ok
```

### 무료 플랜 슬립(콜드 스타트) 안내

Render 무료 플랜은 **15분 미사용 시 슬립**하고, 다음 요청이 오면 인스턴스를 깨웁니다. 깨어나는 데 **50초 이상** 걸릴 수 있습니다
(대시보드에도 “Your free instance will spin down with inactivity, which may delay requests by 50 seconds or more.” 안내가 표시됩니다).

- 앱의 시그널링 WebSocket 연결 타임아웃은 이를 견디도록 **60초**(`DEFAULT_SIGNALING_CONNECT_TIMEOUT_MS`)로 설정되어 있습니다.
- 자고 있는 상태에서 앱으로 처음 초대를 만들면 “초대 링크 생성 중…” 화면이 최대 1분가량 걸릴 수 있고, 그 뒤에는 바로 붙습니다.
- 슬립 상태에서는 메모리(대기 초대·세션)가 초기화되므로, **진행 중이던 초대는 만료**됩니다. (초대를 만들 때 서버가 깨어나므로 평소에는 문제 없음)
  세션은 양측이 가진 **HMAC 서명 resumeKey** 로 같은 `sessionId` 를 다시 모으면 복원되므로, 슬립 뒤에도 대화가 유지됩니다. (앱이 켜져 있는 동안에는 5분마다 가벼운 ping 으로 슬립을 막습니다)

### 서버가 제공하는 엔드포인트 (`server/src/server.ts`)

| 요청 | 응답 |
|---|---|
| `GET /healthz`, `HEAD /healthz` | `200 ok` (plain text, no-store) |
| `GET /i/<22자 토큰>` | 정적 초대 랜딩 HTML (토큰을 소비하지 않음, “앱에서 초대 확인하기” `myapp://invite?token=…` 버튼) |
| 그 외 HTTP | `404` |
| WebSocket `wss://secrettalk-8vmw.onrender.com` | JSON 텍스트 시그널링 (`hello` → `invite.*` / `session.*` / `signal` / `ping`) |

---

## 3. `.env` 입력 (Render WebSocket 모드)

`.env` 파일이 프로젝트 루트에 들어 있습니다. (`.env.example` 도 같은 값으로 맞춰 두었습니다.)

```env
# Supabase 서버리스 시그널링은 사용하지 않음 (두 값이 모두 비면 WebSocket 모드)
VITE_SUPABASE_URL=
VITE_SUPABASE_ANON_KEY=

# Render 시그널링 WebSocket 주소
VITE_SIGNALING_URL=wss://secrettalk-8vmw.onrender.com

# Render 서버가 /i/<token> 랜딩을 서빙
VITE_LANDING_BASE_URL=https://secrettalk-8vmw.onrender.com

# 공개 STUN (운영 연결률을 높이려면 TURN(TLS) 추가 권장)
VITE_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
```

- `VITE_SUPABASE_URL` 과 `VITE_SUPABASE_ANON_KEY` 가 **둘 다** 있으면 앱은 Supabase Realtime 시그널링을 사용합니다.
  비어 있으면(이 패키지 기본값) WebSocket 시그널링 모드로 `VITE_SIGNALING_URL` 에 연결합니다.
- `.env` 가 누락되거나 `VITE_SIGNALING_URL`/`VITE_LANDING_BASE_URL` 이 비어 있어도 `src/config/appConfig.ts` 의 fallback 이
  Render 서버(`wss://secrettalk-8vmw.onrender.com`, `https://secrettalk-8vmw.onrender.com`)를 바라봅니다.
- Vite 는 `VITE_*` 값을 **빌드 결과물(dist/)에 포함**하므로, 값을 바꿨다면 `npm run build` 와 `npx cap sync android` 를 다시 실행해야 앱에 반영됩니다.
- **TURN 안내**: 같은 Wi-Fi 끼리는 STUN 만으로 대개 연결되지만, 셀룰러 ↔ Wi-Fi 처럼 대칭 NAT 환경은 TURN 이 없으면 연결 실패율이 큽니다.
  무료~저가 TURN(Metered, Cloudflare Calls, 자체 coturn 등)을 준비해 `VITE_ICE_SERVERS` JSON 배열에 `{"urls":"turn:...","username":"...","credential":"..."}` 형태로 추가하세요.
  (TURN 자격증명을 코드에 하드코딩하지 말고, 필요하면 `src/config/iceServers.ts` 의 `setIceServersProvider()` 로 단기 자격증명을 주입할 수 있습니다.)

---

## 4. 설치 · 검증 · 웹 빌드

```bash
npm ci                 # package-lock.json 기준 설치 (Render 와 동일)
npm run typecheck      # 타입 검사 (앱 + 서버)
npm test               # 단위/통합/E2E 테스트 125개
npm run build          # vue-tsc --noEmit && vite build → dist/ 생성
```

모두 통과하면 `dist/` 가 만들어집니다. (Capacitor 의 `webDir: 'dist'`)

---

## 5. Android 앱(.aab) 만들기

처음 한 번만 네이티브 프로젝트를 생성하고, 그 뒤에는 빌드할 때마다 `sync` 합니다.

```bash
npm run build
npx cap add android       # 최초 1회만 (android/ 폴더 생성)
npx cap sync android      # dist/ 와 플러그인을 android/ 에 반영 (빌드할 때마다)
```

### 5-1. Android Studio 에서 열기

```bash
npx cap open android
```

### 5-2. 최초 1회 네이티브 설정 확인 (`android/app/src/main/AndroidManifest.xml`)

- `application` 태그에 `android:allowBackup="false"` 를 추가(대화 내용은 저장하지 않지만 OS 백업 제외 권장).
- 초대 딥링크 `myapp://invite?token=...` 를 열 수 있도록 `MainActivity` 안에 intent-filter 추가:

```xml
<activity ... android:name=".MainActivity" ...>
  <intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="myapp" android:host="invite" />
  </intent-filter>
</activity>
```

- `INTERNET` 권한은 Capacitor 템플릿에 기본 포함되어 있습니다.
- 초대 링크는 `https://secrettalk-8vmw.onrender.com/i/<token>` 랜딩 페이지로 열립니다. 랜딩의 “앱에서 초대 확인하기” 버튼(`myapp://invite?token=...`)으로 앱이 열리므로 **App Links 설정은 필수가 아닙니다**.
  (랜딩 주소를 앱으로 바로 열고 싶으면 App Links(`android:autoVerify="true"`) + `pathPrefix="/i/"` 와 해당 도메인의 `assetlinks.json` 이 필요합니다.)

### 5-3. 버전 올리기

`android/app/build.gradle` 의 `versionCode`(정수, 배포할 때마다 +1)와 `versionName`(예: `1.0.0`)을 수정합니다.
`applicationId` 는 `com.cho.chat` 으로 생성됩니다.

### 5-4. 서명된 .aab 생성

1. Android Studio 메뉴 → **Build → Generate Signed App Bundle / APK…**
2. **Android App Bundle** 선택 → Next
3. **Create new…** 로 키스토어(`.jks`)를 처음 한 번 만들고 **비밀번호·경로를 안전하게 보관**합니다. (키를 잃으면 업데이트를 못 올립니다.)
4. Build Variant: **release** → Finish
5. 결과: `android/app/release/app-release.aab` (또는 선택한 경로)

> CLI 로 만들려면: `cd android && ./gradlew bundleRelease`
> (서명 설정은 `android/app/build.gradle` 의 `signingConfigs` 에 키스토어 정보를 넣거나 Android Studio 방식을 권장)

### 5-5. Google Play Console 업로드

Play Console → 내 앱 → **프로덕션(또는 테스트 트랙) → 새 버전 만들기** → `.aab` 업로드 → 출시 노트 작성 → 검토 제출.
처음 올리는 앱이라면 앱 내용(개인정보처리방침 URL, 데이터 안전 섹션: “수집·저장 없음”, 광고 없음 등)을 먼저 입력해야 합니다.

---

## 6. 공유 링크(https 랜딩)

- `VITE_LANDING_BASE_URL=https://secrettalk-8vmw.onrender.com` 이므로 QR·공유 링크는 `https://secrettalk-8vmw.onrender.com/i/<22자 토큰>` 모양입니다.
- 이 랜딩은 **Render 서버가 직접 서빙**합니다(`server/src/landing.ts` 의 `renderLanding()`). 별도 정적 호스팅이 필요 없습니다.
- 경로: `GET /i/<22자 토큰>` → 토큰 **형식만** 확인해서 “앱에서 초대 확인하기(`myapp://invite?token=...`)” 버튼을 보여주는 HTML. 이 요청은 토큰을 소비하지 않습니다.
- 링크 미리보기 크롤러(카카오톡 등)가 https 링크를 열어도 토큰은 유지되며, **앱에서 “수락” 버튼을 눌렀을 때만** 소비됩니다.
- 랜딩 응답에는 `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`, CSP(`default-src 'none'`) 가 붙습니다.

---

## 7. WebSocket 시그널링 서버 동작 원리 (`server/`)

`server/src/server.ts` 의 최소 시그널링 서버입니다. 디스크/DB 접근이 없고 모든 상태(토큰·세션·쿨다운)는 프로세스 메모리에만 있습니다.

- **프로토콜**: WebSocket 텍스트(JSON)만 허용. 바이너리 프레임은 `1003` 으로 종료. 프레임 상한 64KB(`maxPayloadBytes`).
- **연결 시**: 서버가 `hello { clientId, protocol, inviteTtlMs }` 를 푸시.
- **초대**: `invite.create` → 22자 base64url 토큰(128-bit), TTL **10분** (`INVITE_TTL_MS` 로 10~15분 범위 조정 가능).
  - 클라이언트당 대기 초대 최대 3개, 거절 시 초대자 쿨다운 30초, 차단 시 1시간, 실패 시도 1분당 10회 제한.
- **수락**: `invite.accept` 에서 토큰 **1회 소비** → `sessionId`·양측 `resumeKey` 발급.
- **세션**: `signal`(SDP/ICE) 중계만 수행. 앱은 사용자가 ‘나가기’를 누를 때까지 대화를 유지하므로, 한쪽이 끊겨도 **24시간**(`DEFAULT_SESSION_GRACE_MS`, `SESSION_GRACE_MS` 로 조정 가능) 유지하고 `session.resume` 으로 재결합합니다. 25초 하트비트(ping/pong)로 죽은 소켓을 정리하고, 클라이언트는 5분마다 ping 을 보내 Render 슬립(15분 무트래픽)을 막습니다.
  - `resumeKey` 는 `(sessionId, role)` HMAC 서명 토큰이라, Render 무료 플랜 슬립·재배포로 서버 메모리가 비워져도 양측이 돌아오면 같은 `sessionId` 로 세션을 복원합니다. (`SESSION_SECRET` 환경변수로 서명 비밀값 지정 — 미설정 시 서버 기본값 사용)
  - 명시적으로 종료(`session.close`·유예 만료 `sweep`)된 세션은 서버가 살아있는 동안 재결합을 거절합니다.
- **초대자 이탈**: 소켓이 닫히면 그 클라이언트의 대기 초대는 즉시 폐기.
- **로그**: 토큰·SDP·사용자 식별 정보를 남기지 않음. 기동 로그는 `[signaling] listening on :<port> (invite ttl 10 min, in-memory only)` 한 줄.
- **환경변수**: `PORT`(Render 주입), `HOST`(기본 `0.0.0.0`), `APP_SCHEME`(기본 `myapp`), `INVITE_TTL_MS`, `SESSION_GRACE_MS`(기본 24시간), `SESSION_SECRET`(resumeKey 서명) 등 (`server/src/config.ts`).

로컬에서 서버만 띄워 보려면:

```bash
npm run server        # 기본 :8787 — ws://localhost:8787, http://localhost:8787/healthz
# .env.local 예: VITE_SIGNALING_URL=ws://localhost:8787
```

---

## 8. (선택) Supabase 서버리스 모드

`VITE_SUPABASE_URL` 과 `VITE_SUPABASE_ANON_KEY` 를 **둘 다** 채우면 앱은 `src/modules/signaling/supabaseSignalingClient.ts`(Supabase Realtime Broadcast + Presence)를 사용합니다.
호스트 클라이언트가 서버 역할을 대신 하며, 서버 호스팅 없이 동작합니다. (기존 코드·테스트 그대로 유지)
Render WebSocket 모드를 쓸 때는 두 값을 비워 두면 됩니다.

---

## 9. 구조

```
shared/protocol.ts              WS/S2C 프로토콜 타입(본문/파일 필드 없음)
shared/push.ts                  푸시 페이로드 고정 스키마 {v:1,t:'wake'}
server/src/
  index.ts                        진입점 (loadConfig → createSignalingServer → listen)
  server.ts                       HTTP(/healthz, /i/<token>) + WebSocket 시그널링 서버
  config.ts                       PORT/HOST/APP_SCHEME/INVITE_TTL_MS 등 (10~15분 검증)
  inviteStore.ts                  초대 토큰(메모리, TTL, 1회 소비) · cooldown.ts · sessionRegistry.ts
  landing.ts                      초대 랜딩 HTML 템플릿(토큰 미소비) · validate.ts
src/modules/signaling/
  signalingClient.ts              SignalingClient(WebSocket) + 공개 계약 SignalingTransport·SignalingError
  supabaseSignalingClient.ts      (선택) SupabaseSignalingClient (Broadcast+Presence, 서버리스)
  wire.ts                         Supabase Broadcast/Presence 페이로드 검증·정제
src/modules/invite/             링크 생성·파싱, 딥링크, 초대 스토어
src/modules/webrtc/             PeerSession (offer/answer/ICE, epoch, ICE restart→재생성), frames
src/modules/fileTransfer/       FileSender(백프레셔) · FileReceiver · TempCache · Exporter
src/modules/ephemeralLifecycle/ appStateChange 정책(백그라운드 무제한 유지·프라이버시 마스킹), 클립보드 가드
src/modules/chat/chatController.ts  오케스트레이터 + purgeAll
src/stores/ + 각 모듈 store     인메모리 Pinia (영속화 플러그인 없음)
src/config/                     appConfig(Render URL fallback·타임아웃·VITE_*) · iceServers(STUN/TURN 주입)
tests/                          vitest 단위/통합/E2E + 테스트용 가짜 Supabase 허브
```

---

## 10. 검증 (`npm test`, 총 125개)

| 요구 검증 | 테스트 |
|---|---|
| WebSocket 서버: 토큰 만료·쿨다운·차단·1회 소비·대기 초대 3개·실패 제한, 세션 유예·재시작 복원 등 서버 규칙 | `server/test/*` (26) |
| WebSocket E2E: 초대→수락→P2P→채팅·파일→휘발, 연결 실패/종료 처리, 백그라운드 재결합, 서버 재시작 복원, keepalive | `tests/e2e.test.ts` (8) |
| 수락 전 PC/채널 미생성, peek 전용 딥링크, 수락 클릭 시에만 accept, 무제한 유지·복구 재시도 | `tests/controller.test.ts` (23) |
| 청크 백프레셔·상한·정체/취소, 임시 파일 파기 | `tests/fileTransfer.test.ts` (16) |
| 백그라운드 무제한 유지·마스킹·복구 실패 시 비파기·유한 유예(벽시계 재검사·경계값) | `tests/lifecycle.test.ts` (15) |
| 무저장 정적 가드(localStorage/IndexedDB/SQLite 등 금지, Pinia persist 금지) | `tests/noPersistence.test.ts` (8) |
| PeerSession 협상·재협상·복구 | `tests/peerSession.test.ts` (13) |
| 초대 링크 파싱 | `tests/inviteLinks.test.ts` (3) |
| (선택 모드) Supabase 서버리스 시그널링 | `tests/supabaseSignaling.test.ts` (13) |

> WebSocket E2E 는 테스트가 임시 포트로 `server/` 를 직접 띄워 검증하므로 Render 없이 로컬에서 돌아갑니다.

### 실기기 수동 체크리스트
1. Render `https://secrettalk-8vmw.onrender.com/healthz` 가 `ok` 인지 확인(슬립 상태면 첫 요청이 50초 이상 걸릴 수 있음).
2. 두 기기(셀룰러 ↔ Wi-Fi, TURN 포함)에서 초대 → 확인 화면 → 수락 → 채팅 → 20MB 파일 전송(바이트 일치).
3. 카카오톡/문자로 `https://secrettalk-8vmw.onrender.com/i/<token>` 링크 전송 후 미리보기 생성 → 이후 앱에서 수락 가능한지(토큰 미소비).
4. 채팅 중 화면을 끄거나 다른 앱을 1시간 이상 쓰다가 돌아오면 → 대화·파일이 그대로 남아 있고 자동으로 재연결됨(백그라운드 자동 삭제 없음). 두 기기 모두 오래 꺼 두었다 돌아와도 유지.
5. ‘나가기’를 누르면 → 양쪽 모두 즉시 삭제 + “상대가 대화를 종료했습니다” 안내.
6. 앱 전환기에서 대화 화면 마스킹, 강제 종료(OS가 앱 프로세스를 죽임) 후 재실행 시 홈(대화 없음, 캐시 폴더 비어 있음).
7. Render 대시보드 → `Logs` 에서 오류 없이 접속이 붙는지 확인(토큰은 로그에 남지 않음).

---

## 11. 문제 해결

| 증상 | 확인할 것 |
|---|---|
| “서버에 연결하지 못했어요.” (초대 링크 생성/열기 실패) | ① Render `Deploys` 에 성공한 배포가 있는지(저장소가 비어 있으면 배포 자체가 안 됨 → GitHub `cho9199/secrettalk` `main` 에 프로젝트 루트를 푸시). ② `https://secrettalk-8vmw.onrender.com/healthz` 응답 확인. ③ 무료 플랜 슬립에서 깨어나는 중일 수 있음(최대 50초+, 앱 연결 타임아웃 60초). ④ `.env` 의 `VITE_SIGNALING_URL` 오타 여부와 빌드 후 `npm run build`→`npx cap sync android` 재실행 여부. ⑤ 기기 네트워크 |
| Render 대시보드에 “repository is empty” 경고 | GitHub 저장소에 아직 커밋이 없습니다. 이 프로젝트 루트를 `main` 브랜치에 푸시하세요. (`ephemeral-chat/` 폴더째가 아니라 그 안의 파일들을 루트에) |
| 배포 실패 — `npm ci` 오류 | 저장소 루트에 `package.json`·`package-lock.json` 이 있는지 확인. Build Command 는 `npm ci --include=dev` 여야 `tsx`(devDependency)가 설치됩니다 |
| 배포 후 502 / 응답 없음 | Render `Logs` 에 `[signaling] listening on :<port>` 가 떴는지 확인. 서버는 `process.env.PORT`/`0.0.0.0` 을 사용합니다 |
| 초대 링크를 열면 바로 “유효하지 않은 초대” | 호스트 앱이 화면에 떠 있는지, 만료 10분 경과 여부, Render 인스턴스가 슬립/재시작되어 메모리의 초대가 사라졌는지 확인. 호스트가 백그라운드/종료하면 대기 초대는 즉시 폐기됩니다 |
| 수락 후 연결이 안 됨(“상대와 연결하지 못했습니다”) | TURN 미설정(특히 셀룰러↔Wi-Fi), 방화벽 UDP 차단. `VITE_ICE_SERVERS` 에 TURN(TLS/443 또는 TCP) 추가 |
| 초대 링크가 `myapp://invite?...` 로만 나옴 | `.env` 의 `VITE_LANDING_BASE_URL` 이 비었거나 빌드에 반영되지 않았습니다. `npm run build` → `npx cap sync android` 재실행 |
| 빌드 시 Node 버전 경고 | Node 22 LTS 이상(권장 24 LTS) 사용 |

---

## 12. 알려진 한계 (Render WebSocket 모드 기준)

- **무료 플랜 슬립**: 15분 무트래픽 시 슬립, 첫 요청은 50초 이상 지연될 수 있습니다(앱 연결 타임아웃 60초, 앱은 백오프로 재시도). 앱이 켜져 있는 동안에는 5분마다 ping 을 보내 슬립을 막고, 슬립으로 메모리의 세션이 사라져도 서명된 resumeKey 로 양측이 돌아오면 세션을 복원합니다. 대기 중이던 초대는 슬립 시 사라집니다.
- **백그라운드 유지의 한계**: 기본 정책은 ‘나가기’를 누르기 전까지 유지입니다. 다만 ① **안드로이드 OS가 메모리 회수로 앱 프로세스를 강제 종료**하면 인메모리 대화는 함께 사라지고(재실행 시 홈), ② 두 기기의 망이 완전히 바뀐 경우(예: 셀룰러↔Wi-Fi) TURN 서버가 없으면 P2P 재연결이 막힐 수 있으며, ③ 상대가 ‘나가기’를 누르거나 서버 유예(24시간)를 넘겨 세션이 종료되면 그때는 양쪽이 파기됩니다. iOS/Android 는 백그라운드에서 소켓/WebRTC 를 중단할 수 있어 복귀 시 `connect()`→`resumeSession()`(또는 서명 토큰으로 세션 복원)→ICE restart/재생성 경로에 의존합니다.
- **중계자 신뢰**: 시그널링(SDP/ICE)은 서버를 거치므로, 서버 운영자를 신뢰해야 합니다. 채팅·파일 본문은 P2P(WebRTC DTLS)로만 오갑니다. 대화 시작 시 짧은 확인 코드(SAS) 대조를 권장(미구현).
- **마스킹은 웹 레이어**: OS 스냅샷 보호는 네이티브(`FLAG_SECURE` 등) 보강이 필요합니다.
- **파기의 의미**: JS 문자열은 안전 소거 불가(참조 제거+GC), 클립보드는 best-effort.
- **인메모리 상태**: 서버는 단일 인스턴스(수평 확장 없음) 기준이며, 프로세스 메모리에만 보관합니다.
- 푸시·앱 내 QR 스캐너·SAS·실기기 자동 검증은 포함하지 않았습니다.
