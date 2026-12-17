# 자막라인 · Subtitle Workbench 개발 저장소

영상·오디오에서 자막을 생성하고 번역·편집하는 웹 및 Android 도구입니다. OpenAI API로 음성 인식과 번역을 수행하고 `SRT`, `VTT`, `JSON` 파일을 내보냅니다.

웹에서는 `ffmpeg.wasm`, Android에서는 Media3로 오디오를 추출합니다. Android 앱은 구간별 진행 상태를 기기에 저장하여 중단된 작업을 이어갈 수 있습니다.

웹의 Worker 프록시와 브라우저 직접 호출은 사용자가 자신의 OpenAI API 키를 입력합니다.

## Android 이용 시간 버전 · SUB-038

개발 중인 Android 버전은 기존 자막 가져오기와 직접 편집, 파일 저장을 무료로 제공합니다. 새 AI 작업은 Google 로그인과 이용 시간 확인 후 시작합니다. 운영자 API 키는 [이용 시간 서버](server/subtitle-time/README.md)에서만 사용합니다. [빌드 구성과 검증 범위](android/README.md)를 먼저 확인하세요. 아래의 이전 버전 연결 방식과 공개 APK는 이 변경이 반영되기 전의 기록입니다.

## Android 0.10.0 테스트 서버 연결

기존 개인 OpenAI API 연결과 로컬 AI를 유지하면서 별도의 테스트 서버 연결을 추가합니다. 설정에서 HTTPS 서버 주소와 전용 접근 코드를 입력하면 파일 전사·번역·GPT 실시간 마이크가 선택한 서버를 거쳐 실제 OpenAI API를 사용합니다. 테스트 코드와 개인 API 키는 다른 Keystore 저장소에 보관하며 저장된 비밀값을 WebView로 반환하지 않습니다. 테스트 연결은 모든 사용자에게 동일하게 표시되고, 개인 키나 유료 계정을 심사자에게 요구하지 않습니다.

서버 구현·배포 구성은 [독립 테스트 서버](server/review-relay/README.md)에 있습니다. 서버 운영자의 키는 이 독립 서버의 환경에만 설정합니다. 아래의 기존 웹 Worker에는 운영자 키를 추가하지 않습니다. 서버를 배포하고 유효한 전용 키·코드를 설정하기 전에는 실제 테스트 접근이 제공되지 않습니다. 앱 업데이트·서버 테스트·실제 서버 배포·유료 API 검증·Play 심사 완료는 서로 다른 상태입니다.

## v0.8.0 화면 리디자인

웹 생성·편집·내보내기 및 Android 영상 추가·작업·결과·설정·자막 편집·마이크 인식 화면에 일관된 흑백 디자인을 적용했습니다. 320–1280px 반응형과 API 키/삭제 확인 영역의 가독성을 검증합니다. 자세한 디자인 토큰·화면별 검수 기준은 [v0.8 UI 가이드](docs/design-v0.8.md)를 참고하세요.

**주의:** 아래 공개 GitHub 릴리스 APK v0.4.0은 과거 버전이며, v0.8.0 디자인을 포함하지 않습니다. 새 디버그 APK는 GitHub Actions의 검증 아티팩트에서 확인할 수 있습니다. 실제 Play Store 테스트 배포는 별도 서명키·Play 서비스 계정 설정이 필요합니다.

## 이전 Android 앱

