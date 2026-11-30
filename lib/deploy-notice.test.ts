import type { Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "./__fixtures__/test-db";
import { listDeployNotices, recordDeploys } from "./incidents";
import { maskCommitTitle } from "./mask";
import {
  DEPLOY_NOTICE_MAX_AGE_MS,
  deliverDeployNotices,
  deployNoticeMessage,
  SEND_INTERVAL_MS,
} from "./report";
import type { Deploy } from "./signal";
import { SlackError, type SlackMessage } from "./slack";
import type { Target } from "./targets";

const at = (time: string) => new Date(`2026-11-30T${time}:00.000Z`);

const TARGET: Target = {
  id: "site-a",
  name: "사이트 A",
  vercel: { projectId: "prj_example", productionBranch: "main" },
  slackChannel: "#ops-a",
  areas: [],
};

function deploy(id: string, overrides: Partial<Deploy> = {}): Deploy {
  return {
    target: "site-a",
    deploymentId: id,
    sha: "0123456789abcdef0123456789abcdef01234567",
    state: "READY",
    createdAt: at("05:59").toISOString(),
    readyAt: at("06:01").toISOString(),
    title: maskCommitTitle("feat: Slack 해결 버튼"),
    link: "https://vercel.com/example/example/abc",
    ...overrides,
  };
}

describe("배포 성공 알림(D23)", () => {
  let db: Client;
  let cleanup: () => void;
  let sent: SlackMessage[];
  let sleeps: number[];
  const post = async (message: SlackMessage) => {
    sent.push(message);
  };
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    sent = [];
    sleeps = [];
  });

  afterEach(() => cleanup());

  describe("deployNoticeMessage", () => {
    it("사이트 채널에 시각·짧은 해시·걸린 시간·커밋 제목·링크를 한 줄로 싣는다", () => {
      const [notice] = [deploy("dpl_1")].map((d) => ({
        deploymentId: d.deploymentId,
        sha: d.sha,
        state: d.state,
        createdAt: d.createdAt,
        readyAt: d.readyAt,
        title: d.title ?? null,
        link: d.link ?? null,
      }));
      const message = deployNoticeMessage(TARGET, notice);
      expect(message.channel).toBe("#ops-a");
      expect(message.text).toBe("[배포][사이트 A] 완료 · 11/30 15:01");
      expect(message.blocks).toEqual([
        {
          type: "section",
          text: {
            type: "mrkdwn",
            verbatim: true,
            text: [
              "*[배포][사이트 A]* 완료 · 11/30 15:01 · `0123456` · 빌드 2분",
              "feat: Slack 해결 버튼",
              "<https://vercel.com/example/example/abc|배포 보기>",
            ].join("\n"),
          },
        },
      ]);
    });

    it("커밋 제목·사이트 이름의 특수 문자를 이스케이프하고, https가 아닌 링크와 없는 값은 뺀다", () => {
      const message = deployNoticeMessage(
        { ...TARGET, name: "<!here> 사이트" },
        {
          deploymentId: "dpl_2",
          sha: null,
          state: "READY",
          createdAt: at("06:00").toISOString(),
          readyAt: at("06:00").toISOString(),
          title: maskCommitTitle("fix: <@U123> & <!channel>"),
          link: "http://vercel.com/x",
        },
      );
      const text = message.blocks[0].type === "section" ? message.blocks[0].text.text : "";
      expect(text).toBe("*[배포][&lt;!here&gt; 사이트]* 완료 · 11/30 15:00 · 빌드 0초\nfix: &lt;@U123&gt; &amp; &lt;!channel&gt;");
      expect(message.text).not.toContain("<!here>");
    });

    it("[리뷰 P3] 이모지를 반으로 자르지 않는다", () => {
      const message = deployNoticeMessage(TARGET, {
        deploymentId: "dpl_4",
        sha: null,
        state: "READY",
        createdAt: at("06:00").toISOString(),
        readyAt: null,
        title: maskCommitTitle(`${"a".repeat(98)}🚀🚀🚀`),
        link: null,
      });
      const text = message.blocks[0].type === "section" ? message.blocks[0].text.text : "";
      expect(text.split("\n")[1]).toBe(`${"a".repeat(98)}🚀…`);
    });

    it("커밋 제목은 100자로 자른다", () => {
      const message = deployNoticeMessage(TARGET, {
        deploymentId: "dpl_3",
        sha: null,
        state: "READY",
        createdAt: at("06:00").toISOString(),
        readyAt: null,
        title: maskCommitTitle(`feat: ${"가".repeat(150)}`),
        link: null,
      });
      const text = message.blocks[0].type === "section" ? message.blocks[0].text.text : "";
      const title = text.split("\n")[1];
      expect(Array.from(title)).toHaveLength(100);
      expect(title.endsWith("…")).toBe(true);
    });
  });

  describe("recordDeploys", () => {
    it("처음 본 배포만 알릴 대상으로 남기고, 다시 읽어도 표시를 바꾸지 않는다", async () => {
      await recordDeploys(db, [deploy("dpl_1", { state: "BUILDING", readyAt: null, title: null })], at("06:00"));
      expect(await listDeployNotices(db, "site-a", 5)).toEqual([]);

      // 빌드가 끝나면 상태·제목이 채워지고 알릴 차례가 된다.
      await recordDeploys(db, [deploy("dpl_1")], at("06:05"));
      expect(await listDeployNotices(db, "site-a", 5)).toEqual([
        {
          deploymentId: "dpl_1",
          sha: "0123456789abcdef0123456789abcdef01234567",
          state: "READY",
          createdAt: at("05:59").toISOString(),
          readyAt: at("06:01").toISOString(),
          title: "feat: Slack 해결 버튼",
          link: "https://vercel.com/example/example/abc",
        },
      ]);
    });
  });

  describe("deliverDeployNotices", () => {
    it("READY가 된 배포를 한 번만 보낸다", async () => {
      await recordDeploys(db, [deploy("dpl_1"), deploy("dpl_2", { createdAt: at("06:00").toISOString() })], at("06:05"));

      const first = await deliverDeployNotices(db, TARGET, at("06:05"), post, { sleep });
      expect(first).toEqual({ sent: 2, skipped: 0, error: null });
      expect(sent.map((m) => m.text)).toEqual([
        "[배포][사이트 A] 완료 · 11/30 15:01",
        "[배포][사이트 A] 완료 · 11/30 15:01",
      ]);
      expect(sleeps).toEqual([SEND_INTERVAL_MS]);

      const second = await deliverDeployNotices(db, TARGET, at("06:10"), post, { sleep });
      expect(second).toEqual({ sent: 0, skipped: 0, error: null });
      expect(sent).toHaveLength(2);
    });

    it("실패·취소된 배포와 2시간 넘게 늦게 읽은 배포는 보내지 않고 끝낸다", async () => {
      const now = at("09:00");
      await recordDeploys(
        db,
        [
          deploy("dpl_error", { state: "ERROR" }),
          deploy("dpl_canceled", { state: "CANCELED" }),
          deploy("dpl_old", { readyAt: new Date(now.getTime() - DEPLOY_NOTICE_MAX_AGE_MS - 1).toISOString() }),
          deploy("dpl_edge", { readyAt: new Date(now.getTime() - DEPLOY_NOTICE_MAX_AGE_MS).toISOString() }),
        ],
        now,
      );
      const result = await deliverDeployNotices(db, TARGET, now, post, { sleep });
      expect(result).toEqual({ sent: 1, skipped: 3, error: null });
      expect(await listDeployNotices(db, "site-a", 5)).toEqual([]);
    });

    it("아직 빌드 중인 배포는 기다린다", async () => {
      await recordDeploys(db, [deploy("dpl_1", { state: "BUILDING", readyAt: null })], at("06:00"));
      expect(await deliverDeployNotices(db, TARGET, at("06:00"), post, { sleep })).toEqual({
        sent: 0,
        skipped: 0,
        error: null,
      });
    });

    it("보내다 실패하면 남겨 두고 멈춘다. 다음 실행이 다시 보낸다", async () => {
      await recordDeploys(db, [deploy("dpl_1"), deploy("dpl_2", { createdAt: at("06:00").toISOString() })], at("06:05"));
      const failure = new SlackError("rate_limit");
      const result = await deliverDeployNotices(
        db,
        TARGET,
        at("06:05"),
        async () => {
          throw failure;
        },
        { sleep },
      );
      expect(result).toEqual({ sent: 0, skipped: 0, error: failure });
      expect(await listDeployNotices(db, "site-a", 5)).toHaveLength(2);

      expect(await deliverDeployNotices(db, TARGET, at("06:10"), post, { sleep })).toMatchObject({ sent: 2 });
    });

    it("실행 예산이 끝나면 새로 보내지 않는다", async () => {
      await recordDeploys(db, [deploy("dpl_1")], at("06:05"));
      const result = await deliverDeployNotices(db, TARGET, at("06:05"), post, { sleep, shouldStop: () => true });
      expect(result.sent).toBe(0);
      expect(result.error).toBeInstanceOf(Error);
      expect(sent).toEqual([]);
    });

    it("다른 사이트의 배포는 건드리지 않는다", async () => {
      await recordDeploys(db, [deploy("dpl_b", { target: "site-b" })], at("06:05"));
      expect(await deliverDeployNotices(db, TARGET, at("06:05"), post, { sleep })).toEqual({
        sent: 0,
        skipped: 0,
        error: null,
      });
      expect(await listDeployNotices(db, "site-b", 5)).toHaveLength(1);
    });
  });
});
