import { createHash, timingSafeEqual } from "node:crypto";

/** 길이가 달라도 같은 시간이 걸리게 해시끼리 비교한다. */
function sameSecret(received: string | null, expected: string): boolean {
  if (!received) return false;
  const a = createHash("sha256").update(received).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Vercel Cron 요청인지 본다(`Authorization: Bearer CRON_SECRET`).
 * 비밀이 없거나 짧으면 설정 오류다(누구나 부를 수 있게 열어 두지 않는다).
 */
export function cronAuth(authorization: string | null, secret: string | undefined): "ok" | "unauthorized" | "misconfigured" {
  if (!secret || secret.length < 16) return "misconfigured";
  return sameSecret(authorization, `Bearer ${secret}`) ? "ok" : "unauthorized";
}
