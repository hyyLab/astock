// ============================================================
// C2a 验收 8：抽离前后 payload 逐字段一致性。
//
// A. 文本级：从 git 里的 e53bb94 版 route.ts 抽出 BAYES_DRAWS/NEUTRAL_HYPER/
//    buildBayesInputs/buildBayesPipeline/buildStrategyResponse 原文，与抽离后的
//    strategyBuild.ts 对应段落逐字符比对（只把 `export ` 前缀归一化掉）。
// B. 运行时级：把同一份合成 bundle 喂给「legacy 逐字副本」与「抽离后的
//    buildBayesPipeline」，用 canonical JSON 做逐字段 deep diff，要求空 diff。
//
// 用法：bun scripts/dev/test-c2a-payload.ts
// 不需要 DATABASE_URL（不调 getStrategyBundle / Prisma）。
// ============================================================

export {};

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mock } from "bun:test";
import type * as StrategyBuildModule from "../../src/lib/services/strategyBuild";
import { assembleBayesStrategyViewData } from "../../src/lib/bayes/assemble";
import type { WinRateBucket } from "../../src/lib/bayes/empirical-prior";
import { buildJointReturnDraws, type StrategySpec } from "../../src/lib/bayes/joint-returns";
import { computeTargetWeightFromDraws } from "../../src/lib/bayes/optimize";
import { scheduleRegimeWeights } from "../../src/lib/bayes/regime-weight";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LEGACY_REF = "e53bb94:src/app/api/strategies/route.ts";
const NEW_FILE = resolve(ROOT, "src/lib/services/strategyBuild.ts");

// 本脚本不查库，但 strategyBuild.ts → strategies.ts → db.ts 会在模块初始化时
// new PrismaClient()。沙盒/CI 未装 @prisma/client 时用一个空壳拦掉，保证
// 「纯计算一致性」测试可以在无依赖环境跑；真机有真实包时 mock 同样无害。
const anyFn: unknown = () => ({});
const PrismaStub = new Proxy({} as Record<string, unknown>, { get: () => anyFn });
mock.module("@prisma/client", () => ({
  PrismaClient: class { constructor(_opts?: unknown) { void _opts; } },
  Prisma: PrismaStub,
}));
const { buildBayesPipeline: extractedBuildBayesPipeline } = await import(
  "../../src/lib/services/strategyBuild"
);

let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}

const legacyRoute = execFileSync("git", ["show", LEGACY_REF], { cwd: ROOT, encoding: "utf8" });
const newSource = readFileSync(NEW_FILE, "utf8");

/** 从 marker 起截取到花括号配平的函数/表达式块末尾。 */
function extractBlock(text: string, startMarker: string): string {
  const start = text.indexOf(startMarker);
  if (start < 0) throw new Error(`找不到起点: ${startMarker}`);
  const brace = text.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  throw new Error(`花括号未配平: ${startMarker}`);
}

function normalize(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/^export (async )?function /gm, "$1function ")
    .split("\n").map((l) => l.trimEnd()).join("\n")
    .trim();
}

// ---------- A. 文本级逐字比对 ----------
const legacyCore = legacyRoute.slice(
  legacyRoute.indexOf("const BAYES_DRAWS = 2048;"),
  legacyRoute.indexOf("\n// The key carries asOf"),
);
const newCore = newSource.slice(
  newSource.indexOf("const BAYES_DRAWS = 2048;"),
  newSource.indexOf("\nexport async function buildStrategyResponse"),
);
const coreEqual = normalize(legacyCore) === normalize(newCore);
check(coreEqual, "BAYES_DRAWS/NEUTRAL_HYPER/buildBayesInputs/buildBayesPipeline 逐字符一致（抽离未改口径）");

const legacyBuildFn = extractBlock(legacyRoute, "async function buildStrategyResponse()");
const newBuildFn = extractBlock(newSource, "export async function buildStrategyResponse()");
check(
  normalize(legacyBuildFn) === normalize(newBuildFn),
  "buildStrategyResponse() 逐字符一致（日期来源/字段顺序未改）",
);
check(
  /seed:\s*0x5eed2026/.test(newCore) && /nSamples:\s*BAYES_DRAWS/.test(newCore),
  "随机种子 0x5eed2026 / BAYES_DRAWS=2048 保持不变",
);

// C2a 的边界断言：抽离三段时 route.ts 其余部分一字未改。
// C3 起 route.ts 按裁决条款 6/9/15/21 改造读路径（Snapshot → stale → 受控现算），
// 因此这里对「C2c 交付基线 3387c26」比对，守护的仍是「C2a 抽离未动
// 40s/504/503/cooldown/abandon 机制」这一历史事实；C3 之后这些机制仍在，
// 由 scripts/dev/test-c3.ts 的文本级断言守护。断言条数不变（6 条）。
const C2C_ROUTE_REF = "3387c26:src/app/api/strategies/route.ts";
const currentRoute = execFileSync("git", ["show", C2C_ROUTE_REF], { cwd: ROOT, encoding: "utf8" });
function routeRest(text: string): string {
  let t = text.slice(text.indexOf('export const dynamic = "force-dynamic";'));
  const cs = t.indexOf("const BAYES_DRAWS = 2048;");
  if (cs >= 0) t = t.slice(0, cs) + t.slice(t.indexOf("// The key carries asOf"));
  t = t.replace(/type StrategyResponse = Awaited<ReturnType<typeof buildStrategyResponse>>;\n\n/, "");
  const bs = t.indexOf("async function buildStrategyResponse() {");
  if (bs >= 0) t = t.slice(0, bs) + t.slice(t.indexOf("\nfunction startBuild(", bs) + 1);
  return normalize(t);
}
const restEqual = routeRest(legacyRoute) === routeRest(currentRoute);
check(restEqual, "C2a 抽离边界：route.ts 在 C2c 基线里除抽离段外逐字未变（40s/504/503/cooldown/abandon 逻辑零改动）");
if (!restEqual) {
  const a = routeRest(legacyRoute).split("\n"), b = routeRest(currentRoute).split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) console.log(`  route diff L${i + 1}: legacy=${JSON.stringify(a[i])} new=${JSON.stringify(b[i])}`);
  }
}

