import type { Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "./__fixtures__/test-db";
import { digestMessage, digestWindow, EXPECTED_DAILY_RUNS, runDigest } from "./digest";
import { readDigestStats, recordDeploys, recordRun, type DigestStats } from "./incidents";
import type { Target } from "./targets";

const SITE_A: Target = {
  id: "site-a",
  name: "사이트 A",
  vercel: { projectId: "prj_a", productionBranch: "main" },
  uptime: { hosts: ["site-a.example.com"] },
  slackChannel: "#ops-a",
  areas: [],
};
const SITE_B: Target = {
  id: "site-b",
  name: "<!here> 사이트 B",
  vercel: { projectId: "prj_b", productionBranch: "main" },
  slackChannel: "#ops-b",
  areas: [],
};

// 11/30 08:00 KST = 11/29 23:00 UTC. 정리하는 날은 11/29(KST) = 11/28 15:00 ~ 11/29 15:00 UTC.
const CRON_AT = new Date("2026-11-29T23:00:00.000Z");
const FROM = "2026-11-28T15:00:00.000Z";
const TO = "2026-11-29T15:00:00.000Z";

function blocksText(message: { blocks: { type: string; text?: { text: string } }[] }): string {
  return message.blocks.map((block) => block.text?.text ?? "").join("\n\n");
}

async function insertIncident(
  db: Client,
  values: { target: string; fingerprint: string; severity: string; status?: string; firstSeen: string; lastSeen: string; resolvedAt?: string },
) {
  await db.execute({
    sql: `INSERT INTO incidents (target, fingerprint, severity, area, title, first_seen, last_seen, status, resolved_at)
          VALUES (?, ?, ?, '기타', '[test] 시험', ?, ?, ?, ?)`,
    args: [
      values.target,
      values.fingerprint,
      values.severity,
      values.firstSeen,
      values.lastSeen,
      values.status ?? "open",
      values.resolvedAt ?? null,
    ],
  });
}

async function insertRuns(
  db: Client,
  count: number,
  { ok = true, heartbeat = true, caller = "cron" }: { ok?: boolean; heartbeat?: boolean; caller?: "cron" | "slack" } = {},
) {
  const start = new Date(FROM).getTime();
  for (let i = 0; i < count; i++) {
    const startedAt = new Date(start + i * 5 * 60_000).toISOString();
    await recordRun(db, {
      caller,
      startedAt,
      finishedAt: startedAt,
      status: "done",
      stepsOk: ok ? 4 : 3,
      stepsTotal: 4,
      heartbeat: heartbeat ? "sent" : "skipped",
    });
  }
}

describe("digestWindow", () => {
  it("08:00 KST 실행은 전날 KST 0시~24시를 본다", () => {
    expect(digestWindow(CRON_AT)).toEqual({ day: "2026-11-29", from: FROM, to: TO });
  });

  it("KST 자정 직전·직후 경계", () => {
    expect(digestWindow(new Date("2026-11-29T14:59:59.999Z")).day).toBe("2026-11-28");
    expect(digestWindow(new Date("2026-11-29T15:00:00.000Z")).day).toBe("2026-11-29");
  });
});

describe("readDigestStats", () => {
  let db: Client;
  let cleanup: () => void;

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterEach(() => cleanup());

  it("그날 숫자만 세고, 열린 알림은 지금 기준으로 센다", async () => {
    await insertRuns(db, 3);
    await insertRuns(db, 1, { ok: false, heartbeat: false });
    await insertRuns(db, 2, { caller: "slack" });
    await recordDeploys(
      db,
      [
        { target: "site-a", deploymentId: "d1", sha: null, state: "READY", createdAt: "2026-11-29T01:00:00.000Z", readyAt: "2026-11-29T01:01:00.000Z" },
        { target: "site-a", deploymentId: "d2", sha: null, state: "ERROR", createdAt: "2026-11-29T02:00:00.000Z", readyAt: "2026-11-29T02:01:00.000Z" },
        { target: "site-a", deploymentId: "d3", sha: null, state: "CANCELED", createdAt: "2026-11-29T03:00:00.000Z", readyAt: null },
        // 전날 밤 KST 23:59에 만들어 그날 0시 넘어 READY → 그날로 센다
        { target: "site-a", deploymentId: "d4", sha: null, state: "READY", createdAt: "2026-11-28T14:59:00.000Z", readyAt: "2026-11-28T15:01:00.000Z" },
        // 다음 날
        { target: "site-a", deploymentId: "d5", sha: null, state: "READY", createdAt: "2026-11-29T15:00:00.000Z", readyAt: "2026-11-29T15:01:00.000Z" },
      ],
      CRON_AT,
    );
    await insertIncident(db, { target: "site-a", fingerprint: "sentry:1", severity: "P2", firstSeen: "2026-11-20T00:00:00.000Z", lastSeen: "2026-11-29T05:00:00.000Z" });
    await insertIncident(db, {
      target: "site-a",
      fingerprint: "uptime:9",
      severity: "P1",
      status: "resolved",
      firstSeen: "2026-11-29T04:00:00.000Z",
      lastSeen: "2026-11-29T04:00:00.000Z",
      resolvedAt: "2026-11-29T04:30:00.000Z",
    });
    // 이틀 전부터 열린 채인 P3, 그날은 발생하지 않음
    await insertIncident(db, { target: "site-a", fingerprint: "sentry:2", severity: "P3", firstSeen: "2026-11-27T00:00:00.000Z", lastSeen: "2026-11-27T00:00:00.000Z" });
    // 설정에 없는 사이트는 무시
    await insertIncident(db, { target: "site-x", fingerprint: "sentry:3", severity: "P1", firstSeen: FROM, lastSeen: FROM });

    const stats = await readDigestStats(db, ["site-a", "site-b"], FROM, TO);
    expect(stats.runs).toEqual({ total: 4, ok: 3, heartbeats: 3 });
    expect(stats.sites["site-a"]).toEqual({
      deploys: { ready: 2, error: 1, canceled: 1 },
      active: { P1: 1, P2: 1, P3: 0 },
      resolved: 1,
      open: { P1: 0, P2: 1, P3: 1 },
      uptimeDown: 1,
    });
    expect(stats.sites["site-b"]).toEqual({
      deploys: { ready: 0, error: 0, canceled: 0 },
      active: { P1: 0, P2: 0, P3: 0 },
      resolved: 0,
      open: { P1: 0, P2: 0, P3: 0 },
      uptimeDown: 0,
    });
    expect(stats.sites["site-x"]).toBeUndefined();
  });

  it("[리뷰 P3] 그날 전에 다운돼 그날 뒤에 회복된 감시도 센다(다운이 하루를 넘게 이어진 경우)", async () => {
    await insertIncident(db, {
      target: "site-a",
      fingerprint: "uptime:2",
      severity: "P1",
      status: "resolved",
      firstSeen: "2026-11-28T14:00:00.000Z",
      lastSeen: "2026-11-28T14:00:00.000Z",
      resolvedAt: "2026-11-29T22:00:00.000Z",
    });
    // 그날 전에 다운돼 그날 전에 회복된 감시는 세지 않는다
    await insertIncident(db, {
      target: "site-a",
      fingerprint: "uptime:3",
      severity: "P1",
      status: "resolved",
      firstSeen: "2026-11-28T10:00:00.000Z",
      lastSeen: "2026-11-28T10:00:00.000Z",
      resolvedAt: "2026-11-28T14:30:00.000Z",
    });
    // 그날 뒤에 다운된 감시도 세지 않는다
    await insertIncident(db, { target: "site-a", fingerprint: "uptime:4", severity: "P1", firstSeen: TO, lastSeen: TO });
    const stats = await readDigestStats(db, ["site-a"], FROM, TO);
    expect(stats.sites["site-a"].uptimeDown).toBe(1);
  });

  it("그날이 끝날 때까지 열려 있던 감시 다운도 센다(그날 새로 발생하지 않아도)", async () => {
    await insertIncident(db, { target: "site-a", fingerprint: "uptime:1", severity: "P1", firstSeen: "2026-11-27T00:00:00.000Z", lastSeen: "2026-11-27T00:00:00.000Z" });
    const stats = await readDigestStats(db, ["site-a"], FROM, TO);
    expect(stats.sites["site-a"].uptimeDown).toBe(1);
  });
});

describe("digestMessage", () => {
  const empty = (): DigestStats["sites"][string] => ({
    deploys: { ready: 0, error: 0, canceled: 0 },
    active: { P1: 0, P2: 0, P3: 0 },
    resolved: 0,
    open: { P1: 0, P2: 0, P3: 0 },
    uptimeDown: 0,
  });

  it("문제가 없던 날도 보내고 '조용한 하루'로 끝낸다", () => {
    const message = digestMessage(
      "#ops-digest",
      "2026-11-29",
      [SITE_A, SITE_B],
      {
        runs: { total: EXPECTED_DAILY_RUNS, ok: EXPECTED_DAILY_RUNS, heartbeats: EXPECTED_DAILY_RUNS },
        sites: { "site-a": { ...empty(), deploys: { ready: 2, error: 0, canceled: 0 } }, "site-b": empty() },
      },
    );
    expect(message.channel).toBe("#ops-digest");
    expect(message.text).toBe("ops-bot 아침 정리 · 11/29(일)");
    expect(blocksText(message)).toBe(
      [
        "*ops-bot 아침 정리 · 11/29(일)*\n• ops-bot 자동 수집: 288회 모두 성공 · heartbeat 288회",
        "*사이트 A*\n• 배포: 성공 2 · 실패 0\n• 그날 발생한 알림: 없음 · 해결 0건\n• 지금 열린 알림: 없음\n• 외부 감시: 다운 없음",
        "*&lt;!here&gt; 사이트 B*\n• 배포: 없음\n• 그날 발생한 알림: 없음 · 해결 0건\n• 지금 열린 알림: 없음",
        "조용한 하루였습니다.",
      ].join("\n\n"),
    );
  });

  it("문제가 있던 날은 숫자를 적고 '조용한 하루'를 붙이지 않는다", () => {
    const message = digestMessage("#ops-digest", "2026-11-29", [SITE_A], {
      runs: { total: 287, ok: 280, heartbeats: 279 },
      sites: {
        "site-a": {
          deploys: { ready: 1, error: 1, canceled: 2 },
          active: { P1: 1, P2: 2, P3: 0 },
          resolved: 2,
          open: { P1: 0, P2: 1, P3: 0 },
          uptimeDown: 1,
        },
      },
    });
    const text = blocksText(message);
    expect(text).toContain("• ops-bot 자동 수집: 288회 중 280회 성공 — 확인 필요(실행 기록 287회 · heartbeat 279회)");
    expect(text).toContain("• 배포: 성공 1 · 실패 1 · 취소 2");
    expect(text).toContain("• 그날 발생한 알림: 3건(P1 1 · P2 2) · 해결 2건");
    expect(text).toContain("• 지금 열린 알림: 1건(P2 1)");
    expect(text).toContain("• 외부 감시: 다운 1건");
    expect(text).not.toContain("조용한 하루");
  });
});

describe("runDigest", () => {
  let db: Client;
  let cleanup: () => void;
  let posts: { url: string; body: Record<string, unknown> }[];
  let slackOk: boolean;

  const fetchImpl: typeof fetch = async (input, init) => {
    posts.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return slackOk ? Response.json({ ok: true, ts: "1.2", channel: "C123" }) : Response.json({ ok: false, error: "channel_not_found" });
  };
  const deps = (now = CRON_AT) => ({
    db,
    targets: [SITE_A],
    slack: { token: "xoxb-test" },
    channel: "#ops-digest",
    now: () => now,
    fetchImpl,
  });

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    posts = [];
    slackOk = true;
  });
  afterEach(() => cleanup());

  it("전날 정리를 한 번만 보낸다", async () => {
    expect(await runDigest(deps())).toEqual({ status: "sent", day: "2026-11-29" });
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ channel: "#ops-digest", text: "ops-bot 아침 정리 · 11/29(일)" });

    expect(await runDigest(deps(new Date(CRON_AT.getTime() + 60_000)))).toEqual({ status: "skipped", day: "2026-11-29" });
    expect(posts).toHaveLength(1);
  });

  it("보내지 못하면 던지고, 다시 실행하면 바로 보낸다", async () => {
    slackOk = false;
    await expect(runDigest(deps())).rejects.toThrow();
    slackOk = true;
    expect(await runDigest(deps())).toEqual({ status: "sent", day: "2026-11-29" });
    expect(posts).toHaveLength(2);
  });

  it("다른 실행이 보내는 중이면 건너뛰고, 10분이 지나면 다시 잡는다", async () => {
    await db.execute({ sql: "INSERT INTO digests (day, claimed_at) VALUES (?, ?)", args: ["2026-11-29", CRON_AT.toISOString()] });
    expect((await runDigest(deps(new Date(CRON_AT.getTime() + 5 * 60_000)))).status).toBe("skipped");
    expect((await runDigest(deps(new Date(CRON_AT.getTime() + 11 * 60_000)))).status).toBe("sent");
  });
});
