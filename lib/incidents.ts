import type { Client, InStatement, Row } from "@libsql/client";
import { createDb, migrate } from "./db";
import type { Analysis } from "./analysis";
import { maskedFromStore, type MaskedFrame, type MaskedText } from "./mask";
import {
  baselineSnapshots,
  classify,
  escalate,
  higherOf,
  initialBaseline,
  isHigher,
  updateSnapshots,
  type CountSnapshots,
} from "./rules";
import type { Deploy, Signal, SignalKind, SignalSource } from "./signal";
import type { Severity, Target } from "./targets";

const DEPLOY_RELATION_MS = 30 * 60_000;
const CORRELATION_WINDOW_MS = 5 * 60_000;
// Vercel 함수 제한 시간보다 길다. 이 시간이 지난 전송 표시는 함수가 죽은 것으로 본다.
const CLAIM_TTL_MS = 10 * 60_000;
const DELIVERY_OVERDUE_MS = 15 * 60_000;
// collect route의 maxDuration(120초)보다 길고 Cron 주기(5분)보다 짧다. 함수가 죽어 잠금이 남아도 다음 회차는 돈다.
const LOCK_TTL_MS = 3 * 60_000;
/** 수집 잠금 이름. 수집(cron·/ops collect)과 해결 버튼의 Sentry 해결이 함께 쓴다. */
export const COLLECT_LOCK_NAME = "collect";
/** 해결 버튼이 쥔 수집 잠금의 holder 앞부분. 수집이 쥔 잠금과 구분해 안내한다(수집의 holder는 UUID). */
export const BUTTON_LOCK_PREFIX = "slack-button:";
/** 잠금을 쥔 쪽. button이면 수집·알림 전송은 돌지 않고 Sentry 해결만 하고 있다. */
export type LockHolder = "collect" | "button";

function holderKind(holder: string): LockHolder {
  return holder.startsWith(BUTTON_LOCK_PREFIX) ? "button" : "collect";
}
const RETENTION_MS = 180 * 24 * 60 * 60_000;
const KST_OFFSET_MS = 9 * 60 * 60_000;
const MAX_INGEST_ATTEMPTS = 3;
const MIGRATION_ATTEMPTS = 3;
// /ops status가 보는 기간. 5분마다 한 줄이라 일주일이면 약 2천 줄이다.
const RUN_RETENTION_MS = 7 * 24 * 60 * 60_000;
// Slack 서명 유효 시간(5분)보다 넉넉히 남긴다. 그 뒤에 다시 온 요청은 서명 확인에서 거부된다.
const SLACK_REQUEST_RETENTION_MS = 60 * 60_000;

// 이 상태가 된 배포는 늦게 도착한 과거 상태로 되돌리지 않는다.
const FINAL_DEPLOY_STATES = "'READY', 'ERROR', 'CANCELED', 'DELETED'";
// 알림을 다시 보내야 하거나 보낼 필요가 없어지면 진행 중인 전송의 표를 무효로 만든다.
const CLEAR_CLAIM = "notify_claimed_at = NULL, notify_claim = NULL";
// 자동으로 닫을 때 남기는 이유(인자 하나: 이유). 고칠 상세 메시지가 있거나, 보내는 중(표가 있음)이라
// 곧 생길 때만 남긴다. 닫을 때 표는 지우지 않으므로 보내던 쪽이 끝나면 completeNotification이 위치를 채운다.
const SET_NOTICE = `resolve_notice = CASE
  WHEN notify_claim IS NOT NULL OR (slack_ts IS NOT NULL AND slack_channel IS NOT NULL) THEN ? END`;
// 닫을 때 보내는 중인 표는 남긴다. 보내던 쪽이 끝나면 그 메시지 위치를 기록해, 자동 해결 때 최신 메시지를 고친다.
// 닫힌 행은 새로 보내지 않는다(getClaimedIncident·listClaimed가 status를 본다). 남은 표는 전송이 끝날 때 지워진다.
// 외부 감시의 다운 시작 시각을 같은 다운으로 볼 차이. 시작 시각을 상태 지속 시간으로 거꾸로 계산하면
// 호출마다 1초쯤 흔들린다. 실제로 새로 다운되려면 확인 간격(무료 5분)이 한 번은 지나야 한다.
const SAME_DOWN_MS = 60_000;

function isSameDown(a: string, b: string): boolean {
  return Math.abs(Date.parse(a) - Date.parse(b)) < SAME_DOWN_MS;
}

/** route가 쓰는 연결. 표는 계속 이 파일의 함수로만 읽고 쓴다. */
export function openDb(): Client {
  return createDb();
}

/**
 * 빠진 마이그레이션만 적용한다. collect와 Slack 명령이 처음에 부른다(적용된 버전은 건너뜀).
 * 처음 실행이 겹치면 한쪽이 '이미 있음'으로 실패한다. 다시 보면 적용된 버전은 건너뛴다.
 */
export async function prepareDb(db: Client, attempts = MIGRATION_ATTEMPTS): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await migrate(db);
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
    }
  }
}

export type RelatedDeploy = {
  deploymentId: string;
  sha: string | null;
  createdAt: string;
  readyAt: string | null;
};

export type Evidence = {
  source: SignalSource;
  sourceId: string;
  kind: SignalKind;
  tag: MaskedText | null;
  route: MaskedText | null;
  link: string;
  count: number;
  users: number;
  snapshots: CountSnapshots;
  relatedDeploy: RelatedDeploy | null;
};

/**
 * 상세 알림을 보낼 때 모은 보조 정보. `key`(회차:등급)와 `previousTs`가 지금과 같고 `result`가 있으면
 * Claude를 다시 부르지 않는다(같은 알림을 다시 보낼 때). 글자는 마스킹된 값(frames)·설정의 사이트 id(correlated)·Claude 답(result)이다.
 */
export type StoredAnalysis = {
  key: string;
  // 만들 때의 slack_ts. 그 뒤 메시지가 나갔다면(음소거가 끝난 뒤 새 알림 등) 이 요약은 지난 알림의 것이다.
  previousTs: string | null;
  result: Analysis | null;
  model: string | null;
  frames: MaskedFrame[];
  correlated: string[];
  at: string;
};

/**
 * 자동으로 닫힌 이유. 상세 알림 메시지를 이 이유로 고친다.
 * 외부 감시: 다시 UP · 멈춤 · 목록에서 사라짐. Sentry: 해결 · 무시 · issue가 사라짐(404).
 * 배포 실패: 같은 사이트의 더 나중 배포가 성공함(D25).
 */
export const RESOLVE_NOTICES = [
  "recovered",
  "monitor_paused",
  "monitor_missing",
  "sentry_resolved",
  "sentry_ignored",
  "sentry_missing",
  "deploy_recovered",
] as const;
export type ResolveNotice = (typeof RESOLVE_NOTICES)[number];

function resolveNoticeOf(value: Row[string] | undefined): ResolveNotice | null {
  return (RESOLVE_NOTICES as readonly unknown[]).includes(value) ? (value as ResolveNotice) : null;
}

