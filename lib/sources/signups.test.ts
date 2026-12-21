import { describe, expect, it } from "vitest";
import { fakeFetch, jsonResponse } from "./__fixtures__/fake-fetch";
import { SourceError } from "./shared";
import { fetchSignupCounts } from "./signups";

const URL_A = "https://site-a.example/api/ops/signup-stats";
const TOKEN = "signup-stats-secret-0123456789abcdef";

function read(responses: Array<Response | Error>) {
  const fetch = fakeFetch(responses);
  return { fetch, result: fetchSignupCounts(URL_A, TOKEN, { fetchImpl: fetch.impl }) };
}

async function failure(responses: Array<Response | Error>): Promise<SourceError> {
  const { result } = read(responses);
  try {
    await result;
  } catch (error) {
    if (error instanceof SourceError) return error;
    throw error;
  }
  throw new Error("실패하지 않았습니다");
}

describe("fetchSignupCounts", () => {
  it("설정한 주소를 비밀로 한 번 읽고 숫자 두 개를 돌려준다", async () => {
    const { fetch, result } = read([jsonResponse({ emailSignups: 3, unconfirmedOver24h: 0 })]);
    expect(await result).toEqual({ emailSignups: 3, unconfirmedOver24h: 0 });
    expect(fetch.urls.map(String)).toEqual([URL_A]);
    expect(fetch.methods).toEqual(["GET"]);
    expect(fetch.authorization).toEqual([`Bearer ${TOKEN}`]);
  });

  it("숫자 말고 다른 칸은 버린다(이메일·이름·id가 섞여 와도 남지 않는다)", async () => {
    const { result } = read([
      jsonResponse({
        emailSignups: 4,
        unconfirmedOver24h: 2,
        emails: ["someone@example.com"],
        users: [{ id: "00000000-0000-0000-0000-000000000001", name: "홍길동" }],
      }),
    ]);
    const counts = await result;
    expect(counts).toEqual({ emailSignups: 4, unconfirmedOver24h: 2 });
    expect(JSON.stringify(counts)).not.toMatch(/example\.com|홍길동|0000-0001/);
  });

  it.each([
    ["빈 객체", {}],
    ["숫자 하나만", { emailSignups: 1 }],
    ["음수", { emailSignups: 1, unconfirmedOver24h: -1 }],
    ["소수", { emailSignups: 1.5, unconfirmedOver24h: 0 }],
    ["미인증이 가입보다 많음", { emailSignups: 1, unconfirmedOver24h: 2 }],
    ["배열", [1, 0]],
    ["null", null],
  ])("형식이 다르면 invalid_response: %s", async (_label, body) => {
    expect((await failure([jsonResponse(body)])).reason).toBe("invalid_response");
  });

  it("JSON이 아니면 invalid_response", async () => {
    expect((await failure([new Response("<html>login</html>")])).reason).toBe("invalid_response");
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [404, "bad_request"],
    [429, "rate_limit"],
    [503, "server"],
  ])("응답 %i은 %s", async (status, reason) => {
    expect(await failure([jsonResponse({ error: "x" }, { status })])).toMatchObject({ reason, status });
  });

  it("연결이 끊기거나 10초 제한에 걸리면 network", async () => {
    expect((await failure([new TypeError("fetch failed")])).reason).toBe("network");
    expect((await failure([new DOMException("signal timed out", "TimeoutError")])).reason).toBe("network");
  });

  it("오류 메시지에 주소·비밀을 담지 않는다", async () => {
    const error = await failure([jsonResponse({}, { status: 500 })]);
    expect(error.message).toBe("signups 수집 실패: server (500)");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("site-a.example");
  });
});
