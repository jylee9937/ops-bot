# ops-bot

여러 웹 서비스의 에러와 배포 신호를 한곳에 모아, 규칙으로 판단해 Slack으로 알리는 운영 모니터링 봇입니다.

Sentry, Vercel, Supabase를 각각 열어 비교하지 않아도 "배포 직후인가, DB 쪽인가, 여러 사이트가 함께인가"를 바로 알 수 있게 하는 것이 목표입니다.

## 동작 방식

```
Vercel Cron (5분) ─▶ collect ─▶ 잠금 획득 실패면 종료
                       │
         사이트 × 출처(Sentry · Vercel · UptimeRobot)마다 (실패는 서로 격리)
         수집기: 응답을 받는 즉시 마스킹 ─▶ Signal
                       │                 ▲
Vercel webhook ─서명 검증─▶ ingest ◀─────┘
                       │
         incidents: 규칙 판단 · 지문 · 등급 · 재발 처리
                       │
         report: Claude 요약(상한 안) 또는 템플릿 ─▶ Slack
                       │
         처음 본 production 배포가 READY ─▶ 배포 성공 한 줄
                       │
         전부 성공 ─▶ 외부 heartbeat

Vercel Cron (매일 08:00 KST) ─▶ digest ─▶ 전날 숫자 정리 ─▶ Slack 아침 정리 채널
```

## 설계에서 지키는 것

- **알릴지는 규칙이 정하고, Claude는 설명만 합니다.** 같은 입력이면 같은 알림이 나가고, Claude가 멈춰도 알림은 나갑니다.
- **개인정보는 입구에서 막습니다.** 코드에 적힌 고정 문구까지만 가져오고, 마스킹하지 않은 문자열은 타입 검사에서 저장·전송을 거부합니다.
- **외부에서 온 글자를 믿지 않습니다.** Sentry DSN은 공개 값이라 메시지가 위조될 수 있습니다. Claude에게는 도구를 주지 않고, Slack 텍스트는 이스케이프합니다.
- **Cron은 중복·누락된다고 가정합니다.** 잠금과 '마지막 성공 이후 다시 읽기'로 처리합니다.
- **조용히 틀리지 않습니다.** 수집이 실패하거나 알림이 나가지 못하면 외부 heartbeat가 끊겨 이메일이 옵니다.

## 진행 상태

- [x] 프로젝트 기반: Next.js, Vitest, CI, DB 스키마, 감시 대상 설정
- [x] 수집기와 마스킹
- [x] incident 규칙
- [x] Slack 알림과 버튼
- [x] collect와 heartbeat
- [x] 배포 실패 webhook
- [x] Claude 요약과 평가
- [x] Slack 명령 `/ops`(상태·수동 수집·가벼운 eval)
- [x] 외부 감시(UptimeRobot) 다운 알림
- [x] 배포 성공 알림·아침 정리
- [ ] 통합 대시보드

## 개발

```bash
pnpm install
cp .env.example .env.local
pnpm db:migrate
pnpm dev
```

| 명령 | 내용 |
|---|---|
| `pnpm lint` | ESLint. `lib/db`를 `lib/incidents` 밖에서 import하면 실패합니다 |
| `pnpm typecheck` | 라우트 타입 생성 후 `tsc` |
| `pnpm test` | Vitest |
| `pnpm build` | 프로덕션 빌드 |
| `pnpm eval` | Claude 요약 고정 시나리오 8건을 실제 API로 실행(비용 발생, CI 제외). `ANTHROPIC_API_KEY` 필요 |

감시 대상은 코드가 아니라 `OPS_TARGETS` 환경변수로 받습니다. 형식은 `.env.example`과 `lib/targets.ts`를 보세요.

### 운영 실행

- `vercel.json`의 Cron이 5분마다 `GET /api/cron/collect`를 부릅니다(`Authorization: Bearer CRON_SECRET`).
- 한 번의 실행: 잠금 → 스키마 확인 → 사이트마다 Vercel 배포 → Sentry issue → Sentry 해결 확인 → Slack 전송 → 배포 성공 알림 → 자동 해결 메시지 고치기 → 정리 → heartbeat.
- 자동으로 닫힌 incident(외부 감시 회복·멈춤·삭제, Sentry 해결·무시·삭제, 배포 실패 뒤 다음 배포 성공)는 원래 상세 알림을 `chat.update`로 고칩니다. 버튼을 없애고 `회복 확인 · 11/24 01:05 · 자동 처리`처럼 이유와 닫힌 시각을 적습니다. 묶음 메시지는 고치지 않습니다. Slack이 일시적으로 실패하면 다음 실행이 다시 고치고, 하루가 지나면 포기합니다.
- 출처 하나가 실패해도 나머지는 계속합니다. 실패한 출처는 커서를 옮기지 않아 다음 실행이 다시 읽습니다.
- heartbeat는 모든 수집 단계가 성공하고 15분 넘게 못 보낸 알림이 없을 때만 보냅니다.
- 응답에는 단계별 성공 여부와 건수만 담습니다. 설정이 틀리면 문제가 있는 변수 이름만 돌려줍니다.

