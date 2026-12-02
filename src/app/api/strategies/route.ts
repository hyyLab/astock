import { db as prisma } from "@/lib/db";
import { cacheGetTtl, cacheSet } from "@/lib/cache";
import { collectVersion } from "@/lib/dataVersion";
import { buildStrategyResponse, type StrategyResponse } from "@/lib/services/strategyBuild";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// The key carries asOf + collect version, so new or re-collected data always misses the cache;
// the TTL only bounds edits made outside the collector (e.g. manual theme re-tagging scripts).
// Three independent knobs (do not tie request latency to cache freshness):
//   CACHE_TTL_MS  - how long a *successful* result stays fresh
//   BUILD_TIMEOUT_MS - hard deadline for one build, shared by every GET waiting on it
//   RETRY_COOLDOWN_MS - quiet period after a timeout before a rebuild is allowed
const CACHE_TTL_MS = 5 * 60_000;
// Normal builds take a few seconds (see [strategies] shared/pair SQL logs). 40s leaves
// generous headroom, stays inside the 30-45s band and is well below the cache TTL.
const BUILD_TIMEOUT_MS = 40_000;
const RETRY_COOLDOWN_MS = 10_000;
// Promise.race does NOT cancel the underlying SQL. Cap how many timed-out-but-still-running
// builds may exist per key, otherwise repeated timeouts pile up unbounded background queries.
const MAX_ABANDONED_BUILDS_PER_KEY = 1;

interface BuildEntry {
  startedAt: number;
  timedOut: boolean;
  rawSettled: boolean;
  countedAsAbandoned: boolean;
  promise: Promise<StrategyResponse>;
}

const inFlight = new Map<string, BuildEntry>();
const cooldownUntil = new Map<string, number>();
const abandonedBuilds = new Map<string, number>();

class BuildTimeoutError extends Error {
  constructor(readonly key: string, readonly elapsedMs: number) {
    super(`strategies build timed out after ${elapsedMs}ms`);
    this.name = "BuildTimeoutError";
  }
}

function startBuild(key: string): BuildEntry {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const entry: BuildEntry = {
    startedAt, timedOut: false, rawSettled: false, countedAsAbandoned: false,
    promise: undefined as unknown as Promise<StrategyResponse>,
  };
  console.info("[strategies] build start", { key, buildTimeoutMs: BUILD_TIMEOUT_MS });

  const raw = buildStrategyResponse();
  // Only successful results are cached; a rejected build never writes to the store.
  const settled = raw.then(
    (data) => {
      console.info("[strategies] build done", { key, elapsedMs: Date.now() - startedAt, ok: true, timedOut: entry.timedOut });
      cacheSet(key, data);
      return data;
    },
    (e) => {
      console.error("[strategies] build failed", { key, elapsedMs: Date.now() - startedAt, error: e instanceof Error ? e.message : String(e) });
      throw e;
    },
  );

  // Runs when the *underlying* build really finishes (possibly long after a timeout).
  // Identity check: a stale build completing late must not delete a newer entry.
  void settled.finally(() => {
    if (timer) clearTimeout(timer);
    entry.rawSettled = true;
    if (inFlight.get(key) === entry) inFlight.delete(key);
    if (entry.countedAsAbandoned) {
      entry.countedAsAbandoned = false;
      const remaining = Math.max(0, (abandonedBuilds.get(key) ?? 0) - 1);
      if (remaining === 0) abandonedBuilds.delete(key);
      else abandonedBuilds.set(key, remaining);
      console.info("[strategies] abandoned build settled", { key, elapsedMs: Date.now() - startedAt, remaining });
    }
  }).catch(() => undefined);

  const deadline = new Promise<StrategyResponse>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (entry.rawSettled) return; // build finished in the same tick: never report a false timeout
      entry.timedOut = true;
      console.warn("[strategies] build timeout", { key, elapsedMs: Date.now() - startedAt, buildTimeoutMs: BUILD_TIMEOUT_MS });
      reject(new BuildTimeoutError(key, Date.now() - startedAt));
    }, BUILD_TIMEOUT_MS);
  });

  // One shared race promise: every GET waiting on this entry ends at the same deadline.
  entry.promise = Promise.race([settled, deadline]).finally(() => {
    if (!entry.timedOut) return;
    // Timeout cleanup runs exactly once (one promise, one settle).
    if (inFlight.get(key) === entry) inFlight.delete(key);
    cooldownUntil.set(key, Date.now() + RETRY_COOLDOWN_MS);
    // abandon != cancel: the SQL keeps running, so count it until the raw build settles.
    if (!entry.rawSettled) {
      entry.countedAsAbandoned = true;
      abandonedBuilds.set(key, (abandonedBuilds.get(key) ?? 0) + 1);
    }
    console.warn("[strategies] cooldown", { key, retryCooldownMs: RETRY_COOLDOWN_MS, abandoned: abandonedBuilds.get(key) ?? 0 });
  });
  void entry.promise.catch(() => undefined); // no waiter left => no unhandled rejection
  inFlight.set(key, entry);
  return entry;
}