if (!coreEqual) {
  const a = normalize(legacyCore).split("\n");
  const b = normalize(newCore).split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) console.log(`  diff line ${i + 1}: legacy=${JSON.stringify(a[i])} new=${JSON.stringify(b[i])}`);
  }
}

// ---------- B. 运行时逐字段 deep diff ----------
// 下面是 e53bb94 版 route.ts:22-107 的逐字副本（仅去掉 route.ts 的 import 行，
// 因为本文件已在文件头 import 同样的模块）。用于证明抽离没有改变任何输出。
const LEGACY_BAYES_DRAWS = 2048;
const LEGACY_NEUTRAL_HYPER = {
  thetaAlphaScale: 1, thetaBetaScale: 1,
  p0AlphaScale: 1, p0BetaScale: 1,
  pFillAlphaScale: 1, pFillBetaScale: 1,
  returnShift: 0, returnScale: 1,
};

type LegacyBundle = Parameters<typeof StrategyBuildModule.buildBayesPipeline>[0];

function legacyBuildBayesInputs(bundle: LegacyBundle) {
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

function legacyBuildBayesPipeline(bundle: LegacyBundle) {
  const { buckets, names, conditionalReturnById } = legacyBuildBayesInputs(bundle);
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
    strategies: strategySpecs, nSamples: LEGACY_BAYES_DRAWS, seed: 0x5eed2026,
    // No calibrated hyperparameter time series exists; share an explicit identity draw.
    sampleHyper: () => ({ ...LEGACY_NEUTRAL_HYPER }),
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

function canonical(v: unknown): unknown {
  if (typeof v === "number") return Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : `__${String(v)}__`;
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const c = canonical((v as Record<string, unknown>)[k]);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return v;
}

const syntheticBundle = {
  asOf: "2026-12-03",
  dayCount: 300,
  sampleCount: 120,
  promotion: [
    { level: "1进2", promoted: 12, n: 40 },
    { level: "2进3", promoted: 7, n: 25 },
    { level: "3进4", promoted: 3, n: 14 },
  ],
  firstBoardTime: [
    { bucket: "09:30-10:00", promoted: 9, n: 30 },
    { bucket: "10:00-11:30", promoted: 5, n: 22 },
    { bucket: "13:00-15:00", promoted: 2, n: 18 },
  ],
  rebound: { nextLimitUp: 6, n: 28 },
  sentimentTemp: [
    { bucket: "冰点", positiveDays: 3, n: 20, avgNextLimitAvg: 1.2 },
    { bucket: "回暖", positiveDays: 8, n: 24, avgNextLimitAvg: 2.1 },
    { bucket: "亢奋", positiveDays: 11, n: 26, avgNextLimitAvg: -0.4 },
  ],
  sealStrength: {
    buckets: [
      { bucket: "弱", highOpenN: 4, n: 21, avgNextClosePremiumPct: 0.5 },
      { bucket: "中", highOpenN: 9, n: 27, avgNextClosePremiumPct: 1.4 },
      { bucket: "强", highOpenN: 13, n: 29, avgNextClosePremiumPct: 2.8 },
    ],
  },
  sectorFirstSeal: {
    firstSeal: { highOpenSuccesses: 10, n: 23, avgClosePremiumPct: 1.9 },
    followers: { highOpenSuccesses: 5, n: 19, avgClosePremiumPct: 0.3 },
  },
} as unknown as LegacyBundle;

const legacyPayload = legacyBuildBayesPipeline(syntheticBundle);
const extractedPayload = extractedBuildBayesPipeline(syntheticBundle);
const left = JSON.stringify(canonical(legacyPayload), null, 2).split("\n");
const right = JSON.stringify(canonical(extractedPayload), null, 2).split("\n");
const diffLines: string[] = [];
for (let i = 0; i < Math.max(left.length, right.length); i++) {
  if (left[i] !== right[i]) {
    diffLines.push(`L${i + 1}: -${JSON.stringify(left[i])} +${JSON.stringify(right[i])}`);
  }
}
check(diffLines.length === 0, `运行时逐字段 deep diff 为空（左侧 ${left.length} 行 / 右侧 ${right.length} 行）`);
check(
  Object.keys(canonical(extractedPayload) as object).sort().join(",") ===
    Object.keys(canonical(legacyPayload) as object).sort().join(","),
  "顶层字段集合一致（含 jointDiagnostics / optimization / scheduler / pipelineWarnings）",
);

console.log("\n--- diff 证据 ---");
console.log(diffLines.length === 0 ? "(空 diff：legacy 与抽离版本逐字段完全一致)" : diffLines.join("\n"));
console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) process.exit(1);
console.log("C2a PAYLOAD CONSISTENCY OK");
