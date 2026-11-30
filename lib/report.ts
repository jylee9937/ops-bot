import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import {
  ANALYSIS_TIMEOUT_MS,
  type Analysis,
  type AnalysisFailure,
  type AnalysisInput,
  type Analyzer,
} from "./analysis";
import {
  acquireLock,
  claimPending,
  BUTTON_LOCK_PREFIX,
  COLLECT_LOCK_NAME,
  clearResolveNotice,
  clearStaleNotices,
  completeNotification,
  completeNotifications,
  findCorrelatedTargets,
  getClaimedIncident,
  getIncident,
  listClaimed,
  listDeployNotices,
  listResolveNotices,
  markDeployAnnounced,
  markNoticeTried,
  muteIncident,
  releaseClaim,
  releaseLock,
  resolveIncident,
  saveAnalysis,
  type DeployNotice,
  type Incident,
  type ResolveNotice,
  type StoredAnalysis,
} from "./incidents";
import type { MaskedFrame } from "./mask";
import { windowIncrease } from "./rules";
import {
  ephemeral,
  escapeSlack,
  isSlackUserId,
  LINK_ACTION_ID,
  mrkdwn,
  plainText,
  SlackError,
  type ButtonElement,
  type Interaction,
  type SlackBlock,
  type SlackErrorReason,
  type SlackMessage,
  type SlackResponse,
} from "./slack";
import type { ResolveSentry } from "./sources/sentry";
import { SourceError } from "./sources/shared";
import type { Severity, Target } from "./targets";
import { isTimeoutError, withTimeout } from "./timeout";

/** 실행당 사이트마다 상세 메시지로 보내는 수. 나머지는 묶음 한 건으로 보낸다(D12). */
export const DETAIL_LIMIT = 5;
/** 묶음 메시지에 적는 최대 줄 수. 넘는 건 개수만 적는다. */
export const BUNDLE_LINE_LIMIT = 20;
export const MUTE_SHORT_MS = 60 * 60_000;
// 끝없는 음소거는 재발을 영영 숨긴다. 끝난 뒤 새로 발생하면 다시 알린다.
export const MUTE_LONG_MS = 30 * 24 * 60 * 60_000;
/** 같은 채널에 이어 보낼 때 두는 간격. Slack은 채널당 초당 1건 정도를 허용한다. */
export const SEND_INTERVAL_MS = 1_100;
/** Slack이 알려 준 대기 시간이 이보다 길면 기다리지 않고 다음 실행에 맡긴다. */
export const MAX_RETRY_WAIT_MS = 10_000;
/** 실행당 사이트마다 자동 해결로 고치는 메시지 수. 남은 건 다음 실행이 고친다. */
export const NOTICE_LIMIT = 5;
/** 이보다 오래전에 닫힌 incident의 메시지는 고치지 않고 포기한다(Slack이 계속 실패할 때 끝없이 다시 하지 않게). */
export const NOTICE_MAX_AGE_MS = 24 * 60 * 60_000;
/** Claude 호출을 시작하려면 호출 제한 시간에 더해 이만큼 남아 있어야 한다(상세·묶음 전송 몫). */
export const ANALYSIS_SEND_RESERVE_MS = 15_000;
/** 두 사이트가 함께 쓰는 플랫폼의 상태 페이지. 같은 시각 다른 사이트에도 에러가 있으면 붙인다(D22). */
export const STATUS_PAGES = [
  { name: "Vercel 상태", url: "https://www.vercel-status.com" },
  { name: "Supabase 상태", url: "https://status.supabase.com" },
] as const;

const FAILURE_LABEL: Record<AnalysisFailure, string> = {
  run_limit: "실행당 상한",
  daily_limit: "하루 상한",
  no_time: "실행 시간 부족",
  timeout: "응답 시간 초과",
  refusal: "응답 거절",
  invalid_response: "응답 형식 오류",
  auth: "API 키 확인 필요",
  api_error: "API 오류",
};

const SECTION_LIMIT = 3_000;
const MAX_LINK_LENGTH = 1_000;
const KST_OFFSET_MS = 9 * 60 * 60_000;
const SEVERITY_ORDER: Record<Severity, number> = { P1: 0, P2: 1, P3: 2 };

/** 메시지를 보내고 위치를 돌려준다. `channel`(채널 id)이 있어야 나중에 그 메시지를 고친다. */
export type Send = (message: SlackMessage) => Promise<{ ts: string; channel?: string | null }>;
/** 보낸 메시지를 고친다. */
export type Update = (location: { channel: string; ts: string }, message: SlackMessage) => Promise<void>;

/** 원래 메시지에 남기는 상태(버튼을 누른 뒤나 자동으로 닫힌 뒤). 버튼은 없앤다. */
export type IncidentState =
  // sentry: 버튼으로 닫을 때 Sentry issue를 어떻게 했는지. Sentry incident가 아니면 없다.
  | { kind: "resolved"; at: Date; by: string; sentry?: SentryOutcome }
  | { kind: "muted"; until: Date; by: string }
  | { kind: "auto_resolved"; at: Date; notice: ResolveNotice };

/**
 * 버튼으로 닫을 때 Sentry issue에 한 일. resolved 말고는 Sentry issue가 열린 채일 수 있어 직접 확인해야 한다.
 * missing = 404(지워졌거나 org 설정이 다름), denied = 토큰에 `event:write`가 없음, busy = 수집 잠금을 30초 안에 못 잡음(수집 또는 다른 버튼),
 * timeout = 잠금·DB가 늦어 예산을 넘김(Sentry는 부르지 않음),
 * reopened = 잠금을 잡는 사이 수집이 새 회차로 다시 엶, failed = 그 밖의 실패(Sentry에 닿았는지 모름),
 * not_configured = Sentry 설정이 없음.
 */
export type SentryOutcome =
  | "resolved"
  | "missing"
  | "denied"
  | "busy"
  | "timeout"
  | "reopened"
  | "failed"
  | "not_configured";

