import { getStrategyBundle } from "@/lib/services/strategies";
import { db as prisma } from "@/lib/db";
import { cacheGetTtl, cacheSet } from "@/lib/cache";
import { collectVersion } from "@/lib/dataVersion";
import { assembleBayesStrategyViewData } from "@/lib/bayes/assemble";
import type { WinRateBucket } from "@/lib/bayes/empirical-prior";
import { buildJointReturnDraws, type StrategySpec } from "@/lib/bayes/joint-returns";
import { computeTargetWeightFromDraws } from "@/lib/bayes/optimize";
import { scheduleRegimeWeights } from "@/lib/bayes/regime-weight";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const BAYES_DRAWS = 2048;
const NEUTRAL_HYPER = {
  thetaAlphaScale: 1, thetaBetaScale: 1,
  p0AlphaScale: 1, p0BetaScale: 1,
  pFillAlphaScale: 1, pFillBetaScale: 1,
  returnShift: 0, returnScale: 1,
};

/** Convert existing summaries into posterior buckets without changing legacy backtests. */
function buildBayesInputs(bundle: Awaited<ReturnType<typeof getStrategyBundle>>) {
  const buckets: WinRateBucket[] = [];
  const names: Record<string, string> = {};
  const conditionalReturnById = new Map<string, number>();
  const add = (id: string, name: string, wins: number, n: number, returnPct?: number | null) => {
    buckets.push({ id, wins, n });
    names[id] = name;
    if (returnPct !== null && returnPct !== undefined && Number.isFinite(returnPct)) {
      conditionalReturnById.set(id, returnPct / 100);
    }
  };
  for (const row of bundle.promotion) add(`promotion:${row.level}`, `连板晋级 · ${row.level}`, row.promoted, row.n);
  for (const row of bundle.firstBoardTime) add(`first-board:${row.bucket}`, `首板封板时间 · ${row.bucket}`, row.promoted, row.n);
  add("rebound:next-limit-up", "反包 · 次日再涨停", bundle.rebound.nextLimitUp, bundle.rebound.n);
  for (const row of bundle.sentimentTemp) add(`sentiment:${row.bucket}`, `情绪温度 · ${row.bucket}`, row.positiveDays, row.n, row.avgNextLimitAvg);
  for (const row of bundle.sealStrength.buckets) add(`seal-strength:${row.bucket}`, `封单强度 · ${row.bucket}`, row.highOpenN, row.n, row.avgNextClosePremiumPct);
  add("sector-first-seal:first", "题材首封 · 次日高开", bundle.sectorFirstSeal.firstSeal.highOpenSuccesses, bundle.sectorFirstSeal.firstSeal.n, bundle.sectorFirstSeal.firstSeal.avgClosePremiumPct);
  add("sector-first-seal:followers", "题材跟风 · 次日高开", bundle.sectorFirstSeal.followers.highOpenSuccesses, bundle.sectorFirstSeal.followers.n, bundle.sectorFirstSeal.followers.avgClosePremiumPct);
  return { buckets, names, conditionalReturnById };
}

function buildBayesPipeline(bundle: Awaited<ReturnType<typeof getStrategyBundle>>) {
  const { buckets, names, conditionalReturnById } = buildBayesInputs(bundle);
  // Current persisted summaries contain no validated market-regime label.
  // Keep observations UNCLASSIFIED rather than inventing ICE/RECOVERY/WARMING states.
  const assembly = assembleBayesStrategyViewData([{ regime: "UNCLASSIFIED", buckets }], {
    names, minN: 5, credMass: 0.9,
  });
  const fdrById = new Map(assembly.fdr.results.map((row) => [row.id, row]));
  const strategySpecs: StrategySpec[] = assembly.strategies.map((item) => {
    const p0 = fdrById.get(item.id)?.p0 ?? 0.5;
    // p0 uses an explicit 10-observation calibration prior; fill data is absent,
    // so Beta(1,1) is neutral rather than an invented fill-rate estimate.
    const conditionalReturn = conditionalReturnById.get(item.id) ?? 0;
    return {
      id: item.id,
      thetaPrior: { alpha: item.posteriorAlpha, beta: item.posteriorBeta },
      p0Prior: { alpha: 1 + 10 * p0, beta: 1 + 10 * (1 - p0) },
      pFillPrior: { alpha: 1, beta: 1 },
      // Missing conditional-return observations are set to zero, never fabricated.
      conditionalReturn: { sample: () => conditionalReturn },
    };
  });
  const draws = buildJointReturnDraws({
    strategies: strategySpecs, nSamples: BAYES_DRAWS, seed: 0x5eed2026,
    // No calibrated hyperparameter time series exists; share an explicit identity draw.
    sampleHyper: () => ({ ...NEUTRAL_HYPER }),
  });
  const wCap = Math.max(1 / strategySpecs.length, 0.35);
  const optimization = computeTargetWeightFromDraws(draws, { wCap });

  // No independent out-of-sample segment evidence or confirmed regime is persisted.
  // Execute the scheduler in OFF mode only; it must preserve the equal-weight anchor.
  const uniformProbabilities = { ICE: 0.2, RECOVERY: 0.2, WARMING: 0.2, EUPHORIA: 0.2, EXTREME: 0.2 };
  const scheduler = scheduleRegimeWeights({
    dayIndex: 0, regime: "UNCLASSIFIED", probabilities: uniformProbabilities,
    targetWeights: optimization.wStar, independentSegmentSamples: 0,
    targetBeatsEqualWeight: false, eventTriggered: false, t4Triggered: false,
    state: { lastTradeDay: null, lastReviewDay: null, previousWeights: optimization.wEq },
  });
  const missingReturnCount = assembly.strategies.filter((x) => !conditionalReturnById.has(x.id)).length;
  return {
    ...assembly,
    regimeClassification: "UNCLASSIFIED" as const,
    allocationMode: "SHADOW_ONLY" as const,
    optimization: {
      targetWeights: optimization.wStar, equalWeights: optimization.wEq,
      converged: optimization.optimized.converged, fallback: optimization.optimized.fallback,
      iterations: optimization.optimized.iterations, objective: optimization.optimized.objective,
    },
    scheduler: {
      mode: scheduler.mode, weights: scheduler.weights,
      tradeTriggered: scheduler.tradeTriggered, reviewTriggered: scheduler.reviewTriggered,
      reason: scheduler.reason, fallback: scheduler.fallback,
    },
    jointDiagnostics: draws.diagnostics,
    pipelineWarnings: [
      ...(assembly.fdr.fallback ? [`FDR 计算失败，未给出显著性结论：${assembly.fdr.reason??"未知原因"}`] : []),
      "当前数据库汇总没有经过确认的市场 regime 标签，所有桶暂归 UNCLASSIFIED；不推断市场状态。",
      "当前没有独立样本外调仓段，调度器固定为 OFF；不会生成或执行真实交易。",
      "成交率没有可用观测，pFill 使用中性 Beta(1,1)；超参数使用共享单位尺度抽样。",
      `${missingReturnCount} 个战法桶缺少条件收益观测，条件收益按 0 处理，不虚构收益。`,
    ],
  };
}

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

type StrategyResponse = Awaited<ReturnType<typeof buildStrategyResponse>>;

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

async function buildStrategyResponse() {
  const bundle = await getStrategyBundle();
  const bayes = buildBayesPipeline(bundle);
  return { ...bundle, bayes };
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
