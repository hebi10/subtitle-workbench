# 시간제 상품과 서명 검증

빌드용 main에서는 SDK 준비 후 서명 파일을 만들기 전에 런타임과 컴파일 의존성을 확인한다. Maven의 HTTP 429로 실패한 다운로드에만 60초와 120초 간격을 적용한다. 컴파일·서명·인증서 검사·Play 쓰기는 다시 실행하지 않는다.

인증서 검사에서 버전 코드를 직접 지정한다. reference는 Play에서 조회한 인증서와 APK 서명과 매니페스트를 대조한다. 신뢰할 수 있는 기준을 검토한 뒤 google-play 환경의 PLAY_SIGNING_SHA256에 해당 앱 서명 인증서의 SHA-256을 지정해야 deployed 검사를 할 수 있다. 업로드용 인증서와 구분한다. 검사는 입력한 버전에 한정되며 최신 버전을 자동 추정하지 않는다.

activate-all은 기존 수동 승인과 함께 같은 main 커밋의 Verify web and Android 실행 및 Firestore·웹·Android 3개 작업이 모두 성공해야 한다. 실제 테스트 후 google-play 환경의 KR_ACTIVATION_EVIDENCE에 검토한 기록을 JSON으로 등록한다. sha는 전체 커밋, package는 com.haebi.subtitle, record는 확인 가능한 QA-번호로 쓴다. googleSignIn, licensePurchase, reconciliation, openAi 항목은 각각 실제 결과가 passed일 때만 허용한다. 결제 토큰·이메일·개인정보는 기록하지 않는다. 이 정보는 운영자가 확인한 결과이며 외부의 실제 결제를 자동으로 증명하지 않는다. 인증 전과 상태 쓰기 직전에 검사를 반복한다. 인증서와 상품 증빙이 없어도 상품 단순 조회 및 별도 승인한 초안 흐름은 독립적이다.

최종 기기 검사에서는 light-100과 dark-160 폴더에 현재 시간제 계정·불러오기 화면을 분리해 저장한다. 네 이미지가 모두 새로 생성되고 서로 달라야 한다.
