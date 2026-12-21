import { describe, expect, it } from "vitest";
import { parseTargets, TargetsConfigError } from "./targets";

const site = {
  id: "site-a",
  name: "Site A",
  vercel: { projectId: "prj_a", productionBranch: "main" },
  sentry: { project: "site-a-prod" },
  slackChannel: "#ops-site-a",
  areas: [{ name: "인증", severity: "P1", match: ["auth"] }],
};

describe("parseTargets", () => {
  it("설정을 읽고 Sentry 환경 기본값을 production으로 채운다", () => {
    const [target] = parseTargets(JSON.stringify([site]));

    expect(target.sentry).toEqual({
      project: "site-a-prod",
      environment: "production",
    });
    expect(target.areas[0].severity).toBe("P1");
  });

  it("외부 감시 호스트를 읽는다(선택)", () => {
    const [withHosts, without] = parseTargets(
      JSON.stringify([{ ...site, uptime: { hosts: ["www.site-a.example"] } }, { ...site, id: "site-b" }]),
    );
    expect(withHosts.uptime).toEqual({ hosts: ["www.site-a.example"] });
    expect(without.uptime).toBeUndefined();
  });

  it("가입 숫자 집계 주소를 읽는다(선택, https만)", () => {
    const [withSignups, without] = parseTargets(
      JSON.stringify([
        { ...site, signups: { url: "https://www.site-a.example/api/ops/signup-stats" } },
        { ...site, id: "site-b" },
      ]),
    );
    expect(withSignups.signups).toEqual({ url: "https://www.site-a.example/api/ops/signup-stats" });
    expect(without.signups).toBeUndefined();
  });

  it.each([
    ["http", { url: "http://www.site-a.example/api/ops/signup-stats" }],
    ["주소 아님", { url: "site-a.example/api" }],
    ["주소 없음", {}],
  ])("가입 숫자 집계 주소를 거부한다: %s", (_label, signups) => {
    expect(() => parseTargets(JSON.stringify([{ ...site, signups }]))).toThrow(TargetsConfigError);
  });

  it.each([
    ["빈 목록", []],
    ["대문자", ["WWW.SITE-A.EXAMPLE"]],
    ["주소 전체", ["https://site-a.example/"]],
    ["점 없는 이름", ["localhost"]],
  ])("외부 감시 호스트를 거부한다: %s", (_label, hosts) => {
    expect(() => parseTargets(JSON.stringify([{ ...site, uptime: { hosts } }]))).toThrow(TargetsConfigError);
  });

  it("Sentry가 없는 사이트를 허용한다", () => {
    const withoutSentry = { ...site, id: "site-b", sentry: undefined };

    const targets = parseTargets(JSON.stringify([site, withoutSentry]));

    expect(targets[1].sentry).toBeUndefined();
  });

  it.each([
    ["값이 없음", undefined],
    ["JSON이 아님", "{nope"],
    ["빈 목록", "[]"],
    ["id 형식 오류", JSON.stringify([{ ...site, id: "Site A" }])],
    ["채널 형식 오류", JSON.stringify([{ ...site, slackChannel: "ops" }])],
    [
      "없는 등급",
      JSON.stringify([
        { ...site, areas: [{ name: "인증", severity: "P9", match: ["auth"] }] },
      ]),
    ],
    ["중복 id", JSON.stringify([site, site])],
  ])("거부한다: %s", (_label, raw) => {
    expect(() => parseTargets(raw)).toThrow(TargetsConfigError);
  });
});
