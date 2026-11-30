import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "@/lib/__fixtures__/test-db";
import { GET } from "./route";

const SECRET = "test-cron-secret-0123456789";
const TARGETS = [
  {
    id: "site-a",
    name: "사이트 A",
    vercel: { projectId: "prj_a", productionBranch: "main" },
    slackChannel: "#ops-a",
  },
];

const call = (authorization?: string) =>
  GET(new Request("http://localhost/api/cron/digest", { headers: authorization ? { authorization } : {} }));

describe("GET /api/cron/digest", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let slack: { channel?: string; text?: string }[];

  beforeEach(async () => {
    db = await createTestDb();
    slack = [];
    vi.stubEnv("CRON_SECRET", SECRET);
    vi.stubEnv("TURSO_DATABASE_URL", db.url);
    vi.stubEnv("TURSO_AUTH_TOKEN", "");
    vi.stubEnv("OPS_TARGETS", JSON.stringify(TARGETS));
    vi.stubEnv("VERCEL_TEAM_ID", "team_test");
    vi.stubEnv("VERCEL_TOKEN", "vercel-secret-value");
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-slack-secret-value");
    vi.stubEnv("SLACK_OWNER_USER_ID", "U0OWNER1");
    vi.stubEnv("SLACK_DIGEST_CHANNEL", "#ops-digest");
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname !== "slack.com") throw new Error(`예상하지 못한 요청: ${url.hostname}`);
      slack.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true, ts: "1.2", channel: "C123" });
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    db.cleanup();
  });

  it("비밀이 틀리면 401, 없으면 500이고 아무것도 보내지 않는다", async () => {
    expect((await call("Bearer wrong")).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "");
    expect((await call(`Bearer ${SECRET}`)).status).toBe(500);
    expect(slack).toEqual([]);
  });

  it("전날 정리를 아침 정리 채널로 한 번 보낸다", async () => {
    const first = await call(`Bearer ${SECRET}`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "sent" });
    expect(slack).toHaveLength(1);
    expect(slack[0]).toMatchObject({ channel: "#ops-digest" });
    expect(slack[0].text).toMatch(/^ops-bot 아침 정리 · \d{2}\/\d{2}\(.\)$/);

    expect(await (await call(`Bearer ${SECRET}`)).json()).toMatchObject({ status: "skipped" });
    expect(slack).toHaveLength(1);
  });

  it("채널이 없으면 보내지 않고 disabled로 답한다", async () => {
    vi.stubEnv("SLACK_DIGEST_CHANNEL", "");
    expect(await (await call(`Bearer ${SECRET}`)).json()).toEqual({ status: "disabled" });
    expect(slack).toEqual([]);
  });

  it("채널 형식이 틀리면 변수 이름만 알린다", async () => {
    vi.stubEnv("SLACK_DIGEST_CHANNEL", "ops digest");
    const response = await call(`Bearer ${SECRET}`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "config", keys: ["SLACK_DIGEST_CHANNEL"] });
  });
});
