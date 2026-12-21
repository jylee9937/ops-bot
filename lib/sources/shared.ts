import { z } from "zod";
import type { SignalSource } from "../signal";

// Vercel cron은 재시도가 없고 간혹 빠진다. 마지막 성공 시각보다 더 앞에서부터 다시 읽는다.
export const OVERLAP_MS = 10 * 60_000;
export const FIRST_RUN_LOOKBACK_MS = 60 * 60_000;
export const MAX_PAGES = 5;
const REQUEST_TIMEOUT_MS = 10_000;

/** 외부 요청을 보내는 곳. 알림 출처(SignalSource)에 아침 정리가 읽는 가입 숫자를 더한다. */
export type SourceName = SignalSource | "signups";

export type SourceErrorReason =
  | "auth"
  | "rate_limit"
  | "server"
  | "bad_request"
  | "network"
  | "invalid_response"
  // 쪽 수 상한에 닿아 목록을 다 읽지 못했다. 읽은 만큼은 처리하되 단계는 실패로 남긴다.
  | "incomplete";

/** 출처 하나의 실패. collect가 격리한다. 메시지에 URL·토큰·응답 본문을 넣지 않는다. */
export class SourceError extends Error {
  override name = "SourceError";

  constructor(
    readonly source: SourceName,
    readonly reason: SourceErrorReason,
    readonly status?: number,
  ) {
    super(`${source} 수집 실패: ${reason}${status ? ` (${status})` : ""}`);
  }
}

export type RequestOptions = {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

export type CollectOptions = RequestOptions & {
  cursor: string | null;
  now: Date;
};

function reasonFor(status: number): SourceErrorReason {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "bad_request";
}

/**
 * `redirect: "manual"`이면 리다이렉트를 따라가지 않는다. 3xx는 응답 그대로 실패(bad_request)가 된다.
 * 다른 출처로 가면 fetch가 Authorization을 떼므로 비밀은 새지 않지만, 로그인 화면 같은 엉뚱한 응답을
 * 형식 오류로 남기지 않으려는 것이다.
 */
export async function getJson(
  source: SourceName,
  url: URL,
  token: string,
  { fetchImpl = fetch, signal, redirect }: RequestOptions & { redirect?: RequestRedirect },
): Promise<{ body: unknown; headers: Headers }> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(redirect ? { redirect } : {}),
    });
  } catch {
    throw new SourceError(source, "network");
  }

  if (!response.ok) throw new SourceError(source, reasonFor(response.status), response.status);

  try {
    return { body: await response.json(), headers: response.headers };
  } catch {
    throw new SourceError(source, "invalid_response", response.status);
  }
}

/**
 * 바꾸는 요청 하나(JSON 본문). 실패는 getJson과 같은 SourceError로 알린다.
 * 응답 본문을 JSON으로 읽어 돌려준다. 형식은 부른 쪽이 본다. 읽지 못하면 형식 오류다.
 */
export async function sendJson(
  source: SourceName,
  url: URL,
  token: string,
  method: "PUT",
  payload: unknown,
  { fetchImpl = fetch, signal }: RequestOptions,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new SourceError(source, "network");
  }

  if (!response.ok) throw new SourceError(source, reasonFor(response.status), response.status);

  try {
    return await response.json();
  } catch {
    throw new SourceError(source, "invalid_response", response.status);
  }
}

/** 이번 실행이 읽기 시작할 시각. 커서가 없거나 깨졌으면 첫 실행으로 본다. */
export function windowStart(cursor: string | null, now: Date): Date {
  const parsed = cursor ? Date.parse(cursor) : Number.NaN;
  const base = Number.isNaN(parsed) ? now.getTime() - FIRST_RUN_LOOKBACK_MS : parsed;
  return new Date(base - OVERLAP_MS);
}

// 문서 예시는 숫자를 문자열로 적고 스키마는 number로 적는다. 둘 다 받는다.
export const nonNegativeInt = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .refine((value) => Number.isSafeInteger(value) && value >= 0);

export const isoDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());

export const httpsUrl = z.url({ protocol: /^https$/ });
