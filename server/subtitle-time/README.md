# 자막라인 Android 이용 시간 서버

038의 Android 내부 테스트는 Firebase 프로젝트의 Cloud Functions와 Cloud Firestore를 사용합니다. 기존 광고 제거 구독, 심사용 릴레이와 별도 서비스·권한·저장소를 사용합니다. Android의 새 파일 AI 전사와 번역만 이 서버에 요청합니다. 기존 자막 가져오기·편집·저장에는 Google 로그인과 이용 시간이 필요하지 않습니다.

## 요금과 작업 상태

- Google Play 소모성 일회성 상품은 `subtitle_minutes_030`부터 `subtitle_minutes_180`까지 10분 간격의 16개입니다. 같은 패키지 `com.haebi.subtitle`에서 각 상품의 국내 가격을 10분당 500원으로 설정합니다. 최소 30분 1,500원, 40분 2,000원, 60분 3,000원, 180분 9,000원입니다. 단일 수량만 허용합니다. 화면 가격은 실제 Play 상품 정보와 대조해야 합니다.
- 한 작업의 전체 시간을 분 단위로 한 번 올림합니다. 12분 30초는 13분입니다. 전사와 함께 요청한 번역 한 언어는 같은 시간으로 처리합니다. 기존 자막 번역을 별도 요청하면 가장 늦은 종료 시각을 기준으로 계산합니다. 작업별 최소 1분, 최대 180분입니다.
- `held`는 사용 가능 시간에서 잠시 제외됩니다. 결과가 한 줄 이상이고 모든 조각을 보관한 시점에 원장 기록과 함께 `completed`로 바뀝니다. 실패·취소·30분간 진척 없는 예약은 `released`로 바뀌고 시간을 한 번만 돌려줍니다. 완료 후 취소해도 시간이 이중 복구되지 않습니다. 서버 중단 중 발생한 만료는 재시작이나 다음 요청에서 정리합니다.
- 동일 계정의 동일 작업 ID는 결과 보관이 끝나도 다시 차감하지 않습니다. 완료 후 24시간 동안 같은 Google 계정과 작업 ID로 결과를 다시 받을 수 있습니다. 기기 변경 후에도 계정 잔액과 최근 내역은 다시 조회할 수 있습니다. 원본 파일과 기기 내 편집 기록은 동기화하지 않습니다.
- Google Play 환불 시 기지급 시간만 한 번 회수하고, 잔액으로 감당할 수 없는 예약은 취소합니다. 환불 전에 이미 사용한 시간은 다음 충전에서 먼저 차감합니다. 예를 들어 30분 중 1분을 쓰고 전액 환불한 뒤 30분을 다시 충전하면 29분을 사용할 수 있습니다. 앱은 결제 전에 차감 예정 시간과 실제 사용 가능 시간을 표시하며, 잔액이 늘지 않아도 서버에서 구매 확인을 받으면 결제 버튼을 닫습니다. 판매 전 이 처리 기준과 구매자 고지 문구를 확정해야 합니다.

## Firebase 내부 테스트