export async function GET() {
  const requestStartedAt = Date.now();
  try {
    const asOfStartedAt = Date.now();
    const [latest, version] = await Promise.all([
      prisma.boardHistory.findFirst({ orderBy: { tradeDate: "desc" }, select: { tradeDate: true } }),
      collectVersion(),
    ]);
    const asOf = latest?.tradeDate ?? "";
    console.info("[strategies] asOf SQL", { elapsedMs: Date.now() - asOfStartedAt, returnedRows: latest ? 1 : 0, asOf });
    // v1 keyed on asOf only: a same-day re-collection (17:35 rerun, 10-day backfill) kept old numbers for the TTL.
    const key = "strategies:v2:" + asOf + ":" + version;

    // cachedTtl only stores resolved values, but read/write explicitly here so a
    // late-finishing abandoned build can never be mistaken for a pending cache entry.
    const hit = cacheGetTtl<StrategyResponse>(key, CACHE_TTL_MS);
    if (hit !== null) {
      console.info("[strategies] cache hit", { key, elapsedMs: Date.now() - requestStartedAt });
      return NextResponse.json(hit);
    }

    // Drop expired cooldown entries (keys are versioned, so the map would otherwise grow forever).
    for (const [k, until] of cooldownUntil) if (until <= Date.now()) cooldownUntil.delete(k);
    const cooldownMs = (cooldownUntil.get(key) ?? 0) - Date.now();
    if (cooldownMs > 0) {
      console.warn("[strategies] cooldown reject", { key, retryAfterMs: cooldownMs, elapsedMs: Date.now() - requestStartedAt });
      return NextResponse.json(
        { error: "策略构建超时，冷却中", retryAfterMs: cooldownMs },
        { status: 503, headers: { "Retry-After": String(Math.ceil(cooldownMs / 1000)) } },
      );
    }

    let entry = inFlight.get(key);
    const reused = entry !== undefined;
    if (!entry) {
      if ((abandonedBuilds.get(key) ?? 0) >= MAX_ABANDONED_BUILDS_PER_KEY) {
        console.warn("[strategies] abandoned cap reject", { key, abandoned: abandonedBuilds.get(key), elapsedMs: Date.now() - requestStartedAt });
        return NextResponse.json({ error: "后台仍有超时构建，暂不重建" }, { status: 503 });
      }
      entry = startBuild(key);
    }
    console.info("[strategies] await build", { key, reused, remainingMs: Math.max(0, entry.startedAt + BUILD_TIMEOUT_MS - Date.now()) });
    const response = await entry.promise;
    console.info("[strategies] request done", { key, reused, elapsedMs: Date.now() - requestStartedAt });
    return NextResponse.json(response);
  } catch (e) {
    if (e instanceof BuildTimeoutError) {
      // Cleanup already happened once in entry.promise.finally; all waiters land here together.
      console.warn("[strategies] request timeout", { key: e.key, buildElapsedMs: e.elapsedMs, requestElapsedMs: Date.now() - requestStartedAt });
      return NextResponse.json({ error: "策略构建超时", buildElapsedMs: e.elapsedMs }, { status: 504 });
    }
    console.error("[strategies] request error", { elapsedMs: Date.now() - requestStartedAt, error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: e instanceof Error ? e.message : "未知错误" }, { status: 500 });
  }
}
