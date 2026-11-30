import type { Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./__fixtures__/test-db";
import {
  acquireLock,
  releaseLock,
  claimNotification,
  lockHolder,
  getIncident,
  ingest,
  listPending,
  muteIncident,
  recordDeploys,
  resolveIncident,
  type Incident,
  type ResolveNotice,
} from "./incidents";
import type { Analysis, AnalysisInput, AnalysisOutcome, Analyzer } from "./analysis";
import { maskFrame, maskLogMessage, tagOf, type MaskedFrame } from "./mask";
import {
  ANALYSIS_SEND_RESERVE_MS,
  bundleMessage,
  deliverPending,
  DeliveryStopped,
  DETAIL_LIMIT,
  handleAction,
  incidentMessage,
  MUTE_LONG_MS,
  NOTICE_LIMIT,
  NOTICE_MAX_AGE_MS,
  planReport,
  SEND_INTERVAL_MS,
  updateResolvedMessages,
  type Send,
  type Update,
  SENTRY_LOCK_WAIT_MS,
} from "./report";
import type { Signal } from "./signal";
import type { SentryResolveResult } from "./sources/sentry";
import { SourceError } from "./sources/shared";
import {
  ephemeral,
  SlackError,
  type Interaction,
  type SlackBlock,
  type SlackMessage,
  type SlackResponse,
} from "./slack";
import type { Target } from "./targets";

const at = (time: string) => new Date(`2026-11-07T${time}:00.000Z`);
const iso = (time: string) => at(time).toISOString();
const OWNER = "U0OWNER1";
const NO_WAIT = { sleep: async () => {} };
const OTHER: Target = {
  id: "site-b",
  name: "사이트 B",
  vercel: { projectId: "prj_b", productionBranch: "main" },
  slackChannel: "#ops-b",
  areas: [],
};
const SUMMARY: Analysis = {
  summary: "공개 목록 조회가 DB 시간 초과로 실패합니다.",
  suspectedLayer: "DB",
  deployRelated: false,
  crossSite: false,
  userImpact: "목록이 비어 보입니다.",
  nextChecks: ["쿼리 지연 확인", "연결 수 확인"],
  confidence: "중간",
};

/** 받은 근거를 기록하고 정해진 결과를 돌려주는 가짜 분석기. */
function analyzerOf(result: AnalysisOutcome | ((input: AnalysisInput) => Promise<AnalysisOutcome>)) {
  const inputs: AnalysisInput[] = [];
  const analyzer: Analyzer = async (input) => {
    inputs.push(input);
    return typeof result === "function" ? result(input) : result;
  };
  return { analyzer, inputs };
}
const OK: AnalysisOutcome = { ok: true, analysis: SUMMARY, model: "claude-opus-5-5" };

const TARGET: Target = {
  id: "site-a",
  name: "사이트 A",
  vercel: { projectId: "prj_a", productionBranch: "main" },
  slackChannel: "#ops-a",
  areas: [
    { name: "인증", severity: "P1", match: ["auth"] },
    { name: "공개 조회", severity: "P2", match: ["articles"] },
    { name: "어드민", severity: "P3", match: ["admin"] },
  ],
};

function issue(n: number, tag = "articles", overrides: Partial<Signal> = {}): Signal {
  const title = maskLogMessage(`[${tag}] 조회 실패 ${n}`);
  return {
    target: "site-a",
    source: "sentry",
    kind: "issue.new",
    fingerprint: `sentry:${n}`,
    sourceId: String(n),
    title,
    tag: tagOf(title),
    route: null,
    count: 1,
    users: 0,
    firstSeen: iso("00:59"),
    lastSeen: iso("00:59"),
    link: `https://sentry.io/issues/${n}/`,
    ...overrides,
  };
}

/** 메시지 안의 모든 글자. 이스케이프 검사를 블록 종류와 상관없이 한다. */
function allText(message: { text: string; blocks: SlackBlock[] }): string {
  return JSON.stringify(message);
}

function actionsOf(message: SlackMessage) {
  const block = message.blocks.find((b) => b.type === "actions");
  return block?.type === "actions" ? block.elements : [];
}

function interaction(
  incident: Pick<Incident, "id" | "episode">,
  action: "resolve" | "mute_1h" | "mute_30d" = "resolve",
): Extract<Interaction, { kind: "action" }> {
  return {
    kind: "action",
    userId: OWNER,
    responseUrl: "https://hooks.slack.com/actions/T1/1/abc",
    action,
    incidentId: incident.id,
    episode: incident.episode,
  };
}

describe("report", () => {
  let db: Client;
  let cleanup: () => void;

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterEach(() => cleanup());

  const byFingerprint = async (fingerprint: string): Promise<Incident> => {
    const pending = await listPending(db, TARGET.id, at("02:00"));
    const found = pending.find((incident) => incident.fingerprint === fingerprint);
    if (found) return found;
    const { rows } = await db.execute({
      sql: "SELECT id FROM incidents WHERE fingerprint = ?",
      args: [fingerprint],
    });
    const incident = await getIncident(db, Number(rows[0].id));
    if (!incident) throw new Error("incident가 없습니다");
    return incident;
  };

  /** 보낸 메시지를 기록하는 가짜 Slack. */
  function recorder(fail: (index: number) => boolean = () => false) {
    const sent: SlackMessage[] = [];
    const send: Send = async (message) => {
      const index = sent.length;
      sent.push(message);
      if (fail(index)) throw new Error("Slack 장애");
      return { ts: `1700000000.${String(index).padStart(6, "0")}` };
    };
    return { sent, send };
  }

  describe("incidentMessage", () => {
    it("Sentry에서 온 멘션·링크 문법을 글자로 바꾼다", async () => {
      const title = maskLogMessage("[articles] <!channel> 목록 & 조회 실패");
      await ingest(db, TARGET, [issue(1, "articles", { title, tag: tagOf(title) })], at("01:00"));
      const message = incidentMessage(TARGET, await byFingerprint("sentry:1"));

      expect(allText(message)).not.toContain("<!channel>");
      expect(message.text).toContain("&lt;!channel&gt; 목록 &amp; 조회 실패");
      expect(message.blocks[0]).toMatchObject({ type: "section", text: { verbatim: true } });
    });

    it("설정의 사이트 이름·영역도 이스케이프한다", async () => {
      const target = {
        ...TARGET,
        name: "<!here> 사이트",
        areas: [{ name: "<b>공개</b>", severity: "P2" as const, match: ["articles"] }],
      };
      await ingest(db, target, [issue(1)], at("01:00"));
      const text = allText(incidentMessage(target, await byFingerprint("sentry:1")));

      expect(text).not.toContain("<!here>");
      expect(text).toContain("&lt;!here&gt; 사이트");
      expect(text).toContain("영역 &lt;b&gt;공개&lt;/b&gt;");
    });

    it("제목에 등급·사이트·최근 10분 횟수를 적는다", async () => {
      await ingest(db, TARGET, [issue(1, "articles", { count: 2 })], at("01:00"));
      const message = incidentMessage(TARGET, await byFingerprint("sentry:1"));

      expect(message.text).toBe("[P2][사이트 A] [articles] 조회 실패 1 ×2 (10분)");
      expect(message.channel).toBe("#ops-a");
      const body = message.blocks[0].type === "section" ? message.blocks[0].text.text : "";
      expect(body).toContain("새 에러 · 영역 공개 조회");
      expect(body).toContain("누적 2회 · 영향 사용자 0명");
      // UTC 00:59 = KST 09:59
      expect(body).toContain("처음 11/07 09:59 · 마지막 11/07 09:59 (KST)");
    });

    it("P1만 담당자를 멘션한다", async () => {
      await ingest(db, TARGET, [issue(1, "auth"), issue(2, "articles")], at("01:00"));
      const p1 = incidentMessage(TARGET, await byFingerprint("sentry:1"), { ownerUserId: OWNER });
      const p2 = incidentMessage(TARGET, await byFingerprint("sentry:2"), { ownerUserId: OWNER });

      expect(p1.text.startsWith(`<@${OWNER}> [P1]`)).toBe(true);
      expect(allText(p2)).not.toContain(`<@${OWNER}>`);
      // user ID 형식이 아니면 멘션하지 않는다
      const invalid = incidentMessage(TARGET, await byFingerprint("sentry:1"), {
        ownerUserId: "<!channel>",
      });
      expect(allText(invalid)).not.toContain("<!channel>");
      expect(invalid.text.startsWith("[P1]")).toBe(true);
    });

    it("버튼 값은 incident id와 회차다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");
      const buttons = actionsOf(incidentMessage(TARGET, incident));

      expect(buttons.map((b) => b.action_id)).toEqual(["open_link", "resolve", "mute_1h", "mute_30d"]);
      expect(buttons[0]).toMatchObject({ url: "https://sentry.io/issues/1/", text: { text: "Sentry에서 보기" } });
      for (const button of buttons.slice(1)) {
        expect(button.value).toBe(`${incident.id}:1`);
      }
      // 다시 열린 회차는 그 회차 번호를 싣는다
      const reopened = actionsOf(incidentMessage(TARGET, { ...incident, episode: 2 }));
      expect(reopened.find((b) => b.action_id === "resolve")?.value).toBe(`${incident.id}:2`);
    });

    it("https가 아닌 링크는 버튼을 만들지 않는다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");
      for (const link of ["javascript:alert(1)", "http://sentry.io/issues/1/", "not a url"]) {
        const message = incidentMessage(TARGET, { ...incident, evidence: { ...incident.evidence, link } });
        expect(actionsOf(message).map((b) => b.action_id)).not.toContain("open_link");
      }
    });

    it("배포 실패는 Vercel 링크와 배포 실패 표시를 쓴다", async () => {
      await ingest(
        db,
        TARGET,
        [
          issue(1, "articles", {
            source: "vercel",
            kind: "deploy.failed",
            fingerprint: "vercel:dpl_1:ERROR",
            sourceId: "dpl_1",
            title: maskLogMessage("배포 실패 (BUILD_FAILED)"),
            tag: null,
            link: "https://vercel.com/team/project/1",
          }),
        ],
        at("01:00"),
      );
      const message = incidentMessage(TARGET, await byFingerprint("vercel:dpl_1:ERROR"));

      expect(message.text).toBe("[P1][사이트 A] 배포 실패 (BUILD_FAILED)");
      expect(allText(message)).toContain("배포 실패 · 영역");
      expect(allText(message)).not.toContain("누적");
      expect(actionsOf(message)[0]).toMatchObject({ text: { text: "Vercel에서 보기" } });
    });

    it("배포 직후 incident는 공개된 배포를 적는다", async () => {
      await recordDeploys(
        db,
        [
          {
            target: "site-a",
            deploymentId: "dpl_9",
            sha: "abcdef0123456",
            state: "READY",
            createdAt: iso("00:10"),
            readyAt: iso("00:50"),
          },
        ],
        at("01:00"),
      );
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const text = allText(incidentMessage(TARGET, await byFingerprint("sentry:1")));
      expect(text).toContain("배포 직후: 11/07 09:50에 공개된 배포 abcdef0");
    });

    it("재발과 다시 알림을 구분한다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");

      expect(allText(incidentMessage(TARGET, { ...incident, episode: 2 }))).toContain("재발 (2회차)");
      expect(allText(incidentMessage(TARGET, { ...incident, slackTs: "1.2" }))).toContain("다시 알림");
    });

    it("처리 결과를 적을 때는 버튼과 멘션을 뺀다", async () => {
      await ingest(db, TARGET, [issue(1, "auth")], at("01:00"));
      const incident = await byFingerprint("sentry:1");
      const resolved = incidentMessage(TARGET, incident, {
        ownerUserId: OWNER,
        state: { kind: "resolved", at: at("02:00"), by: OWNER },
      });
      const muted = incidentMessage(TARGET, incident, {
        state: { kind: "muted", until: at("03:00"), by: OWNER },
      });

      expect(actionsOf(resolved)).toEqual([]);
      expect(resolved.text.startsWith("[P1]")).toBe(true);

      // 이미 보낸 incident여도 '다시 알림'으로 바뀌지 않는다(E2E에서 발견). 알림 이유는 뺀다.
      const sent = { ...incident, slackTs: "1700000000.000001" };
      const redrawn = allText(
        incidentMessage(TARGET, sent, { state: { kind: "resolved", at: at("02:00"), by: OWNER } }),
      );
      expect(redrawn).not.toContain("다시 알림");
      expect(redrawn).not.toContain("새 에러");
      expect(redrawn).toContain("영역 인증");
      expect(allText(resolved)).toContain(`해결 처리 · 11/07 11:00 · <@${OWNER}>`);
      expect(allText(muted)).toContain("11/07 12:00까지 음소거");
    });
  });

  describe("planReport", () => {
    it("6건이면 등급 높은 순 5건과 묶음 1건으로 나눈다", async () => {
      await ingest(
        db,
        TARGET,
        [issue(1, "admin"), issue(2, "articles"), issue(3, "admin"), issue(4, "auth"), issue(5, "articles"), issue(6, "admin")],
        at("01:00"),
      );
      const { detailed, bundled } = planReport(await listPending(db, TARGET.id, at("01:00")));

      expect(detailed).toHaveLength(DETAIL_LIMIT);
      expect(detailed.map((i) => i.severity)).toEqual(["P1", "P2", "P2", "P3", "P3"]);
      expect(bundled.map((i) => i.severity)).toEqual(["P3"]);
    });

    it("같은 등급은 받은 순서를 유지한다", () => {
      const make = (id: number, severity: "P1" | "P2") => ({ id, severity }) as Incident;
      const { detailed } = planReport([make(1, "P2"), make(2, "P1"), make(3, "P2"), make(4, "P1")]);
      expect(detailed.map((i) => i.id)).toEqual([2, 4, 1, 3]);
    });
  });

  describe("bundleMessage", () => {
    it("20줄까지 적고 나머지는 개수만 적는다", async () => {
      await ingest(db, TARGET, Array.from({ length: 25 }, (_, i) => issue(i + 1)), at("01:00"));
      const incidents = await listPending(db, TARGET.id, at("01:00"));
      const message = bundleMessage(TARGET, incidents);

      const lines = message.blocks.filter((b) => b.type === "section").slice(1);
      expect(lines).toHaveLength(20);
      expect(allText(message)).toContain("그 밖에 5건은 목록에 넣지 않았습니다.");
      expect(message.text).toBe("[사이트 A] 상세 알림 5건 밖의 25건");
      expect(actionsOf(message)).toEqual([]);
    });

    it("제목은 이스케이프하고 링크를 끊는 글자는 인코딩한다", async () => {
      const title = maskLogMessage("[articles] <!channel> 실패");
      await ingest(
        db,
        TARGET,
        [issue(1, "articles", { title, tag: tagOf(title), link: "https://sentry.io/issues/1/?a=1&b=x|y" })],
        at("01:00"),
      );
      const text = allText(bundleMessage(TARGET, await listPending(db, TARGET.id, at("01:00"))));

      expect(text).not.toContain("<!channel>");
      expect(text).toContain("&lt;!channel&gt;");
      expect(text).toContain("<https://sentry.io/issues/1/?a=1&amp;b=x%7Cy|열기>");
    });
  });

  describe("deliverPending", () => {
    it("6건이면 상세 5건과 묶음 1건을 보내고 모두 전달 완료로 둔다", async () => {
      await ingest(db, TARGET, Array.from({ length: 6 }, (_, i) => issue(i + 1, i === 5 ? "auth" : "articles")), at("01:00"));
      const { sent, send } = recorder();

      const result = await deliverPending(db, TARGET, at("01:01"), send, { ownerUserId: OWNER, ...NO_WAIT });

      expect(result).toEqual({ detailed: 5, analyzed: 0, analysisFailures: [], bundled: 1, skipped: 0, error: null });
      expect(sent).toHaveLength(6);
      // P1이 먼저 나가고 담당자를 멘션한다
      expect(sent[0].text).toBe(`<@${OWNER}> [P1][사이트 A] [auth] 조회 실패 6 ×1 (10분)`);
      expect(sent[5].text).toBe("[사이트 A] 상세 알림 5건 밖의 1건");
      expect(await listPending(db, TARGET.id, at("01:01"))).toEqual([]);
      // 묶음으로 보낸 incident는 묶음 메시지 ts를 남긴다
      expect((await byFingerprint("sentry:5")).slackTs).toBe("1700000000.000005");
    });

    it("5건 이하면 묶음 없이 보낸다", async () => {
      await ingest(db, TARGET, [issue(1), issue(2), issue(3)], at("01:00"));
      const { sent, send } = recorder();
      expect(await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT)).toMatchObject({ detailed: 3, bundled: 0 });
      expect(sent).toHaveLength(3);
    });

    it("같은 실행을 두 번 해도 한 번만 보낸다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { sent, send } = recorder();
      await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT);
      await deliverPending(db, TARGET, at("01:02"), send, NO_WAIT);
      expect(sent).toHaveLength(1);
    });

    it("Slack이 실패하면 멈추고 남은 incident는 다음 실행이 보낸다", async () => {
      await ingest(db, TARGET, Array.from({ length: 7 }, (_, i) => issue(i + 1)), at("01:00"));
      const down = recorder((index) => index === 1);

      const first = await deliverPending(db, TARGET, at("01:01"), down.send, NO_WAIT);
      expect(first).toMatchObject({ detailed: 1, bundled: 0 });
      expect(first.error).toBeInstanceOf(Error);
      // 실패한 건부터 바로 다시 보낼 수 있다(표를 돌려줌)
      expect((await listPending(db, TARGET.id, at("01:01"))).length).toBe(6);

      const up = recorder();
      expect(await deliverPending(db, TARGET, at("01:02"), up.send, NO_WAIT)).toMatchObject({
        detailed: 5,
        bundled: 1,
        error: null,
      });
      expect(up.sent[0].text).toContain("조회 실패 2");
    });

    it("묶음 전송이 실패하면 묶음 incident를 돌려준다", async () => {
      await ingest(db, TARGET, Array.from({ length: 6 }, (_, i) => issue(i + 1)), at("01:00"));
      const { send } = recorder((index) => index === 5);

      const result = await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT);
      expect(result).toMatchObject({ detailed: 5, bundled: 0 });
      expect((await listPending(db, TARGET.id, at("01:01"))).map((i) => i.fingerprint)).toEqual(["sentry:6"]);
    });

    it("다른 실행이 보내는 중인 incident는 건드리지 않는다", async () => {
      await ingest(db, TARGET, [issue(1), issue(2)], at("01:00"));
      await claimNotification(db, (await byFingerprint("sentry:1")).id, at("01:01"));

      const { sent, send } = recorder();
      expect(await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT)).toMatchObject({ detailed: 1 });
      expect(sent.map((m) => m.text)).toEqual(["[P2][사이트 A] [articles] 조회 실패 2 ×1 (10분)"]);
    });

    it("목록을 읽은 뒤 등급이 오르면 오른 등급으로 보낸다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      let escalated = false;
      const raced = new Proxy(db, {
        get(target, property) {
          if (property === "execute") {
            return async (...args: Parameters<Client["execute"]>) => {
              const [statement] = args as unknown as [string | { sql: string }];
              const sql = typeof statement === "string" ? statement : statement.sql;
              if (!escalated && sql.includes("SET notify_claimed_at = ?, notify_claim = ?")) {
                escalated = true;
                await ingest(target, TARGET, [issue(1, "articles", { count: 5, lastSeen: iso("01:01") })], at("01:01"));
              }
              return target.execute(...args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      const { sent, send } = recorder();
      await deliverPending(raced, TARGET, at("01:01"), send, NO_WAIT);
      expect(escalated).toBe(true);
      expect(sent.map((m) => m.text)).toEqual(["[P1][사이트 A] [articles] 조회 실패 1 ×5 (10분)"]);
    });

    it("보내는 동안 등급이 오르면 완료 기록이 거부되고 다음 실행에서 다시 보낸다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const sent: string[] = [];
      const send: Send = async (message) => {
        sent.push(message.text);
        if (sent.length === 1) {
          await ingest(db, TARGET, [issue(1, "articles", { count: 5, lastSeen: iso("01:01") })], at("01:01"));
        }
        return { ts: `1.${sent.length}` };
      };

      await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT);
      expect((await listPending(db, TARGET.id, at("01:01"))).map((i) => i.severity)).toEqual(["P1"]);
      await deliverPending(db, TARGET, at("01:02"), send, NO_WAIT);
      expect(sent).toEqual([
        "[P2][사이트 A] [articles] 조회 실패 1 ×1 (10분)",
        "[P1][사이트 A] [articles] 조회 실패 1 ×5 (10분)",
      ]);
    });

    it("[리뷰 2] 표를 받은 뒤 다른 실행이 오른 등급을 이미 보냈으면 다시 보내지 않는다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const other = recorder();
      let raced = false;
      const runA = new Proxy(db, {
        get(target, property) {
          if (property === "execute") {
            return async (...args: Parameters<Client["execute"]>) => {
              const [statement] = args as unknown as [string | { sql: string }];
              const sql = typeof statement === "string" ? statement : statement.sql;
              const result = await target.execute(...args);
              if (!raced && sql.includes("SET notify_claimed_at = ?, notify_claim = ?")) {
                raced = true;
                // A가 표를 받은 직후: 등급이 올라 표가 무효가 되고, B가 P1을 보낸다
                await ingest(target, TARGET, [issue(1, "articles", { count: 5, lastSeen: iso("01:01") })], at("01:01"));
                await deliverPending(target, TARGET, at("01:01"), other.send, { ownerUserId: OWNER, ...NO_WAIT });
              }
              return result;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      const mine = recorder();
      await deliverPending(runA, TARGET, at("01:01"), mine.send, { ownerUserId: OWNER, ...NO_WAIT });
      expect(raced).toBe(true);
      expect(other.sent.map((m) => m.text)).toEqual([`<@${OWNER}> [P1][사이트 A] [articles] 조회 실패 1 ×5 (10분)`]);
      expect(mine.sent).toEqual([]);
    });

    it("[리뷰 3] 계획 뒤 P1로 오른 incident는 묶음에 넣지 않고 다음 실행에 상세로 보낸다", async () => {
      await ingest(db, TARGET, Array.from({ length: 6 }, (_, i) => issue(i + 1)), at("01:00"));
      const sent: SlackMessage[] = [];
      const send: Send = async (message) => {
        sent.push(message);
        if (sent.length === 5) {
          await ingest(db, TARGET, [issue(6, "articles", { count: 5, lastSeen: iso("01:01") })], at("01:01"));
        }
        return { ts: `1.${sent.length}` };
      };

      const first = await deliverPending(db, TARGET, at("01:01"), send, { ownerUserId: OWNER, ...NO_WAIT });
      expect(first).toMatchObject({ detailed: 5, bundled: 0 });
      expect(sent).toHaveLength(5);
      expect((await listPending(db, TARGET.id, at("01:01"))).map((i) => i.severity)).toEqual(["P1"]);

      await deliverPending(db, TARGET, at("01:02"), send, { ownerUserId: OWNER, ...NO_WAIT });
      expect(sent[5].text).toBe(`<@${OWNER}> [P1][사이트 A] [articles] 조회 실패 6 ×5 (10분)`);
      expect(sent[5].blocks.some((b) => b.type === "actions")).toBe(true);
    });

    it("[리뷰 5] Slack이 Retry-After를 주면 기다렸다가 한 번 다시 보낸다", async () => {
      await ingest(db, TARGET, Array.from({ length: 6 }, (_, i) => issue(i + 1)), at("01:00"));
      const waits: number[] = [];
      const sent: string[] = [];
      let limited = false;
      const send: Send = async (message) => {
        if (sent.length === 1 && !limited) {
          limited = true;
          throw new SlackError("rate_limit", "ratelimited", 1_000);
        }
        sent.push(message.text);
        return { ts: `1.${sent.length}` };
      };

      const result = await deliverPending(db, TARGET, at("01:01"), send, {
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(result).toMatchObject({ detailed: 5, bundled: 1, error: null });
      expect(sent).toHaveLength(6);
      expect(waits).toContain(1_000);
      // 같은 채널에는 1초가 넘는 간격을 두고 보낸다
      expect(waits.filter((ms) => ms >= 1_000 && ms !== 1_000)).toHaveLength(5);
    });

    it("[PR4 리뷰 2] 다시 보낼 대기 시간이 남은 예산을 넘으면 기다리지 않고 멈춘다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      let calls = 0;
      const waits: number[] = [];
      const send: Send = async () => {
        calls++;
        throw new SlackError("rate_limit", "ratelimited", 5_000);
      };
      const deadline = Date.now() + 2_000;
      const result = await deliverPending(db, TARGET, at("01:01"), send, {
        sleep: async (ms) => {
          waits.push(ms);
        },
        shouldStop: (afterMs = 0) => Date.now() + afterMs >= deadline,
      });

      expect(calls).toBe(1);
      expect(waits).toEqual([]);
      expect(result.error).toBeInstanceOf(SlackError);
      expect(await listPending(db, TARGET.id, at("01:01"))).toHaveLength(1);
    });

    it("[리뷰 5] 기다릴 시간이 너무 길면 멈추고 다음 실행에 맡긴다", async () => {
      await ingest(db, TARGET, [issue(1), issue(2)], at("01:00"));
      let calls = 0;
      const send: Send = async () => {
        calls++;
        throw new SlackError("rate_limit", "ratelimited", 60_000);
      };
      const result = await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT);
      expect(result.error).toBeInstanceOf(SlackError);
      expect(calls).toBe(1);
      expect(await listPending(db, TARGET.id, at("01:01"))).toHaveLength(2);
    });
  });

  describe("handleAction", () => {
    const replaced = (response: SlackResponse) => {
      if (!response.replace_original) throw new Error(`원래 메시지를 바꾸지 않았습니다: ${response.text}`);
      return response;
    };

    it("[리뷰 1] 확인한 뒤 다른 실행이 다시 열었으면 새 회차를 닫지 않는다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");
      let raced = false;
      const racedDb = new Proxy(db, {
        get(target, property) {
          if (property === "execute") {
            return async (...args: Parameters<Client["execute"]>) => {
              const [statement] = args as unknown as [string | { sql: string }];
              const sql = typeof statement === "string" ? statement : statement.sql;
              if (!raced && sql.includes("SET status = 'resolved'")) {
                raced = true;
                // 버튼 요청이 회차를 확인한 뒤: Sentry 해결 → 재발로 2회차가 열린다
                await resolveIncident(target, TARGET.id, "sentry:1", at("01:05"));
                await ingest(target, TARGET, [issue(1, "articles", { kind: "issue.regressed", count: 2, lastSeen: iso("01:06") })], at("01:06"));
              }
              return target.execute(...args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      const response = await handleAction(racedDb, [TARGET], interaction(incident), at("01:07"));
      expect(raced).toBe(true);
      expect(response).toMatchObject({ response_type: "ephemeral" });
      expect(response.text).toContain("지금은 2회차");
      const latest = await byFingerprint("sentry:1");
      expect(latest).toMatchObject({ episode: 2, status: "open" });
      expect(latest.pendingSince).not.toBeNull();
    });

    it("[리뷰 4] 메시지를 바꿀 때 대체 문구에는 외부 글자를 넣지 않는다", async () => {
      const title = maskLogMessage("[articles] evil.example 로그인 확인");
      await ingest(db, TARGET, [issue(1, "articles", { title, tag: tagOf(title) })], at("01:00"));
      const incident = await byFingerprint("sentry:1");

      const response = replaced(await handleAction(db, [TARGET], interaction(incident), at("02:00")));
      expect(response.text).not.toContain("evil.example");
      expect(response.text).toBe("[P2][사이트 A] 해결 처리 · 11/07 11:00");
    });

    it("해결하면 상태를 바꾸고 버튼 없는 메시지로 바꾼다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");

      const response = replaced(await handleAction(db, [TARGET], interaction(incident), at("02:00")));
      expect(response.replace_original).toBe(true);
      expect(response.blocks.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(response)).toContain("해결 처리 · 11/07 11:00");
      expect((await byFingerprint("sentry:1")).status).toBe("resolved");
    });

    it("이미 해결됐으면 누른 사람에게만 알린다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");
      await handleAction(db, [TARGET], interaction(incident), at("02:00"));

      expect(await handleAction(db, [TARGET], interaction(incident), at("02:01"))).toEqual(
        ephemeral("이미 해결된 incident입니다."),
      );
    });

    it("다시 열린 뒤 옛 회차 메시지로는 해결하지 않는다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const old = await byFingerprint("sentry:1");
      await handleAction(db, [TARGET], interaction(old), at("01:10"));
      await ingest(db, TARGET, [issue(1, "articles", { kind: "issue.regressed", count: 2, lastSeen: iso("01:20") })], at("01:20"));
      expect((await byFingerprint("sentry:1")).episode).toBe(2);

      const response = await handleAction(db, [TARGET], interaction(old), at("01:21"));
      expect(response).toMatchObject({ response_type: "ephemeral" });
      expect(response.text).toContain("1회차 알림");
      expect((await byFingerprint("sentry:1")).status).toBe("open");
    });

    it.each([
      ["mute_1h", "11/07 11:00까지 음소거", 60 * 60_000],
      ["mute_30d", "12/07 10:00까지 음소거", MUTE_LONG_MS],
    ] as const)("%s는 음소거하고 미전송 알림을 멈춘다", async (action, line, duration) => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");

      const response = replaced(await handleAction(db, [TARGET], interaction(incident, action), at("01:00")));
      expect(JSON.stringify(response)).toContain(line);
      const { rows } = await db.execute("SELECT until FROM mutes");
      expect(rows[0].until).toBe(new Date(at("01:00").getTime() + duration).toISOString());
      expect(await listPending(db, TARGET.id, at("01:01"))).toEqual([]);
    });

    it("없는 incident와 설정에 없는 사이트는 누른 사람에게만 알린다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const incident = await byFingerprint("sentry:1");

      expect(await handleAction(db, [TARGET], interaction({ id: 999, episode: 1 }), at("02:00"))).toMatchObject({
        response_type: "ephemeral",
      });
      expect(await handleAction(db, [], interaction(incident), at("02:00"))).toMatchObject({
        response_type: "ephemeral",
        text: "설정에 없는 사이트의 incident입니다.",
      });
      expect((await byFingerprint("sentry:1")).status).toBe("open");
    });

    describe("Sentry issue 해결(D20 개정)", () => {
      const WITH_SENTRY: Target = { ...TARGET, sentry: { project: "example-prod", environment: "production" } };
      const stateLine = (response: SlackResponse) => JSON.stringify(replaced(response).blocks.at(-1));

      function recorder(result: () => Promise<SentryResolveResult>) {
        const calls: string[] = [];
        const resolveSentry = async (issueId: string) => {
          calls.push(issueId);
          return result();
        };
        return { calls, resolveSentry };
      }

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it("ops-bot에서 닫은 뒤 Sentry issue도 해결하고 메시지에 적는다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const incident = await byFingerprint("sentry:1");
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(db, [WITH_SENTRY], interaction(incident), at("02:00"), { resolveSentry });
        expect(calls).toEqual(["1"]);
        expect(stateLine(response)).toContain(`해결 처리 · 11/07 11:00 · <@${OWNER}> · Sentry도 해결`);
        expect((await byFingerprint("sentry:1")).status).toBe("resolved");
      });

      it("Sentry가 issue를 찾지 못하면(404) 확인이 필요하다고 적는다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const { resolveSentry } = recorder(async () => "missing");

        const response = await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
        });
        expect(stateLine(response)).toContain("Sentry는 확인 필요(issue를 찾지 못함)");
      });

      it("[Codex P1] 닫은 뒤 수집이 새 회차로 다시 열면 Sentry를 부르지 않고, 메시지는 누른 회차로 그린다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const incident = await byFingerprint("sentry:1");
        let raced = false;
        const racedDb = new Proxy(db, {
          get(target, property) {
            if (property === "execute") {
              return async (...args: Parameters<Client["execute"]>) => {
                const result = await target.execute(...args);
                const [statement] = args as unknown as [string | { sql: string }];
                const sql = typeof statement === "string" ? statement : statement.sql;
                if (!raced && sql.includes("SET status = 'resolved'")) {
                  raced = true;
                  // ops-bot에서 닫은 직후, Sentry를 부르기 전: 수집이 재발을 읽어 2회차를 연다
                  await ingest(target, WITH_SENTRY, [issue(1, "articles", { kind: "issue.regressed", count: 5, lastSeen: iso("02:01") })], at("02:01"));
                }
                return result;
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(racedDb, [WITH_SENTRY], interaction(incident), at("02:00"), { resolveSentry });
        expect(raced).toBe(true);
        expect(calls).toEqual([]);
        expect(stateLine(response)).toContain("Sentry는 그대로(그사이 다시 열림)");
        // 누른 1회차의 누적(1회)으로 그린다. 2회차(5회)가 옛 메시지에 섞이지 않는다.
        expect(JSON.stringify(replaced(response).blocks[0])).toContain("누적 1회");
        expect(await byFingerprint("sentry:1")).toMatchObject({ episode: 2, status: "open" });
      });

      /** 가짜 시계. sleep과 느린 DB 왕복이 시계를 민다. */
      function fakeTime() {
        let now = 0;
        const sleeps: number[] = [];
        return {
          sleeps,
          clock: () => now,
          advance: (ms: number) => {
            now += ms;
          },
          sleep: async (ms: number) => {
            sleeps.push(ms);
            now += ms;
          },
        };
      }

      /** db.execute를 감싼다. before가 던지면 그 쿼리는 실패한다. */
      function hooked(before: (sql: string) => void): Client {
        return new Proxy(db, {
          get(target, property) {
            if (property === "execute") {
              return async (...args: Parameters<Client["execute"]>) => {
                const [statement] = args as unknown as [string | { sql: string }];
                before(typeof statement === "string" ? statement : statement.sql);
                return target.execute(...args);
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      const LOCK_TTL_MS = 3 * 60_000;

      it("수집이 잠금을 쥐고 있으면 풀릴 때까지 기다렸다가 해결하고 잠금을 푼다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        await acquireLock(db, "collect", "cron-run", at("02:00"));
        const time = fakeTime();
        const sleep = async (ms: number) => {
          await time.sleep(ms);
          if (time.sleeps.length === 3) await releaseLock(db, "collect", "cron-run");
        };
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep,
          clock: time.clock,
        });
        expect(time.sleeps).toEqual([1_000, 1_000, 1_000]);
        expect(calls).toEqual(["1"]);
        expect(stateLine(response)).toContain("Sentry도 해결");
        // 버튼 처리가 잡은 잠금을 풀어 다음 수집이 돈다
        expect(await acquireLock(db, "collect", "next-cron", at("02:01"))).toBe(true);
      });

      it("수집이 잠금을 오래 쥐고 있으면 Sentry는 두고 ops-bot에서만 닫는다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        await acquireLock(db, "collect", "cron-run", at("02:00"));
        const time = fakeTime();
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: time.sleep,
          clock: time.clock,
        });
        // 다음 시도에도 예산이 남도록 30초 안에서 그만둔다
        expect(time.clock()).toBeLessThanOrEqual(SENTRY_LOCK_WAIT_MS);
        expect(time.clock()).toBeGreaterThanOrEqual(SENTRY_LOCK_WAIT_MS - 1_000);
        expect(calls).toEqual([]);
        expect(stateLine(response)).toContain("Sentry는 열린 채(수집 잠금을 기다리다 못 함)");
        expect((await byFingerprint("sentry:1")).status).toBe("resolved");
        // 남의 잠금은 풀지 않는다
        expect(await acquireLock(db, "collect", "other", at("02:01"))).toBe(false);
      });

      it("[Codex 2차 P2] DB 왕복도 기다린 시간에 세어 30초 근처에서 그만 기다린다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        await acquireLock(db, "collect", "cron-run", at("02:00"));
        const time = fakeTime();
        // 잠금 쿼리마다 1초 걸린다. 예전 계산은 sleep만 세어 61초 뒤에야 그만뒀다.
        const slow = hooked((sql) => {
          if (sql.includes("INSERT INTO locks")) time.advance(1_000);
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(slow, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: time.sleep,
          clock: time.clock,
        });
        expect(stateLine(response)).toContain("Sentry는 열린 채(수집 잠금을 기다리다 못 함)");
        expect(calls).toEqual([]);
        expect(time.clock()).toBeLessThanOrEqual(SENTRY_LOCK_WAIT_MS);
      });

      it("[Codex 2차 P2] 잠금 만료는 기다린 뒤의 지금 시각으로 판단한다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        // 02:00:20에 만료되는 잠금
        await acquireLock(db, "collect", "cron-run", new Date(at("02:00").getTime() - LOCK_TTL_MS + 20_000));
        const time = fakeTime();
        const slow = hooked((sql) => {
          if (sql.includes("INSERT INTO locks")) time.advance(1_000);
        });
        let calledAt = -1;
        const { calls, resolveSentry } = recorder(async () => {
          calledAt = time.clock();
          return "resolved";
        });

        const response = await handleAction(slow, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: time.sleep,
          clock: time.clock,
        });
        expect(calls).toEqual(["1"]);
        expect(stateLine(response)).toContain("Sentry도 해결");
        // 예전에는 sleep 합계만 더해 실제 41초쯤에야 잡았다
        expect(calledAt).toBeGreaterThanOrEqual(20_000);
        expect(calledAt).toBeLessThanOrEqual(22_000);
      });

      it("[Codex 2차 P2] 잠금을 잡다 DB 오류가 나도 ops-bot에서는 닫고 Sentry는 확인이 필요하다고 적는다", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const deletes: string[] = [];
        const broken = hooked((sql) => {
          if (sql.includes("INSERT INTO locks")) throw new Error("libsql://secret-host 연결 끊김");
          if (sql.includes("DELETE FROM locks")) deletes.push(sql);
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(broken, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
        });
        expect(response.replace_original).toBe(true);
        expect(stateLine(response)).toContain("Sentry는 확인 필요(해결 요청 실패)");
        expect(calls).toEqual([]);
        expect((await byFingerprint("sentry:1")).status).toBe("resolved");
        // 잡지 못한 잠금은 풀지 않는다
        expect(deletes).toEqual([]);
        expect(log).toHaveBeenCalledWith("[slack/actions] Sentry 해결 못 함: unknown");
        expect(JSON.stringify(log.mock.calls)).not.toContain("secret-host");
      });

      it("[Codex 3차 P2] 잠금 쿼리가 늦게 성공해 예산을 넘겼으면 Sentry를 부르지 않고 잠금을 푼다", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const time = fakeTime();
        // 잠금 쿼리 한 번이 65초 걸려 돌아온다
        const slow = hooked((sql) => {
          if (sql.includes("INSERT INTO locks")) time.advance(65_000);
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(slow, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: time.sleep,
          clock: time.clock,
        });
        expect(calls).toEqual([]);
        expect(stateLine(response)).toContain("Sentry는 열린 채(시간 초과)");
        expect((await byFingerprint("sentry:1")).status).toBe("resolved");
        expect(await lockHolder(db, "collect", at("02:01"))).toBeNull();
      });

      it("[Codex 3차 P2] 잠금 쿼리가 멈추면 남은 예산까지만 기다리고, 늦게 잡힌 잠금은 푼다", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        await acquireLock(db, "collect", "cron-run", at("02:00"));
        const time = fakeTime();
        let inserts = 0;
        let unblock: () => void = () => undefined;
        let late: Promise<unknown> = Promise.resolve();
        // 두 번째 잠금 쿼리는 unblock 전까지 돌아오지 않는다
        const stalled = new Proxy(db, {
          get(target, property) {
            if (property === "execute") {
              return (...args: Parameters<Client["execute"]>) => {
                const [statement] = args as unknown as [string | { sql: string }];
                const sql = typeof statement === "string" ? statement : statement.sql;
                if (sql.includes("INSERT INTO locks") && ++inserts === 2) {
                  late = new Promise<void>((resolve) => {
                    unblock = resolve;
                  }).then(() => target.execute(...args));
                  return late;
                }
                return target.execute(...args);
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(stalled, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          // 한 번 기다리면 예산이 50ms만 남는다
          sleep: async (ms) => time.advance(ms + SENTRY_LOCK_WAIT_MS - 1_050),
          clock: time.clock,
        });
        expect(calls).toEqual([]);
        expect(stateLine(response)).toContain("Sentry는 열린 채(시간 초과)");
        expect(log).toHaveBeenCalledWith("[slack/actions] Sentry 해결 못 함: timeout");

        // 막혔던 쿼리가 뒤늦게 잠금을 잡으면 바로 푼다
        await releaseLock(db, "collect", "cron-run");
        unblock();
        await late;
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(await lockHolder(db, "collect", at("02:01"))).toBeNull();
      });

      it("[Codex 3차 P2] 잠금 해제가 시간을 넘기면 다시 기다리지 않고 결과를 보낸다", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        let deletes = 0;
        const hanging = new Proxy(db, {
          get(target, property) {
            if (property === "execute") {
              return (...args: Parameters<Client["execute"]>) => {
                const [statement] = args as unknown as [string | { sql: string }];
                const sql = typeof statement === "string" ? statement : statement.sql;
                if (sql.includes("DELETE FROM locks")) {
                  deletes++;
                  return new Promise(() => undefined);
                }
                return target.execute(...args);
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const { resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(hanging, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: async () => {},
          releaseTimeoutMs: 10,
        });
        expect(stateLine(response)).toContain("Sentry도 해결");
        expect(deletes).toBe(1);
        expect(log).toHaveBeenCalledWith("[slack/actions] 수집 잠금을 풀지 못함: 3분 뒤 저절로 풀리고 그동안 수집은 건너뜀");
      });

      it("[Codex 4차 P2] 닫은 뒤 메시지용 다시 읽기가 실패해도 Sentry를 해결하고 누르기 전 행으로 그린다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        let reads = 0;
        // 1: 누른 incident 읽기, 2: 닫은 뒤 메시지용 다시 읽기(실패), 3: 잠금 안에서 다시 읽기
        const flaky = hooked((sql) => {
          if (sql.startsWith("SELECT * FROM incidents WHERE id = ?") && ++reads === 2) throw new Error("일시 오류");
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(flaky, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
        });
        expect(reads).toBe(3);
        expect(calls).toEqual(["1"]);
        expect(response.replace_original).toBe(true);
        expect(stateLine(response)).toContain("Sentry도 해결");
        expect((await byFingerprint("sentry:1")).status).toBe("resolved");
      });

      it("[Codex 4차 P3] 잠금 안에서 다시 읽은 뒤 예산을 넘겼으면 Sentry를 부르지 않는다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const time = fakeTime();
        let reads = 0;
        // 잠금 안의 다시 읽기(세 번째)가 끝나는 순간 65초가 지나 있다
        const slow = hooked((sql) => {
          if (sql.startsWith("SELECT * FROM incidents WHERE id = ?") && ++reads === 3) time.advance(65_000);
        });
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(slow, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: time.sleep,
          clock: time.clock,
        });
        expect(reads).toBe(3);
        expect(calls).toEqual([]);
        expect(stateLine(response)).toContain("Sentry는 열린 채(시간 초과)");
        expect(await lockHolder(db, "collect", at("02:01"))).toBeNull();
      });

      it("Sentry가 실패해도 잡은 잠금은 푼다", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const { resolveSentry } = recorder(async () => {
          throw new SourceError("sentry", "network");
        });

        await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), { resolveSentry });
        expect(await acquireLock(db, "collect", "next-cron", at("02:00"))).toBe(true);
      });

      it("[Codex 2차 P3] 잠금 해제가 한 번 실패하면 다시 시도해 푼다", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        let failures = 1;
        const flaky = hooked((sql) => {
          if (sql.includes("DELETE FROM locks") && failures-- > 0) throw new Error("일시 오류");
        });
        const { resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(flaky, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: async () => {},
        });
        expect(stateLine(response)).toContain("Sentry도 해결");
        expect(await acquireLock(db, "collect", "next-cron", at("02:00"))).toBe(true);
        expect(log).not.toHaveBeenCalled();
      });

      it("[Codex 2차 P3] 잠금을 끝내 못 풀면 고정된 문구를 남긴다", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const stuck = hooked((sql) => {
          if (sql.includes("DELETE FROM locks")) throw new Error("libsql://secret-host 잠김");
        });
        const { resolveSentry } = recorder(async () => "resolved");

        const response = await handleAction(stuck, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
          sleep: async () => {},
        });
        expect(stateLine(response)).toContain("Sentry도 해결");
        expect(log).toHaveBeenCalledWith("[slack/actions] 수집 잠금을 풀지 못함: 3분 뒤 저절로 풀리고 그동안 수집은 건너뜀");
        expect(JSON.stringify(log.mock.calls)).not.toContain("secret-host");
        // TTL이 지나면 다음 수집이 잡는다
        expect(await acquireLock(db, "collect", "next-cron", at("02:04"))).toBe(true);
      });

      it("[Codex 2차] Sentry를 해결하는 동안 수집은 건너뛰고 버튼이 쥐었다고 알린다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        let finish: (value: SentryResolveResult) => void = () => undefined;
        let started: () => void = () => undefined;
        const inFlight = new Promise<void>((resolve) => {
          started = resolve;
        });
        const resolveSentry = () =>
          new Promise<SentryResolveResult>((resolve) => {
            finish = resolve;
            started();
          });

        const pressed = handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
        });
        await inFlight;
        // PUT이 도는 동안: 수집은 잠금을 못 잡고, 쥔 쪽은 버튼이다
        expect(await acquireLock(db, "collect", "cron-run", at("02:01"))).toBe(false);
        expect(await lockHolder(db, "collect", at("02:01"))).toBe("button");
        finish("resolved");
        expect(stateLine(await pressed)).toContain("Sentry도 해결");
        expect(await lockHolder(db, "collect", at("02:01"))).toBeNull();
      });

      it.each([
        ["권한 없음(403)", new SourceError("sentry", "auth", 403), "auth", "Sentry는 열린 채(토큰 권한 없음)"],
        ["Sentry 장애", new SourceError("sentry", "server", 502), "server", "Sentry는 확인 필요(해결 요청 실패)"],
        ["예상 못 한 오류", new Error("token=sentry-secret"), "unknown", "Sentry는 확인 필요(해결 요청 실패)"],
      ])("%s면 ops-bot에서는 닫고 Sentry 상태를 적는다", async (_name, error, reason, line) => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const { calls, resolveSentry } = recorder(async () => {
          throw error;
        });

        const response = await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
        });
        expect(calls).toEqual(["1"]);
        expect(stateLine(response)).toContain(line);
        expect((await byFingerprint("sentry:1")).status).toBe("resolved");
        // 이유만 남긴다. 오류 메시지(토큰이 섞일 수 있음)는 남기지 않는다.
        expect(log).toHaveBeenCalledWith(`[slack/actions] Sentry 해결 못 함: ${reason}`);
        expect(JSON.stringify(log.mock.calls)).not.toContain("sentry-secret");
      });

      it("이미 해결됐거나 옛 회차 메시지면 Sentry를 부르지 않는다", async () => {
        await ingest(db, WITH_SENTRY, [issue(1)], at("01:00"));
        const old = await byFingerprint("sentry:1");
        const { calls, resolveSentry } = recorder(async () => "resolved");
        await handleAction(db, [WITH_SENTRY], interaction(old), at("01:10"), { resolveSentry });
        expect(calls).toHaveLength(1);

        expect(await handleAction(db, [WITH_SENTRY], interaction(old), at("01:11"), { resolveSentry })).toEqual(
          ephemeral("이미 해결된 incident입니다."),
        );
        await ingest(db, WITH_SENTRY, [issue(1, "articles", { kind: "issue.regressed", count: 2, lastSeen: iso("01:20") })], at("01:20"));
        const response = await handleAction(db, [WITH_SENTRY], interaction(old), at("01:21"), { resolveSentry });
        expect(response.text).toContain("1회차 알림");
        expect(calls).toHaveLength(1);
      });

      it("음소거와 외부 감시 incident는 Sentry를 부르지 않는다", async () => {
        await ingest(
          db,
          WITH_SENTRY,
          [issue(1), issue(2, "articles", { source: "uptimerobot", kind: "uptime.down", fingerprint: "uptime:2", sourceId: "2" })],
          at("01:00"),
        );
        const { calls, resolveSentry } = recorder(async () => "resolved");

        await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:1"), "mute_1h"), at("01:01"), {
          resolveSentry,
        });
        const response = await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("uptime:2")), at("01:02"), {
          resolveSentry,
        });
        expect(calls).toEqual([]);
        expect(stateLine(response)).not.toContain("Sentry");
        expect((await byFingerprint("uptime:2")).status).toBe("resolved");
      });

      it("Sentry 설정이 없으면 부르지 않고 열린 채라고 적는다", async () => {
        await ingest(db, TARGET, [issue(1)], at("01:00"));
        const { calls, resolveSentry } = recorder(async () => "resolved");

        const noTargetSentry = await handleAction(db, [TARGET], interaction(await byFingerprint("sentry:1")), at("02:00"), {
          resolveSentry,
        });
        expect(calls).toEqual([]);
        expect(stateLine(noTargetSentry)).toContain("Sentry는 열린 채(설정 없음)");

        await ingest(db, WITH_SENTRY, [issue(3)], at("01:00"));
        const noResolver = await handleAction(db, [WITH_SENTRY], interaction(await byFingerprint("sentry:3")), at("02:00"));
        expect(stateLine(noResolver)).toContain("Sentry는 열린 채(설정 없음)");
      });
    });
  });

  describe("Claude 요약·스택·동시 장애", () => {
    const deployFailure = () =>
      issue(1, "articles", {
        source: "vercel",
        kind: "deploy.failed",
        fingerprint: "vercel:dpl_1:ERROR",
        sourceId: "dpl_1",
        title: maskLogMessage("배포 실패 (BUILD_FAILED)"),
        tag: null,
        link: "https://vercel.com/team/project/1",
      });

    it("요약을 제목 아래에 붙이고, 모델이 쓴 멘션·링크 문법은 글자로 바꾼다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { analyzer, inputs } = analyzerOf({
        ok: true,
        model: "claude-opus-5-5",
        analysis: { ...SUMMARY, summary: "<!channel> 확인 필요 <https://evil.example|여기>", nextChecks: ["<@U123> 호출"] },
      });
      const { sent, send } = recorder();

      const result = await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, analyzer });

      expect(result).toMatchObject({ detailed: 1, analyzed: 1, analysisFailures: [] });
      const text = allText(sent[0]);
      expect(text).not.toContain("<!channel>");
      expect(text).not.toContain("<https://evil.example");
      expect(text).not.toContain("<@U123>");
      expect(text).toContain("&lt;!channel&gt; 확인 필요");
      expect(text).toContain("의심 계층 DB · 신뢰도 중간");
      expect(text).toContain("1) &lt;@U123&gt; 호출");
      expect(text).toContain("요약: Claude · 참고용");
      // 제목·근거·버튼은 그대로다
      expect(sent[0].text).toBe("[P2][사이트 A] [articles] 조회 실패 1 ×1 (10분)");
      expect(actionsOf(sent[0]).map((a) => a.action_id)).toEqual(["open_link", "resolve", "mute_1h", "mute_30d"]);

      // 근거는 마스킹된 값과 설정값만 넘긴다
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        site: "사이트 A",
        severity: "P2",
        area: "공개 조회",
        title: maskLogMessage("[articles] 조회 실패 1"),
        frames: [],
        relatedDeploy: null,
        otherSitesWithErrors: [],
      });
      expect((await byFingerprint("sentry:1")).analysis).toMatchObject({ key: "1:P2", model: "claude-opus-5-5" });
    });

    it("Claude가 실패하면 템플릿으로 보내고 이유를 적는다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { analyzer } = analyzerOf({ ok: false, reason: "timeout" });
      const { sent, send } = recorder();

      const result = await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, analyzer });

      expect(result).toMatchObject({ detailed: 1, analyzed: 0, analysisFailures: ["timeout"], error: null });
      expect(allText(sent[0])).toContain("요약 없음 · 응답 시간 초과");
      expect(allText(sent[0])).not.toContain("의심 계층");
      expect(await listPending(db, TARGET.id, at("01:02"))).toEqual([]);
    });

    it("분석기가 없으면(키 없음·webhook) 요약 줄 없이 보낸다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { sent, send } = recorder();
      await deliverPending(db, TARGET, at("01:01"), send, NO_WAIT);
      expect(allText(sent[0])).not.toContain("요약");
    });

    it("배포 실패는 요약할 오류 문구가 없어 부르지 않는다", async () => {
      await ingest(db, TARGET, [deployFailure()], at("01:00"));
      const { analyzer, inputs } = analyzerOf(OK);
      const { sent, send } = recorder();

      const result = await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, analyzer });
      expect(result).toMatchObject({ detailed: 1, analyzed: 0, analysisFailures: [] });
      expect(inputs).toEqual([]);
      expect(allText(sent[0])).not.toContain("요약");
    });

    it("전송이 실패한 뒤 다시 보낼 때는 저장된 요약을 쓰고, 등급이 오르면 새로 만든다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { analyzer, inputs } = analyzerOf(OK);

      const down = recorder(() => true);
      await deliverPending(db, TARGET, at("01:01"), down.send, { ...NO_WAIT, analyzer });
      const up = recorder();
      await deliverPending(db, TARGET, at("01:06"), up.send, { ...NO_WAIT, analyzer });
      expect(inputs).toHaveLength(1);
      expect(allText(up.sent[0])).toContain("의심 계층 DB");

      // 10분 안에 5번 늘어 P1로 오른다 → 다른 등급이라 다시 분석한다
      await ingest(db, TARGET, [issue(1, "articles", { count: 6, lastSeen: iso("01:07") })], at("01:07"));
      expect((await byFingerprint("sentry:1")).severity).toBe("P1");
      const again = recorder();
      await deliverPending(db, TARGET, at("01:08"), again.send, { ...NO_WAIT, analyzer });
      expect(inputs).toHaveLength(2);
      expect(inputs[1].severity).toBe("P1");
      expect((await byFingerprint("sentry:1")).analysis?.key).toBe("1:P1");
    });

    it("실행 시간이 모자라면 부르지 않고 템플릿으로 보낸다", async () => {
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { analyzer, inputs } = analyzerOf(OK);
      const { sent, send } = recorder();
      // 새 전송은 할 수 있지만 Claude 제한 시간 + 전송 몫은 남지 않았다
      const shouldStop = (afterMs = 0) => afterMs > ANALYSIS_SEND_RESERVE_MS;

      const result = await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, analyzer, shouldStop });
      expect(inputs).toEqual([]);
      expect(result.analysisFailures).toEqual(["no_time"]);
      expect(allText(sent[0])).toContain("요약 없음 · 실행 시간 부족");
    });

    it("상세 알림의 요약을 동시에 만든 뒤 보낸다", async () => {
      await ingest(db, TARGET, [issue(1), issue(2), issue(3)], at("01:00"));
      let active = 0;
      let maxActive = 0;
      const events: string[] = [];
      const { analyzer } = analyzerOf(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        events.push("analyzed");
        return OK;
      });
      const send: Send = async () => {
        events.push("sent");
        return { ts: "1.1" };
      };

      await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, analyzer });
      expect(maxActive).toBe(3);
      expect(events).toEqual(["analyzed", "analyzed", "analyzed", "sent", "sent", "sent"]);
    });

    it("Sentry incident는 호출 지점 프레임을 적는다. 스택 조회가 실패해도 보낸다", async () => {
      await ingest(db, TARGET, [issue(1), deployFailure()], at("01:00"));
      const asked: string[] = [];
      const frame: MaskedFrame = maskFrame({ filename: "src/entities/article/api/queries.ts", function: "listArticles", line: 67 });
      const { analyzer, inputs } = analyzerOf(OK);
      const { sent, send } = recorder();

      await deliverPending(db, TARGET, at("01:01"), send, {
        ...NO_WAIT,
        analyzer,
        frames: async (incident) => {
          asked.push(incident.fingerprint);
          return [frame];
        },
      });
      expect(asked).toEqual(["sentry:1"]);
      expect(inputs[0].frames).toEqual([frame]);
      const sentry = sent.find((m) => m.text.includes("조회 실패 1"));
      expect(allText(sentry!)).toContain("위치 src/entities/article/api/queries.ts:67 (listArticles)");

      await ingest(db, TARGET, [issue(2)], at("01:02"));
      const broken = recorder();
      const result = await deliverPending(db, TARGET, at("01:03"), broken.send, {
        ...NO_WAIT,
        frames: async () => {
          throw new Error("Sentry 장애");
        },
      });
      expect(result).toMatchObject({ detailed: 1, error: null });
      expect(allText(broken.sent[0])).not.toContain("위치");
    });

    it("같은 시각 다른 사이트에도 에러가 있으면 이름과 상태 페이지를 붙이고 근거로 넘긴다", async () => {
      await ingest(db, OTHER, [issue(7, "articles", { target: "site-b", lastSeen: iso("00:57") })], at("01:00"));
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { analyzer, inputs } = analyzerOf(OK);
      const { sent, send } = recorder();

      await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, analyzer, sites: [TARGET, OTHER] });
      const text = allText(sent[0]);
      expect(text).toContain("같은 시각 다른 사이트도 에러: 사이트 B · 플랫폼 문제일 수 있음");
      expect(text).toContain("<https://www.vercel-status.com|Vercel 상태>");
      expect(text).toContain("<https://status.supabase.com|Supabase 상태>");
      expect(inputs[0].otherSitesWithErrors).toEqual(["사이트 B"]);

      // 버튼을 누른 뒤 다시 그려도 요약과 동시 장애 줄이 남는다
      const incident = await byFingerprint("sentry:1");
      const response = await handleAction(db, [TARGET, OTHER], interaction(incident), at("02:00"));
      expect(JSON.stringify(response)).toContain("의심 계층 DB");
      expect(JSON.stringify(response)).toContain("같은 시각 다른 사이트도 에러: 사이트 B");
      expect(JSON.stringify(response)).not.toContain("요약: Claude");
    });

    it("음소거가 끝난 뒤 새로 보내는 알림은 지난 요약을 쓰지 않고 근거를 다시 모은다", async () => {
      await ingest(db, OTHER, [issue(7, "articles", { target: "site-b", lastSeen: iso("00:57") })], at("01:00"));
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { analyzer, inputs } = analyzerOf(OK);
      const first = recorder();
      await deliverPending(db, TARGET, at("01:01"), first.send, { ...NO_WAIT, analyzer, sites: [TARGET, OTHER] });
      expect(inputs[0].otherSitesWithErrors).toEqual(["사이트 B"]);

      await handleAction(db, [TARGET, OTHER], interaction(await byFingerprint("sentry:1"), "mute_1h"), at("01:02"));
      // 음소거가 끝난 03:00에 다시 발생한다. 이때 사이트 B에는 에러가 없다.
      await ingest(db, TARGET, [issue(1, "articles", { count: 3, lastSeen: iso("03:00") })], at("03:00"));
      expect((await byFingerprint("sentry:1")).severity).toBe("P2");
      const later = recorder();
      await deliverPending(db, TARGET, at("03:01"), later.send, { ...NO_WAIT, analyzer, sites: [TARGET, OTHER] });

      expect(later.sent).toHaveLength(1);
      expect(inputs).toHaveLength(2);
      expect(inputs[1].otherSitesWithErrors).toEqual([]);
      expect(allText(later.sent[0])).not.toContain("같은 시각 다른 사이트도 에러");
    });

    it("설정에서 빠진 사이트는 이름을 모르니 적지 않는다", async () => {
      await ingest(db, OTHER, [issue(7, "articles", { target: "site-b", lastSeen: iso("00:57") })], at("01:00"));
      await ingest(db, TARGET, [issue(1)], at("01:00"));
      const { sent, send } = recorder();

      await deliverPending(db, TARGET, at("01:01"), send, { ...NO_WAIT, sites: [TARGET] });
      expect(allText(sent[0])).not.toContain("같은 시각");
    });
  });
});