const SENTRY_OUTCOME_LABEL: Record<SentryOutcome, string> = {
  resolved: "Sentry도 해결",
  missing: "Sentry는 확인 필요(issue를 찾지 못함)",
  denied: "Sentry는 열린 채(토큰 권한 없음)",
  // 잠금은 수집이나 다른 버튼이 쥐고 있을 수 있다. 누가 쥐었는지는 단정하지 않는다(Codex 4차 P3).
  busy: "Sentry는 열린 채(수집 잠금을 기다리다 못 함)",
  timeout: "Sentry는 열린 채(시간 초과)",
  reopened: "Sentry는 그대로(그사이 다시 열림)",
  // 요청이 Sentry에 닿은 뒤 응답만 잃었을 수 있어 열렸다고 단정하지 않는다(Codex 3차 P3).
  failed: "Sentry는 확인 필요(해결 요청 실패)",
  not_configured: "Sentry는 열린 채(설정 없음)",
};

const NOTICE_LABEL: Record<ResolveNotice, string> = {
  recovered: "회복 확인",
  monitor_paused: "감시를 멈춰 닫음",
  monitor_missing: "감시가 없어져 닫음",
  sentry_resolved: "Sentry에서 해결됨",
  sentry_ignored: "Sentry에서 무시됨",
  sentry_missing: "Sentry에서 사라져 닫음",
  deploy_recovered: "다음 배포가 성공해 닫음",
};

