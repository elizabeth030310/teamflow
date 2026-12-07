# TeamFlow 마이페이지

`#/my-page`는 Vercel Node API 빌드에서 계정 헤더의 **마이페이지** 링크로 엽니다. 기존 Spring 프런트엔드 빌드는 기존 계정 메뉴를 사용합니다.

## 격리 환경 적용 순서

1. 기존 TeamFlow 스키마, 재가입 이메일 인덱스(`backend/db/198-reusable-signup-email.sql`), Vercel SQL `001`~`003`이 적용된 테스트 DB를 사용합니다.
2. 스키마 소유자로 `sql/004-my-page.sql`을 적용합니다. 이어서 같은 DB에 `psql -v ON_ERROR_STOP=1 -v app_role=teamflow_preview_app -f sql/004-my-page-grants.psql`을 실행합니다. Preview 역할명이 다르면 `app_role`을 실제 앱 역할명으로 지정합니다.
3. 이메일 변경은 기존 가입용 HMAC 키와 Brevo 발신자 설정을 공유합니다. `TEAMFLOW_AUTH_ORIGINS`에는 테스트 앱의 HTTPS 주소를 등록합니다.
4. `npm run check`, `npm run build:vercel`, `npm test`로 확인합니다. DB 통합 테스트는 새 로컬 PostgreSQL 클러스터에만 연결합니다. 소유자 역할 `teamflow_mypage_test`, 앱 역할 `teamflow_preview_app`, DB 이름 `neondb`를 만들고 빈 TeamFlow 스키마와 위 마이그레이션을 준비한 뒤 `TEAMFLOW_MY_PAGE_TEST_PORT`를 지정하고 `node --test deploy/vercel/functions/test/my-page.test.mjs`를 실행합니다. 테스트는 이 DB에 가상 계정과 협업 데이터를 씁니다.

## 계정 동작

- 내 프로젝트와 업무는 현재 소유하거나 참여가 승인된 프로젝트로 한정합니다. 완료율의 분모는 표시된 담당 업무 전체입니다. 최근 활동은 같은 범위에서 본인이 수행한 업무 활동 20개를 보여줍니다.
- 업무 알림을 끄면 받은 편지함에서 업무 알림이 숨겨집니다. 다시 켜면 그 시점부터 업무 알림을 표시합니다. 프로젝트 초대는 계속 표시합니다. 테마는 기존 설정과 동일하게 브라우저에 저장합니다.
- 이메일 변경에는 현재 비밀번호와 새 주소로 보낸 인증번호가 필요합니다. 코드는 5분간 유효하고, 5회 실패하면 재발급이 필요합니다. 변경 성공 시 모든 세션이 종료됩니다.
- 소유권 이전 대상은 해당 프로젝트에 가입한 활성 멤버입니다. 이전자는 프로젝트의 일반 멤버가 됩니다. 멤버가 없는 프로젝트는 초대를 수락한 멤버가 생긴 뒤 이전할 수 있습니다.
- 일반 계정은 소유한 프로젝트가 없을 때 현재 비밀번호와 확인 문구로 탈퇴할 수 있습니다. 로그인 정보와 프로필을 폐기하고 세션과 담당자 지정을 제거합니다. 프로젝트, 문서, 댓글 등 협업 기록은 보존됩니다. 관리자 계정의 셀프 탈퇴는 비활성화합니다.