export type Incident = {
  id: number;
  target: string;
  fingerprint: string;
  episode: number;
  status: "open" | "resolved";
  severity: Severity;
  area: string;
  title: MaskedText;
  evidence: Evidence;
  firstSeen: string;
  lastSeen: string;
  notifiedAt: string | null;
  slackTs: string | null;
  // slackTs가 상세 메시지일 때 그 채널 id. 묶음 메시지거나 모르면 null.
  slackChannel: string | null;
  resolvedAt: string | null;
  // 자동으로 닫혀 Slack 메시지를 고칠 차례면 그 이유.
  resolveNotice: ResolveNotice | null;
  pendingSince: string | null;
  version: number;
  analysis: StoredAnalysis | null;
};

export type IngestSummary = {
  created: number;
  updated: number;
  reopened: number;
  escalated: number;
  resolved: number;
  ignored: number;
};

type Plan = {
  signal: Signal;
  // 버전을 확인하는 쓰기. 영향받은 행이 없으면 다른 실행이 먼저 쓴 것이다.
  statement: InStatement | null;
  outcomes: (keyof IngestSummary)[];
};

function nullableString(value: Row[string]): string | null {
  return value === null ? null : String(value);
}

function toIncident(row: Row): Incident {
  return {
    id: Number(row.id),
    target: String(row.target),
    fingerprint: String(row.fingerprint),
    episode: Number(row.episode),
    status: String(row.status) as Incident["status"],
    severity: String(row.severity) as Severity,
    area: String(row.area),
    title: maskedFromStore(String(row.title)),
    evidence: JSON.parse(String(row.evidence)),
    firstSeen: String(row.first_seen),
    lastSeen: String(row.last_seen),
    notifiedAt: nullableString(row.notified_at),
    slackTs: nullableString(row.slack_ts),
    // 마이그레이션 6 전에 읽은 행에는 칸이 없다.
    slackChannel: row.slack_channel == null ? null : String(row.slack_channel),
    resolvedAt: nullableString(row.resolved_at),
    resolveNotice: resolveNoticeOf(row.resolve_notice),
    pendingSince: nullableString(row.pending_since),
    version: Number(row.version),
    // 마이그레이션 4 전에 읽은 행에는 칸이 없다.
    analysis: row.analysis == null ? null : JSON.parse(String(row.analysis)),
  };
}

