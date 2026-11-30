import type { Client } from "@libsql/client";
import {
  claudeClient,
  createAnalyzer,
  DAILY_ANALYSIS_LIMIT,
  type AnalysisFailure,
  type ClaudeClient,
} from "./analysis";
import type { CollectEnv } from "./env";
import {
  acquireLock,
  COLLECT_LOCK_NAME,
  getCursor,
  ingest,
  isDeliveryOverdue,
  listOpenSentryIncidents,
  listOpenUptimeIncidents,
  listRecoveredDeployFailures,
  lockHolder,
  prepareDb,
  purgeExpired,
  recordDeploys,
  recordRun,
  releaseLock,
  reserveAnalysisCall,
  resolveIncident,
  saveCursor,
  type CollectRun,
  type IngestSummary,
  type LockHolder,
  type ResolveNotice,
  type RunCaller,
} from "./incidents";
import { deliverDeployNotices, deliverPending, updateResolvedMessages } from "./report";
import { postMessage, SlackError, updateMessage } from "./slack";
import {
  collectSentry,
  fetchSentryFrames,
  fetchSentryIssueStatus,
  type SentryIssueStatus,
} from "./sources/sentry";
import { SourceError, type RequestOptions } from "./sources/shared";
import {
  fetchUptimeMonitors,
  monitorsFor,
  recoveryOf,
  uptimeSignals,
  type UptimeList,
} from "./sources/uptimerobot";
import { collectVercel } from "./sources/vercel";
import type { Target } from "./targets";
import { withTimeout } from "./timeout";

export const LOCK_NAME = COLLECT_LOCK_NAME;
/** 실행 시간 예산. route의 maxDuration(120초)과 잠금 TTL(5분)보다 짧다. */
export const RUN_BUDGET_MS = 90_000;
/** 실행마다 사이트당 Sentry 해결 여부를 확인할 열린 incident 수. 실행마다 돌아가며 고른다. */
export const STATUS_CHECK_LIMIT = 10;
// 열린 incident가 이보다 많으면 넘는 몫은 확인하지 않는다(지금 규모에서는 닿지 않는 값).
const MAX_OPEN_SCAN = 500;
const SENTRY_ISSUE_ID = /^\d{1,20}$/;
const CRON_INTERVAL_MS = 5 * 60_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
// 스택은 보조 정보다. 늦으면 스택 없이 보낸다.
const FRAMES_TIMEOUT_MS = 5_000;
// 실행 기록은 보조 정보다. 늦으면 기다리지 않고 결과를 돌려준다(route 제한 시간 안에 끝나게).
const RECORD_TIMEOUT_MS = 5_000;
// 잠금에 막혔을 때 쥔 쪽을 읽는 시간. 안내 문구용이라 짧게 둔다.
const HOLDER_READ_TIMEOUT_MS = 2_000;

export type Step =
  | "vercel"
  | "sentry"
  | "sentry-status"
  | "uptime"
  | "slack"
  | "deploy-notice"
  | "slack-update";
// Slack 단계. 실패해도 바로 heartbeat를 막지 않는다(못 보낸 알림이 15분 넘게 쌓이면 막는다).
const SLACK_STEPS: readonly Step[] = ["slack", "deploy-notice", "slack-update"];
// Sentry에서 닫힌 상태와 Slack 메시지에 적을 이유. 그 밖의 상태는 닫지 않는다.
const SENTRY_CLOSED: Partial<Record<SentryIssueStatus, ResolveNotice>> = {
  resolved: "sentry_resolved",
  ignored: "sentry_ignored",
  missing: "sentry_missing",
};
/**
 * 수집 단계는 받아들인 항목 수(`received`, Sentry는 에러 issue만)와 형식이 달라 건너뛴 수를 함께 남긴다.
 * 건너뛴 항목이 있으면 그 단계는 실패로 보고 커서도 옮기지 않는다. 외부 응답 형식이 바뀌어
 * 전부 걸러져도 조용히 지나가지 않고, 고칠 때까지 heartbeat가 멈춘다.
 */
export type StepResult = {
  target: string;
  step: Step;
  ok: boolean;
  reason?: string;
  received?: number;
  skipped?: number;
};
type Counts = { received: number; skipped: number };