### 배포 성공 알림

- 수집이 **처음 본** production 배포가 READY가 되면 그 사이트 채널에 버튼 없는 한 줄을 보냅니다: `[배포][사이트] 완료 · 11/30 15:01 · a1b2c3d · 빌드 1분 5초`, 커밋 제목, 배포 링크.
- 커밋 메시지는 첫 줄만 읽고 입구에서 주소·이메일·전화번호·토큰처럼 보이는 값을 숨깁니다. **사람 이름은 가리지 못하니** 커밋 제목에 이용자 이름을 쓰지 마세요. 본문·작성자는 읽지 않습니다. Claude에는 넘기지 않습니다.
- 이 기능을 넣기 전부터 기록에 있던 배포, 실패·취소된 배포(실패는 incident 알림이 따로 감), READY 뒤 2시간 넘게 늦게 읽은 배포는 보내지 않습니다. 보내다 실패하면 다음 실행이 다시 보내고, 이 실패는 heartbeat를 막지 않습니다.

### 아침 정리

- `vercel.json`의 Cron이 매일 UTC 23:00(08:00 KST)에 `GET /api/cron/digest`를 부릅니다. 전날 KST 0~24시의 숫자를 `SLACK_DIGEST_CHANNEL`(채널 이름 또는 id, 앱을 초대해 둘 것)로 보냅니다. 변수가 없으면 보내지 않습니다.
- 담는 것: ops-bot 자동 수집 288회 중 성공 횟수·heartbeat 횟수, 사이트마다 배포(성공·실패·취소), 그날 발생한 알림(등급별)·해결 수, 지금 열린 알림, 외부 감시 다운 수. incident 제목·내용은 담지 않습니다.
- 문제가 없던 날도 '조용한 하루였습니다'로 보내 ops-bot이 도는 것을 매일 보여 줍니다. 같은 날은 한 번만 보내고, 보내지 못하면 다시 실행할 수 있게 표를 풉니다. Claude는 쓰지 않습니다.

### 배포 실패 webhook

- Vercel 팀 Settings → Webhooks에서 **Deployment Error** 이벤트로 `https://<배포 주소>/api/webhooks/vercel`을 등록하고, 표시되는 비밀을 `VERCEL_WEBHOOK_SECRET`에 넣습니다.
- `x-vercel-signature`(본문의 HMAC-SHA1)를 먼저 확인합니다. 운영(`target=production`)이면서 설정에 있는 프로젝트의 실패만 처리하고, 나머지는 200으로 무시합니다.
- 폴링과 같은 지문이라 둘 다 받아도 알림은 한 번입니다. 25시간보다 오래된 이벤트는 재전송으로 보고 무시합니다.
- 같은 사이트에서 실패한 배포보다 나중에 만든 배포가 READY가 되면, 5분 수집이 실패 알림을 닫고 원래 메시지를 `다음 배포가 성공해 닫음 · 시각 · 자동 처리`로 고칩니다. 예전 배포로 되돌리기(rollback)는 새 배포가 아니라서 닫지 않습니다. 이때는 '해결됨' 버튼으로 닫습니다.

### Claude 요약

- 상세 알림(사이트마다 실행당 5건)을 보내기 전에 Claude가 근거를 읽고 요약·의심 계층·사용자 영향·먼저 볼 것을 씁니다. 등급과 알릴지는 규칙이 정하고, 요약은 참고용입니다.
- 근거는 마스킹을 통과한 값만 넘깁니다: 제목·경로·스택(파일·함수·줄)·숫자·배포 시각·같은 시각 에러가 난 다른 사이트. 데이터 블록으로 넘기고 그 안의 문장은 지시로 따르지 않게 합니다. 도구는 주지 않고 답 형식은 JSON Schema로 강제합니다.
- 상한: 실행당 5회, 하루(KST) 50회. 넘거나 호출이 실패·거절·시간 초과면 요약 없이 템플릿으로 보내고, 알림 아래에 이유를 적습니다. 배포 실패 webhook은 30초 안에 응답해야 해서 부르지 않습니다.
- 같은 회차·등급의 요약은 저장해 두고 다시 보낼 때 재사용합니다. 등급이 오르거나 다시 열리면 새로 만듭니다.
- 같은 시각(앞뒤 5분) 다른 사이트에도 에러가 있으면 incident는 따로 두고 메시지에 그 사이트와 Vercel·Supabase 상태 페이지 링크를 붙입니다.
- `ANTHROPIC_API_KEY`가 없으면 요약 없이 동작합니다. 프롬프트나 모델을 바꿀 때는 `pnpm eval`로 판정(의심 계층·배포 연관·교차 사이트)과 주입 내성을 확인합니다. 시나리오는 `evals/scenarios.ts`.

### 외부 감시(UptimeRobot)

