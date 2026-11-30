/** 정해 둔 응답을 차례로 돌려주고, 받은 요청을 기록한다. */
export function fakeFetch(responses: Array<Response | Error>) {
  const urls: URL[] = [];
  const authorization: Array<string | null> = [];
  const methods: string[] = [];
  // JSON 본문은 파싱해서, 없으면 undefined로 남긴다.
  const bodies: unknown[] = [];

  const impl: typeof fetch = async (input, init) => {
    urls.push(new URL(String(input)));
    authorization.push(new Headers(init?.headers).get("authorization"));
    methods.push(init?.method ?? "GET");
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    if (init?.signal?.aborted) throw init.signal.reason;

    const next = responses.shift();
    if (!next) throw new Error("예상하지 못한 요청");
    if (next instanceof Error) throw next;
    return next;
  };

  return { impl, urls, authorization, methods, bodies };
}

export function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), init);
}
