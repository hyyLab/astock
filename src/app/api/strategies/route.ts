import { cacheSet } from "@/lib/cache";
import { buildStrategyResponse, type StrategyResponse } from "@/lib/services/strategyBuild";
import {
  createProductionReadDeps, readStrategy, withReadMeta,
} from "@/lib/services/strategyRead";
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

/** 受控现算被 cooldown / abandoned cap 拒绝：沿用旧实现的 503（不是 504 超时）。 */
class ComputeRejectError extends Error {
  constructor(
    readonly body: Record<string, unknown>,
    readonly headers: Record<string, string> = {},
  ) {
    super("strategies compute rejected");
    this.name = "ComputeRejectError";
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

/**
 * C3：读路径改为「Snapshot READY → stale(schemaVersion=CURRENT) → 受控现算」。
 * 三级读取、异常分类、缓存纪律（stale 绝不写目标 key 缓存）、fallback 埋点
 * 全部在 strategyRead.ts；这里只负责 HTTP 编排与受控现算的 40s / cooldown /
 * abandon 机制（startBuild 及上面的常量/函数体保持原样，未改口径）。
 *
 * 只有「快照不存在」才会调 startBuild；PG 连接失败/超时直接 503 或旧缓存，
 * 绝不回退全量现算（条款 6，防 DB 挂时继续打 DB 回到 40s 挂死老路）。
 */
export async function GET() {
  const requestStartedAt = Date.now();
  try {
    // Drop expired cooldown entries (keys are versioned, so the map would otherwise grow forever).
    for (const [k, until] of cooldownUntil) if (until <= Date.now()) cooldownUntil.delete(k);

    const deps = await createProductionReadDeps((key) => {
      // 受控现算入口：沿用既有 40s 硬超时 / cooldown / abandoned cap 机制。
      // cooldown 与 cap 的检查在此处执行，与旧实现的 GET 语义一致。
      const cooldownMs = (cooldownUntil.get(key) ?? 0) - Date.now();
      if (cooldownMs > 0) {
        console.warn("[strategies] cooldown reject", { key, retryAfterMs: cooldownMs, elapsedMs: Date.now() - requestStartedAt });
        throw new ComputeRejectError(
          { error: "策略构建超时，冷却中", retryAfterMs: cooldownMs },
          { "Retry-After": String(Math.ceil(cooldownMs / 1000)) },
        );
      }
      if ((abandonedBuilds.get(key) ?? 0) >= MAX_ABANDONED_BUILDS_PER_KEY) {
        console.warn("[strategies] abandoned cap reject", { key, abandoned: abandonedBuilds.get(key), elapsedMs: Date.now() - requestStartedAt });
        throw new ComputeRejectError({ error: "后台仍有超时构建，暂不重建" });
      }
      let entry = inFlight.get(key);
      const reused = entry !== undefined;
      if (!entry) entry = startBuild(key);
      console.info("[strategies] await build", { key, reused, remainingMs: Math.max(0, entry.startedAt + BUILD_TIMEOUT_MS - Date.now()) });
      return entry.promise;
    });

    const result = await readStrategy(deps);
    if (result.kind === "unavailable") {
      console.error("[strategies] PG unavailable → 503（不回退全量现算）", {
        key: result.key, errorKind: result.errorKind, elapsedMs: Date.now() - requestStartedAt,
      });
      return NextResponse.json(
        { error: result.error ?? "策略快照数据源不可用", errorKind: result.errorKind },
        { status: 503, headers: { "x-strategies-source": "unavailable", "Cache-Control": "no-store" } },
      );
    }

    const meta = result.meta;
    const headers: Record<string, string> = {
      "x-strategies-source": meta?.source ?? "unknown",
    };
    if (meta?.payloadBytes !== undefined) headers["x-strategies-payload-bytes"] = String(meta.payloadBytes);
    // stale 结果不进目标 key 的内存缓存（条款 15），也禁止 HTTP 中间层缓存。
    if (meta?.stale) headers["Cache-Control"] = "no-store";
    console.info("[strategies] request done", {
      key: result.key, source: meta?.source, fallback: meta?.fallback,
      payloadBytes: meta?.payloadBytes, cacheTtlMs: CACHE_TTL_MS,
      elapsedMs: Date.now() - requestStartedAt,
    });
    return NextResponse.json(withReadMeta(result), { status: result.status, headers });
  } catch (e) {
    if (e instanceof ComputeRejectError) {
      return NextResponse.json(e.body, { status: 503, headers: { "Cache-Control": "no-store", ...e.headers } });
    }
    if (e instanceof BuildTimeoutError) {
      // Cleanup already happened once in entry.promise.finally; all waiters land here together.
      console.warn("[strategies] request timeout", { key: e.key, buildElapsedMs: e.elapsedMs, requestElapsedMs: Date.now() - requestStartedAt });
      return NextResponse.json({ error: "策略构建超时", buildElapsedMs: e.elapsedMs }, { status: 504 });
    }
    console.error("[strategies] request error", { elapsedMs: Date.now() - requestStartedAt, error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: e instanceof Error ? e.message : "未知错误" }, { status: 500 });
  }
}