/** `MM/DD HH:mm`(KST). */
export function kst(iso: string | Date): string {
  const date = new Date(new Date(iso).getTime() + KST_OFFSET_MS);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

/** 글자(코드 포인트) 단위로 자른다. UTF-16 단위로 자르면 이모지가 반으로 갈린다. */
function clip(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit - 1).join("")}…`;
}

/** https 주소만 쓴다. mrkdwn 링크를 끊는 `|`는 인코딩한다. */
function safeLink(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    const href = url.href.replaceAll("|", "%7C");
    return href.length <= MAX_LINK_LENGTH ? href : null;
  } catch {
    return null;
  }
}

function mention(userId: string | undefined): string {
  return isSlackUserId(userId) ? `<@${userId}> ` : "";
}

/** 제목 줄. 외부에서 온 글자(사이트 이름 제외)는 전부 이스케이프한다. */
function headline(target: Target, incident: Incident): string {
  const increase =
    incident.evidence.source === "sentry" ? windowIncrease(incident.evidence.snapshots) : 0;
  const recent = increase > 0 ? ` ×${increase} (10분)` : "";
  return `[${incident.severity}][${escapeSlack(target.name)}] ${escapeSlack(incident.title)}${recent}`;
}

function reason(incident: Incident): string {
  if (incident.evidence.kind === "deploy.failed") return "배포 실패";
  // 이번 회차에 이미 보낸 적이 있다: 등급이 올랐거나 음소거가 끝난 뒤 새로 발생했다.
  if (incident.slackTs !== null) return "다시 알림";
  if (incident.episode > 1) return `재발 (${incident.episode}회차)`;
  return incident.evidence.kind === "uptime.down" ? "외부 감시 다운" : "새 에러";
}

/** Claude 요약을 붙일 알림인지. 배포 실패와 외부 감시 다운은 요약할 오류 문구가 없다. */
function isSummarizable(incident: Incident): boolean {
  return incident.evidence.kind !== "deploy.failed" && incident.evidence.kind !== "uptime.down";
}

const LINK_LABELS: Record<Incident["evidence"]["source"], string> = {
  sentry: "Sentry에서 보기",
  vercel: "Vercel에서 보기",
  uptimerobot: "UptimeRobot에서 보기",
};

/** 이 회차·등급에서 만든 보조 정보만 쓴다. 그 뒤 등급이 오르거나 다시 열리면 새로 만든다. */
export function analysisKey(incident: Pick<Incident, "episode" | "severity">): string {
  return `${incident.episode}:${incident.severity}`;
}

function currentAnalysis(incident: Incident): StoredAnalysis | null {
  return incident.analysis && incident.analysis.key === analysisKey(incident) ? incident.analysis : null;
}

/** Claude 요약 줄. 모델이 쓴 글자도 외부 글자로 보고 이스케이프한다. */
function analysisLines(analysis: Analysis): string[] {
  const lines = [`>${escapeSlack(analysis.summary)}`, `의심 계층 ${analysis.suspectedLayer} · 신뢰도 ${analysis.confidence}`];
  if (analysis.userImpact) lines.push(`사용자 영향: ${escapeSlack(analysis.userImpact)}`);
  if (analysis.nextChecks.length > 0) {
    lines.push(`먼저 볼 것: ${analysis.nextChecks.map((check, index) => `${index + 1}) ${escapeSlack(check)}`).join(" ")}`);
  }
  return lines;
}

function frameLine(frame: MaskedFrame): string {
  const line = frame.line === null ? "" : `:${frame.line}`;
  const fn = frame.function ? ` (${escapeSlack(frame.function)})` : "";
  return `위치 ${escapeSlack(frame.filename)}${line}${fn}`;
}

function correlatedLine(ids: readonly string[], sites: readonly Target[]): string | null {
  // 설정에서 빠진 사이트는 이름을 모르므로 적지 않는다.
  const names = ids.flatMap((id) => sites.find((site) => site.id === id)?.name ?? []);
  if (names.length === 0) return null;
  const pages = STATUS_PAGES.map(({ name, url }) => `<${url}|${name}>`).join(" · ");
  return `같은 시각 다른 사이트도 에러: ${names.map(escapeSlack).join(", ")} · 플랫폼 문제일 수 있음 (${pages})`;
}

/**
 * 본문 줄. 버튼을 누른 뒤 다시 그릴 때(`withReason: false`)는 알림 이유를 뺀다.
 * 그때는 이미 보낸 incident라 '다시 알림'으로 잘못 바뀌고, 어느 알림의 버튼인지도 알 수 없다.
 */
function details(incident: Incident, withReason: boolean, sites: readonly Target[]): string[] {
  const { evidence } = incident;
  const area = `영역 ${escapeSlack(incident.area)}`;
  const lines = [withReason ? `${reason(incident)} · ${area}` : area];
  if (evidence.source === "sentry") {
    lines.push(`누적 ${evidence.count}회 · 영향 사용자 ${evidence.users}명`);
  }
  // 외부 감시는 이번 다운이 시작된 시각만 의미가 있다. 신호의 lastSeen이 그 시각이다.
  // firstSeen은 다시 열려도 첫 회차 값으로 남으므로 쓰지 않는다.
  lines.push(
    evidence.kind === "uptime.down"
      ? `다운 시작 ${kst(incident.lastSeen)} (KST)`
      : `처음 ${kst(incident.firstSeen)} · 마지막 ${kst(incident.lastSeen)} (KST)`,
  );
  if (evidence.route) lines.push(`경로 ${escapeSlack(evidence.route)}`);
  const extra = currentAnalysis(incident);
  // 호출 지점(가장 안쪽 프레임)만 적는다. 나머지는 Sentry에서 본다.
  if (extra && extra.frames.length > 0) lines.push(frameLine(extra.frames[0]));
  if (evidence.relatedDeploy) {
    const { sha, deploymentId, readyAt, createdAt } = evidence.relatedDeploy;
    const name = sha ? sha.slice(0, 7) : deploymentId;
    lines.push(`배포 직후: ${kst(readyAt ?? createdAt)}에 공개된 배포 ${escapeSlack(name)}`);
  }
  const correlated = extra ? correlatedLine(extra.correlated, sites) : null;
  if (correlated) lines.push(correlated);
  return lines;
}

function buttons(incident: Incident): ButtonElement[] {
  const value = `${incident.id}:${incident.episode}`;
  const link = safeLink(incident.evidence.link);
  const open: ButtonElement[] = link
    ? [
        {
          type: "button",
          action_id: LINK_ACTION_ID,
          text: plainText(LINK_LABELS[incident.evidence.source] ?? LINK_LABELS.sentry),
          url: link,
        },
      ]
    : [];
  return [
    ...open,
    { type: "button", action_id: "resolve", text: plainText("해결됨"), value, style: "primary" },
    { type: "button", action_id: "mute_1h", text: plainText("1시간 음소거"), value },
    { type: "button", action_id: "mute_30d", text: plainText("30일 음소거"), value },
  ];
}

function stateSummary(state: IncidentState): string {
  if (state.kind === "resolved") return `해결 처리 · ${kst(state.at)}`;
  if (state.kind === "muted") return `${kst(state.until)}까지 음소거`;
  return `${NOTICE_LABEL[state.notice]} · ${kst(state.at)}`;
}

function stateLine(state: IncidentState): string {
  if (state.kind === "auto_resolved") return `${stateSummary(state)} · 자동 처리`;
  const by = isSlackUserId(state.by) ? ` · <@${state.by}>` : "";
  const sentry = state.kind === "resolved" && state.sentry ? ` · ${SENTRY_OUTCOME_LABEL[state.sentry]}` : "";
  return `${stateSummary(state)}${by}${sentry}`;
}

export type MessageOptions = {
  ownerUserId?: string;
  state?: IncidentState;
  // 같은 시각 에러가 난 다른 사이트의 이름을 찾는 설정. 없으면 그 줄을 적지 않는다.
  sites?: readonly Target[];
  // Claude 요약을 만들지 못한 이유. 상세 알림을 처음 보낼 때만 적는다.
  analysisFailure?: AnalysisFailure | null;
};

/**
 * incident 하나의 상세 메시지. P1이면 담당자를 멘션한다.
 * 제목 → Claude 요약(있으면) → 규칙이 모은 근거 → 버튼. 등급·알림 여부는 규칙이 정하고 요약은 참고용이다.
 * `state`가 있으면 버튼 대신 처리 결과를 적는다(버튼을 누른 뒤나 자동으로 닫힌 뒤 원래 메시지를 바꿀 때).
 */
export function incidentMessage(
  target: Target,
  incident: Incident,
  { ownerUserId, state, sites = [], analysisFailure = null }: MessageOptions = {},
): SlackMessage {
  const call = !state && incident.severity === "P1" ? mention(ownerUserId) : "";
  const title = headline(target, incident);
  const analysis = currentAnalysis(incident)?.result ?? null;
  const body = [
    `${call}*${title}*`,
    ...(analysis ? analysisLines(analysis) : []),
    ...details(incident, !state, sites),
  ].join("\n");

  const blocks: SlackBlock[] = [{ type: "section", text: mrkdwn(clip(body, SECTION_LIMIT)) }];
  const note = analysis
    ? "요약: Claude · 참고용 (등급·알림은 규칙 기준)"
    : analysisFailure
      ? `요약 없음 · ${FAILURE_LABEL[analysisFailure]}`
      : null;
  if (!state && note) blocks.push({ type: "context", elements: [mrkdwn(note)] });
  blocks.push(
    state
      ? { type: "context", elements: [mrkdwn(stateLine(state))] }
      : { type: "actions", elements: buttons(incident) },
  );
  // 버튼 응답으로 바꾸는 메시지는 parse 옵션을 줄 수 없다. 대체 문구에 외부 글자를 넣지 않는다.
  const text = state
    ? `[${incident.severity}][${escapeSlack(target.name)}] ${stateSummary(state)}`
    : `${call}${title}`;
  return { channel: target.slackChannel, text: clip(text, SECTION_LIMIT), blocks };
}

function linkLine(incident: Incident): string {
  const link = safeLink(incident.evidence.link);
  const open = link ? ` · <${link.replaceAll("&", "&amp;")}|열기>` : "";
  return `• [${incident.severity}] ${escapeSlack(incident.title)}${open}`;
}

/** 상세 메시지 상한을 넘은 incident를 한 건으로 묶는다. 버튼은 없다. */
export function bundleMessage(target: Target, incidents: readonly Incident[]): SlackMessage {
  const shown = incidents.slice(0, BUNDLE_LINE_LIMIT);
  const hidden = incidents.length - shown.length;
  const title = `[${escapeSlack(target.name)}] 상세 알림 ${DETAIL_LIMIT}건 밖의 ${incidents.length}건`;

  const blocks: SlackBlock[] = [
    {
      type: "section",
      text: mrkdwn(
        `*${title}*\n등급 높은 순으로 상세 알림을 보내고 남은 incident입니다. 전달 완료로 처리했고, 등급이 오르면 다시 알립니다.`,
      ),
    },
    ...shown.map(
      (incident): SlackBlock => ({
        type: "section",
        text: mrkdwn(clip(linkLine(incident), SECTION_LIMIT)),
      }),
    ),
  ];
  if (hidden > 0) {
    blocks.push({ type: "context", elements: [mrkdwn(`그 밖에 ${hidden}건은 목록에 넣지 않았습니다.`)] });
  }
  return { channel: target.slackChannel, text: title, blocks };
}

/** 등급 높은 순으로 상세 5건과 묶음으로 나눈다. 같은 등급은 받은 순서를 유지한다. */
export function planReport(pending: readonly Incident[]): {
  detailed: Incident[];
  bundled: Incident[];
} {
  const sorted = [...pending].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return { detailed: sorted.slice(0, DETAIL_LIMIT), bundled: sorted.slice(DETAIL_LIMIT) };
}

export type DeliveryResult = {
  // 보낸 상세 메시지 수
  detailed: number;
  // 이번에 Claude가 새로 요약한 수(저장된 요약을 다시 쓴 건 빼고)
  analyzed: number;
  // 요약을 만들지 못한 이유. 알림은 템플릿으로 나갔다.
  analysisFailures: AnalysisFailure[];
  // 묶음 메시지에 넣어 보낸 incident 수
  bundled: number;
  // 표를 받은 뒤 등급 상승·해결·음소거로 표가 무효가 돼 건너뛴 수
  skipped: number;
  // 전송이나 기록이 실패하면 남은 전송을 멈춘다. 표는 돌려줘 다음 실행이 다시 보낸다.
  error: unknown;
};

export type DeliveryOptions = {
  ownerUserId?: string;
  // 테스트에서 실제로 기다리지 않게 바꾼다.
  sleep?: (ms: number) => Promise<void>;
  // 새 전송·재시도 대기를 시작하기 전에만 확인한다. `afterMs`는 그만큼 기다린 뒤에도 시간이 남는지 묻는다.
  // 보내는 중인 전송은 끊지 않는다(끊으면 Slack은 받았는데 다음 실행이 또 보낸다).
  shouldStop?: (afterMs?: number) => boolean;
  // 상세 알림의 Claude 요약. 없으면 템플릿만 보낸다(webhook).
  analyzer?: Analyzer;
  // Sentry 최신 이벤트의 스택(파일·함수·줄). 실패하면 스택 없이 보낸다.
  frames?: (incident: Incident) => Promise<MaskedFrame[]>;
  // 설정된 모든 사이트. 같은 시각 에러가 난 다른 사이트의 이름을 적는다.
  sites?: readonly Target[];
};

/** Claude에게 넘길 근거. 규칙이 이미 모은 값만 넣는다. */
export function analysisInput(
  target: Target,
  incident: Incident,
  frames: readonly MaskedFrame[],
  otherSites: readonly string[],
): AnalysisInput {
  const { evidence } = incident;
  const deploy = evidence.relatedDeploy;
  return {
    site: target.name,
    severity: incident.severity,
    area: incident.area,
    kind: evidence.kind,
    title: incident.title,
    tag: evidence.tag,
    route: evidence.route,
    count: evidence.count,
    users: evidence.users,
    recentIncrease: evidence.source === "sentry" ? windowIncrease(evidence.snapshots) : 0,
    episode: incident.episode,
    firstSeen: incident.firstSeen,
    lastSeen: incident.lastSeen,
    frames,
    relatedDeploy: deploy
      ? { liveAt: deploy.readyAt ?? deploy.createdAt, sha: deploy.sha ? deploy.sha.slice(0, 7) : null }
      : null,
    otherSitesWithErrors: otherSites,
  };
}

type Prepared = { analyzed: boolean; failure: AnalysisFailure | null };

/**
 * 상세 알림 하나의 보조 정보(스택·같은 시각 다른 사이트·Claude 요약)를 모아 저장한다.
 * 이 회차·등급의 요약이 이미 있으면 Claude를 다시 부르지 않는다(전송 실패 뒤 다시 보낼 때).
 * 배포 실패는 오류 문구가 없어 요약할 거리가 없으므로 부르지 않는다.
 * 스택·Claude 실패는 알림을 막지 않는다. DB 오류만 던진다.
 */
async function prepareDetail(
  db: Client,
  target: Target,
  incident: Incident,
  claim: string,
  now: Date,
  { analyzer, frames: fetchFrames, sites = [], shouldStop }: DeliveryOptions & { shouldStop: (afterMs?: number) => boolean },
): Promise<Prepared> {
  const key = analysisKey(incident);
  const stored = incident.analysis;
  // 같은 알림을 다시 보낼 때만 재사용한다. 그사이 메시지가 나갔으면 새 알림이라 근거(수·동시 장애)를 다시 모은다.
  if (stored?.key === key && stored.previousTs === incident.slackTs && stored.result) {
    return { analyzed: false, failure: null };
  }

  const [correlated, frames] = await Promise.all([
    findCorrelatedTargets(db, incident),
    incident.evidence.source === "sentry" && fetchFrames
      ? fetchFrames(incident).catch((): MaskedFrame[] => [])
      : Promise.resolve<MaskedFrame[]>([]),
  ]);

  let result: Analysis | null = null;
  let model: string | null = null;
  let failure: AnalysisFailure | null = null;
  if (analyzer && isSummarizable(incident)) {
    if (shouldStop(ANALYSIS_TIMEOUT_MS + ANALYSIS_SEND_RESERVE_MS)) {
      failure = "no_time";
    } else {
      const names = correlated.flatMap((id) => sites.find((site) => site.id === id)?.name ?? []);
      const outcome = await analyzer(analysisInput(target, incident, frames, names));
      if (outcome.ok) ({ analysis: result, model } = outcome);
      else failure = outcome.reason;
    }
  }

  await saveAnalysis(db, incident.id, claim, {
    key,
    previousTs: incident.slackTs,
    result,
    model,
    frames,
    correlated,
    at: now.toISOString(),
  });
  return { analyzed: result !== null, failure };
}

/** 전송 자체의 실패(Slack 오류 등). DB 오류와 구분해 전송 실패로만 남기려고 감싼다. */
class SendFailed extends Error {
  constructor(readonly original: unknown) {
    super("Slack 전송 실패");
  }
}

/** 실행 예산이 끝나 남은 전송을 다음 실행에 맡겼다. */
export class DeliveryStopped extends Error {
  override name = "TimeoutError";

  constructor() {
    super("실행 예산이 끝나 남은 전송을 멈췄습니다");
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** rate limit이면 Slack이 알려 준 만큼 기다렸다가 한 번만 다시 보낸다. */
async function sendWithRetry(
  send: Send,
  message: SlackMessage,
  sleep: (ms: number) => Promise<void>,
  shouldStop: (afterMs?: number) => boolean,
): ReturnType<Send> {
  try {
    return await send(message);
  } catch (error) {
    const retryAfter = error instanceof SlackError ? error.retryAfterMs : undefined;
    if (
      error instanceof SlackError &&
      error.reason === "rate_limit" &&
      retryAfter !== undefined &&
      retryAfter <= MAX_RETRY_WAIT_MS &&
      // 기다린 뒤 다시 보낼 시간이 없으면 다음 실행에 맡긴다
      !shouldStop(retryAfter)
    ) {
      await sleep(retryAfter);
      return send(message);
    }
    throw error;
  }
}

/**
 * 한 사이트의 미전송 incident를 보낸다. 상세 5건 + 나머지 묶음 1건.
 * 미전송 전부에 이 실행의 표를 한 번에 붙이고 그 순간의 내용으로 상세·묶음을 나눈다.
 * 보내기 직전에 표가 아직 유효한지 확인한다. 그사이 등급이 오르거나 해결·음소거되면 건너뛰고,
 * 오른 incident는 다음 실행에서 상세로 나간다. 보내지 못한 건은 끝에서 표를 돌려준다.
 */
export async function deliverPending(
  db: Client,
  target: Target,
  now: Date,
  send: Send,
  options: DeliveryOptions = {},
): Promise<DeliveryResult> {
  const { ownerUserId, sleep = wait, shouldStop = () => false, sites = [] } = options;
  const result: DeliveryResult = {
    detailed: 0,
    analyzed: 0,
    analysisFailures: [],
    bundled: 0,
    skipped: 0,
    error: null,
  };
  const { claim, incidents } = await claimPending(db, target.id, now);
  if (incidents.length === 0) return result;

  const { detailed, bundled } = planReport(incidents);
  const failures = new Map<number, AnalysisFailure>();
  let sentBefore = false;
  // 모두 같은 채널로 간다. 이어 보낼 때 간격을 둔다.
  const paced = async (message: SlackMessage) => {
    if (sentBefore) await sleep(SEND_INTERVAL_MS);
    if (shouldStop()) throw new DeliveryStopped();
    sentBefore = true;
    try {
      return await sendWithRetry(send, message, sleep, shouldStop);
    } catch (error) {
      throw new SendFailed(error);
    }
  };

  try {
    // 상세 알림의 요약을 한꺼번에 만든다. Claude 호출을 하나씩 기다리면 첫 알림이 그만큼 늦는다.
    // 하나가 DB 오류로 실패해도 나머지가 끝난 뒤 던진다(표를 돌려준 뒤에 쓰지 않게).
    const prepared = await Promise.allSettled(
      detailed.map((incident) => prepareDetail(db, target, incident, claim, now, { ...options, shouldStop })),
    );
    for (const [index, outcome] of prepared.entries()) {
      if (outcome.status === "rejected") throw outcome.reason;
      if (outcome.value.analyzed) result.analyzed++;
      if (outcome.value.failure) {
        result.analysisFailures.push(outcome.value.failure);
        failures.set(detailed[index].id, outcome.value.failure);
      }
    }

    for (const planned of detailed) {
      const incident = await getClaimedIncident(db, planned.id, claim);
      if (!incident) {
        result.skipped++;
        continue;
      }
      const message = incidentMessage(target, incident, {
        ownerUserId,
        sites,
        analysisFailure: failures.get(incident.id) ?? null,
      });
      const { ts, channel } = await paced(message);
      await completeNotification(db, incident.id, claim, ts, now, channel ?? null);
      result.detailed++;
    }

    if (bundled.length > 0) {
      const ids = new Set(bundled.map(({ id }) => id));
      const still = (await listClaimed(db, claim)).filter(({ id }) => ids.has(id));
      result.skipped += ids.size - still.length;
      if (still.length > 0) {
        const { ts } = await paced(bundleMessage(target, still));
        result.bundled = await completeNotifications(
          db,
          still.map(({ id }) => id),
          claim,
          ts,
          now,
        );
      }
    }
  } catch (error) {
    // 전송 실패·예산 종료만 결과로 남긴다. DB 오류는 던져 호출한 쪽이 실패로 처리하게 한다
    // (webhook은 500을 돌려 Vercel이 다시 보낸다). 어느 쪽이든 표는 아래에서 돌려준다.
    if (error instanceof SendFailed) result.error = error.original;
    else if (error instanceof DeliveryStopped) result.error = error;
    else throw error;
  } finally {
    await releaseClaim(db, claim);
  }
  return result;
}

export type NoticeResult = {
  // 고친 메시지 수
  updated: number;
  // 고치지 않고 포기한 수(메시지·채널이 없어졌거나, 내용이 거절됐거나, 닫힌 지 하루가 지남)
  dropped: number;
  // 이 메시지만 실패해 다음 실행에 다시 고칠 수
  kept: number;
  // 이 메시지만의 문제가 아닌 실패(인증·rate limit·Slack 장애·네트워크)나 예산 종료. 이번 실행의 고치기를 멈췄다.
  error: unknown;
};

// 다시 해도 같은 결과인 실패. 메시지나 채널이 없어졌거나, 우리가 만든 내용이 거절됐다.
const DROP_REASONS = new Set<SlackErrorReason>(["message", "channel"]);
const DROP_CODES = new Set(["invalid_blocks", "invalid_blocks_format", "msg_too_long", "no_text", "invalid_arguments"]);
// 이 메시지만의 문제가 아니다. rate limit은 앱·메서드 단위라 다른 메시지·사이트도 이번 실행에서는 부르지 않는다.
const STOP_REASONS = new Set<SlackErrorReason>(["auth", "rate_limit", "server", "network", "invalid_response"]);

function updateFailure(error: unknown): "drop" | "stop" | "keep" {
  if (!(error instanceof SlackError)) return "stop";
  if (DROP_REASONS.has(error.reason)) return "drop";
  if (error.reason === "bad_request" && error.code && DROP_CODES.has(error.code)) return "drop";
  if (STOP_REASONS.has(error.reason)) return "stop";
  return "keep";
}

/** 목록을 읽은 뒤에도 같은 메시지를 같은 이유로 고칠 차례인지. 그사이 음소거·재개방됐으면 아니다. */
function stillPending(listed: Incident, current: Incident | null): current is Incident {
  return (
    current !== null &&
    current.status === "resolved" &&
    current.resolveNotice !== null &&
    current.resolveNotice === listed.resolveNotice &&
    current.episode === listed.episode &&
    current.slackTs === listed.slackTs &&
    current.slackChannel === listed.slackChannel
  );
}

/**
 * 자동으로 닫힌 incident의 상세 메시지를 고친다. 버튼을 없애고 닫힌 이유·시각을 적는다.
 * 고치거나 포기하면 표시를 지운다. 이 메시지만의 실패면 남겨 두고 다음 것을 고친다.
 * Slack 자체가 막히면(인증·rate limit·장애) 남겨 두고 멈춘다. 다음 실행이 다시 고친다.
 * 닫힌 지 하루가 지난 것은 고치지 않는다. 묶음 메시지는 위치(채널 id)를 남기지 않아 여기 오지 않는다.
 * 남은 한계: 이 요청과 음소거 버튼 응답이 거의 같은 순간(요청 하나가 오가는 사이)에 겹치면 Slack에 나중에 닿은 쪽이
 * 화면에 남는다. 음소거 자체는 DB에 그대로 유효하고, 어느 쪽이 남아도 '닫힘'과 '음소거' 모두 사실이다.
 */
export async function updateResolvedMessages(
  db: Client,
  target: Target,
  now: Date,
  update: Update,
  { sleep = wait, shouldStop = () => false, sites = [] }: Pick<DeliveryOptions, "sleep" | "shouldStop" | "sites"> = {},
): Promise<NoticeResult> {
  const result: NoticeResult = { updated: 0, dropped: 0, kept: 0, error: null };
  result.dropped += await clearStaleNotices(db, target.id, new Date(now.getTime() - NOTICE_MAX_AGE_MS));

  let sentBefore = false;
  for (const listed of await listResolveNotices(db, target.id, NOTICE_LIMIT, now)) {
    if (sentBefore) await sleep(SEND_INTERVAL_MS);
    if (shouldStop()) {
      result.error = new DeliveryStopped();
      break;
    }
    // 목록을 읽은 뒤(앞 메시지를 고치는 사이) 음소거 버튼을 눌렀거나 다시 열렸을 수 있다. 고치기 직전에 다시 읽는다.
    const incident = await getIncident(db, listed.id);
    if (!stillPending(listed, incident)) continue;
    const { slackChannel: channel, slackTs: ts, resolveNotice: notice, resolvedAt } = incident;
    if (!channel || !ts || !notice || !resolvedAt) continue;

    sentBefore = true;
    const message = incidentMessage(target, incident, {
      state: { kind: "auto_resolved", at: new Date(resolvedAt), notice },
      sites,
    });
    try {
      await update({ channel, ts }, message);
    } catch (error) {
      const failure = updateFailure(error);
      if (failure === "stop") {
        result.error = error;
        break;
      }
      if (failure === "keep") {
        await markNoticeTried(db, incident, now);
        result.kept++;
        continue;
      }
      await clearResolveNotice(db, incident);
      result.dropped++;
      continue;
    }
    await clearResolveNotice(db, incident);
    result.updated++;
  }
  return result;
}

function replace(message: SlackMessage): SlackResponse {
  return { replace_original: true, text: message.text, blocks: message.blocks };
}

const SENTRY_PREFIX = "sentry:";
/**
 * 수집이 잠금을 쥐고 있으면 이만큼까지 기다린다. DB 왕복도 포함한 실제 경과 시간으로 잰다.
 * route의 maxDuration(60초) 안에 Sentry(5초)·Slack 결과 전송 몫을 남긴다.
 */
export const SENTRY_LOCK_WAIT_MS = 30_000;
const SENTRY_LOCK_RETRY_MS = 1_000;
// 잠금 해제를 시도하는 횟수와 간격. 끝내 못 풀면 TTL(3분) 뒤 풀리고, 그동안 수집은 건너뛴다.
const RELEASE_ATTEMPTS = 3;
const RELEASE_RETRY_MS = 200;
// 해제 한 번을 기다리는 시간. 다시 읽기 3초 + 대기 30초 + Sentry 5초 + 해제 2초 + Slack 10초가 maxDuration(60초) 안에 든다.
const RELEASE_TIMEOUT_MS = 2_000;
// 닫은 뒤 메시지용으로 다시 읽는 시간. 넘으면 누르기 전 행으로 그린다.
const SHOWN_READ_TIMEOUT_MS = 3_000;

/**
 * ops-bot에서 닫은 Sentry incident의 issue를 Sentry에서도 해결한다. Sentry incident가 아니면 undefined.
 * 수집 잠금을 쥔 채 누른 회차가 아직 닫혀 있는지 다시 보고 부른다. 그 사이 수집이 새 회차로 다시 열었으면
 * Sentry를 건드리지 않는다(새 회차까지 Sentry에서 닫히지 않게 — Codex 리뷰 P1). 잠금을 쥔 동안 수집은 건너뛴다.
 * 실패해도 ops-bot 상태는 그대로 닫혀 있다. 잠금·DB 오류도 여기서 받아 메시지에 적는다. 이미 닫혀 있어
 * 버튼을 다시 눌러도 Sentry를 부를 수 없기 때문이다(Codex 2차 P2). 이유만 남긴다(토큰·응답 본문 없음).
 */
async function resolveInSentry(
  db: Client,
  target: Target,
  incident: Incident,
  episode: number,
  now: Date,
  { resolveSentry, sleep = wait, clock = Date.now, releaseTimeoutMs = RELEASE_TIMEOUT_MS }: ActionOptions,
): Promise<SentryOutcome | undefined> {
  if (!incident.fingerprint.startsWith(SENTRY_PREFIX)) return undefined;
  if (!target.sentry || !resolveSentry) return "not_configured";

  const holder = `${BUTTON_LOCK_PREFIX}${incident.id}:${randomUUID()}`;
  const started = clock();
  const deadline = started + SENTRY_LOCK_WAIT_MS;
  // 잠금 만료 비교는 지금 시각으로 한다. 기다린 시간만큼 뒤처지면 이미 풀린 잠금을 쥔 것으로 본다.
  const current = () => new Date(now.getTime() + (clock() - started));
  // DB 호출 하나가 멈춰도 남은 예산까지만 기다린다(Codex 3차 P2). 작업은 취소되지 않는다.
  const inBudget = <T>(work: Promise<T>) => withTimeout(work, Math.max(0, deadline - clock()));
  let acquired = false;
  try {
    for (;;) {
      const attempt = acquireLock(db, COLLECT_LOCK_NAME, holder, current());
      try {
        acquired = await inBudget(attempt);
      } catch (error) {
        // 늦게라도 잡히면 바로 푼다. 그 전에 함수가 끝나면 TTL(3분) 뒤 풀린다.
        void attempt.then((late) => (late ? releaseLock(db, COLLECT_LOCK_NAME, holder) : undefined)).catch(() => undefined);
        throw error;
      }
      if (acquired) break;
      // 다음 시도에도 남은 예산이 있게 한다.
      if (clock() + SENTRY_LOCK_RETRY_MS >= deadline) return "busy";
      await sleep(SENTRY_LOCK_RETRY_MS);
    }
    // 잠금 쿼리가 늦게 돌아왔으면 Sentry를 부르지 않는다. Slack 결과 전송 몫을 남긴다.
    if (clock() >= deadline) return "timeout";
    const latest = await inBudget(getIncident(db, incident.id));
    if (clock() >= deadline) return "timeout";
    if (!latest || latest.status !== "resolved" || latest.episode !== episode) return "reopened";
    return await resolveSentry(incident.fingerprint.slice(SENTRY_PREFIX.length));
  } catch (error) {
    const reason = error instanceof SourceError ? error.reason : isTimeoutError(error) ? "timeout" : "unknown";
    console.error(`[slack/actions] Sentry 해결 못 함: ${reason}`);
    if (reason === "timeout") return "timeout";
    return reason === "auth" ? "denied" : "failed";
  } finally {
    if (acquired) await releaseButtonLock(db, holder, sleep, releaseTimeoutMs);
  }
}

/**
 * 버튼이 잡은 수집 잠금을 푼다. 자기 잠금만 지운다. 오류면 다시 시도하고, 시간이 넘으면 더 기다리지 않는다
 * (DELETE는 늦게라도 끝날 수 있다. Slack 결과 전송 몫을 지킨다). 끝내 못 풀면 고정된 문구만 남긴다.
 */
async function releaseButtonLock(
  db: Client,
  holder: string,
  sleep: (ms: number) => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  for (let attempt = 1; attempt <= RELEASE_ATTEMPTS; attempt++) {
    try {
      await withTimeout(releaseLock(db, COLLECT_LOCK_NAME, holder), timeoutMs);
      return;
    } catch (error) {
      if (isTimeoutError(error)) break;
      if (attempt < RELEASE_ATTEMPTS) await sleep(RELEASE_RETRY_MS);
    }
  }
  console.error("[slack/actions] 수집 잠금을 풀지 못함: 3분 뒤 저절로 풀리고 그동안 수집은 건너뜀");
}

export type ActionOptions = {
  // 해결 버튼으로 닫은 Sentry incident의 issue를 Sentry에서도 해결한다. 없으면 ops-bot 안에서만 닫는다.
  resolveSentry?: ResolveSentry;
  // 수집 잠금을 기다리는 대기와 경과 시간을 재는 시계(ms). 테스트가 바꾼다. sleep을 바꾸면 clock도 함께 민다.
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  // 잠금 해제 한 번을 기다리는 시간. 테스트가 줄인다.
  releaseTimeoutMs?: number;
};

/**
 * 버튼 동작을 반영한다. 해결은 ops-bot에서 먼저 닫고, Sentry incident면 Sentry issue도 해결한다
 * (D20 개정 2026-11-28: 버튼이 ops-bot만 닫아 Sentry에 열린 issue가 남았다). 음소거는 ops-bot 안에서만 한다.
 * 해결은 그 회차 메시지에서만 받는다. 다시 열린 뒤 옛 메시지로 새 회차를 닫지 않게 한다.
 */
export async function handleAction(
  db: Client,
  targets: readonly Target[],
  interaction: Extract<Interaction, { kind: "action" }>,
  now: Date,
  options: ActionOptions = {},
): Promise<SlackResponse> {
  const incident = await getIncident(db, interaction.incidentId);
  if (!incident) return ephemeral("이 incident를 찾을 수 없습니다. 보관 기간이 지나 지워졌을 수 있습니다.");
  const target = targets.find(({ id }) => id === incident.target);
  if (!target) return ephemeral("설정에 없는 사이트의 incident입니다.");

  const by = interaction.userId;
  if (interaction.action === "resolve") {
    // 회차 확인은 해결 UPDATE의 조건으로 한다. 따로 확인하면 그 사이에 다시 열릴 수 있다.
    if (!(await resolveIncident(db, target.id, incident.fingerprint, now, interaction.episode))) {
      const latest = await getIncident(db, incident.id);
      if (latest && latest.episode !== interaction.episode) {
        return ephemeral(
          `이 메시지는 ${interaction.episode}회차 알림입니다. 지금은 ${latest.episode}회차이니 새 알림의 버튼을 눌러 주세요.`,
        );
      }
      return ephemeral("이미 해결된 incident입니다.");
    }
    // 메시지는 누른 회차로 그린다. 닫은 뒤 바로 읽은 행이 다른 회차면(그사이 다시 열림) 누르기 전 행을 쓴다.
    // 표시용이라 늦거나 실패하면 누르기 전 행으로 그린다. Sentry 해결과 결과 안내를 막지 않는다(Codex 4차 P2).
    const closed = await withTimeout(getIncident(db, incident.id), SHOWN_READ_TIMEOUT_MS).catch(() => null);
    const shown = closed && closed.episode === interaction.episode ? closed : incident;
    // ops-bot에서 닫힌 뒤에만 부른다. 이미 닫혔거나 옛 회차면 위에서 끝나 Sentry를 건드리지 않는다.
    const sentry = await resolveInSentry(db, target, incident, interaction.episode, now, options);
    return replace(
      incidentMessage(target, shown, { state: { kind: "resolved", at: now, by, sentry }, sites: targets }),
    );
  }

  const until = new Date(
    now.getTime() + (interaction.action === "mute_1h" ? MUTE_SHORT_MS : MUTE_LONG_MS),
  );
  await muteIncident(db, target.id, incident.fingerprint, until, now);
  const updated = (await getIncident(db, incident.id)) ?? incident;
  return replace(incidentMessage(target, updated, { state: { kind: "muted", until, by }, sites: targets }));
}

/** 배포 성공 알림을 보낼 수 있는 시간(D23). 늦게 읽은 배포는 알리지 않고 넘긴다(아침 정리에는 남는다). */
export const DEPLOY_NOTICE_MAX_AGE_MS = 2 * 60 * 60_000;
/** 실행마다 사이트당 끝낼 배포 수. 넘는 몫은 다음 실행이 한다. */
export const DEPLOY_NOTICE_LIMIT = 5;
const DEPLOY_TITLE_LIMIT = 100;
const SHORT_SHA = 7;

/** `15초`, `2분 5초`. 만든 뒤 READY까지 걸린 시간(대기 포함)이다. */
function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds}초`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}분` : `${minutes}분 ${rest}초`;
}

/**
 * 배포 성공 한 줄(D23). 버튼 없이 시각·짧은 해시·걸린 시간과 커밋 제목, 배포 링크만 싣는다.
 * 커밋 제목은 입구에서 가렸지만 사람이 쓴 글이라 이스케이프한다.
 */
export function deployNoticeMessage(target: Target, deploy: DeployNotice): SlackMessage {
  const readyAt = deploy.readyAt ?? deploy.createdAt;
  const facts = [`완료 · ${kst(readyAt)}`];
  if (deploy.sha) facts.push(`\`${deploy.sha.slice(0, SHORT_SHA)}\``);
  if (deploy.readyAt) {
    const took = new Date(deploy.readyAt).getTime() - new Date(deploy.createdAt).getTime();
    if (Number.isFinite(took) && took >= 0) facts.push(`빌드 ${durationText(took)}`);
  }
  const label = `[배포][${target.name}]`;
  const lines = [`*${escapeSlack(label)}* ${facts.join(" · ")}`];
  if (deploy.title) lines.push(escapeSlack(clip(deploy.title, DEPLOY_TITLE_LIMIT)));
  const link = deploy.link ? safeLink(deploy.link) : null;
  if (link) lines.push(`<${link}|배포 보기>`);
  return {
    channel: target.slackChannel,
    text: escapeSlack(`${label} 완료 · ${kst(readyAt)}`),
    blocks: [{ type: "section", text: mrkdwn(lines.join("\n")) }],
  };
}