- 서울(asia-northeast3)의 Firestore Standard 기본 데이터베이스를 사용합니다. 루트의 `firestore.rules`에서 앱의 직접 접근을 모두 차단합니다. 백엔드는 서비스 계정과 IAM으로만 접근합니다.
- Firebase에서 Google 로그인을 켜고 Android 패키지와 **Play 앱 서명 키**의 SHA-1 및 SHA-256을 등록합니다. 앱은 Credential Manager가 발급한 Google ID 토큰을 전송합니다. 서버는 같은 웹 OAuth 대상과 Google 서명을 검증합니다. 계정과 결제 연결에는 기존 Google 식별자의 해시를 유지합니다.
- 2세대 함수는 `server/`의 Node.js 22 잠금 파일과 `.gcloudignore` 허용 목록으로 원격 빌드합니다. 공개 `subtitleTime`은 인증된 `POST /v1/time/*`만 허용합니다. Android의 `SW_TIME_ORIGIN`에는 해당 함수의 run.app HTTPS 원점만 설정합니다.
- IAM 전용 `subtitleMaintenance`에서 `GET /ready`로 디코더, 원장, 환불 대조, API 키 준비 상태만 확인합니다. 키 준비 상태는 OpenAI의 과금 승인이나 모델 사용 가능 여부를 보장하지 않습니다. Cloud Scheduler는 OIDC 인증으로 5분마다 `POST /`를 호출합니다. 함수에 공개 호출 권한을 부여하지 않습니다.
- 환불 대조 실패 시 관리 함수의 `diagnostic.source`와 HTTP 상태로 실패한 단계를 구분합니다. `identity`는 Google Cloud 서비스 계정 인증, `publisher`는 Google Play API입니다. Play가 `401 permissionDenied`를 반환하면 해당 앱의 [재무 데이터 조회 및 주문 관리 권한](https://developers.google.com/android-publisher/getting_started?hl=ko)을 확인합니다. 대조가 성공하기 전에는 원장 시각을 임의로 갱신하지 않습니다.
- Google 로그인은 Play에서 배포한 앱의 서명 인증서를 사용합니다. 보호된 `check-signing` 작업으로 Play의 공개 SHA-256과 서명 검증 결과가 일치하는지 먼저 확인합니다. Android OAuth 설정과 Firebase 앱의 지문을 대조한 뒤 기기에서 로그인합니다. [라이선스 테스트 계정](https://support.google.com/googleplay/android-developer/answer/6062777?hl=ko)의 테스트 카드가 표시될 때만 구매 흐름을 확인합니다.
- `SUBTITLE_TIME_PROJECT`는 자막라인 전용 프로젝트로 고정하고 `SUBTITLE_TIME_ALLOW_TEST=true`로 테스트 카드만 허용합니다. 원장 키는 Secret Manager의 지정 버전을 바인딩합니다. OpenAI 키는 전용 보관함에서 서버만 읽고 최대 60초 캐시합니다. Play 검증 전용 서비스 계정에는 자막라인 주문 조회·관리 권한만 부여합니다.
- 원장 키가 다르거나 대조가 만료된 경우 새 유료 작업을 차단합니다. 결과는 작업별 키로 암호화해 조각으로 보관합니다. 만료·취소 시 키를 무효화하고 주기적으로 잔여 조각을 정리합니다. 개인의 원본 오디오는 Firestore에 저장하지 않습니다.
- 공개 샘플을 이용한 유료 검증은 별도 절차입니다. `node speech-check.mjs --live <검증용 WAV 경로>`는 지정된 Vosk 예제의 해시를 확인한 후 전사와 번역을 한 번씩 요청합니다. 숫자 순서와 사용량으로 원가를 추정하며 일반 문장·싱크 품질은 별도로 확인합니다.

## 독립 실행형 SQLite 검증 환경

아래 파일 기반 설정과 `operator.mjs` 명령은 SQLite에만 적용합니다. 내부 테스트용 Firestore에 파일 원장을 연결하지 않습니다.

Node.js 24, 보안 패치가 적용된 ffmpeg, 영속 로컬 파일시스템의 전용 디렉터리, HTTPS 역방향 프록시가 필요합니다. 한 프로세스만 실행합니다. SQLite WAL 파일까지 함께 관리하고 데이터베이스를 동기화 폴더나 네트워크 볼륨에 놓지 않습니다. 배포 파일에는 이 디렉터리와 상위 `review-relay`의 `audio.mjs`, `errors.mjs`, `validation.mjs`가 필요합니다. 해당 도우미 코드만 공유하며 심사용 URL이나 인증을 사용하지 않습니다.

| 설정 | 용도 |
| --- | --- |
| `SUBTITLE_TIME_ENABLED` | `true`인 경우에만 서비스 실행 |
| `SW_TIME_CLIENT_ID` | Android와 일치하는 Google 웹 OAuth 클라이언트 ID |
| `SUBTITLE_TIME_DB` | 별도 영속 원장의 절대 파일 경로 |
| `SUBTITLE_TIME_DATA_KEY` | 암호학적으로 무작위인 32바이트의 표준 Base64. 서버 비밀 관리 도구에서 주입 |
| `SUBTITLE_TIME_OPENAI_KEY` | 운영자 전용 OpenAI 키. Android에 전달 금지 |
| `SUBTITLE_TIME_DAILY_MINUTES` | UTC 일별 서버 전체 AI 요청 예산의 분 환산 상한 |
| `SUBTITLE_TIME_ACCOUNT_MINUTES` | UTC 일별 계정별 AI 요청 예산의 분 환산 상한 |
| `SUBTITLE_TIME_ALLOW_TEST` | `true`는 Play 테스트 카드 전용, `false` 또는 미지정은 일반 구매 전용입니다. 첫 서버 실행 시 원장에 모드를 기록하며 다른 모드로 재사용할 수 없습니다. |
| `PORT` | 로컬 루프백 포트. 기본 8080 |

1. 승인된 환경에서 패키지 잠금본으로 `npm ci --ignore-scripts`를 실행합니다. Google Play Developer API에 해당 패키지의 일회성 상품 구매 조회·소비·무효화 내역 조회 권한을 부여한 Application Default Credentials를 연결합니다. 기기에는 서비스 자격 증명과 원장 키를 넣지 않습니다.
2. 신규 서버에서만 `node operator.mjs init`으로 빈 원장을 한 번 생성합니다. 동일 경로 파일이 이미 있으면 거부합니다. 원장 유실·키 불일치 시 별도의 빈 파일을 만들어 서비스를 다시 열지 말고 일관된 백업을 복원하고 결제 대조부터 수행합니다.
3. 운영 승인 후 `npm start`로 실행합니다. `127.0.0.1`에만 바인딩합니다. 외부는 TLS가 적용된 전용 HTTPS 호스트를 사용하고 Android의 `SW_TIME_ORIGIN`과 대조합니다. 프록시에서 본문·인증 헤더·자막·쿼리 로깅을 끄고 IP별 속도 제한, 2 MiB 본문 제한, 긴 번역 요청에 맞는 응답 대기를 설정합니다. 관리자용 HTTP 엔드포인트는 없습니다.
4. 최초 실행과 5분 주기마다 환불 피드를 마지막 페이지까지 읽고 미완료 소비를 재시도합니다. 마지막 정상 대조 시각이 없거나 잘못된 경우, 미래이거나 한 시간 이상 지난 경우 구매와 새 작업을 차단합니다. 잔액·내역 조회, 결과 복구, 예약 취소는 유지합니다. 29일 이상 대조하지 못했거나 시각이 잘못되었다면 자동 초기화하지 않습니다. Play 내역을 확인하고 승인된 절차로 복구합니다.
5. 일일 예산은 파일 조각당 최대 30초, 독립 번역은 전체 청구 분으로 환산합니다. 취소와 오류도 API 비용이 생길 수 있어 운영 예산에서 제외하지 않습니다. 이는 계정 시간 차감과 별개입니다. 실제 손익은 음성 길이·번역 입출력 토큰·실패율·수수료·운영비의 영향을 받습니다. 최초 판매 전 사용량 상한, 모델 접근, 원가와 이상 사용 알림을 확인합니다.

## Android 연결 규격

`POST /v1/time/{action}`에 UTF-8 JSON과 `Authorization: Bearer <Google ID token>`을 보냅니다. 서버가 서명·발급자·대상 클라이언트·만료를 확인한 뒤 `sub`의 SHA-256 소문자 64자리 해시를 계정 키로 사용합니다. 본문에서 계정·모델·가격·키·요청 URL을 지정할 수 없습니다. 실패는 비정상 HTTP 상태와 `{"error":"CODE"}`만 반환합니다. 모든 응답의 캐시는 금지됩니다.

| action | 요청 | 동작 |
| --- | --- | --- |
| `account` | `{}` | `accountId`, `availableMinutes`, `refundOffsetMinutes`(다음 충전에서 차감할 시간), `heldMinutes`, `salesEnabled`, 최신순 50건의 `history` |
| `purchase` | `productId`, `purchaseToken` | Play의 구매 상태와 상품·수량·계정 검증 후 적립하고 서버에서 소비. 계정 응답 반환 |
| `start` | `jobId`, `kind`, `durationMs`, `minutes`, `sourceLanguage`, `targetLanguage`, `fingerprint`, 번역 전용이면 `cues` | 요청 내용과 분량을 검증하고 예약. `state`, `nextIndex` 반환 |
| `start` | `jobId`만 | 예약·차감 없는 기존 작업 조회 |
| `chunk` | `jobId`, `index`, `audio` | 0부터 순서대로 전사·선택 번역 후 저장. 동일 인덱스와 바이트 재전송은 추가 처리 없이 상태 반환 |
| `result` | `jobId`, `index` | 완료된 조각의 `cues` 반환. 번역 전용은 인덱스 0 |
| `cancel` | `jobId` | 진행 중인 처리에 취소를 요청한 뒤 예약 해제. 현재 상태 반환 |

원장 내역의 `type`은 `credit`, `hold`, `spend`, `release`, `refund`, `adjustment`입니다. `minutes`는 양수이고 `createdAt`은 Unix 밀리초입니다. 보류와 확정이 모두 내역에 있어도 실제 차감은 한 번입니다.

- 작업 ID는 소문자 UUID, 지문은 소문자 SHA-256입니다. 지문은 요청 재전송의 동일성 확인용입니다. 서버는 별도로 실제 디코딩한 음성의 길이를 검증합니다. 네트워크 오류 시 동일 ID로 조회하고 기존 입력으로 재개합니다. 서버 재시작 직전 외부 호출이 완료되고 저장되지 않았다면 해당 부분의 외부 호출 비용이 다시 발생할 수 있습니다.
- 파일은 겹침 없는 30초 단위 M4A의 표준 Base64로 보냅니다. 마지막 조각만 짧게 보냅니다. ffmpeg가 16 kHz 모노 PCM으로 확인한 길이와 예정 길이 차이가 200 ms를 넘으면 거부하고, 초과 패딩은 제거합니다. `gpt-transcribe` 전사 결과의 시작·종료는 파일 기준 절대 초이며 문장 길이로 추정해 `timingAccuracy=estimated`를 붙입니다. 실제 단어별 시각은 제공하지 않습니다.
- 원본 언어는 `auto`일 때만 전사 힌트를 생략합니다. [전사 언어 코드 안내](https://developers.openai.com/api/docs/guides/speech-to-text#supported-languages)에 따라 `languages.json`에서 선택한 두 자리와 세 자리 코드 및 중국어 지역 코드(`zh-cn`, `zh-tw`, `zh-hk`)를 전달합니다. 간체·번체는 표기 방식이므로 음성 힌트는 `zh`로 보냅니다. 모델에서 언어를 거절하면 예약을 해제하고 자동 재요청하지 않습니다.
- 번역은 목록의 목표 코드를 표기 방식까지 그대로 `gpt-6-luna`에 전달하고 원문과 순서·시각을 보존합니다. 언어 목록과 실제 인식·번역 가능 범위는 다를 수 있습니다. 전사만 할 경우 목표 언어는 빈 문자열입니다.
- 기존 자막은 `start`, `end`, `original`을 갖는 배열로 받습니다. 초 단위 시각의 겹침을 허용하고 종료 시각 최댓값을 밀리초로 올립니다. 분당 120줄·1,200 UTF-16 코드 단위, 한 줄 1,024단위 이내입니다. 요청 2 MiB, 결과 4 MiB 제한입니다. 모델 응답이 누락·중복·번역 불가이면 완료 청구 없이 예약을 해제합니다.

## 보존과 복구

- 오디오 원본을 원장에 넣지 않습니다. 디코더의 임시 입력 파일은 정상·예외 종료 시 정리합니다. 프로세스 강제 종료에 대비해 권한이 제한된 별도 휘발성 임시 공간을 사용합니다. 운영자는 역방향 프록시와 외부 처리사의 보관 기준도 확인해야 합니다.
- 구매 토큰은 중복 확인용 해시와 재시도용 AES-256-GCM 암호문으로 보관합니다. 소비·회수 후 암호문을 비웁니다. 자막 결과도 계정·작업·조각 번호에 묶어 암호화하고 실패·취소나 결과 만료 시 정리합니다. Google ID 토큰, 계정 이메일, 미가공 사용자 식별자는 원장에 저장하지 않습니다. 메타데이터·잔액 내역과 토큰 해시는 지속 보관합니다. 디스크 및 백업은 별도 암호화와 접근 통제가 필요합니다.
- SQLite 환경에서 보관 기간 뒤 복구 불가가 확인된 완료 작업은 운영자가 관련 증빙과 승인 내역을 확인한 후 `node operator.mjs compensate`의 표준 입력으로 `accountId`, `jobId`, `ticket`만 담은 JSON을 전달합니다. 운영자 전용 단말에서 처리하고 증빙 번호에 개인정보를 넣지 않습니다. 실제 작업 분량만 한 번 돌려주며 원본 사용 내역은 남습니다. 일반 앱에서는 실행할 수 없습니다.
- 계정 삭제는 앱 문의 경로로 접수하고 본인 확인을 거쳐 잔여 시간·정산·진행 중 작업을 확인합니다. 토큰·개인 키를 메일로 요구하지 않습니다. 보존할 거래 증빙과 삭제 가능한 정보, 백업 반영 일정을 구분해 승인 후 처리합니다. 자동 계정 삭제 기능은 포함하지 않습니다. 운영 전 문의 담당·처리 기한·거래 기록 보존 기간·개인정보 고지·삭제 절차를 확정해야 합니다.

## 검증 범위

테스트용 서버·원장·Google 계정을 운영 환경과 분리합니다. [Play 라이선스 테스터](https://developer.android.com/google/play/billing/test)로 설정된 계정에서 결제창에 테스트 카드가 표시되는지 확인합니다. 실제 결제 수단이 표시되면 진행하지 않습니다. 서버에서 [테스트 구매 정보](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2#TestPurchaseContext)의 `fopType=TEST`를 검사하는 시점은 Play 결제 이후입니다. 테스트와 운영의 원장, 백업, 키를 섞지 마세요.

`npm test`는 인메모리 SQLite, Firestore 모형 및 가상의 인증·Play·OpenAI 응답만 사용합니다. 실제 서버 포트를 열거나 외부 결제·모델·ffmpeg를 실행하지 않습니다. CI에서는 전용 데모 프로젝트의 Firestore 에뮬레이터로 접근 차단, 동시 구매 처리, 결과 복원과 환불을 검증합니다. 별도 승인된 검증 환경에서 실제 OAuth 서명과 Play 계정 일치, 테스트 구매·보류·취소·재설치·소비 재시도·환불, Android M4A 실측, 장시간 번역 중 단절·복구, 백업 복원, 만료 정리와 동일 시간 이중 차감 방지를 확인해야 합니다.

구매 검증은 [ProductPurchaseV2](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2), [소비 처리](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products/consume), [무효 구매 대조](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.voidedpurchases/list), [Google ID 토큰 검증](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)을 따릅니다. 모델 연결은 [전사 API](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create)와 [구조화 응답](https://developers.openai.com/api/docs/guides/structured-outputs)을 사용합니다.
