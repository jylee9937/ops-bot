import { reasonOf } from "@/lib/collect";
import { cronAuth } from "@/lib/cron-auth";
import { runDigest } from "@/lib/digest";
import { EnvError, loadCollectEnv, loadDigestChannel, loadSignupStatsToken } from "@/lib/env";
import { openDb } from "@/lib/incidents";

export const maxDuration = 60;

/**
 * Vercel Cron이 매일 08:00 KST(UTC 23:00)에 부른다(D24). 전날 정리를 `SLACK_DIGEST_CHANNEL`로 보낸다.
 * 채널이 없으면 보내지 않고 그렇다고만 답한다. 응답에는 날짜와 결과만 담는다.
 */
export async function GET(request: Request): Promise<Response> {
  const auth = cronAuth(request.headers.get("authorization"), process.env.CRON_SECRET);
  if (auth === "misconfigured") return new Response(null, { status: 500 });
  if (auth === "unauthorized") return new Response(null, { status: 401 });

  let env;
  let channel;
  try {
    env = loadCollectEnv(process.env);
    channel = loadDigestChannel(process.env);
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    console.error(`[digest] ${error.message}`);
    return Response.json({ error: "config", keys: error.keys }, { status: 500 });
  }
  if (!channel) {
    console.info("[digest] SLACK_DIGEST_CHANNEL이 없어 보내지 않음");
    return Response.json({ status: "disabled" });
  }

  let db: ReturnType<typeof openDb> | undefined;
  try {
    db = openDb();
    const result = await runDigest({
      db,
      targets: env.targets,
      slack: env.slack,
      channel,
      // 없거나 틀려도 정리는 보낸다. 그 사이트의 이메일 인증 줄만 '숫자를 읽지 못함'이 된다.
      signupStatsToken: loadSignupStatsToken(process.env),
    });
    console.info(`[digest] ${result.day} ${result.status}`);
    return Response.json(result);
  } catch (error) {
    console.error(`[digest] 보내지 못함: ${reasonOf(error)}`);
    return Response.json({ error: "internal" }, { status: 500 });
  } finally {
    db?.close();
  }
}