export type DeployNoticeResult = { sent: number; skipped: number; error: unknown };

/**
 * 처음 본 production 배포가 READY가 됐으면 사이트 채널에 한 줄 알린다(D23).
 * READY가 아닌 끝 상태(실패는 incident 알림이 따로 간다)와 2시간 넘게 늦게 읽은 배포는 보내지 않고 끝낸다.
 * 보내다 실패하면 남겨 두고 멈춘다. 다음 실행이 다시 보내고, 2시간이 지나면 넘긴다.
 */
export async function deliverDeployNotices(
  db: Client,
  target: Target,
  now: Date,
  post: (message: SlackMessage) => Promise<unknown>,
  { sleep = wait, shouldStop = () => false }: Pick<DeliveryOptions, "sleep" | "shouldStop"> = {},
): Promise<DeployNoticeResult> {
  const result: DeployNoticeResult = { sent: 0, skipped: 0, error: null };
  let sentBefore = false;
  for (const deploy of await listDeployNotices(db, target.id, DEPLOY_NOTICE_LIMIT)) {
    const readyAt = new Date(deploy.readyAt ?? deploy.createdAt).getTime();
    if (deploy.state !== "READY" || !(now.getTime() - readyAt <= DEPLOY_NOTICE_MAX_AGE_MS)) {
      await markDeployAnnounced(db, deploy.deploymentId, now);
      result.skipped++;
      continue;
    }
    if (sentBefore) await sleep(SEND_INTERVAL_MS);
    if (shouldStop()) {
      result.error = new DeliveryStopped();
      break;
    }
    sentBefore = true;
    try {
      await post(deployNoticeMessage(target, deploy));
    } catch (error) {
      result.error = error;
      break;
    }
    await markDeployAnnounced(db, deploy.deploymentId, now);
    result.sent++;
  }
  return result;
}