function isoBefore(now: Date, ms: number): string {
  return new Date(now.getTime() - ms).toISOString();
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

function latestPerFingerprint(signals: readonly Signal[]): Signal[] {
  const latest = new Map<string, Signal>();
  for (const signal of signals) {
    const seen = latest.get(signal.fingerprint);
    if (!seen || signal.lastSeen >= seen.lastSeen) latest.set(signal.fingerprint, signal);
  }
  return [...latest.values()];
}

function isClosedInSource(kind: SignalKind): boolean {
  return kind === "issue.resolved" || kind === "issue.ignored";
}

function evidenceOf(
  signal: Signal,
  { count, users }: { count: number; users: number },
  snapshots: CountSnapshots,
  relatedDeploy: RelatedDeploy | null,
): Evidence {
  return {
    source: signal.source,
    sourceId: signal.sourceId,
    kind: signal.kind,
    tag: signal.tag,
    route: signal.route,
    link: signal.link,
    count,
    users,
    snapshots,
    relatedDeploy,
  };
}

function findRelatedDeploy(
  deploys: readonly RelatedDeploy[],
  signal: Signal,
  startedAt: string,
): RelatedDeploy | null {
  if (signal.source !== "sentry") return null;
  const start = Date.parse(startedAt);
  return (
    deploys.find((deploy) => {
      const live = Date.parse(deploy.readyAt ?? deploy.createdAt);
      return live <= start && start - live <= DEPLOY_RELATION_MS;
    }) ?? null
  );
}

/**
 * 신호를 규칙으로 판단해 incident에 반영한다. 알릴 것은 notified_at이 비어 있는 행이다.
 * 같은 구간을 다시 읽어도 결과가 같다. 저장되는 글자는 모두 MaskedText다.
 * 읽은 뒤 다른 실행이 먼저 쓴 incident는 다시 읽어 판단한다.
 */
export async function ingest(
  db: Client,
  target: Target,
  signals: readonly Signal[],
  now: Date,
): Promise<IngestSummary> {
  const summary: IngestSummary = {
    created: 0,
    updated: 0,
    reopened: 0,
    escalated: 0,
    resolved: 0,
    ignored: 0,
  };

  let remaining = latestPerFingerprint(signals);
  for (let attempt = 1; remaining.length > 0; attempt++) {
    if (attempt > MAX_INGEST_ATTEMPTS) {
      throw new Error(`incident 갱신이 ${MAX_INGEST_ATTEMPTS}번 연속 충돌했습니다`);
    }

    const plans = await planIngest(db, target, remaining, now);
    const statements = plans.flatMap((plan) => (plan.statement ? [plan.statement] : []));
    const results = statements.length > 0 ? await db.batch(statements, "write") : [];

    remaining = [];
    let index = 0;
    for (const plan of plans) {
      if (plan.statement && results[index++].rowsAffected === 0) {
        remaining.push(plan.signal);
        continue;
      }
      for (const outcome of plan.outcomes) summary[outcome]++;
    }
  }
  return summary;
}

async function planIngest(
  db: Client,
  target: Target,
  signals: readonly Signal[],
  now: Date,
): Promise<Plan[]> {
  const fingerprints = signals.map((signal) => signal.fingerprint);

  const [incidents, mutes, recentDeploys] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM incidents WHERE target = ? AND fingerprint IN (${placeholders(fingerprints)})`,
      args: [target.id, ...fingerprints],
    }),
    db.execute({
      sql: `SELECT fingerprint, until FROM mutes WHERE target = ? AND fingerprint IN (${placeholders(fingerprints)})`,
      args: [target.id, ...fingerprints],
    }),
    db.execute({
      sql: `SELECT deployment_id, sha, created_at, ready_at FROM deploys
            WHERE target = ? AND state = 'READY'
            ORDER BY COALESCE(ready_at, created_at) DESC LIMIT 50`,
      args: [target.id],
    }),
  ]);

  const rows = new Map(incidents.rows.map((row) => [String(row.fingerprint), toIncident(row)]));
  const muteUntil = new Map(mutes.rows.map((row) => [String(row.fingerprint), String(row.until)]));
  const deploys: RelatedDeploy[] = recentDeploys.rows.map((row) => ({
    deploymentId: String(row.deployment_id),
    sha: nullableString(row.sha),
    createdAt: String(row.created_at),
    readyAt: nullableString(row.ready_at),
  }));

  return signals.map((signal) =>
    planSignal(target, signal, rows.get(signal.fingerprint), muteUntil.get(signal.fingerprint), deploys, now),
  );
}

function planSignal(
  target: Target,
  signal: Signal,
  row: Incident | undefined,
  until: string | undefined,
  deploys: readonly RelatedDeploy[],
  now: Date,
): Plan {
  const nowIso = now.toISOString();
  const skip = (): Plan => ({ signal, statement: null, outcomes: ["ignored"] });

  // 이미 더 최근 발생을 저장했다. 늦게 도착한 옛 응답이다.
  if (row && signal.lastSeen < row.lastSeen) return skip();

  if (isClosedInSource(signal.kind)) {
    if (row?.status !== "open") return skip();
    return {
      signal,
      statement: {
        sql: `UPDATE incidents
              SET status = 'resolved', resolved_at = ?, pending_since = NULL, ${SET_NOTICE},
                  version = version + 1
              WHERE id = ? AND version = ?`,
        args: [nowIso, signal.kind === "issue.resolved" ? "sentry_resolved" : "sentry_ignored", row.id, row.version],
      },
      outcomes: ["resolved"],
    };
  }

  // 외부 감시는 다운 시작 시각이 회차다. 해결 시각이 아니라 저장된 시작 시각과 비교한다.
  // 같은 다운이면(열려 있든 해결 버튼으로 닫았든) 그대로 둔다. 다르면 수집 사이에 회복했다가 다시 다운된 것이라
  // 열려 있어도 새 회차로 다시 알린다. 옛 메시지의 해결 버튼을 새 다운이 시작된 뒤에 눌러도 새 다운을 놓치지 않는다.
  const isNewDown = signal.kind === "uptime.down" && row !== undefined;
  if (isNewDown && row !== undefined && isSameDown(signal.lastSeen, row.lastSeen)) return skip();

  // 해결 전에 일어난 일을 겹쳐 읽었을 뿐이다.
  if (!isNewDown && row?.status === "resolved" && signal.lastSeen <= (row.resolvedAt ?? "")) return skip();
  // 같은 배포는 두 번 실패하지 않는다. 해결한 배포 실패는 시각과 상관없이 다시 열지 않는다.
  // webhook 서명에는 시각이 없어, 미래 시각(허용 오차 안) 이벤트를 다시 보내면 위 규칙을 지나칠 수 있다.
  if (row?.status === "resolved" && signal.kind === "deploy.failed") return skip();

  const isMuted = until !== undefined && signal.lastSeen <= until;
  const { area, severity: base } = classify(target, signal);

  if (!row) {
    const { snapshots, increase } = updateSnapshots(
      baselineSnapshots(initialBaseline(signal.count, signal.firstSeen, now), now),
      signal.count,
      now,
    );
    return {
      signal,
      statement: {
        sql: `INSERT INTO incidents
                (target, fingerprint, severity, area, title, evidence, first_seen, last_seen,
                 notified_at, pending_since, version)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
              ON CONFLICT (target, fingerprint) DO NOTHING`,
        args: [
          target.id,
          signal.fingerprint,
          escalate(base, increase, signal.users),
          area,
          signal.title,
          JSON.stringify(
            evidenceOf(signal, signal, snapshots, findRelatedDeploy(deploys, signal, signal.firstSeen)),
          ),
          signal.firstSeen,
          signal.lastSeen,
          // 음소거 중에 생긴 incident는 알리지 않고 전달된 것으로 둔다.
          isMuted ? nowIso : null,
          isMuted ? null : nowIso,
        ],
      },
      outcomes: ["created"],
    };
  }

  if (row.status === "resolved" || isNewDown) {
    const { snapshots, increase } = updateSnapshots(
      baselineSnapshots(row.evidence.count, now),
      signal.count,
      now,
    );
    return {
      signal,
      statement: {
        sql: `UPDATE incidents
              SET status = 'open', episode = episode + 1, severity = ?, area = ?, title = ?,
                  evidence = ?, last_seen = ?, resolved_at = NULL, slack_ts = NULL, slack_channel = NULL,
                  resolve_notice = NULL, notice_tried_at = NULL, ${CLEAR_CLAIM},
                  notified_at = ?, pending_since = ?, version = version + 1
              WHERE id = ? AND version = ?`,
        args: [
          escalate(base, increase, signal.users),
          area,
          signal.title,
          JSON.stringify(
            evidenceOf(signal, signal, snapshots, findRelatedDeploy(deploys, signal, signal.lastSeen)),
          ),
          signal.lastSeen,
          isMuted ? nowIso : null,
          isMuted ? null : nowIso,
          row.id,
          row.version,
        ],
      },
      outcomes: ["reopened"],
    };
  }

  const totals = {
    count: Math.max(row.evidence.count, signal.count),
    users: Math.max(row.evidence.users, signal.users),
  };
  const { snapshots, increase } = updateSnapshots(row.evidence.snapshots, totals.count, now);
  const severity = higherOf(row.severity, escalate(base, increase, totals.users));
  const rose = isHigher(severity, row.severity);
  // 음소거가 끝난 뒤 처음 들어온 발생이면 한 번 다시 알린다.
  const isFirstAfterMute = until !== undefined && row.lastSeen <= until && !isMuted;
  const needsAlert = (rose && !isMuted) || isFirstAfterMute;

  return {
    signal,
    statement: {
      // 알릴 일이 없으면 전달 상태를 건드리지 않는다.
      sql: `UPDATE incidents
            SET severity = ?, area = ?, title = ?, evidence = ?,
                first_seen = MIN(first_seen, ?), last_seen = MAX(last_seen, ?),
                version = version + 1
                ${needsAlert ? `, notified_at = NULL, ${CLEAR_CLAIM}, pending_since = COALESCE(pending_since, ?)` : ""}
            WHERE id = ? AND version = ?`,
      args: [
        severity,
        area,
        signal.title,
        JSON.stringify(evidenceOf(signal, totals, snapshots, row.evidence.relatedDeploy)),
        signal.firstSeen,
        signal.lastSeen,
        ...(needsAlert ? [nowIso] : []),
        row.id,
        row.version,
      ],
    },
    outcomes: rose ? ["updated", "escalated"] : ["updated"],
  };
}

/**
 * ops-bot 상태만 바꾼다. Sentry에는 쓰지 않는다. 바뀌었으면 true.
 * `episode`를 주면 그 회차가 열려 있을 때만 닫는다. 확인한 뒤 다시 열린 새 회차를 닫지 않게 한다.
 * `notice`는 자동으로 닫을 때의 이유다. 상세 메시지가 있으면 남겨 Slack 단계가 그 메시지를 고친다.
 * 버튼으로 닫을 때는 주지 않는다(버튼 응답이 이미 메시지를 바꾼다). 보내는 중인 표는 지우지 않는다(SET_NOTICE 위 설명).
 */
export async function resolveIncident(
  db: Client,
  targetId: string,
  fingerprint: string,
  now: Date,
  episode?: number,
  notice?: ResolveNotice,
): Promise<boolean> {
  const { rowsAffected } = await db.execute({
    sql: `UPDATE incidents
          SET status = 'resolved', resolved_at = ?, pending_since = NULL,
              ${notice === undefined ? "resolve_notice = NULL" : SET_NOTICE}, version = version + 1
          WHERE target = ? AND fingerprint = ? AND status = 'open'
            ${episode === undefined ? "" : "AND episode = ?"}`,
    args: [
      now.toISOString(),
      ...(notice === undefined ? [] : [notice]),
      targetId,
      fingerprint,
      ...(episode === undefined ? [] : [episode]),
    ],
  });
  return rowsAffected === 1;
}

/**
 * Slack 메시지를 고칠 차례인 자동 해결 incident. 아직 시도하지 않은 것, 오래 시도하지 않은 것, 먼저 닫힌 것 순서.
 * 상세 메시지 위치가 있고 보내는 중이 아닌 것만 돌려준다. 보내는 중이면 끝난 뒤(새 메시지 위치가 기록된 뒤) 나온다.
 */
export async function listResolveNotices(
  db: Client,
  targetId: string,
  limit: number,
  now: Date,
): Promise<Incident[]> {
  const { rows } = await db.execute({
    sql: `SELECT * FROM incidents
          WHERE target = ? AND status = 'resolved' AND resolve_notice IS NOT NULL
            AND slack_ts IS NOT NULL AND slack_channel IS NOT NULL
            AND (notify_claim IS NULL OR notify_claimed_at IS NULL OR notify_claimed_at <= ?)
          ORDER BY notice_tried_at, resolved_at, id LIMIT ?`,
    args: [targetId, isoBefore(now, CLAIM_TTL_MS), limit],
  });
  return rows.map(toIncident);
}

/** 그 메시지만 실패해 남겨 둔다. 다음 실행은 아직 시도하지 않은 것부터 고친다. */
export async function markNoticeTried(
  db: Client,
  incident: Pick<Incident, "id" | "episode">,
  now: Date,
): Promise<void> {
  await db.execute({
    sql: `UPDATE incidents SET notice_tried_at = ? WHERE id = ? AND episode = ? AND resolve_notice IS NOT NULL`,
    args: [now.toISOString(), incident.id, incident.episode],
  });
}

/** `before`보다 먼저 닫혀 이제 고치지 않을 표시를 지운다. 지운 수를 돌려준다. */
export async function clearStaleNotices(db: Client, targetId: string, before: Date): Promise<number> {
  const { rowsAffected } = await db.execute({
    sql: `UPDATE incidents SET resolve_notice = NULL
          WHERE target = ? AND status = 'resolved' AND resolve_notice IS NOT NULL AND resolved_at < ?`,
    args: [targetId, before.toISOString()],
  });
  return rowsAffected;
}


/**
 * 메시지를 고쳤거나 포기했다. 읽은 뒤 다시 열려 새 회차·새 메시지가 됐으면 건드리지 않는다.
 * 알림 상태와 무관한 칸이라 버전을 올리지 않는다.
 */
export async function clearResolveNotice(
  db: Client,
  incident: Pick<Incident, "id" | "episode" | "slackTs">,
): Promise<void> {
  await db.execute({
    sql: `UPDATE incidents SET resolve_notice = NULL
          WHERE id = ? AND episode = ? AND slack_ts IS ? AND status = 'resolved'`,
    args: [incident.id, incident.episode, incident.slackTs],
  });
}

/**
 * 음소거하고, 아직 보내지 않은 알림도 함께 멈춘다.
 * 자동 해결로 고칠 차례였던 메시지도 고치지 않는다. 버튼 응답이 이미 음소거로 바꿨다(사람의 마지막 조작을 남긴다).
 */
export async function muteIncident(
  db: Client,
  targetId: string,
  fingerprint: string,
  until: Date,
  now: Date,
): Promise<void> {
  await db.batch(
    [
      {
        sql: `INSERT INTO mutes (target, fingerprint, until) VALUES (?, ?, ?)
              ON CONFLICT (target, fingerprint) DO UPDATE SET until = excluded.until`,
        args: [targetId, fingerprint, until.toISOString()],
      },
      {
        sql: `UPDATE incidents
              SET notified_at = COALESCE(notified_at, ?), pending_since = NULL, ${CLEAR_CLAIM},
                  resolve_notice = NULL, version = version + 1
              WHERE target = ? AND fingerprint = ?`,
        args: [now.toISOString(), targetId, fingerprint],
      },
    ],
    "write",
  );
}

export async function getIncident(db: Client, id: number): Promise<Incident | null> {
  const { rows } = await db.execute({ sql: "SELECT * FROM incidents WHERE id = ?", args: [id] });
  return rows[0] ? toIncident(rows[0]) : null;
}

/** 보낼 incident를 등급 높은 순으로 돌려준다. 다른 실행이 보내는 중인 행은 뺀다. */
export async function listPending(db: Client, targetId: string, now: Date): Promise<Incident[]> {
  const { rows } = await db.execute({
    sql: `SELECT * FROM incidents
          WHERE target = ? AND status = 'open' AND notified_at IS NULL
            AND (notify_claimed_at IS NULL OR notify_claimed_at <= ?)
          ORDER BY severity, pending_since, id`,
    args: [targetId, isoBefore(now, CLAIM_TTL_MS)],
  });
  return rows.map(toIncident);
}

async function listOpenByPrefix(
  db: Client,
  targetId: string,
  prefix: "sentry:" | "uptime:",
  limit: number,
): Promise<Incident[]> {
  const { rows } = await db.execute({
    sql: `SELECT * FROM incidents
          WHERE target = ? AND status = 'open' AND fingerprint LIKE ?
          ORDER BY last_seen LIMIT ?`,
    args: [targetId, `${prefix}%`, limit],
  });
  return rows.map(toIncident);
}

/** Sentry에서 해결됐는지 따로 확인할 열린 incident. 오래 조용했던 것부터 돌려준다. */
export async function listOpenSentryIncidents(
  db: Client,
  targetId: string,
  limit: number,
): Promise<Incident[]> {
  return listOpenByPrefix(db, targetId, "sentry:", limit);
}

/**
 * 열린 배포 실패 incident 중 같은 사이트에 더 나중에 만든 배포가 READY가 된 것(D25).
 * '나중'은 실패한 배포를 만든 시각으로 잰다. 그 배포를 기록하지 못했으면(webhook만 받음) incident의 처음 시각으로 잰다.
 * 예전 배포로 되돌리기(rollback)는 새 배포를 만들지 않아 여기에 걸리지 않는다.
 */
export async function listRecoveredDeployFailures(
  db: Client,
  targetId: string,
  limit: number,
): Promise<Incident[]> {
  const { rows } = await db.execute({
    sql: `SELECT i.* FROM incidents i
          WHERE i.target = ? AND i.status = 'open' AND i.fingerprint LIKE 'vercel:%:ERROR'
            AND EXISTS (
              SELECT 1 FROM deploys r
              WHERE r.target = i.target AND r.state = 'READY'
                AND r.created_at > COALESCE(
                  (SELECT f.created_at FROM deploys f
                    WHERE f.deployment_id = json_extract(i.evidence, '$.sourceId')),
                  i.first_seen)
            )
          ORDER BY i.last_seen LIMIT ?`,
    args: [targetId, limit],
  });
  return rows.map(toIncident);
}

/** 감시 상태로 해결 여부를 확인할 열린 외부 감시 incident. */
export async function listOpenUptimeIncidents(
  db: Client,
  targetId: string,
  limit: number,
): Promise<Incident[]> {
  return listOpenByPrefix(db, targetId, "uptime:", limit);
}

const SEVERITY_RANK: Record<Severity, number> = { P1: 0, P2: 1, P3: 2 };

/**
 * 한 사이트의 미전송 incident 전부에 이 실행의 표를 한 번에 붙이고, 그 순간의 내용을 돌려준다.
 * 표와 내용을 한 문장에서 얻으므로, 표가 무효가 된 뒤의 내용을 이 표로 보내는 일이 없다.
 * 등급 높은 순(같으면 오래 기다린 순)으로 정렬한다.
 */
export async function claimPending(
  db: Client,
  targetId: string,
  now: Date,
): Promise<{ claim: string; incidents: Incident[] }> {
  const claim = crypto.randomUUID();
  const { rows } = await db.execute({
    sql: `UPDATE incidents SET notify_claimed_at = ?, notify_claim = ?
          WHERE target = ? AND status = 'open' AND notified_at IS NULL
            AND (notify_claimed_at IS NULL OR notify_claimed_at <= ?)
          RETURNING *`,
    args: [now.toISOString(), claim, targetId, isoBefore(now, CLAIM_TTL_MS)],
  });
  const incidents = rows
    .map(toIncident)
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        (a.pendingSince ?? "").localeCompare(b.pendingSince ?? "") ||
        a.id - b.id,
    );
  return { claim, incidents };
}

/** 이 표가 아직 유효한 incident의 지금 내용. 등급 상승·해결·음소거로 표가 무효가 됐으면 null. */
export async function getClaimedIncident(
  db: Client,
  id: number,
  claim: string,
): Promise<Incident | null> {
  const { rows } = await db.execute({
    sql: `SELECT * FROM incidents
          WHERE id = ? AND notify_claim = ? AND status = 'open' AND notified_at IS NULL`,
    args: [id, claim],
  });
  return rows[0] ? toIncident(rows[0]) : null;
}

/** 이 표가 아직 유효한 incident 전부. */
export async function listClaimed(db: Client, claim: string): Promise<Incident[]> {
  const { rows } = await db.execute({
    sql: `SELECT * FROM incidents
          WHERE notify_claim = ? AND status = 'open' AND notified_at IS NULL
          ORDER BY severity, pending_since, id`,
    args: [claim],
  });
  return rows.map(toIncident);
}

/**
 * 여러 건을 한 번에 전달 완료로 기록한다(묶음 메시지). 표가 유효한 건만 반영하고 그 수를 돌려준다.
 * 묶음 메시지는 자동 해결 때 고치지 않으므로 채널 id를 비운다.
 */
export async function completeNotifications(
  db: Client,
  ids: readonly number[],
  claim: string,
  slackTs: string | null,
  now: Date,
): Promise<number> {
  if (ids.length === 0) return 0;
  const { rowsAffected } = await db.execute({
    sql: `UPDATE incidents
          SET notified_at = ?, slack_ts = COALESCE(?, slack_ts),
              slack_channel = CASE WHEN ? IS NULL THEN slack_channel END,
              ${CLEAR_CLAIM}, pending_since = NULL
          WHERE notify_claim = ? AND id IN (${ids.map(() => "?").join(", ")})`,
    args: [now.toISOString(), slackTs, slackTs, claim, ...ids],
  });
  return rowsAffected;
}

/** 이 표로 보내지 못한 incident를 모두 돌려준다. 다음 실행이 다시 보낸다. */
export async function releaseClaim(db: Client, claim: string): Promise<void> {
  await db.execute({
    sql: `UPDATE incidents SET ${CLEAR_CLAIM} WHERE notify_claim = ?`,
    args: [claim],
  });
}

/**
 * 전송을 시작한다. 성공하면 이 전송의 표를 돌려준다. webhook과 cron이 겹쳐도 한쪽만 받는다.
 * 표는 완료·취소할 때 내야 한다. 그사이 등급이 오르거나 재개방되면 표는 무효가 된다.
 */
export async function claimNotification(
  db: Client,
  id: number,
  now: Date,
): Promise<string | null> {
  const claim = crypto.randomUUID();
  const { rowsAffected } = await db.execute({
    sql: `UPDATE incidents SET notify_claimed_at = ?, notify_claim = ?
          WHERE id = ? AND status = 'open' AND notified_at IS NULL
            AND (notify_claimed_at IS NULL OR notify_claimed_at <= ?)`,
    args: [now.toISOString(), claim, id, isoBefore(now, CLAIM_TTL_MS)],
  });
  return rowsAffected === 1 ? claim : null;
}

/**
 * 전달 완료로 기록한다. 표가 무효가 됐으면(등급 상승·음소거·재개방·다른 실행이 다시 받음) false이고, 새 알림은 그대로 대기한다.
 * 보내는 사이 닫혔으면 표가 남아 있어 기록한다. 자동 해결이면 이 메시지를 고친다.
 */
export async function completeNotification(
  db: Client,
  id: number,
  claim: string,
  slackTs: string | null,
  now: Date,
  // 상세 메시지를 보낸 채널 id. ts와 함께 바꾼다(ts가 없으면 둘 다 그대로).
  slackChannel: string | null = null,
): Promise<boolean> {
  const { rowsAffected } = await db.execute({
    sql: `UPDATE incidents
          SET notified_at = ?, slack_ts = COALESCE(?, slack_ts),
              slack_channel = CASE WHEN ? IS NULL THEN slack_channel ELSE ? END,
              ${CLEAR_CLAIM}, pending_since = NULL
          WHERE id = ? AND notify_claim = ?`,
    args: [now.toISOString(), slackTs, slackTs, slackChannel, id, claim],
  });
  return rowsAffected === 1;
}

/** 전송에 실패하면 표를 돌려줘 다음 실행이 다시 보내게 한다. */
export async function releaseNotification(db: Client, id: number, claim: string): Promise<void> {
  await db.execute({
    sql: `UPDATE incidents SET ${CLEAR_CLAIM} WHERE id = ? AND notify_claim = ?`,
    args: [id, claim],
  });
}

/**
 * 보내지 못한 incident가 15분 넘게 쌓였으면 true. 이때는 heartbeat를 보내지 않는다.
 * `targetIds`를 주면 그 사이트만 본다. 설정에서 뺀 사이트의 incident는 더 보낼 곳이 없어
 * 영원히 남으므로, collect는 지금 설정된 사이트만 넘긴다.
 */
export async function isDeliveryOverdue(
  db: Client,
  now: Date,
  targetIds?: readonly string[],
): Promise<boolean> {
  if (targetIds && targetIds.length === 0) return false;
  const scope = targetIds ? `AND target IN (${targetIds.map(() => "?").join(", ")})` : "";
  const { rows } = await db.execute({
    sql: `SELECT 1 FROM incidents
          WHERE status = 'open' AND notified_at IS NULL AND pending_since <= ? ${scope}
          LIMIT 1`,
    args: [isoBefore(now, DELIVERY_OVERDUE_MS), ...(targetIds ?? [])],
  });
  return rows.length > 0;
}

/**
 * 상세 알림의 보조 정보를 남긴다. 알림 상태·버전과 무관한 칸이라 버전을 올리지 않는다.
 * 전송 표를 쥔 동안에만 쓴다. 요약을 만드는 사이 등급이 올라 다른 실행이 새 요약을 저장했으면 덮어쓰지 않는다.
 */
export async function saveAnalysis(
  db: Client,
  id: number,
  claim: string,
  analysis: StoredAnalysis,
): Promise<boolean> {
  const result = await db.execute({
    sql: "UPDATE incidents SET analysis = ? WHERE id = ? AND notify_claim = ?",
    args: [JSON.stringify(analysis), id, claim],
  });
  return result.rowsAffected > 0;
}

/** 한국 날짜(`YYYY-MM-DD`). 하루 상한은 이 날짜로 센다. */
function kstDay(now: Date): string {
  return new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 하루(KST) Claude 호출 한 칸을 예약한다. 상한에 닿았으면 false. 동시에 불려도 한 칸씩만 늘어난다. */
export async function reserveAnalysisCall(db: Client, now: Date, limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  const { rows } = await db.execute({
    sql: `INSERT INTO analysis_usage (day, calls) VALUES (?, 1)
          ON CONFLICT (day) DO UPDATE SET calls = calls + 1 WHERE calls < ?
          RETURNING calls`,
    args: [kstDay(now), limit],
  });
  return rows.length > 0;
}

export type SlackCommandName = "eval";

/**
 * Slack 명령의 하루(KST) 한 칸을 예약하고, 예약한 뒤의 횟수를 돌려준다. 상한이면 null.
 * 알림 요약 상한과 따로 센다. 예약한 뒤 일이 실패해도 쓴 것으로 센다(비용 상한이 목적).
 */
export async function reserveCommandCall(
  db: Client,
  command: SlackCommandName,
  now: Date,
  limit: number,
): Promise<number | null> {
  if (limit <= 0) return null;
  const { rows } = await db.execute({
    sql: `INSERT INTO command_usage (day, command, calls) VALUES (?, ?, 1)
          ON CONFLICT (day, command) DO UPDATE SET calls = calls + 1 WHERE calls < ?
          RETURNING calls`,
    args: [kstDay(now), command, limit],
  });
  return rows[0] ? Number(rows[0].calls) : null;
}

/**
 * Slack 명령 요청을 처음 보면 true. 같은 id(서명)를 이미 받았으면 false다.
 * 동시에 와도 한쪽만 true가 된다. 일을 시작하기 전에 부른다.
 */
export async function claimSlackRequest(db: Client, id: string, now: Date): Promise<boolean> {
  const { rowsAffected } = await db.execute({
    sql: "INSERT INTO slack_requests (id, seen_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING",
    args: [id, now.toISOString()],
  });
  return rowsAffected === 1;
}

export type RunCaller = "cron" | "slack";

/** collect 실행 하나의 결과 요약. 건수·단계 수만 담고 incident 내용은 담지 않는다. */
export type CollectRun = {
  caller: RunCaller;
  startedAt: string;
  finishedAt: string;
  status: "done" | "locked" | "failed";
  stepsOk: number;
  stepsTotal: number;
  heartbeat: "sent" | "skipped" | "failed" | "disabled";
};

export async function recordRun(db: Client, run: CollectRun): Promise<void> {
  await db.execute({
    sql: `INSERT INTO collect_runs (caller, started_at, finished_at, status, steps_ok, steps_total, heartbeat)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [run.caller, run.startedAt, run.finishedAt, run.status, run.stepsOk, run.stepsTotal, run.heartbeat],
  });
}

