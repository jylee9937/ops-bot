import type { Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./__fixtures__/test-db";
import { digestMessage, digestWindow, EXPECTED_DAILY_RUNS, readSignups, runDigest } from "./digest";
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

// 가입 숫자 집계 주소를 둔 사이트
const SITE_S: Target = {
  id: "site-s",
  name: "사이트 S",
  vercel: { projectId: "prj_s", productionBranch: "main" },
  signups: { url: "https://site-s.example/api/ops/signup-stats" },
  slackChannel: "#ops-s",
  areas: [],
};
const SIGNUP_TOKEN = "signup-stats-secret-0123456789abcdef";

// 11/30 08:00 KST = 11/29 23:00 UTC. 정리하는 날은 11/29(KST) = 11/28 15:00 ~ 11/29 15:00 UTC.
const CRON_AT = new Date("2026-11-29T23:00:00.000Z");
const FROM = "2026-11-28T15:00:00.000Z";
const TO = "2026-11-29T15:00:00.000Z";

function blocksText(message: { blocks: { type: string; text?: { text: string } }[] }): string {
  return message.blocks.map((block) => block.text?.text ?? "").join("\n\n");
}

const emptySite = (): DigestStats["sites"][string] => ({
  deploys: { ready: 0, error: 0, canceled: 0 },
  active: { P1: 0, P2: 0, P3: 0 },
  resolved: 0,
  open: { P1: 0, P2: 0, P3: 0 },
  uptimeDown: 0,
});
const ALL_RUNS_OK: DigestStats["runs"] = {
  total: EXPECTED_DAILY_RUNS,
  ok: EXPECTED_DAILY_RUNS,
  heartbeats: EXPECTED_DAILY_RUNS,
};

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
  const empty = emptySite;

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

describe("digestMessage · 이메일 인증", () => {
  const quietStats = (): DigestStats => ({ runs: ALL_RUNS_OK, sites: { "site-s": emptySite() } });

  it("24시간 넘게 미인증이 없으면 줄을 남기고 조용한 하루로 끝낸다", () => {
    const text = blocksText(
      digestMessage("#ops-digest", "2026-11-29", [SITE_S], quietStats(), {
        "site-s": { emailSignups: 3, unconfirmedOver24h: 0 },
      }),
    );
    expect(text).toContain(
      "*사이트 S*\n• 배포: 없음\n• 그날 발생한 알림: 없음 · 해결 0건\n• 지금 열린 알림: 없음\n• 이메일 인증: 최근 7일 가입 3명 · 24시간 넘게 미인증 없음",
    );
    expect(text).toContain("조용한 하루였습니다.");
  });

  it("가입이 없어도 0명으로 적는다(줄이 사라지면 조회가 꺼진 것과 구별할 수 없다)", () => {
    const text = blocksText(
      digestMessage("#ops-digest", "2026-11-29", [SITE_S], quietStats(), {
        "site-s": { emailSignups: 0, unconfirmedOver24h: 0 },
      }),
    );
    expect(text).toContain("• 이메일 인증: 최근 7일 가입 0명 · 24시간 넘게 미인증 없음");
    expect(text).toContain("조용한 하루였습니다.");
  });

  it("미인증이 있으면 사람 수만 적고 조용한 하루를 붙이지 않는다", () => {
    const text = blocksText(
      digestMessage("#ops-digest", "2026-11-29", [SITE_S], quietStats(), {
        "site-s": { emailSignups: 5, unconfirmedOver24h: 2 },
      }),
    );
    expect(text).toContain("• 이메일 인증: 최근 7일 가입 5명 · 24시간 넘게 미인증 2명 — 확인 필요");
    expect(text).not.toContain("조용한 하루");
  });

  it.each([
    ["읽지 못함(null)", { "site-s": null }],
    ["숫자가 아예 없음", {}],
  ])("숫자를 읽지 못하면 그렇게 적고 조용한 하루를 붙이지 않는다: %s", (_label, signups) => {
    const text = blocksText(digestMessage("#ops-digest", "2026-11-29", [SITE_S], quietStats(), signups));
    expect(text).toContain("• 이메일 인증: 숫자를 읽지 못함 — 확인 필요");
    expect(text).not.toContain("조용한 하루");
  });

  it("가입 숫자를 설정하지 않은 사이트에는 줄이 없고 조용한 하루 판단에도 끼지 않는다", () => {
    const text = blocksText(
      digestMessage("#ops-digest", "2026-11-29", [SITE_A], { runs: ALL_RUNS_OK, sites: { "site-a": emptySite() } }),
    );
    expect(text).not.toContain("이메일 인증");
    expect(text).toContain("조용한 하루였습니다.");
  });

  it("사이트의 다른 숫자를 읽지 못해도 이메일 인증 줄은 싣는다", () => {
    const text = blocksText(
      digestMessage("#ops-digest", "2026-11-29", [SITE_S], { runs: ALL_RUNS_OK, sites: {} }, {
        "site-s": { emailSignups: 1, unconfirmedOver24h: 1 },
      }),
    );
    expect(text).toContain("*사이트 S*\n• 숫자를 읽지 못함\n• 이메일 인증: 최근 7일 가입 1명 · 24시간 넘게 미인증 1명 — 확인 필요");
  });
});

describe("readSignups", () => {
  const SITE_S2: Target = { ...SITE_S, id: "site-s2", signups: { url: "https://site-s2.example/api/ops/signup-stats" } };
  let requests: { url: string; authorization: string | null }[];
  let responses: Record<string, () => Response>;
  let errors: ReturnType<typeof vi.spyOn>;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url: url.toString(), authorization: new Headers(init?.headers).get("authorization") });
    const respond = responses[url.hostname];
    if (!respond) throw new TypeError("fetch failed");
    return respond();
  };

  beforeEach(() => {
    requests = [];
    responses = {};
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("가입 숫자를 설정한 사이트만 비밀을 붙여 읽는다", async () => {
    responses["site-s.example"] = () => Response.json({ emailSignups: 2, unconfirmedOver24h: 0 });
    expect(await readSignups([SITE_A, SITE_S], SIGNUP_TOKEN, { fetchImpl })).toEqual({
      "site-s": { emailSignups: 2, unconfirmedOver24h: 0 },
    });
    expect(requests).toEqual([{ url: "https://site-s.example/api/ops/signup-stats", authorization: `Bearer ${SIGNUP_TOKEN}` }]);
  });

  it("설정한 사이트가 없으면 아무 데도 묻지 않는다", async () => {
    expect(await readSignups([SITE_A, SITE_B], SIGNUP_TOKEN, { fetchImpl })).toEqual({});
    expect(requests).toEqual([]);
  });

  it("비밀이 없으면 묻지 않고 null로 두며, 변수 이름만 로그에 남긴다", async () => {
    expect(await readSignups([SITE_S], null, { fetchImpl })).toEqual({ "site-s": null });
    expect(requests).toEqual([]);
    expect(errors).toHaveBeenCalledWith("[digest] site-s 가입 숫자: SIGNUP_STATS_TOKEN을 확인하세요");
  });

  it("한 사이트가 실패해도 던지지 않고 다른 사이트는 읽는다. 로그에는 이유만 남긴다", async () => {
    responses["site-s.example"] = () => Response.json({ error: "down" }, { status: 503 });
    responses["site-s2.example"] = () => Response.json({ emailSignups: 1, unconfirmedOver24h: 1 });
    expect(await readSignups([SITE_S, SITE_S2], SIGNUP_TOKEN, { fetchImpl })).toEqual({
      "site-s": null,
      "site-s2": { emailSignups: 1, unconfirmedOver24h: 1 },
    });
    expect(errors).toHaveBeenCalledWith("[digest] site-s 가입 숫자 실패: server (503)");
    const logged = errors.mock.calls.flat().join("\n");
    expect(logged).not.toContain(SIGNUP_TOKEN);
    expect(logged).not.toContain("site-s.example");
  });

  it.each([
    ["연결 끊김", () => {
      throw new TypeError("fetch failed");
    }, "network"],
    ["형식 오류", () => Response.json({ emailSignups: "많음" }), "invalid_response"],
    ["인증 오류", () => Response.json({}, { status: 401 }), "auth (401)"],
    ["리다이렉트", () => new Response(null, { status: 302, headers: { Location: "/login" } }), "bad_request (302)"],
  ])("실패하면 null: %s", async (_label, respond, reason) => {
    responses["site-s.example"] = respond;
    expect(await readSignups([SITE_S], SIGNUP_TOKEN, { fetchImpl })).toEqual({ "site-s": null });
    expect(errors).toHaveBeenCalledWith(`[digest] site-s 가입 숫자 실패: ${reason}`);
  });
});

