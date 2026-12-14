# coding_party_worker

크리스마스 코딩 파티 Online Judge의 **채점 워커**입니다. Supabase DB에서 `PENDING` 제출을 가져와 채점하고 결과를 기록합니다.

- 백엔드: `JUDGE_BACKEND=local` (컨테이너 안의 gcc/g++/python3/java 로 실행)
- 필수 환경변수: `DATABASE_URL`, `DIRECT_URL` (`.env.example` 참고)
- 비밀값은 저장소에 두지 않고 배포 환경변수로만 주입합니다.

```
npm install
npm run worker
```