/** `/ops status`에 쓰는 값. 기록은 최근 7일만 남아 있다. */
export type OpsStatus = {
  lastCron: CollectRun | null;
  lastSlack: CollectRun | null;
  // 자동 수집이 heartbeat를 마지막으로 보낸 실행의 시작 시각
  lastHeartbeatAt: string | null;
  // 잠금이 살아 있으면 다른 실행이 수집 중이다. 해결 버튼이 쥔 잠금은 수집이 아니다.
  collecting: boolean;
  // 해결 버튼이 Sentry를 해결하느라 잠금을 쥐고 있다. 그동안 수집은 건너뛴다.
  resolvingInSentry: boolean;
  // 지금 설정된 사이트의 열린 미전송 incident
  pending: number;
  overdue: boolean;
  analysisCalls: number;
  commandCalls: Record<SlackCommandName, number>;
};

function runFrom(row: Row | undefined): CollectRun | null {
  if (!row) return null;
  return {
    caller: String(row.caller) as RunCaller,
    startedAt: String(row.started_at),
    finishedAt: String(row.finished_at),
    status: String(row.status) as CollectRun["status"],
    stepsOk: Number(row.steps_ok),
    stepsTotal: Number(row.steps_total),
    heartbeat: String(row.heartbeat) as CollectRun["heartbeat"],
  };
}

