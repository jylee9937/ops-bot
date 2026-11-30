import type { Client } from "@libsql/client";
import {
  claimDigest,
  markDigestSent,
  prepareDb,
  readDigestStats,
  releaseDigest,
  type DigestSite,
  type DigestStats,
} from "./incidents";
import { escapeSlack, mrkdwn, postMessage, type SlackMessage } from "./slack";
import type { Severity, Target } from "./targets";

const KST_OFFSET_MS = 9 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** 5분마다 도는 자동 수집의 하루 횟수. */
export const EXPECTED_DAILY_RUNS = DAY_MS / (5 * 60_000);
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const SEVERITIES: readonly Severity[] = ["P1", "P2", "P3"];

/** 아침 정리가 다루는 하루: `now`(KST)의 전날 0시~24시. day는 KST 날짜(`YYYY-MM-DD`)다. */
export function digestWindow(now: Date): { day: string; from: string; to: string } {
  const kstNow = now.getTime() + KST_OFFSET_MS;
  const to = Math.floor(kstNow / DAY_MS) * DAY_MS - KST_OFFSET_MS;
  const from = to - DAY_MS;
  return {
    day: new Date(from + KST_OFFSET_MS).toISOString().slice(0, 10),
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  };
}

/** `11/29(일)` */
function dayLabel(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  return `${day.slice(5, 7)}/${day.slice(8, 10)}(${WEEKDAYS[date.getUTCDay()]})`;
}

function total(bySeverity: Record<Severity, number>): number {
  return SEVERITIES.reduce((sum, severity) => sum + bySeverity[severity], 0);
}

/** `3건(P1 1 · P2 2)`, 없으면 `없음`. */
function severityText(bySeverity: Record<Severity, number>): string {
  const count = total(bySeverity);
  if (count === 0) return "없음";
  const parts = SEVERITIES.filter((severity) => bySeverity[severity] > 0).map(
    (severity) => `${severity} ${bySeverity[severity]}`,
  );
  return `${count}건(${parts.join(" · ")})`;
}

function runsLine(runs: DigestStats["runs"]): string {
  if (runs.ok >= EXPECTED_DAILY_RUNS) {
    return `• ops-bot 자동 수집: ${EXPECTED_DAILY_RUNS}회 모두 성공 · heartbeat ${runs.heartbeats}회`;
  }
  return `• ops-bot 자동 수집: ${EXPECTED_DAILY_RUNS}회 중 ${runs.ok}회 성공 — 확인 필요(실행 기록 ${runs.total}회 · heartbeat ${runs.heartbeats}회)`;
}

function deployText({ ready, error, canceled }: DigestSite["deploys"]): string {
  if (ready + error + canceled === 0) return "없음";
  const parts = [`성공 ${ready}`, `실패 ${error}`];
  if (canceled > 0) parts.push(`취소 ${canceled}`);
  return parts.join(" · ");
}

function siteLines(target: Target, site: DigestSite): string[] {
  const lines = [
    `*${escapeSlack(target.name)}*`,
    `• 배포: ${deployText(site.deploys)}`,
    `• 그날 발생한 알림: ${severityText(site.active)} · 해결 ${site.resolved}건`,
    `• 지금 열린 알림: ${severityText(site.open)}`,
  ];
  if (target.uptime) lines.push(`• 외부 감시: ${site.uptimeDown > 0 ? `다운 ${site.uptimeDown}건` : "다운 없음"}`);
  return lines;
}

/** 문제가 없던 날인가: 수집이 모두 성공했고, 배포 실패·발생한 알림·감시 다운이 없다. */
function quiet(stats: DigestStats, targets: readonly Target[]): boolean {
  if (stats.runs.ok < EXPECTED_DAILY_RUNS) return false;
  return targets.every((target) => {
    const site = stats.sites[target.id];
    return !site || (site.deploys.error === 0 && total(site.active) === 0 && site.uptimeDown === 0);
  });
}

/**
 * 아침 정리 메시지(D24). 숫자만 싣고 incident 제목·지문은 싣지 않는다(내용은 채널 알림에 있다).
 * 문제가 없던 날도 보내서 ops-bot이 돌고 있다는 것을 매일 보여 준다.
 */
export function digestMessage(
  channel: string,
  day: string,
  targets: readonly Target[],
  stats: DigestStats,
): SlackMessage {
  const title = `ops-bot 아침 정리 · ${dayLabel(day)}`;
  const sections = [
    [`*${title}*`, runsLine(stats.runs)].join("\n"),
    ...targets.map((target) => {
      const site = stats.sites[target.id];
      return site ? siteLines(target, site).join("\n") : `*${escapeSlack(target.name)}*\n• 숫자를 읽지 못함`;
    }),
  ];
  if (quiet(stats, targets)) sections.push("조용한 하루였습니다.");
  return {
    channel,
    text: title,
    blocks: sections.map((text) => ({ type: "section" as const, text: mrkdwn(text) })),
  };
}

export type DigestDeps = {
  db: Client;
  targets: readonly Target[];
  slack: { token: string };
  channel: string;
  now?: () => Date;
  fetchImpl?: typeof fetch;
};

export type DigestResult = { status: "sent" | "skipped"; day: string };

/**
 * 전날 정리를 한 번 보낸다. 이미 보냈거나 다른 실행이 보내는 중이면 건너뛴다.
 * 보내지 못하면 표를 풀고 던진다(다시 실행하면 바로 보낸다).
 */
export async function runDigest(deps: DigestDeps): Promise<DigestResult> {
  const { db, targets, slack, channel } = deps;
  const clock = deps.now ?? (() => new Date());
  await prepareDb(db);
  const now = clock();
  const { day, from, to } = digestWindow(now);
  if (!(await claimDigest(db, day, now))) return { status: "skipped", day };

  try {
    const stats = await readDigestStats(
      db,
      targets.map(({ id }) => id),
      from,
      to,
    );
    await postMessage(digestMessage(channel, day, targets, stats), slack.token, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    await releaseDigest(db, day).catch(() => undefined);
    throw error;
  }
  await markDigestSent(db, day, clock());
  return { status: "sent", day };
}
