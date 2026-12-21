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
import { SourceError, type RequestOptions } from "./sources/shared";
import { fetchSignupCounts, SIGNUP_WINDOW_DAYS, type SignupCounts } from "./sources/signups";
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

/** 사이트별 가입 숫자. null은 읽지 못함(비밀 없음·요청 실패·형식 오류). 가입 숫자를 설정하지 않은 사이트는 칸이 없다. */
export type DigestSignups = Readonly<Record<string, SignupCounts | null>>;

/** 0명이어도 줄을 남긴다. 줄이 없으면 조회가 꺼진 것과 0명을 구별할 수 없다. */
function signupLine(counts: SignupCounts | null | undefined): string {
  if (!counts) return "• 이메일 인증: 숫자를 읽지 못함 — 확인 필요";
  const unconfirmed = counts.unconfirmedOver24h > 0 ? `${counts.unconfirmedOver24h}명 — 확인 필요` : "없음";
  return `• 이메일 인증: 최근 ${SIGNUP_WINDOW_DAYS}일 가입 ${counts.emailSignups}명 · 24시간 넘게 미인증 ${unconfirmed}`;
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

/**
 * 문제가 없던 날인가: 수집이 모두 성공했고, 배포 실패·발생한 알림·감시 다운이 없다.
 * 가입 숫자를 설정한 사이트는 숫자를 읽었고 24시간 넘게 미인증인 사람이 없어야 한다.
 */
function quiet(stats: DigestStats, targets: readonly Target[], signups: DigestSignups): boolean {
  if (stats.runs.ok < EXPECTED_DAILY_RUNS) return false;
  return targets.every((target) => {
    const site = stats.sites[target.id];
    const siteQuiet = !site || (site.deploys.error === 0 && total(site.active) === 0 && site.uptimeDown === 0);
    return siteQuiet && (!target.signups || signups[target.id]?.unconfirmedOver24h === 0);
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
  signups: DigestSignups = {},
): SlackMessage {
  const title = `ops-bot 아침 정리 · ${dayLabel(day)}`;
  const sections = [
    [`*${title}*`, runsLine(stats.runs)].join("\n"),
    ...targets.map((target) => {
      const site = stats.sites[target.id];
      const lines = site ? siteLines(target, site) : [`*${escapeSlack(target.name)}*`, "• 숫자를 읽지 못함"];
      if (target.signups) lines.push(signupLine(signups[target.id]));
      return lines.join("\n");
    }),
  ];
  if (quiet(stats, targets, signups)) sections.push("조용한 하루였습니다.");
  return {
    channel,
    text: title,
    blocks: sections.map((text) => ({ type: "section" as const, text: mrkdwn(text) })),
  };
}

/**
 * 가입 숫자를 설정한 사이트마다 집계 주소를 함께 읽는다. 던지지 않는다: 실패한 사이트는 null이 되고 정리는 그대로 나간다.
 * 로그에는 사이트 id와 실패 이유만 남긴다(주소·비밀·응답 본문은 남기지 않는다).
 */
export async function readSignups(
  targets: readonly Target[],
  token: string | null,
  request: RequestOptions = {},
): Promise<Record<string, SignupCounts | null>> {
  const read = async (target: Target, url: string): Promise<[string, SignupCounts | null]> => {
    if (!token) {
      console.error(`[digest] ${target.id} 가입 숫자: SIGNUP_STATS_TOKEN을 확인하세요`);
      return [target.id, null];
    }
    try {
      return [target.id, await fetchSignupCounts(url, token, request)];
    } catch (error) {
      const reason =
        error instanceof SourceError ? `${error.reason}${error.status ? ` (${error.status})` : ""}` : "internal";
      console.error(`[digest] ${target.id} 가입 숫자 실패: ${reason}`);
      return [target.id, null];
    }
  };
  const entries = await Promise.all(
    targets.flatMap((target) => (target.signups ? [read(target, target.signups.url)] : [])),
  );
  return Object.fromEntries(entries);
}

export type DigestDeps = {
  db: Client;
  targets: readonly Target[];
  slack: { token: string };
  channel: string;
  // 가입 숫자 집계 주소의 비밀. 없으면 가입 숫자를 설정한 사이트의 줄이 '숫자를 읽지 못함'이 된다.
  signupStatsToken?: string | null;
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
    const [stats, signups] = await Promise.all([
      readDigestStats(
        db,
        targets.map(({ id }) => id),
        from,
        to,
      ),
      readSignups(targets, deps.signupStatsToken ?? null, { fetchImpl: deps.fetchImpl }),
    ]);
    await postMessage(digestMessage(channel, day, targets, stats, signups), slack.token, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    await releaseDigest(db, day).catch(() => undefined);
    throw error;
  }
  await markDigestSent(db, day, clock());
  return { status: "sent", day };
}