const LATEST_RUN = `SELECT caller, started_at, finished_at, status, steps_ok, steps_total, heartbeat
                    FROM collect_runs WHERE caller = ? ORDER BY started_at DESC, id DESC LIMIT 1`;

/** 상태를 읽기 한 번(batch)으로 모은다. */
export async function readOpsStatus(
  db: Client,
  { now, lockName, targetIds }: { now: Date; lockName: string; targetIds: readonly string[] },
): Promise<OpsStatus> {
  // 설정된 사이트가 없으면 아무 행도 맞지 않게 한다.
  const scope = targetIds.length > 0 ? `AND target IN (${placeholders(targetIds)})` : "AND 0";
  const day = kstDay(now);
  const [cron, slack, heartbeat, lock, pending, analysis, commands] = await db.batch(
    [
      { sql: LATEST_RUN, args: ["cron"] },
      { sql: LATEST_RUN, args: ["slack"] },
      {
        sql: `SELECT MAX(started_at) AS at FROM collect_runs WHERE caller = 'cron' AND heartbeat = 'sent'`,
        args: [],
      },
      { sql: "SELECT holder FROM locks WHERE name = ? AND expires_at > ?", args: [lockName, now.toISOString()] },
      {
        sql: `SELECT COUNT(*) AS n, COALESCE(SUM(pending_since <= ?), 0) AS overdue FROM incidents
              WHERE status = 'open' AND notified_at IS NULL ${scope}`,
        args: [isoBefore(now, DELIVERY_OVERDUE_MS), ...targetIds],
      },
      { sql: "SELECT calls FROM analysis_usage WHERE day = ?", args: [day] },
      { sql: "SELECT command, calls FROM command_usage WHERE day = ?", args: [day] },
    ],
    "read",
  );
  const commandCalls: Record<SlackCommandName, number> = { eval: 0 };
  for (const row of commands.rows) {
    if (String(row.command) === "eval") commandCalls.eval = Number(row.calls);
  }
  const lastHeartbeat = heartbeat.rows[0]?.at;
  const held = lock.rows[0] ? holderKind(String(lock.rows[0].holder)) : null;
  return {
    lastCron: runFrom(cron.rows[0]),
    lastSlack: runFrom(slack.rows[0]),
    lastHeartbeatAt: lastHeartbeat == null ? null : String(lastHeartbeat),
    collecting: held === "collect",
    resolvingInSentry: held === "button",
    pending: Number(pending.rows[0]?.n ?? 0),
    overdue: Number(pending.rows[0]?.overdue ?? 0) > 0,
    analysisCalls: Number(analysis.rows[0]?.calls ?? 0),
    commandCalls,
  };
}

