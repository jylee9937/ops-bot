import { runCollect } from "@/lib/collect";
import { cronAuth } from "@/lib/cron-auth";
import { EnvError, loadCollectEnv } from "@/lib/env";
import { openDb } from "@/lib/incidents";

// lib/collect의 실행 예산(90초)보다 길게 둔다.
export const maxDuration = 120;

/**
 * Vercel Cron이 5분마다 부른다(`Authorization: Bearer CRON_SECRET`).
 * 응답에는 처리 건수와 단계별 성공 여부만 담는다. incident 내용은 싣지 않는다.
 */
export async function GET(request: Request): Promise<Response> {
  const auth = cronAuth(request.headers.get("authorization"), process.env.CRON_SECRET);
  if (auth === "misconfigured") return new Response(null, { status: 500 });
  if (auth === "unauthorized") return new Response(null, { status: 401 });

  let env;
  try {
    env = loadCollectEnv(process.env);
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    console.error(`[collect] ${error.message}`);
    return Response.json({ error: "config", keys: error.keys }, { status: 500 });
  }

  let db: ReturnType<typeof openDb> | undefined;
  try {
    // 연결을 여는 것도 실패할 수 있다(주소 형식 등). 오류 원문은 로그에 남기지 않는다.
    db = openDb();
    const result = await runCollect({ ...env, db });
    console.info(
      `[collect] ${result.status}${result.lockedBy ? `(${result.lockedBy})` : ""} · 단계 ${result.steps.filter((s) => s.ok).length}/${result.steps.length} 성공 · heartbeat ${result.heartbeat}`,
    );
    return Response.json(result);
  } catch (error) {
    console.error("[collect] 실행 실패", error instanceof Error ? error.name : "unknown");
    return Response.json({ error: "internal" }, { status: 500 });
  } finally {
    db?.close();
  }
}