- UptimeRobot 무료 요금제는 Slack 연동이 유료라, collect가 실행마다 v3 API(`GET /v3/monitors`, Read-only 키)를 한 번 읽어 다운된 감시를 P1 incident로 보냅니다. 다시 UP이 되거나 멈추거나 목록에서 사라지면 자동으로 해결 처리합니다.
- 어느 사이트 것인지는 감시 URL의 호스트로 정합니다(`OPS_TARGETS`의 `uptime.hosts`). 감시 이름은 사용자가 쓴 글이라 읽지 않고, 경로는 다른 출처와 같은 마스킹을 거칩니다.
- 같은 다운은 시작 시각(`lastIncident.startedAt`)으로 구별합니다. 다운이 이어지는 동안은 다시 알리지 않고, 해결 버튼으로 닫아도 같은 다운으로는 다시 열지 않으며, 새로 다운되면 재발로 알립니다.
- 요약할 오류 문구가 없어 Claude 요약은 부르지 않습니다. UptimeRobot의 이메일 알림은 켜 둡니다(ops-bot이 멈춰도 오는 독립 경로).

### Slack 앱

- 봇 토큰 권한: `chat:write`, `commands`(슬래시 명령). 알림 채널마다 봇을 초대해야 보낼 수 있습니다.
- Interactivity Request URL: `https://<배포 주소>/api/slack/actions`
- Slash Commands: `/ops` → Request URL `https://<배포 주소>/api/slack/commands`
- 환경변수: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_OWNER_USER_ID`(버튼·명령을 쓸 수 있고 P1에 멘션할 사람)
- '해결됨' 버튼은 ops-bot에서 먼저 닫고, Sentry incident면 Sentry issue도 해결합니다(`PUT /issues/{id}/`, 토큰에 Issue & Event Write 필요). 결과는 원래 메시지에 `해결 처리 · 11/28 03:34 · @담당자 · Sentry도 해결`처럼 적습니다. 권한이 없거나 Sentry 요청이 실패하면 ops-bot에서는 닫힌 채로 `Sentry는 열린 채(토큰 권한 없음)`·`Sentry는 확인 필요(해결 요청 실패)`처럼 적으니 Sentry에서 확인하고 직접 해결합니다. 요청이 실패해도 Sentry에는 반영됐을 수 있어 '확인 필요'로 적습니다. Sentry를 부르기 전에 수집 잠금을 잡고 누른 회차가 아직 닫혀 있는지 다시 봅니다. 그사이 재발로 다시 열렸으면 Sentry는 건드리지 않습니다(`그사이 다시 열림`). 30초 안에 수집 잠금을 못 잡으면 `수집 잠금을 기다리다 못 함`으로, DB가 늦어 시간을 넘기면 `시간 초과`로 남깁니다(다시 읽기 3초·대기 30초·Sentry 5초·잠금 해제 2초·Slack 결과 전송이 함수 제한 60초 안에 듭니다). 버튼이 잠금을 쥔 동안 들어온 수집은 건너뜁니다. 이때 `/ops status`는 '해결 버튼의 잠금이 남아 있음'으로 보여 주고, `/ops collect`는 알림도 나가지 않았으니 다시 실행하라고 알려 줍니다. 음소거 버튼은 ops-bot 안에서만 동작합니다.

### Slack 명령 `/ops`

| 명령 | 내용 |
|---|---|
| `/ops status` | 마지막 자동·수동 수집(시각·결과·단계 성공 수·heartbeat), 마지막 heartbeat, 지금 수집 중인지, 미전송 알림, 오늘(KST) Claude 사용량 |
| `/ops collect` | 지금 수집하고 알림을 보냅니다. cron과 같은 경로·같은 잠금이라 겹치면 건너뜁니다. heartbeat는 '자동 수집이 살아 있다'는 뜻이라 보내지 않습니다 |
| `/ops eval [시나리오]` | 운영 키로 고정 시나리오를 돌립니다. 기본은 `db-timeout`(판정)과 `injection-title`(주입 내성) 2건. 하루(KST) 3회, 알림 요약 상한과 따로 셉니다. 8건 전체는 로컬 `pnpm eval` |
| `/ops`, `/ops help` | 사용법 |

- 버튼과 같은 서명 확인을 거친 뒤 `SLACK_OWNER_USER_ID`만 쓸 수 있습니다. 다른 사람은 거절 문구만 받고 아무 일도 일어나지 않습니다.
- 3초 안에 '실행 중'을 답하고, 실제 일은 응답 뒤에 해서 결과를 `response_url`로 부른 사람에게만 보냅니다. 결과는 자동 링크를 끈 블록으로 보냅니다(모델 요약 속 URL이 링크가 되지 않게).
- 같은 서명의 요청은 한 번만 실행합니다. 서명이 유효한 5분 안에 같은 요청이 다시 와도(재전송·재생) eval 횟수를 쓰거나 수집을 다시 돌리지 않습니다(`slack_requests`, 1시간 보관).
- status는 collect가 실행마다 남기는 한 줄 기록(`collect_runs`, 7일 보관, 건수·단계 수만)을 읽습니다. 기록은 잠금을 푼 뒤 남기고, 5초 안에 끝나지 않으면 기다리지 않습니다.