describe("자동 해결 때 메시지 고치기", () => {
  let db: Client;
  let cleanup: () => void;
  const CHANNEL = "C0OPSA1";
  // 보낸 메시지 번호. 여러 번 보내도 ts가 겹치지 않게 한다.
  let sentCount = 0;

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    sentCount = 0;
  });
  afterEach(() => cleanup());

  const incidentOf = async (fingerprint: string): Promise<Incident> => {
    const { rows } = await db.execute({ sql: "SELECT id FROM incidents WHERE fingerprint = ?", args: [fingerprint] });
    const incident = await getIncident(db, Number(rows[0].id));
    if (!incident) throw new Error("incident가 없습니다");
    return incident;
  };

  /** 신호를 받아 알림을 보낸다. Slack은 채널 id를 돌려준다(`channel: null`이면 돌려주지 않음). */
  async function alerted(signals: Signal[], channel: string | null = CHANNEL) {
    await ingest(db, TARGET, signals, at("01:00"));
    const send: Send = async () => ({ ts: `1700000000.${String(++sentCount).padStart(6, "0")}`, channel });
    await deliverPending(db, TARGET, at("01:00"), send, { ...NO_WAIT, ownerUserId: OWNER });
  }

  const closeAll = async (fingerprints: string[], notice: ResolveNotice = "sentry_resolved", time = "01:10") => {
    for (const fingerprint of fingerprints) {
      expect(await resolveIncident(db, TARGET.id, fingerprint, at(time), 1, notice)).toBe(true);
    }
  };

  /** 고친 메시지를 기록하는 가짜 Slack. `fail`이 오류를 돌려주면 그 차례에 던진다. */
  function updater(fail: (index: number) => unknown = () => undefined) {
    const updates: { location: { channel: string; ts: string }; message: SlackMessage }[] = [];
    const update: Update = async (location, message) => {
      const index = updates.length;
      updates.push({ location, message });
      const error = fail(index);
      if (error) throw error;
    };
    return { updates, update };
  }

  it("원래 메시지의 버튼을 없애고 닫힌 이유·시각을 적는다. 한 번만 고친다", async () => {
    await alerted([issue(1, "auth")]);
    await closeAll(["sentry:1"]);
    const { updates, update } = updater();

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), update, { ...NO_WAIT, sites: [TARGET] });

    expect(result).toEqual({ updated: 1, dropped: 0, kept: 0, error: null });
    expect(updates).toHaveLength(1);
    const [{ location, message }] = updates;
    expect(location).toEqual({ channel: CHANNEL, ts: "1700000000.000001" });
    expect(actionsOf(message)).toEqual([]);
    expect(allText(message)).toContain("Sentry에서 해결됨 · 11/07 10:10 · 자동 처리");
    expect(message.text).toBe("[P1][사이트 A] Sentry에서 해결됨 · 11/07 10:10");
    // P1이어도 고친 메시지에서는 다시 멘션하지 않는다
    expect(allText(message)).not.toContain(`<@${OWNER}>`);
    expect((await incidentOf("sentry:1")).resolveNotice).toBeNull();

    expect(await updateResolvedMessages(db, TARGET, at("01:20"), update, NO_WAIT)).toEqual({ updated: 0, dropped: 0, kept: 0, error: null });
    expect(updates).toHaveLength(1);
  });

  it.each([
    ["recovered", "회복 확인"],
    ["monitor_paused", "감시를 멈춰 닫음"],
    ["monitor_missing", "감시가 없어져 닫음"],
    ["sentry_resolved", "Sentry에서 해결됨"],
    ["sentry_ignored", "Sentry에서 무시됨"],
    ["sentry_missing", "Sentry에서 사라져 닫음"],
  ] as const)("%s는 '%s' 문구로 적는다", async (notice, label) => {
    await ingest(db, TARGET, [issue(1)], at("01:00"));
    const message = incidentMessage(TARGET, await incidentOf("sentry:1"), {
      state: { kind: "auto_resolved", at: at("01:10"), notice },
    });
    expect(message.text).toBe(`[P2][사이트 A] ${label} · 11/07 10:10`);
    expect(actionsOf(message)).toEqual([]);
  });

  it("버튼으로 닫았거나, 채널 id를 모르거나, 묶음으로 보낸 메시지는 고치지 않는다", async () => {
    const many = Array.from({ length: DETAIL_LIMIT + 1 }, (_, i) => issue(i + 1));
    await alerted(many);
    await alerted([issue(100)], null);
    // 버튼으로 닫음
    expect(await resolveIncident(db, TARGET.id, "sentry:1", at("01:10"), 1)).toBe(true);
    await closeAll([...many.slice(1).map((signal) => signal.fingerprint), "sentry:100"]);
    const { updates, update } = updater();

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), update, NO_WAIT);

    // 상세로 보낸 5건 중 버튼으로 닫은 1건을 뺀 4건. 묶음 1건과 채널 id를 모르는 1건은 고치지 않는다.
    expect(result.updated).toBe(DETAIL_LIMIT - 1);
    expect(new Set(updates.map(({ location }) => location.ts)).size).toBe(DETAIL_LIMIT - 1);
    const bundled = await incidentOf(`sentry:${DETAIL_LIMIT + 1}`);
    expect(bundled).toMatchObject({ slackChannel: null, resolveNotice: null });
  });

  it("메시지·채널이 없어졌으면 포기하고 다음 것을 고친다", async () => {
    await alerted([issue(1), issue(2), issue(3)]);
    await closeAll(["sentry:1", "sentry:2", "sentry:3"]);
    const { updates, update } = updater((index) =>
      index === 0 ? new SlackError("message", "message_not_found") : index === 1 ? new SlackError("channel", "channel_not_found") : undefined,
    );

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), update, NO_WAIT);

    expect(result).toEqual({ updated: 1, dropped: 2, kept: 0, error: null });
    expect(updates).toHaveLength(3);
    for (const n of [1, 2, 3]) expect((await incidentOf(`sentry:${n}`)).resolveNotice).toBeNull();
  });

  it.each([
    ["rate limit", new SlackError("rate_limit", "ratelimited", 30_000)],
    ["[리뷰 P2] Slack 장애(internal_error)", new SlackError("server", "internal_error")],
    ["인증", new SlackError("auth", "token_revoked")],
    ["네트워크", new SlackError("network")],
  ])("%s면 표시를 남기고 이번 실행의 고치기를 멈춘다", async (_label, error) => {
    await alerted([issue(1), issue(2)]);
    await closeAll(["sentry:1", "sentry:2"]);
    const { updates, update } = updater(() => error);

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), update, NO_WAIT);

    expect(result.error).toBe(error);
    expect(updates).toHaveLength(1);
    for (const n of [1, 2]) expect((await incidentOf(`sentry:${n}`)).resolveNotice).toBe("sentry_resolved");
  });

  it("[리뷰 P2] 이 메시지만의 알 수 없는 실패면 남겨 두고 다음 것을 고친다. 내용이 거절되면 포기한다", async () => {
    await alerted([issue(1), issue(2), issue(3)]);
    await closeAll(["sentry:1", "sentry:2", "sentry:3"]);
    const { updates, update } = updater((index) =>
      index === 0 ? new SlackError("bad_request", "some_new_error") : index === 1 ? new SlackError("bad_request", "invalid_blocks") : undefined,
    );

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), update, NO_WAIT);

    expect(result).toEqual({ updated: 1, dropped: 1, kept: 1, error: null });
    expect(updates).toHaveLength(3);
    expect((await incidentOf("sentry:1")).resolveNotice).toBe("sentry_resolved");
    expect((await incidentOf("sentry:2")).resolveNotice).toBeNull();
  });

  it("[리뷰 P2] 상세 메시지를 보내는 사이 자동으로 닫혀도 그 메시지 위치를 남겨 나중에 고친다", async () => {
    await ingest(db, TARGET, [issue(1)], at("01:00"));
    // 배포 실패 webhook이 보내는 사이 collect가 Sentry 해결을 확인해 닫았다
    const send: Send = async () => {
      expect(await resolveIncident(db, TARGET.id, "sentry:1", at("01:00"), 1, "sentry_resolved")).toBe(true);
      return { ts: "1700000000.000009", channel: CHANNEL };
    };
    const delivery = await deliverPending(db, TARGET, at("01:00"), send, NO_WAIT);
    expect(delivery.detailed).toBe(1);
    expect(await incidentOf("sentry:1")).toMatchObject({
      status: "resolved",
      slackTs: "1700000000.000009",
      slackChannel: CHANNEL,
      resolveNotice: "sentry_resolved",
    });

    const { updates, update } = updater();
    expect(await updateResolvedMessages(db, TARGET, at("01:05"), update, NO_WAIT)).toMatchObject({ updated: 1 });
    expect(updates[0].location).toEqual({ channel: CHANNEL, ts: "1700000000.000009" });
  });

  it("보내는 사이 버튼으로 닫거나 음소거하면 그 메시지는 자동으로 고치지 않는다", async () => {
    await ingest(db, TARGET, [issue(1), issue(2)], at("01:00"));
    let index = 0;
    const send: Send = async () => {
      if (index === 0) await resolveIncident(db, TARGET.id, "sentry:1", at("01:00"), 1);
      else await muteIncident(db, TARGET.id, "sentry:2", at("02:00"), at("01:00"));
      return { ts: `1700000000.00000${++index}`, channel: CHANNEL };
    };
    await deliverPending(db, TARGET, at("01:00"), send, NO_WAIT);
    // 닫힌 뒤 끝난 전송도 위치는 남는다. 자동 해결이 아니라 표시는 없다. 음소거는 표를 무효로 해 남기지 않는다.
    expect(await incidentOf("sentry:1")).toMatchObject({ slackTs: "1700000000.000001", resolveNotice: null });
    expect(await incidentOf("sentry:2")).toMatchObject({ slackTs: null, resolveNotice: null });

    const { updates, update } = updater();
    await updateResolvedMessages(db, TARGET, at("01:05"), update, NO_WAIT);
    expect(updates).toHaveLength(0);
  });

  it("[리뷰 P2] 다시 알림을 보내는 중에 닫히면 끝날 때까지 기다렸다가 새 메시지를 고친다", async () => {
    await alerted([issue(1)]);
    // 크게 늘어 등급이 올라 다시 알린다. 보내는 사이 Sentry에서 닫히고 collect의 고치기 단계가 돈다.
    await ingest(db, TARGET, [issue(1, "articles", { count: 9, lastSeen: iso("01:04") })], at("01:05"));
    const during = updater();
    const send: Send = async () => {
      expect(await resolveIncident(db, TARGET.id, "sentry:1", at("01:05"), 1, "sentry_resolved")).toBe(true);
      expect(await updateResolvedMessages(db, TARGET, at("01:05"), during.update, NO_WAIT)).toMatchObject({ updated: 0 });
      return { ts: "1700000000.000009", channel: CHANNEL };
    };
    await deliverPending(db, TARGET, at("01:05"), send, NO_WAIT);
    expect(during.updates).toHaveLength(0);
    expect(await incidentOf("sentry:1")).toMatchObject({ slackTs: "1700000000.000009", resolveNotice: "sentry_resolved" });

    const after = updater();
    expect(await updateResolvedMessages(db, TARGET, at("01:10"), after.update, NO_WAIT)).toMatchObject({ updated: 1 });
    expect(after.updates[0].location.ts).toBe("1700000000.000009");
  });

  it("[리뷰 P2] 이 메시지만 실패해 남겨 둔 것이 뒤의 메시지를 계속 막지 않는다", async () => {
    const signals = Array.from({ length: NOTICE_LIMIT + 1 }, (_, i) => issue(i + 1));
    await alerted(signals.slice(0, DETAIL_LIMIT));
    await alerted(signals.slice(DETAIL_LIMIT));
    await closeAll(signals.map((signal) => signal.fingerprint));
    const stuck = new Set(Array.from({ length: NOTICE_LIMIT }, (_, i) => `1700000000.00000${i + 1}`));
    const { updates, update } = updater((index) =>
      stuck.has(updates[index].location.ts) ? new SlackError("bad_request", "some_new_error") : undefined,
    );

    expect(await updateResolvedMessages(db, TARGET, at("01:15"), update, NO_WAIT)).toMatchObject({ updated: 0, kept: NOTICE_LIMIT });
    expect(await updateResolvedMessages(db, TARGET, at("01:20"), update, NO_WAIT)).toMatchObject({ updated: 1 });
    // 두 번째 실행은 아직 시도하지 않은 6번째부터 고친다
    expect(updates[NOTICE_LIMIT].location).toEqual({ channel: CHANNEL, ts: `1700000000.00000${NOTICE_LIMIT + 1}` });
    expect((await incidentOf(`sentry:${NOTICE_LIMIT + 1}`)).resolveNotice).toBeNull();
  });

  it("[리뷰 P2] 음소거 버튼을 누르면 자동 해결로 고칠 차례였던 메시지를 고치지 않는다", async () => {
    await alerted([issue(1)]);
    await closeAll(["sentry:1"]);
    const incident = await incidentOf("sentry:1");
    await handleAction(db, [TARGET], interaction(incident, "mute_1h"), at("01:12"));
    const { updates, update } = updater();

    await updateResolvedMessages(db, TARGET, at("01:15"), update, NO_WAIT);

    expect(updates).toHaveLength(0);
    expect((await incidentOf("sentry:1")).resolveNotice).toBeNull();
  });

  it("[리뷰 P2] 앞 메시지를 고치는 사이 음소거하면 그 메시지는 고치지 않는다", async () => {
    await alerted([issue(1), issue(2)]);
    await closeAll(["sentry:1", "sentry:2"]);
    const { updates, update } = updater();
    // 첫 메시지를 고치는 사이 두 번째 메시지의 음소거 버튼을 눌렀다(목록은 이미 읽었다)
    const racing: Update = async (location, message) => {
      await update(location, message);
      if (updates.length === 1) await muteIncident(db, TARGET.id, "sentry:2", at("02:00"), at("01:12"));
    };

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), racing, NO_WAIT);

    expect(result.updated).toBe(1);
    expect(updates.map(({ location }) => location.ts)).toEqual(["1700000000.000001"]);
  });

  it("일시적인 실패면 표시를 남기고 멈춘다. 다음 실행이 다시 고친다", async () => {
    await alerted([issue(1), issue(2)]);
    await closeAll(["sentry:1", "sentry:2"]);
    const failing = updater(() => new SlackError("rate_limit", "ratelimited", 30_000));

    const first = await updateResolvedMessages(db, TARGET, at("01:15"), failing.update, NO_WAIT);

    expect(first.error).toBeInstanceOf(SlackError);
    expect(first).toMatchObject({ updated: 0, dropped: 0 });
    expect(failing.updates).toHaveLength(1);
    expect((await incidentOf("sentry:1")).resolveNotice).toBe("sentry_resolved");

    const { updates, update } = updater();
    expect(await updateResolvedMessages(db, TARGET, at("01:20"), update, NO_WAIT)).toMatchObject({ updated: 2 });
    expect(updates.map(({ location }) => location.ts)).toEqual(["1700000000.000001", "1700000000.000002"]);
  });

  it("[경계] 닫힌 지 하루가 지나면 고치지 않고 포기한다", async () => {
    await alerted([issue(1), issue(2)]);
    await closeAll(["sentry:1"], "sentry_resolved", "01:10");
    await closeAll(["sentry:2"], "sentry_resolved", "01:11");
    const { updates, update } = updater();
    const now = new Date(at("01:11").getTime() + NOTICE_MAX_AGE_MS);

    const result = await updateResolvedMessages(db, TARGET, now, update, NO_WAIT);

    // 정확히 하루 된 것은 고치고, 1분 더 지난 것은 포기한다
    expect(result).toEqual({ updated: 1, dropped: 1, kept: 0, error: null });
    expect(updates.map(({ location }) => location.ts)).toEqual(["1700000000.000002"]);
    expect((await incidentOf("sentry:1")).resolveNotice).toBeNull();
  });

  it("예산이 끝나면 고치지 않고 다음 실행에 맡긴다", async () => {
    await alerted([issue(1)]);
    await closeAll(["sentry:1"]);
    const { updates, update } = updater();

    const result = await updateResolvedMessages(db, TARGET, at("01:15"), update, { ...NO_WAIT, shouldStop: () => true });

    expect(result.error).toBeInstanceOf(DeliveryStopped);
    expect(updates).toHaveLength(0);
    expect((await incidentOf("sentry:1")).resolveNotice).toBe("sentry_resolved");
  });

  it("이어 고칠 때 간격을 두고, 실행당 상한까지만 고친다", async () => {
    const signals = Array.from({ length: NOTICE_LIMIT + 1 }, (_, i) => issue(i + 1));
    // 상세 상한(5)을 넘지 않게 두 번에 나눠 보낸다
    await alerted(signals.slice(0, DETAIL_LIMIT));
    await alerted(signals.slice(DETAIL_LIMIT));
    await closeAll(signals.map((signal) => signal.fingerprint));
    const waits: number[] = [];
    const { updates, update } = updater();

    await updateResolvedMessages(db, TARGET, at("01:15"), update, { sleep: async (ms) => void waits.push(ms) });

    expect(updates).toHaveLength(NOTICE_LIMIT);
    expect(waits).toEqual(Array(NOTICE_LIMIT - 1).fill(SEND_INTERVAL_MS));
    expect(await updateResolvedMessages(db, TARGET, at("01:20"), update, NO_WAIT)).toMatchObject({ updated: 1 });
  });
});