/** 같은 시각 다른 사이트에도 에러가 있었는지. incident는 합치지 않고 메시지에만 표시한다. */
export async function findCorrelatedTargets(
  db: Client,
  incident: Pick<Incident, "target" | "lastSeen">,
): Promise<string[]> {
  const at = Date.parse(incident.lastSeen);
  const { rows } = await db.execute({
    sql: `SELECT DISTINCT target FROM incidents
          WHERE target != ? AND fingerprint LIKE 'sentry:%' AND last_seen BETWEEN ? AND ?
          ORDER BY target`,
    args: [
      incident.target,
      new Date(at - CORRELATION_WINDOW_MS).toISOString(),
      new Date(at + CORRELATION_WINDOW_MS).toISOString(),
    ],
  });
  return rows.map((row) => String(row.target));
}

/** 배포 id마다 최종 상태를 유지한다. 늦게 도착한 과거 상태는 무시한다. */
export async function recordDeploys(
  db: Client,
  deploys: readonly Deploy[],
  now: Date,
): Promise<void> {
  if (deploys.length === 0) return;
  // 처음 본 배포만 announce = 1이다(D23). 이미 있던 배포는 갱신해도 그대로 둔다.
  await db.batch(
    deploys.map((deploy) => ({
      sql: `INSERT INTO deploys (deployment_id, target, sha, state, created_at, ready_at, title, link, announce, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT (deployment_id) DO UPDATE
            SET state = excluded.state, sha = COALESCE(excluded.sha, deploys.sha),
                ready_at = COALESCE(excluded.ready_at, deploys.ready_at),
                title = COALESCE(excluded.title, deploys.title),
                link = COALESCE(excluded.link, deploys.link),
                updated_at = excluded.updated_at
            WHERE deploys.state NOT IN (${FINAL_DEPLOY_STATES})
               OR excluded.state IN (${FINAL_DEPLOY_STATES})`,
      args: [
        deploy.deploymentId,
        deploy.target,
        deploy.sha,
        deploy.state,
        deploy.createdAt,
        deploy.readyAt,
        deploy.title ?? null,
        deploy.link ?? null,
        now.toISOString(),
      ],
    })),
    "write",
  );
}