**[Android 0.4.0 APK 다운로드](https://github.com/hebi10/subtitle-workbench/releases/download/v0.4.0/haebi-subtitles-0.4.0.apk)** · [릴리스 안내](https://github.com/hebi10/subtitle-workbench/releases/tag/v0.4.0)

Android 8.0 이상에서 다운로드한 APK를 열어 설치할 수 있습니다. 현재는 개발용 서명으로 제공하는 공개 테스트 버전입니다. 자막 생성에는 각 사용자의 OpenAI API 키가 필요하며 API 요금은 해당 계정에 별도로 청구됩니다. GitHub의 `Source code (zip)`은 소스 코드이므로, 앱 설치에는 `.apk` 파일을 선택하세요.

`android/`에 Android 8.0 이상용 앱을 제공합니다. 최대 3시간 영상, 7분 단위 네이티브 오디오 추출, 상세 진행 표시와 기기 내 체크포인트 저장을 지원합니다. 180분 영상은 26구간으로 처리하며, 강제 중지 후에는 앱을 다시 열어 저장된 진행을 확인합니다. 서버 처리 여부를 모르는 유료 요청은 일시정지되어 이어하기가 필요하며 재요청 비용이 발생할 수 있습니다. 사용자 API 키를 암호화해 저장하고 `gpt-6-luna`를 번역 기본 모델로 사용합니다. [설치·빌드·검증 안내](android/README.md)를 참고하세요.

## 로컬 실행

```bash
npm start
```

출력된 로컬 URL을 브라우저에서 엽니다. 포트가 사용 중이면 개발 서버가 다음 포트를 선택하므로, Worker의 로컬 `ALLOWED_ORIGINS`도 실제 출력된 Origin과 일치시켜야 합니다.

## 사용 순서

1. 영상 또는 오디오 파일을 선택합니다.
2. 기본값이자 권장 방식인 `Worker 프록시 사용`을 선택하고 자신의 OpenAI API 키와 배포된 Worker URL을 입력합니다.
3. 필요하면 `브라우저 직접 호출`로 전환할 수 있습니다. 이 모드도 자신의 OpenAI API 키가 필요하며, OpenAI의 브라우저 CORS 정책에 따라 요청이 거부될 수 있습니다. 직접 호출이 실패하면 Worker 모드를 사용합니다.
4. 기본적으로 API 키는 현재 페이지 메모리에서만 사용됩니다. 선택적으로 이 기기에 암호화해 저장할 수 있습니다.
5. `자막 생성 시작`을 누르고, 완료 후 `SRT`, `VTT`, `JSON` 파일을 다운로드합니다.

## 여러 파일 처리와 편집

- 여러 파일을 선택하면 순서대로 처리합니다. 완료된 파일은 상단 `작업 결과`에 남으며, 결과를 선택해 편집하거나 각각 다운로드할 수 있습니다.
- 기본적으로 작업은 현재 페이지에 유지됩니다. 사용자가 자동 저장을 켜면 IndexedDB에 자막, 파일명·길이, 싱크, 부분 번역 상태를 저장하고 다음 방문 시 복구합니다. 원본 영상·오디오, API 키, Worker 주소, 실행 취소/다시 실행 이력은 저장하지 않습니다. 자막은 별도로 암호화하지 않으므로 공용 브라우저에서는 사용하지 마세요. 자동 저장 끄기 및 기록 삭제로 저장 기록을 제거할 수 있으며 현재 탭의 결과는 유지됩니다. 사이트 데이터 삭제, 저장 용량 제한, 브라우저 정책에 따라 복구할 수 없는 경우가 있으므로 필요한 결과를 파일로 내려받으세요.
- 편집 탭에서도 영상을 보면서 자막을 수정할 수 있습니다. 텍스트·시간 변경과 병합·분할은 `실행 취소`와 `다시 실행`으로 최대 50단계까지 되돌릴 수 있습니다.
- 번역 여부와 대상 언어는 기본 설정에서 선택합니다. 번역을 끄면 원문 자막을 생성합니다.
- 파일 처리에 실패하면 남은 파일은 시작하지 않고 완료·실패·미처리 수를 표시합니다. 이미 완료된 결과는 그대로 유지됩니다.
- 인증·설정 오류는 바로 중단합니다. 요청 제한·서버 오류·네트워크 오류는 짧은 대기 후 최대 3회 요청하며, 오류가 계속되면 중단합니다. 번역 응답 누락이나 형식 오류에만 자막 묶음을 나누는 재처리를 적용합니다.
- `중단`은 활성 API 요청과 FFmpeg 작업을 취소합니다. 작업 정리가 끝난 뒤 다시 실행할 수 있습니다.

## 검증

`npm test`로 자막 처리, API 오류·취소, FFmpeg 수명 주기, 배치 실행, 편집 이력의 자동화 테스트를 실행합니다.

로컬 서버에서 `/tests/browser-workflow.html`을 열면 브라우저 통합 회귀 테스트를 실행할 수 있습니다. 실제 앱 화면과 모듈을 사용하며 미디어 처리와 API 응답은 테스트용으로 대체하므로 외부 API를 호출하지 않습니다. 이 검증은 실제 영상 코덱, CDN 로딩, API 품질·비용 검증을 대신하지 않습니다.

## 데이터 흐름

- 영상 입력의 원본 영상 파일은 브라우저 안에서 처리되고, 여기서 추출한 음성이 전사를 위해 전송됩니다. 오디오 입력은 브라우저에서 변환·분할되며, 변환된 전체 음성 내용이 전사를 위해 OpenAI로 직접 또는 Worker를 거쳐 전송됩니다.
- 브라우저에서 추출하고 분할한 음성은 전사를 위해 전송됩니다.
- 전사된 자막 텍스트는 번역을 위해 전송됩니다.
- Worker 모드에서는 음성과 자막 텍스트 및 사용자의 API 키가 배포된 Worker를 거쳐 OpenAI로 전달됩니다. 브라우저 직접 모드에서는 브라우저가 이를 OpenAI로 직접 전송합니다.

## API 키 보관

`이 기기에 암호화해 저장`은 기본적으로 선택되어 있지 않습니다. 선택하지 않으면 API 키는 현재 페이지 메모리에서만 사용되며 새로고침하거나 페이지를 닫으면 사라집니다.

암호화 저장을 선택하면 브라우저가 로컬 암호로 `PBKDF2-SHA-256` 키를 파생하고 `AES-GCM`으로 API 키를 암호화합니다. `localStorage`의 암호화 자격 증명 레코드에는 `version`, `ciphertext`, `salt`, `iv`만 저장됩니다. 연결 방식과 Worker URL 같은 비밀이 아닌 설정은 별도 레코드에 저장됩니다.

복호화된 API 키는 잠금을 해제한 현재 페이지의 메모리에만 존재합니다. 로컬 암호는 저장되지 않으며 운영자도 복구할 수 없습니다. 로컬 암호를 잊으면 저장된 키를 삭제하고 다시 저장해야 합니다. 브라우저 사이트 데이터나 로컬 저장소를 삭제하면 암호화 레코드도 삭제됩니다.

## 공개 배포

정적 앱과 Worker는 서로 다른 배포 대상입니다. 정적 앱 파일을 정적 호스팅에 배포한 뒤, `worker/openai-proxy-worker.js`를 Cloudflare Worker로 별도 배포하고 그 URL을 앱에 입력합니다.

정적 앱에는 다음 파일과 폴더가 필요합니다.

```txt
index.html
styles.css
src/
vendor/
favicon.ico
favicon.png
```

`tests/`, `docs/`, `dev-server.mjs`, `package.json`, `worker/`는 정적 앱 실행 파일이 아닙니다. `worker/`를 정적 앱에 함께 올리는 것으로 Worker가 배포되지는 않습니다.

운영 환경에서는 정적 앱과 Worker를 모두 HTTPS로 제공해야 합니다. 로컬 개발의 `http://127.0.0.1` 또는 `http://localhost` 예외를 운영 설정에 그대로 사용하지 마세요.

### Worker 환경 설정

Worker에는 운영자 키를 포함한 `OPENAI_API_KEY`를 절대 변수나 secret으로 구성하지 마세요. Worker는 브라우저에서 받은 사용자의 `Authorization` 헤더를 `https://api.openai.com/v1/audio/transcriptions`와 `https://api.openai.com/v1/responses` 두 고정 경로에만 전달합니다. 그 밖의 요청 헤더는 전달하지 않고, 요청의 `Content-Type`만 함께 전달합니다.

필수·선택 설정은 다음과 같습니다.

- `ALLOWED_ORIGINS` — 필수. 쉼표로 구분한 정확한 Origin 허용 목록입니다. 각 값은 `scheme://host[:port]` 형식이어야 하며 경로나 와일드카드 `*`를 넣지 않습니다. 공백은 제거되어 비교되지만 명시적으로 쓰지 않는 편이 안전합니다.
- `MAX_REQUEST_BYTES` — 선택. 양의 정수 바이트 값이며 생략하거나 유효하지 않으면 기본값 `26214400`을 사용합니다.
- `RATE_LIMITER` — 선택적 코드 바인딩이지만 운영 배포에서는 Cloudflare Rate Limiting 규칙 또는 호환되는 `RATE_LIMITER.limit({ key: origin })` 바인딩 중 하나를 반드시 구성해야 합니다. rate limit이 없는 배포는 접근이 엄격히 통제된 로컬 개발에서만 허용합니다.

운영 예시:

```dotenv
ALLOWED_ORIGINS=https://subtitles.example.com
MAX_REQUEST_BYTES=26214400
```

로컬 개발 전용 예시:

```dotenv
ALLOWED_ORIGINS=http://127.0.0.1:4173,http://localhost:4173
MAX_REQUEST_BYTES=26214400
```

운영 정적 앱의 Origin이 여러 개라면 정확한 값만 쉼표로 추가합니다.

```dotenv
ALLOWED_ORIGINS=https://subtitles.example.com,https://www.subtitles.example.com
```

### 정적 호스팅 보안 헤더

아래는 현재 앱 리소스에 맞춘 응답 헤더 예시입니다. 호스팅 서비스의 전역 헤더 설정에 적용하세요.

```http
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: https://unpkg.com; worker-src 'self' blob:; connect-src 'self' https://unpkg.com https://api.openai.com https://YOUR-WORKER-ORIGIN.example; media-src 'self' blob:; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
Cross-Origin-Resource-Policy: same-origin
```

`https://YOUR-WORKER-ORIGIN.example`은 설명용 자리표시자입니다. 반드시 실제 배포된 Worker의 정확한 Origin(예: `https://subtitle-proxy.example.workers.dev`)으로 교체하고 경로는 넣지 마세요. Worker 모드를 제공하지 않을 때만 이 항목을 제거할 수 있습니다. 브라우저 직접 모드를 제공하지 않을 때만 `https://api.openai.com`을 제거할 수 있습니다.

현재 코드는 `unpkg.com`의 고정 버전 `@ffmpeg/ffmpeg@0.12.10`, `@ffmpeg/util@0.12.2`, `@ffmpeg/core@0.12.6`을 불러옵니다. 따라서 `script-src`와 `connect-src`의 `https://unpkg.com`, `script-src`의 `blob:`, `worker-src`의 `blob:`, WebAssembly 실행을 위한 `'wasm-unsafe-eval'`, 미리보기·생성 파일을 위한 `media-src blob:`이 필요합니다. CDN이나 FFmpeg 로딩 방식을 바꾸면 CSP도 함께 갱신해야 합니다.

## 운영 점검표

- 모든 사용자가 두 연결 모드 모두에서 자신의 OpenAI API 키를 입력하는지 확인합니다.
- Worker 변수와 secret에 `OPENAI_API_KEY`가 없는지 확인합니다.
- `ALLOWED_ORIGINS`가 실제 정적 앱의 HTTPS Origin과 정확히 일치하며 와일드카드가 없는지 확인합니다.
- Cloudflare Rate Limiting 또는 `RATE_LIMITER` 바인딩이 활성화되어 있는지 확인합니다.
- 정적 앱과 Worker가 HTTPS이고 위 CSP, COOP, COEP, CORP 헤더가 적용되는지 확인합니다.
- 로컬 암호 분실 시 복구할 수 없고 브라우저 저장소 삭제 시 암호화 레코드도 삭제된다는 점을 사용자에게 안내합니다.

## 주의

- 브라우저 직접 호출은 OpenAI의 브라우저 CORS 정책에 따라 실패할 수 있으며 동작이 보장되지 않습니다.
- API 키, 로컬 암호, `.env`, `.dev.vars` 파일을 공개 파일이나 로그에 넣지 마세요.
- 긴 영상은 브라우저 CPU와 메모리를 많이 사용합니다.

## 0.5.0 개발 브랜치 기능 및 검증 범위

- 음성 인식: `whisper-1`(단어·구간 타임스탬프), `gpt-transcribe`(본문만 반환해 30초 단위 시간 추정), `gpt-4o-transcribe-diarize`(화자 태그). 구형 모델 두 개는 **2027년 2월 26일 종료 예정**입니다.
- 화자 태그는 자막 JSON에 보존하고 SRT/VTT 내보내기에서 **동일 구간 내 화자가 바뀔 때만** `>> `를 붙입니다. 사용자가 수동으로 화자 ID를 지정할 수 있습니다. 다른 음성 분할의 화자 번호가 같은 사람임을 자동으로 보증하지 않습니다.
- Android에 완료 작업 기록 삭제 기능을 추가했습니다. 원본 미디어 파일은 변경하지 않습니다.
- Android 0.5.0 **소스**: `targetSdk=36`, `versionCode=5`; GitHub Actions CI 빌드와 실제 APK 게시·Play 배포는 별도 상태입니다. 자동 배포에는 5가지 Repository Secrets가 필요합니다. 자세한 내용은 [배포 자동화](docs/release-automation.md).
- 로컬 AI 모델 설치·다운로드 및 실시간 마이크 인식은 이 릴리스에 포함되지 않습니다. Whisper/GPT 출력 호환성과 실제 기기에서 비용·성능을 검증한 뒤 독립 기능으로 개발해야 합니다.

## 0.6.0 온디바이스 자막 기능

Android 12 이상에서 기기 자체 음성 인식 엔진이 제공되는 경우 **영상 추가 → 온디바이스 마이크 자막**을 사용할 수 있습니다. 모델 다운로드 요청은 Android 13 이상에서 지원하며 OS 서비스가 모델을 관리합니다. 이 경로는 API 키가 필요 없지만 기기마다 지원 여부가 다릅니다. 음성 인식 결과는 문장 단위로 저장하고 시간 정보는 추정값으로 표시합니다. [Android 상세 사용법](android/README.md)

## Android 0.7.0 GPT 실시간 인식

Android 앱에 별도의 **GPT 실시간 마이크 자막** 진입 경로를 추가했습니다. 사용자 자신의 OpenAI API 키와 유료 API 호출이 필요하며, 마이크 시작/종료는 사용자가 직접 제어합니다. 입력 음성은 Realtime API로 전송됩니다. 실제 기기 및 실계정 API 통합 테스트는 배포 전 검증이 필요합니다. 자세한 내용은 [Android 사용법](android/README.md)을 참고하세요.

## v0.9.0 · 독립 로컬 AI (Android)

Android 앱에서 **독립 로컬 AI · 영상/음성 파일**을 열어 한국어·영어·일본어 Vosk 소형 언어 모델을 설치·관리하고, 최대 60분의 파일을 OpenAI API 키와 네트워크 전송 없이 전사할 수 있습니다. 설치에는 네트워크가 필요하지만 이후 인식은 기기 내부에서 수행합니다. 원본 영상·오디오는 앱 서버에 업로드하지 않으며, 인식 결과는 기존 자막 편집 화면에서 SRT/VTT/JSON으로 저장할 수 있습니다.

**Vosk는 Whisper가 아닙니다.** 모바일 경량화와 호환성 때문에 Vosk Android를 1차 오프라인 런타임으로 선택했습니다. 한국어 모델의 공식 벤치마크 WER는 28.1%이며 실제 인식률은 음질·환경·기기에 따라 달라집니다. 다운로드 모델은 라이선스 Apache-2.0, SHA-256 검증 및 안전한 압축 해제를 적용합니다. 상세 내용은 [Android 사용법](android/README.md)을 참고하세요.

### 웹 번역 중단 복구 (SW-FIX-05)

완료된 번역과 원문을 보존하고 남은 자막만 다시 요청합니다. 연결이 끊겨 서버 처리 여부를 모르는 요청, 사용량 소진, 30초를 넘는 Retry-After 응답은 자동 재요청하지 않습니다. 실제 과금 여부는 API 제공자에서 확인해야 합니다. 자동 저장을 켠 경우 성공한 번역 응답의 체크포인트를 브라우저에 저장하며, 재방문 후 별도로 연결 정보를 입력하고 남은 번역을 이어할 수 있습니다. 전체 음성인식이 끝나기 전 작업은 복구하지 않습니다.