describe("runDigest", () => {
  let db: Client;
  let cleanup: () => void;
  let posts: { url: string; body: Record<string, unknown> }[];
  let slackOk: boolean;
  let signupRequests: string[];
  let signupResponse: () => Response;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "slack.com") {
      signupRequests.push(new Headers(init?.headers).get("authorization") ?? "");
      return signupResponse();
    }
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
  const postedText = (index = 0) =>
    (posts[index].body.blocks as { text: { text: string } }[]).map((block) => block.text.text).join("\n\n");

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    posts = [];
    slackOk = true;
    signupRequests = [];
    signupResponse = () => Response.json({ emailSignups: 0, unconfirmedOver24h: 0 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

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

  it("가입 숫자를 함께 읽어 싣는다. 비밀은 사이트에만 보내고 Slack에는 싣지 않는다", async () => {
    signupResponse = () => Response.json({ emailSignups: 3, unconfirmedOver24h: 1 });
    expect(await runDigest({ ...deps(), targets: [SITE_A, SITE_S], signupStatsToken: SIGNUP_TOKEN })).toMatchObject({ status: "sent" });
    expect(signupRequests).toEqual([`Bearer ${SIGNUP_TOKEN}`]);
    expect(posts).toHaveLength(1);
    expect(postedText()).toContain("• 이메일 인증: 최근 7일 가입 3명 · 24시간 넘게 미인증 1명 — 확인 필요");
    expect(JSON.stringify(posts[0].body)).not.toContain(SIGNUP_TOKEN);
  });

  it.each([
    ["서버 오류", () => Response.json({}, { status: 500 })],
    ["연결 끊김", () => {
      throw new TypeError("fetch failed");
    }],
    ["시간 초과", () => {
      throw new DOMException("signal timed out", "TimeoutError");
    }],
    ["형식 오류", () => new Response("<html></html>")],
  ])("가입 숫자를 읽지 못해도 정리는 보낸다: %s", async (_label, respond) => {
    signupResponse = respond;
    expect(await runDigest({ ...deps(), targets: [SITE_S], signupStatsToken: SIGNUP_TOKEN })).toMatchObject({ status: "sent" });
    expect(posts).toHaveLength(1);
    expect(postedText()).toContain("• 이메일 인증: 숫자를 읽지 못함 — 확인 필요");
  });

  it("비밀이 없으면 사이트에 묻지 않고 정리는 보낸다", async () => {
    expect(await runDigest({ ...deps(), targets: [SITE_S] })).toMatchObject({ status: "sent" });
    expect(signupRequests).toEqual([]);
    expect(postedText()).toContain("• 이메일 인증: 숫자를 읽지 못함 — 확인 필요");
  });

  it("응답에 이메일·이름이 섞여 와도 Slack에는 숫자만 실린다", async () => {
    signupResponse = () =>
      Response.json({ emailSignups: 2, unconfirmedOver24h: 1, emails: ["someone@example.com"], names: ["홍길동"] });
    await runDigest({ ...deps(), targets: [SITE_S], signupStatsToken: SIGNUP_TOKEN });
    const body = JSON.stringify(posts[0].body);
    expect(body).toContain("24시간 넘게 미인증 1명");
    expect(body).not.toContain("someone@example.com");
    expect(body).not.toContain("홍길동");
  });

  it("다른 실행이 보내는 중이면 건너뛰고, 10분이 지나면 다시 잡는다", async () => {
    await db.execute({ sql: "INSERT INTO digests (day, claimed_at) VALUES (?, ?)", args: ["2026-11-29", CRON_AT.toISOString()] });
    expect((await runDigest(deps(new Date(CRON_AT.getTime() + 5 * 60_000)))).status).toBe("skipped");
    expect((await runDigest(deps(new Date(CRON_AT.getTime() + 11 * 60_000)))).status).toBe("sent");
  });
});