/** 배포 성공 알림을 아직 끝내지 않은 배포(D23). 상태가 끝난 것만, 오래된 것부터. */
export type DeployNotice = {
  deploymentId: string;
  sha: string | null;
  state: string;
  createdAt: string;
  readyAt: string | null;
  title: MaskedText | null;
  link: string | null;
};

export async function listDeployNotices(db: Client, target: string, limit: number): Promise<DeployNotice[]> {
  const { rows } = await db.execute({
    sql: `SELECT deployment_id, sha, state, created_at, ready_at, title, link FROM deploys
          WHERE target = ? AND announce = 1 AND announced_at IS NULL AND state IN (${FINAL_DEPLOY_STATES})
          ORDER BY created_at, deployment_id
          LIMIT ?`,
    args: [target, limit],
  });
  return rows.map((row) => ({
    deploymentId: String(row.deployment_id),
    sha: row.sha == null ? null : String(row.sha),
    state: String(row.state),
    createdAt: String(row.created_at),
    readyAt: row.ready_at == null ? null : String(row.ready_at),
    title: row.title == null ? null : maskedFromStore(String(row.title)),
    link: row.link == null ? null : String(row.link),
  }));
}

/** 알렸거나 알리지 않기로 한 배포를 끝낸다. 이미 끝난 배포는 그대로 둔다. */
export async function markDeployAnnounced(db: Client, deploymentId: string, now: Date): Promise<void> {
  await db.execute({
    sql: "UPDATE deploys SET announced_at = ? WHERE deployment_id = ? AND announced_at IS NULL",
    args: [now.toISOString(), deploymentId],
  });
}

/** 아침 정리(D24)에 쓰는 하루치 숫자. 내용(제목·지문)은 담지 않는다. */
export type DigestSite = {
  deploys: { ready: number; error: number; canceled: number };
  // 그날 마지막으로 발생한 incident(등급별). 외부 감시 다운도 포함한다.
  active: Record<Severity, number>;
  resolved: number;
  // 지금 열려 있는 incident(등급별).
  open: Record<Severity, number>;
  // 그날 다운이었던 외부 감시 수.
  uptimeDown: number;
};

export type DigestStats = {
  runs: { total: number; ok: number; heartbeats: number };
  sites: Record<string, DigestSite>;
};

function emptyDigestSite(): DigestSite {
  return {
    deploys: { ready: 0, error: 0, canceled: 0 },
    active: { P1: 0, P2: 0, P3: 0 },
    resolved: 0,
    open: { P1: 0, P2: 0, P3: 0 },
    uptimeDown: 0,
  };
}

function isSeverity(value: unknown): value is Severity {
  return value === "P1" || value === "P2" || value === "P3";
}

/**
 * [from, to) 구간의 숫자를 읽는다. 열린 incident 수만 지금 기준이다.
 * 'incident가 그날 활동했는가'는 마지막 발생 시각으로 본다. 같은 incident가 다음 날에도 발생하면 다음 날로 넘어간다.
 */