export type CollectResult = {
  status: "done" | "locked";
  // locked일 때 잠금을 쥔 쪽. button이면 그 실행은 수집·알림 전송을 하지 않는다. 읽지 못하면 비운다.
  lockedBy?: LockHolder;
  steps: StepResult[];
  ingested: IngestSummary;
  // updated: 자동으로 닫혀 고친 메시지 수, deploys: 보낸 배포 성공 알림 수
  delivered: {
    detailed: number;
    bundled: number;
    skipped: number;
    analyzed: number;
    analysisFailed: number;
    updated: number;
    deploys: number;
  };
  heartbeat: "sent" | "skipped" | "failed" | "disabled";
};

export type CollectDeps = CollectEnv & {
  db: Client;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  // 테스트에서 Slack 전송 간격을 기다리지 않게 바꾼다.
  sleep?: (ms: number) => Promise<void>;
  budgetMs?: number;
  holder?: string;
  // 테스트에서 Claude API 대신 쓴다. 키가 있을 때만 부른다.
  claude?: ClaudeClient;
  // 누가 불렀는지. 실행 기록(/ops status)에 남는다. 기본은 cron.
  caller?: RunCaller;
  recordTimeoutMs?: number;
};

/** 오류를 고정된 이유 문자열로 줄인다. 메시지·URL·토큰은 밖으로 내보내지 않는다. */
export function reasonOf(error: unknown): string {
  if (error instanceof SourceError || error instanceof SlackError) return error.reason;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "internal";
}

function emptySummary(): IngestSummary {
  return { created: 0, updated: 0, reopened: 0, escalated: 0, resolved: 0, ignored: 0 };
}

function addSummary(total: IngestSummary, part: IngestSummary): void {
  for (const key of Object.keys(total) as (keyof IngestSummary)[]) total[key] += part[key];
}

/**
 * 열린 incident 목록을 실행마다 limit만큼 밀린 위치부터 자른다.
 * 1칸씩 밀면 limit보다 많을 때 다 도는 데 오래 걸린다. limit씩 밀면 ceil(n/limit)번이면 다 확인된다.
 */
export function rotate<T>(items: readonly T[], now: Date, limit: number): T[] {
  if (items.length <= limit) return [...items];
  const start = (Math.floor(now.getTime() / CRON_INTERVAL_MS) * limit) % items.length;
  return [...items.slice(start), ...items.slice(0, start)].slice(0, limit);
}

/**
 * 5분마다 한 번: 잠금 → 사이트마다 Vercel 배포 기록·배포 실패(다음 배포가 성공했으면 닫음) → Sentry issue → Sentry 해결 확인
 * → Slack 전송 → 배포 성공 알림 → 자동으로 닫힌 알림 메시지 고치기 → 보관 기간 정리 → heartbeat → 잠금 해제.
 * 출처 하나가 실패해도 나머지는 계속한다. 실패한 출처는 커서를 옮기지 않아 다음 실행이 다시 읽는다.
 * heartbeat는 모든 수집 단계가 성공하고 15분 넘게 못 보낸 알림이 없을 때만 보낸다(D21).
 * 끝나면(잠금에 막혀도) 실행 결과 한 줄을 남긴다. 잠금을 먼저 풀고 남기며, 기록이 실패하거나
 * 늦어져도 수집 결과·예외는 그대로 돌려준다.
 */
