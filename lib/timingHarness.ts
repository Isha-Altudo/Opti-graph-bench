import { NextResponse } from "next/server";
import { QUERIES, type QueryName } from "@/lib/queries";

type Fetcher = (
  query: string,
  variables: Record<string, unknown>,
  cache: boolean,
) => Promise<{ data: unknown; bytes: number }>;

export async function runHarness(
  request: Request,
  fetcher: Fetcher,
  path: string,
) {
  const searchParams = new URL(request.url).searchParams;

  const name = (searchParams.get("query") ?? "simple") as QueryName;

  const config = QUERIES[name];

  if (!config) {
    return NextResponse.json(
      { error: `Unknown query "${name}"` },
      { status: 400 },
    );
  }

  const cacheParam = searchParams.get("cache") ?? "false";

  if (cacheParam !== "true" && cacheParam !== "false") {
    return NextResponse.json(
      { error: `Invalid cache "${cacheParam}" (use true or false)` },
      { status: 400 },
    );
  }

  const cache = cacheParam === "true";

  const payloadParam = searchParams.get("payload") ?? "0";

  if (payloadParam !== "0" && payloadParam !== "1") {
    return NextResponse.json(
      { error: `Invalid payload "${payloadParam}" (use 0 or 1)` },
      { status: 400 },
    );
  }

  const includePayload = payloadParam === "1";

  const start = performance.now();

  try {
    const { data, bytes } = await fetcher(
      config.query,
      config.variables,
      cache,
    );

    const ms = performance.now() - start;

    // Same value as the body's `ms`, exposed as a header so DebugBear can
    // read it per request (its request log includes response headers).
    return NextResponse.json(
      {
        path,
        query: name,
        cache,
        ms,
        bytes,
        ...(includePayload ? { data } : {}),
      },
      {
        headers: {
          "Server-Timing": `upstream;dur=${ms.toFixed(2)}`,
        },
      },
    );
  } catch (e) {
    return NextResponse.json(
      {
        path,
        query: name,
        error: e instanceof Error ? e.message : String(e),
      },
      { status: 500 },
    );
  }
}