export async function readDigestStats(
  db: Client,
  targetIds: readonly string[],
  from: string,
  to: string,
): Promise<DigestStats> {
  const sites: Record<string, DigestSite> = {};
  for (const id of targetIds) sites[id] = emptyDigestSite();
  const site = (id: unknown) => sites[String(id)];
  const count = (value: unknown) => Number(value ?? 0);

  const [runs, deploys, active, resolved, open, uptime] = await db.batch(
    [
      {
        sql: `SELECT COUNT(*) AS total,
                     SUM(CASE WHEN status = 'done' AND steps_ok = steps_total THEN 1 ELSE 0 END) AS ok,
                     SUM(CASE WHEN heartbeat = 'sent' THEN 1 ELSE 0 END) AS heartbeats
              FROM collect_runs WHERE caller = 'cron' AND started_at >= ? AND started_at < ?`,
        args: [from, to],
      },
      {
        sql: `SELECT target, state, COUNT(*) AS n FROM deploys
              WHERE COALESCE(ready_at, created_at) >= ? AND COALESCE(ready_at, created_at) < ?
              GROUP BY target, state`,
        args: [from, to],
      },
      {
        sql: `SELECT target, severity, COUNT(*) AS n FROM incidents
              WHERE last_seen >= ? AND last_seen < ? GROUP BY target, severity`,
        args: [from, to],
      },
      {
        sql: `SELECT target, COUNT(*) AS n FROM incidents
              WHERE resolved_at >= ? AND resolved_at < ? GROUP BY target`,
        args: [from, to],
      },
      { sql: "SELECT target, severity, COUNT(*) AS n FROM incidents WHERE status = 'open' GROUP BY target, severity", args: [] },
      {
        // 그날 다운이었던 감시: 다운이 그날이 끝나기 전에 시작했고 그날이 시작하기 전에 회복되지 않은 것.
        // 외부 감시 incident의 last_seen은 지금 다운이 시작된 시각이다(다운이 이어지는 동안 바뀌지 않음).
        sql: `SELECT target, COUNT(*) AS n FROM incidents
              WHERE fingerprint LIKE 'uptime:%' AND last_seen < ?
                AND (status = 'open' OR resolved_at >= ?)
              GROUP BY target`,
        args: [to, from],
      },
    ],
    "read",
  );

  const totals = runs.rows[0];
  for (const row of deploys.rows) {
    const entry = site(row.target);
    if (!entry) continue;
    if (row.state === "READY") entry.deploys.ready += count(row.n);
    else if (row.state === "ERROR") entry.deploys.error += count(row.n);
    else if (row.state === "CANCELED") entry.deploys.canceled += count(row.n);
  }
  for (const row of active.rows) {
    const entry = site(row.target);
    if (entry && isSeverity(row.severity)) entry.active[row.severity] += count(row.n);
  }
  for (const row of resolved.rows) {
    const entry = site(row.target);
    if (entry) entry.resolved += count(row.n);
  }
  for (const row of open.rows) {
    const entry = site(row.target);
    if (entry && isSeverity(row.severity)) entry.open[row.severity] += count(row.n);
  }
  for (const row of uptime.rows) {
    const entry = site(row.target);
    if (entry) entry.uptimeDown += count(row.n);
  }
  return {
    runs: { total: count(totals?.total), ok: count(totals?.ok), heartbeats: count(totals?.heartbeats) },
    sites,
  };
}

/** 다른 실행이 아침 정리를 보내다 죽었다고 볼 시간. digest route의 maxDuration보다 길다. */
const DIGEST_CLAIM_TTL_MS = 10 * 60_000;

/**
 * 그날(KST `YYYY-MM-DD`) 아침 정리를 보낼 차례를 잡는다. 이미 보냈거나 다른 실행이 보내는 중이면 false.
 * 보내다 죽은 표는 10분이 지나면 다시 잡을 수 있다.
 */
export async function claimDigest(db: Client, day: string, now: Date): Promise<boolean> {
  const { rows } = await db.execute({
    sql: `INSERT INTO digests (day, claimed_at) VALUES (?, ?)
          ON CONFLICT (day) DO UPDATE SET claimed_at = excluded.claimed_at
          WHERE digests.sent_at IS NULL AND digests.claimed_at < ?
          RETURNING day`,
    args: [day, now.toISOString(), isoBefore(now, DIGEST_CLAIM_TTL_MS)],
  });
  return rows.length > 0;
}

export async function markDigestSent(db: Client, day: string, now: Date): Promise<void> {
  await db.execute({ sql: "UPDATE digests SET sent_at = ? WHERE day = ?", args: [now.toISOString(), day] });
}

/** 보내지 못한 표를 풀어 다시 실행하면 바로 보낼 수 있게 한다. */
export async function releaseDigest(db: Client, day: string): Promise<void> {
  await db.execute({ sql: "DELETE FROM digests WHERE day = ? AND sent_at IS NULL", args: [day] });
}

export async function getCursor(
  db: Client,
  targetId: string,
  source: SignalSource,
): Promise<string | null> {
  const { rows } = await db.execute({
    sql: "SELECT cursor FROM cursors WHERE target = ? AND source = ?",
    args: [targetId, source],
  });
  return rows[0] ? String(rows[0].cursor) : null;
}

export async function saveCursor(
  db: Client,
  targetId: string,
  source: SignalSource,
  cursor: string,
  now: Date,
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO cursors (target, source, cursor, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (target, source) DO UPDATE
          SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
    args: [targetId, source, cursor, now.toISOString()],
  });
}

/** 잠금을 잡으면 true. 다른 실행이 잡고 있고 만료 전이면 false. */
export async function acquireLock(
  db: Client,
  name: string,
  holder: string,
  now: Date,
): Promise<boolean> {
  const { rowsAffected } = await db.execute({
    sql: `INSERT INTO locks (name, holder, expires_at) VALUES (?, ?, ?)
          ON CONFLICT (name) DO UPDATE
          SET holder = excluded.holder, expires_at = excluded.expires_at
          WHERE locks.expires_at <= ?`,
    args: [name, holder, new Date(now.getTime() + LOCK_TTL_MS).toISOString(), now.toISOString()],
  });
  return rowsAffected === 1;
}

/** 자기가 잡은 잠금만 푼다. 만료 뒤 다른 실행이 잡은 잠금은 건드리지 않는다. */
export async function releaseLock(db: Client, name: string, holder: string): Promise<void> {
  await db.execute({
    sql: "DELETE FROM locks WHERE name = ? AND holder = ?",
    args: [name, holder],
  });
}

/** 살아 있는 잠금을 누가 쥐고 있는지. 없으면 null. */
export async function lockHolder(db: Client, name: string, now: Date): Promise<LockHolder | null> {
  const { rows } = await db.execute({
    sql: "SELECT holder FROM locks WHERE name = ? AND expires_at > ?",
    args: [name, now.toISOString()],
  });
  return rows[0] ? holderKind(String(rows[0].holder)) : null;
}

/**
 * 보관 기간이 지난 행을 지운다. 열린 incident는 남긴다.
 * 끝난 음소거도 180일 동안 남긴다. '음소거가 끝난 뒤 첫 발생'을 판단하는 근거이기 때문이다.
 */
export async function purgeExpired(db: Client, now: Date): Promise<void> {
  const cutoff = isoBefore(now, RETENTION_MS);
  await db.batch(
    [
      {
        sql: "DELETE FROM incidents WHERE status = 'resolved' AND resolved_at < ?",
        args: [cutoff],
      },
      { sql: "DELETE FROM deploys WHERE created_at < ?", args: [cutoff] },
      { sql: "DELETE FROM mutes WHERE until < ?", args: [cutoff] },
      { sql: "DELETE FROM locks WHERE expires_at < ?", args: [now.toISOString()] },
      { sql: "DELETE FROM analysis_usage WHERE day < ?", args: [cutoff.slice(0, 10)] },
      { sql: "DELETE FROM command_usage WHERE day < ?", args: [cutoff.slice(0, 10)] },
      { sql: "DELETE FROM digests WHERE day < ?", args: [cutoff.slice(0, 10)] },
      { sql: "DELETE FROM collect_runs WHERE started_at < ?", args: [isoBefore(now, RUN_RETENTION_MS)] },
      { sql: "DELETE FROM slack_requests WHERE seen_at < ?", args: [isoBefore(now, SLACK_REQUEST_RETENTION_MS)] },
    ],
    "write",
  );
}