export async function runCollect(deps: CollectDeps): Promise<CollectResult> {
  const { db, targets, sentry, vercel, slack, heartbeatUrl } = deps;
  const clock = deps.now ?? (() => new Date());
  const now = clock();
  const budgetMs = deps.budgetMs ?? RUN_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const signal = AbortSignal.timeout(budgetMs);
  const request: RequestOptions = { fetchImpl: deps.fetchImpl, signal };
  const result: CollectResult = {
    status: "done",
    steps: [],
    ingested: emptySummary(),
    delivered: { detailed: 0, bundled: 0, skipped: 0, analyzed: 0, analysisFailed: 0, updated: 0, deploys: 0 },
    heartbeat: "skipped",
  };

  // 잠금 표도 마이그레이션이 만든다. 잠금보다 먼저 적용한다(겹치면 다시 시도).
  await prepareDb(db);

  const record = async (status: CollectRun["status"]) => {
    try {
      const run: CollectRun = {
        caller: deps.caller ?? "cron",
        startedAt: now.toISOString(),
        finishedAt: clock().toISOString(),
        status,
        stepsOk: result.steps.filter(({ ok }) => ok).length,
        stepsTotal: result.steps.length,
        heartbeat: result.heartbeat,
      };
      await withTimeout(recordRun(db, run), deps.recordTimeoutMs ?? RECORD_TIMEOUT_MS);
    } catch (error) {
      console.error(`[collect] 실행 기록 실패: ${reasonOf(error)}`);
    }
  };

  const holder = deps.holder ?? crypto.randomUUID();
  if (!(await acquireLock(db, LOCK_NAME, holder, now))) {
    result.status = "locked";
    // 안내 문구용이다. 못 읽거나 늦으면 비워 두고 건너뛴 결과를 그대로 돌려준다(Codex 4차 P2).
    result.lockedBy = (await withTimeout(lockHolder(db, LOCK_NAME, now), HOLDER_READ_TIMEOUT_MS).catch(() => null)) ?? undefined;
    await record("locked");
    return result;
  }

  /** 단계를 실행하고 결과를 남긴다. 돌려주는 값은 요청 자체가 성공했는지다(건너뛴 항목과 무관). */
  const run = async (target: Target, step: Step, work: () => Promise<Counts | void>) => {
    try {
      const counts = await work();
      const entry: StepResult = { target: target.id, step, ok: true, ...(counts ?? {}) };
      if (counts && counts.skipped > 0) {
        entry.ok = false;
        entry.reason = "invalid_items";
        console.error(`[collect] ${target.id} ${step}: 형식이 다른 항목 ${counts.skipped}건을 건너뜀`);
      }
      result.steps.push(entry);
      return true;
    } catch (error) {
      const reason = reasonOf(error);
      console.error(`[collect] ${target.id} ${step} 실패: ${reason}`);
      result.steps.push({ target: target.id, step, ok: false, reason });
      return false;
    }
  };

  let finished = false;
  try {
    // 외부 감시 목록은 계정 하나에서 오므로 실행당 한 번만 읽고 사이트별로 나눈다(무료 한도 분당 10회).
    // 실패는 던지지 않고 담아 두었다가, 감시를 쓰는 사이트마다 그 단계의 실패로 남긴다.
    const uptimeRobot = deps.uptimeRobot ?? null;
    const uptimeList: Promise<{ ok: true; list: UptimeList } | { ok: false; error: unknown }> | null =
      uptimeRobot && targets.some((target) => target.uptime)
        ? fetchUptimeMonitors(uptimeRobot, { now, ...request }).then(
            (list) => ({ ok: true as const, list }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : null;

    for (const target of targets) {
      // 배포를 먼저 기록해야 Sentry incident의 '배포 직후'를 판단할 수 있다.
      await run(target, "vercel", async () => {
        const cursor = await getCursor(db, target.id, "vercel");
        const collected = await collectVercel(target.id, target.vercel, vercel, { cursor, now, ...request });
        await recordDeploys(db, collected.deploys, now);
        addSummary(result.ingested, await ingest(db, target, collected.signals, now));
        // 더 나중 배포가 성공했으면 앞선 배포 실패 알림을 닫는다(D25). 같은 실행에서 만든 실패도 포함한다.
        for (const incident of await listRecoveredDeployFailures(db, target.id, MAX_OPEN_SCAN)) {
          if (await resolveIncident(db, target.id, incident.fingerprint, now, incident.episode, "deploy_recovered")) {
            result.ingested.resolved++;
          }
        }
        if (collected.nextCursor && collected.skipped === 0) {
          await saveCursor(db, target.id, "vercel", collected.nextCursor, now);
        }
        return { received: collected.deploys.length, skipped: collected.skipped };
      });

      if (target.sentry && sentry) {
        const sentryTarget = target.sentry;
        const collectedOk = await run(target, "sentry", async () => {
          const cursor = await getCursor(db, target.id, "sentry");
          const collected = await collectSentry(target.id, sentryTarget, sentry, { cursor, now, ...request });
          addSummary(result.ingested, await ingest(db, target, collected.signals, now));
          if (collected.nextCursor && collected.skipped === 0) {
            await saveCursor(db, target.id, "sentry", collected.nextCursor, now);
          }
          return { received: collected.signals.length, skipped: collected.skipped };
        });

        // 목록 요청이 성공해 토큰이 이 사이트를 읽을 수 있을 때만 확인한다.
        // 권한 문제로 404가 나면 전부 해결로 잘못 닫힌다. 건너뛴 항목이 있어도 요청은 성공한 것이다.
        if (collectedOk) {
          await run(target, "sentry-status", async () => {
            const open = await listOpenSentryIncidents(db, target.id, MAX_OPEN_SCAN);
            // 수집기가 만든 id는 숫자다. 다르면 경로가 바뀌어 404로 잘못 닫힐 수 있어 건너뛴다.
            const checkable = open.filter((incident) => SENTRY_ISSUE_ID.test(incident.evidence.sourceId));
            for (const incident of rotate(checkable, now, STATUS_CHECK_LIMIT)) {
              const status = await fetchSentryIssueStatus(sentry, incident.evidence.sourceId, request);
              const notice = SENTRY_CLOSED[status];
              if (!notice) continue;
              if (await resolveIncident(db, target.id, incident.fingerprint, now, incident.episode, notice)) {
                result.ingested.resolved++;
              }
            }
          });
        }
      }

      if (target.uptime && uptimeList) {
        const { hosts } = target.uptime;
        await run(target, "uptime", async () => {
          const fetched = await uptimeList;
          if (!fetched.ok) throw fetched.error;
          const { list } = fetched;
          const mine = monitorsFor(hosts, list.monitors);
          addSummary(result.ingested, await ingest(db, target, uptimeSignals(target.id, mine), now));

          // 다시 UP이 됐거나 멈췄거나 목록에서 사라진 감시의 열린 incident를 닫는다.
          const byId = new Map(mine.map((monitor) => [String(monitor.id), monitor]));
          for (const incident of await listOpenUptimeIncidents(db, target.id, MAX_OPEN_SCAN)) {
            const notice = recoveryOf(byId.get(incident.evidence.sourceId), list);
            if (!notice) continue;
            if (await resolveIncident(db, target.id, incident.fingerprint, now, incident.episode, notice)) {
              result.ingested.resolved++;
            }
          }
          // 읽은 만큼은 처리했다. 남은 쪽의 감시를 놓치고 있으니 단계를 실패로 남겨 heartbeat에 드러낸다.
          if (!list.complete) throw new SourceError("uptimerobot", "incomplete");
          return { received: mine.length, skipped: list.skipped };
        });
      }
    }

    // 실행당·하루 상한을 넘으면 템플릿으로 보낸다(D9). 실행당 상한은 두 사이트가 함께 쓴다.
    const apiKey = deps.anthropicApiKey;
    const analyzer = apiKey
      ? createAnalyzer({
          client: deps.claude ?? claudeClient(apiKey),
          // 실행 시작 시각이 아니라 부르는 순간의 날짜로 센다. 자정을 넘긴 실행이 전날 칸을 쓰지 않게.
          reserveDaily: () => reserveAnalysisCall(db, clock(), DAILY_ANALYSIS_LIMIT),
        })
      : undefined;

    // 모든 사이트를 수집한 뒤 보낸다. Slack 간격·재시도 대기가 뒤 사이트의 수집 예산을 먹지 않게 한다.
    // 보내는 중인 전송에는 실행 예산의 끊기 신호를 걸지 않고(자체 10초 제한만), 새 전송 전에만 예산을 본다.
    const shouldStop = (afterMs = 0) => Date.now() + afterMs >= deadline;
    for (const target of targets) {
      const sentryTarget = target.sentry;
      await run(target, "slack", async () => {
        const delivery = await deliverPending(
          db,
          target,
          now,
          (message) => postMessage(message, slack.token, { fetchImpl: deps.fetchImpl }),
          {
            ownerUserId: slack.ownerUserId,
            sleep: deps.sleep,
            shouldStop,
            analyzer,
            sites: targets,
            frames:
              sentryTarget && sentry
                ? async (incident) =>
                    // 해결 확인과 같은 이유로 수집기가 만든 숫자 id만 경로에 넣는다.
                    SENTRY_ISSUE_ID.test(incident.evidence.sourceId)
                      ? fetchSentryFrames(sentryTarget, sentry, incident.evidence.sourceId, {
                          fetchImpl: deps.fetchImpl,
                          signal: AbortSignal.timeout(FRAMES_TIMEOUT_MS),
                        })
                      : []
                : undefined,
          },
        );
        result.delivered.detailed += delivery.detailed;
        result.delivered.bundled += delivery.bundled;
        result.delivered.skipped += delivery.skipped;
        result.delivered.analyzed += delivery.analyzed;
        result.delivered.analysisFailed += delivery.analysisFailures.length;
        if (delivery.analysisFailures.length > 0) {
          console.error(`[collect] ${target.id} 요약 없이 보냄: ${countReasons(delivery.analysisFailures)}`);
        }
        if (delivery.error) throw delivery.error;
      });
    }

    // 배포 성공 한 줄 알림(D23). 장애 알림을 모든 사이트에 먼저 보낸 뒤에 한다.
    // 채널이 사이트마다 달라 한 사이트의 실패가 다른 사이트를 막지 않는다. 못 보낸 것은 다음 실행이 보낸다.
    for (const target of targets) {
      await run(target, "deploy-notice", async () => {
        const notices = await deliverDeployNotices(
          db,
          target,
          now,
          (message) => postMessage(message, slack.token, { fetchImpl: deps.fetchImpl }),
          { sleep: deps.sleep, shouldStop },
        );
        result.delivered.deploys += notices.sent;
        if (notices.error) throw notices.error;
      });
    }

    // 자동으로 닫힌 incident의 원래 메시지를 고친다. 새 알림을 모든 사이트에 먼저 보낸 뒤에 한다.
    // 한 사이트에서 Slack이 막히면(rate limit은 앱·메서드 단위) 남은 사이트도 이번 실행에서는 부르지 않는다.
    let updateBlocked: unknown = null;
    for (const target of targets) {
      await run(target, "slack-update", async () => {
        if (updateBlocked) throw updateBlocked;
        const notices = await updateResolvedMessages(
          db,
          target,
          now,
          (location, message) => updateMessage(location, message, slack.token, { fetchImpl: deps.fetchImpl }),
          { sleep: deps.sleep, shouldStop, sites: targets },
        );
        result.delivered.updated += notices.updated;
        if (notices.error) {
          updateBlocked = notices.error;
          throw notices.error;
        }
      });
    }

    await purgeExpired(db, now);

    // Slack 실패는 바로 heartbeat를 막지 않는다. 못 보낸 알림이 15분 넘게 쌓이면 막는다.
    const collectedAll = result.steps.filter(({ step }) => !SLACK_STEPS.includes(step)).every(({ ok }) => ok);
    if (!heartbeatUrl) {
      result.heartbeat = "disabled";
    } else if (!collectedAll || (await isDeliveryOverdue(db, now, targets.map(({ id }) => id)))) {
      result.heartbeat = "skipped";
    } else {
      result.heartbeat = await ping(heartbeatUrl, deps.fetchImpl);
    }
    finished = true;
  } finally {
    // 잠금을 먼저 푼다. 기록이 늦어져도 다음 실행을 막지 않게.
    try {
      await releaseLock(db, LOCK_NAME, holder);
    } finally {
      await record(finished ? "done" : "failed");
    }
  }
  return result;
}

/** 실패 이유를 `timeout×2, daily_limit×1`처럼 센다. 내용은 담지 않는다. */
function countReasons(reasons: readonly AnalysisFailure[]): string {
  const counts = new Map<AnalysisFailure, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${reason}×${count}`).join(", ");
}

async function ping(url: string, fetchImpl: typeof fetch = fetch): Promise<"sent" | "failed"> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS) });
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
