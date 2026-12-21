import { z } from "zod";
import { getJson, nonNegativeInt, SourceError, type RequestOptions } from "./shared";

/**
 * 사이트가 돌려주는 이메일 가입 숫자. 기간은 사이트가 고정한다(최근 7일 가입자, 그중 가입 후 24시간 넘게 미인증).
 * ops-bot은 기간을 보내지 않는다. 좁은 기간을 거듭 물어 특정인의 가입 시각을 알아내지 못하게 하려는 것이다.
 */
export type SignupCounts = {
  emailSignups: number;
  unconfirmedOver24h: number;
};

/** 아침 정리가 표시하는 기간. 사이트 집계 주소의 약속과 같아야 한다. */
export const SIGNUP_WINDOW_DAYS = 7;

// 숫자 두 칸만 받는다. 다른 칸은 읽지 않고 버린다(이메일·이름·회원 id가 섞여 와도 ops-bot에 남지 않는다).
const countsSchema = z
  .object({
    emailSignups: nonNegativeInt,
    unconfirmedOver24h: nonNegativeInt,
  })
  .refine((counts) => counts.unconfirmedOver24h <= counts.emailSignups);

/**
 * 집계 주소를 한 번 읽는다. 실패는 SourceError로 던진다(10초 제한). 메시지에 주소·비밀·응답 본문을 넣지 않는다.
 * 리다이렉트는 따라가지 않는다: 주소가 바뀌었거나 로그인 화면으로 보내면 `bad_request (3xx)`로 남는다.
 */
export async function fetchSignupCounts(
  url: string,
  token: string,
  request: RequestOptions = {},
): Promise<SignupCounts> {
  const { body } = await getJson("signups", new URL(url), token, { ...request, redirect: "manual" });
  const parsed = countsSchema.safeParse(body);
  if (!parsed.success) throw new SourceError("signups", "invalid_response");
  return { emailSignups: parsed.data.emailSignups, unconfirmedOver24h: parsed.data.unconfirmedOver24h };
}
