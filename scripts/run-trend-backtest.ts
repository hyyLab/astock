import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { assertBacktestCoverage, loadTrendData, resolveParams, runTrendBacktest, runTrendBacktestOnData, trendStrategyDefaults, trendStrategyPresets, type TrendDataSet, type TrendPresetId, type TrendStrategyId, type TrendMetrics } from "../src/backtest/trendBacktest";
import { correlateSeries, type CorrelationRow, type DailyPoint } from "../src/backtest/strategyCorrelation";

// Usage: bun scripts/run-trend-backtest.ts [all|<STRATEGY_ID>] [--preset baseline|optimized] [--end YYYY-MM-DD] [--cap-fallback]
//                                          [--set key=value ...] [--set STRATEGY.key=value ...] [--tag name] [--no-correlation]
//   --set           override one parameter on top of the preset, e.g. --set capMin=30e8, --set capMin=0 (no floor),
//                   --set A_BREAKOUT_60.regimeBreadthMin=0 (ablation). Unprefixed keys apply to every strategy that has them.
//   --tag           suffix for the output folder so variants do not overwrite each other (required when --set is used)
//   --end           run the standard 220-day window ending on that date (multi-regime validation over DailyBarAll's 5 years)
//   --cap-fallback  estimate missing float caps by price-scaling the nearest known cap (needed for old windows; flagged in notes)
const ids: TrendStrategyId[] = ["A_BREAKOUT_60", "B_LIMITUP_MIDCAP", "C_PULLBACK_MA10", "D_SIZE_RPS_ROTATION"];
const argv = process.argv.slice(2);
const presetIdx = argv.indexOf("--preset");
const preset = (presetIdx >= 0 ? argv[presetIdx + 1] : "baseline") as TrendPresetId;
if (!(preset in trendStrategyPresets)) throw new Error("Unknown preset " + preset + "; expected " + Object.keys(trendStrategyPresets).join("|"));
const endIdx = argv.indexOf("--end");
const endDate = endIdx >= 0 ? argv[endIdx + 1] : undefined;
if (endDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new Error("--end expects YYYY-MM-DD");
const capFallback = argv.includes("--cap-fallback");
const tagIdx = argv.indexOf("--tag");
const tag = tagIdx >= 0 ? argv[tagIdx + 1] : undefined;
const setIdx = argv.flatMap((x, i) => (x === "--set" ? [i] : []));
const sets = setIdx.map(i => {
  const m = /^(?:([A-Z0-9_]+)\.)?([A-Za-z0-9_]+)=(.+)$/.exec(argv[i + 1] ?? "");
  const v = m ? Number(m[3]) : NaN;
  if (!m || !Number.isFinite(v)) throw new Error("--set expects key=number or STRATEGY.key=number, got " + argv[i + 1]);
  return { strategy: m[1] as TrendStrategyId | undefined, key: m[2], value: v };
});
if (sets.length && !tag) throw new Error("--set changes results; add --tag <name> so the output does not overwrite another run");
if (tag !== undefined && !/^[A-Za-z0-9_.-]+$/.test(tag)) throw new Error("--tag may only contain letters, digits, _ . -");
const valueIdx = new Set([presetIdx, endIdx, tagIdx, ...setIdx].filter(i => i >= 0).map(i => i + 1));
const arg = argv.filter((x, i) => !x.startsWith("--") && !valueIdx.has(i))[0] ?? "all";
const selected = arg === "all" ? ids : ids.filter(x => x === arg);
if (!selected.length) throw new Error("Usage: bun scripts/run-trend-backtest.ts all|A_BREAKOUT_60|B_LIMITUP_MIDCAP|C_PULLBACK_MA10|D_SIZE_RPS_ROTATION [--preset baseline|optimized]");
const withCorrelation = !argv.includes("--no-correlation");
// Baseline keeps the historical output path; other presets get their own folder so both can be compared.
// --end windows get their own folder too, e.g. data/trend-backtest-optimized-end2024-06-28.
const windowSuffix = (endDate ? "-end" + endDate : "") + (capFallback ? "-capest" : "");
const variantSuffix = tag ? "-" + tag : "";
const baselineDir = "data/trend-backtest" + windowSuffix;
const outDir = (preset === "baseline" ? "data/trend-backtest" : "data/trend-backtest-" + preset) + windowSuffix + variantSuffix;
/** preset layer + --set overrides; unprefixed keys only apply where the strategy already has that parameter. */
function overridesFor(strategy: TrendStrategyId): Record<string, number> {
  const out: Record<string, number> = { ...(trendStrategyPresets[preset][strategy] ?? {}) };
  const known = resolveParams(strategy, out);
  for (const s of sets) if (s.strategy ? s.strategy === strategy : s.key in known) out[s.key] = s.value;
  return out;
}
// Load the window once for all strategies (was once per strategy).
let dataSet: TrendDataSet | null = null;
// Historical windows may predate DailyStock caps by years, so the back-fill horizon is widened (≈5 years).
const getData = async () => (dataSet ??= await loadTrendData({ endDate, capFallback, capBackfillMaxBars: capFallback ? 1300 : undefined }));
const curves = new Map<TrendStrategyId, DailyPoint[]>();
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
const summary: Array<Record<string, unknown>> = [];
for (const strategy of selected) {
  try {
  const overrides = overridesFor(strategy);
  // B throws STRATEGY_NOT_IMPLEMENTED before touching the DB; others share one loaded window + the same coverage gate.
  const result = strategy === "B_LIMITUP_MIDCAP" ? await runTrendBacktest(strategy, overrides)
    : await getData().then(data => { assertBacktestCoverage(data.coverage); return runTrendBacktestOnData(data, strategy, overrides); });
  curves.set(strategy, result.equityCurve.map(x => ({ tradeDate: x.tradeDate, ret: x.dailyReturn })));
  const jsonPath = outDir + "/" + strategy + ".json";
  await writeFile(jsonPath, JSON.stringify(result, null, 2) + "\n", "utf8");
  const csv = [
    "tradeDate,activeStocks,barStocks,capStocks,themeStocks,stageAvailable,barCoverage,capCoverage,dataGap",
    ...result.coverage.map(x => [x.tradeDate,x.activeStocks,x.barStocks,x.capStocks,x.themeStocks,x.stageAvailable,x.barCoverage.toFixed(4),x.capCoverage.toFixed(4),x.dataGap].join(",")),
  ].join("\n") + "\n";
  await writeFile(outDir + "/" + strategy + "-coverage.csv", csv, "utf8");
  const md = [
    "# " + strategy,
    "",
    "- As of: " + result.asOf,
    "- Data versions: " + (result.fieldVersions.join(", ") || "unknown"),
    "- Status: " + result.metrics.status,
    "- Preset: " + preset + (sets.length ? " + --set " + sets.map(x => (x.strategy ? x.strategy + "." : "") + x.key + "=" + x.value).join(" ") : "") + " — params: " + JSON.stringify(resolveParams(strategy, overridesFor(strategy))),
    "- Window: " + result.metrics.startDate + " → " + result.metrics.endDate + (endDate ? " (--end " + endDate + ")" : " (latest)") + (capFallback ? " · caps estimated where missing (--cap-fallback)" : ""),
    "",
    "## Core metrics",
    "",
    "| Metric | Value |",
    "|---|---:|",
    ...Object.entries(result.metrics).filter(([k]) => !["marketCapGroups","stageGroups","exitReasonGroups"].includes(k)).map(([k,v]) => "| " + k + " | " + (v === null ? "N/A" : String(v)) + " |"),
    "",
    "## Market stages",
    "",
    "| Stage | Trades | Win rate | Avg net return | Annualized | MDD | Status |",
    "|---|---:|---:|---:|---:|---:|---|",
    ...result.metrics.stageGroups.map(x => "| "+x.stage+" | "+x.trades+" | "+(x.winRatePct===null?"N/A":x.winRatePct.toFixed(2)+"%")+" | "+(x.averageReturnPct===null?"N/A":x.averageReturnPct.toFixed(2)+"%")+" | "+(x.annualizedReturnPct===null?"N/A":x.annualizedReturnPct.toFixed(2)+"%")+" | "+(x.maxDrawdownPct===null?"N/A":x.maxDrawdownPct.toFixed(2)+"%")+" | "+x.status+" |"),
    "",
    "## Market regimes (牛 / 震荡 / 熊)",
    "",
    result.regimeDefinition ?? "",
    "",
    "| Regime | Days | Return | Annualized | MDD | Trades | Win rate | Avg net return | Status |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---|",
    ...(result.regimeGroups ?? []).map(x => "| "+x.regime+" | "+x.days+" | "+x.totalReturnPct.toFixed(2)+"% | "+(x.annualizedReturnPct===null?"N/A":x.annualizedReturnPct.toFixed(2)+"%")+" | "+(x.maxDrawdownPct===null?"N/A":x.maxDrawdownPct.toFixed(2)+"%")+" | "+x.trades+" | "+(x.winRatePct===null?"N/A":x.winRatePct.toFixed(2)+"%")+" | "+(x.averageReturnPct===null?"N/A":x.averageReturnPct.toFixed(2)+"%")+" | "+x.status+" |"),
    "",
    "## Market-cap groups",
    "",
    "| Group | Trades | Win rate | Avg net return | MDD | Calmar | Status |",
    "|---|---:|---:|---:|---:|---:|---|",
    ...result.metrics.marketCapGroups.map(x => "| "+x.group+" | "+x.trades+" | "+(x.winRatePct===null?"N/A":x.winRatePct.toFixed(2)+"%")+" | "+(x.averageReturnPct===null?"N/A":x.averageReturnPct.toFixed(2)+"%")+" | "+(x.maxDrawdownPct===null?"N/A":x.maxDrawdownPct.toFixed(2)+"%")+" | "+(x.calmar===null?"N/A":x.calmar.toFixed(3))+" | "+x.status+" |"),
    "",
    "## Parameter sensitivity (±20%)",
    "",
    "| Parameter | Base | -20% status / Calmar | +20% status / Calmar |",
    "|---|---:|---:|---:|",
    ...result.sensitivity.map(x => "| "+x.parameter+" | "+x.base+" | "+x.minus20.status+" / "+(x.minus20.calmar===null?"N/A":x.minus20.calmar.toFixed(3))+" | "+x.plus20.status+" / "+(x.plus20.calmar===null?"N/A":x.plus20.calmar.toFixed(3))+" |"),
    "",
    "## Cost / slippage sensitivity",
    "",
    "| Round-trip fee | Slippage per side | Status | Annualized | MDD | Calmar |",
    "|---:|---:|---|---:|---:|---:|",
    ...result.frictionSensitivity.map(x => "| "+(x.feeRate*100).toFixed(2)+"% | "+(x.slippageRate*10000).toFixed(0)+"bp | "+x.metrics.status+" | "+(x.metrics.annualizedReturnPct===null?"N/A":x.metrics.annualizedReturnPct.toFixed(2)+"%")+" | "+(x.metrics.maxDrawdownPct===null?"N/A":x.metrics.maxDrawdownPct.toFixed(2)+"%")+" | "+(x.metrics.calmar===null?"N/A":x.metrics.calmar.toFixed(3))+" |"),
    "",
    "## Exit reasons",
    "",
    "| Reason | Trades | Win rate | Avg net return |",
    "|---|---:|---:|---:|",
    ...result.metrics.exitReasonGroups.map(x => "| "+x.reason+" | "+x.trades+" | "+x.winRatePct.toFixed(2)+"% | "+x.averageReturnPct.toFixed(2)+"% |"),
    "",
    "## Coverage / caveats",
    "",
    "- data_gap days: " + result.coverage.filter(x => x.dataGap).length,
    "- Calendar trading days: " + result.metrics.tradingDays,
    "- Valid trading days: " + result.metrics.validTradingDays,
    ...result.notes.map(x => "- "+x),
    "",
    "- Daily coverage CSV: " + strategy + "-coverage.csv",
    "- Full result JSON: " + strategy + ".json",
    "",
  ].join("\n");
  await writeFile(outDir + "/" + strategy + ".md", md, "utf8");
  summary.push({ strategy, status: result.metrics.status, metrics: result.metrics, regimeGroups: result.regimeGroups, jsonPath });
  console.log(strategy + ": " + result.metrics.status + ", trades=" + result.metrics.tradeCount + ", report=" + jsonPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = /STRATEGY_NOT_IMPLEMENTED/.test(message) ? "STRATEGY_NOT_IMPLEMENTED" : /趋势回测已阻断/.test(message) ? "BLOCKED" : "ERROR";
    summary.push({ strategy, status, result: "NOT_RUN", error: message });
    console.error(strategy + ": " + status + " — " + message);
  }
}
// ---------- 打板 vs 趋势 相关性（验收项：互补性） ----------
let correlation: { rows: CorrelationRow[]; sealDays: Record<string, number> } | { error: string } | null = null;
if (withCorrelation && curves.size) {
  try {
    const [{ getSealStrengthBacktest }, { getSectorFirstSealBundle }] = await Promise.all([
      import("../src/lib/services/strategySealStrength"), import("../src/lib/services/strategySectorFirstSeal")]);
    const [seal, sector] = await Promise.all([getSealStrengthBacktest(), getSectorFirstSealBundle()]);
    const toPts = (xs?: Array<{ tradeDate: string; returnPct: number }>) => (xs ?? []).map(x => ({ tradeDate: x.tradeDate, ret: x.returnPct / 100 }));
    const shortLine: Array<[string, DailyPoint[]]> = [
      ["封单强度Q4", toPts(seal.buckets[3]?.dailyReturns)], ["封单强度Q1", toPts(seal.buckets[0]?.dailyReturns)],
      ["题材首封", toPts(sector.firstSeal.dailyReturns)], ["题材跟风", toPts(sector.followers.dailyReturns)],
    ];
    const rows: CorrelationRow[] = [];
    for (const [trend, pts] of curves) {
      const calendar = pts.map(p => p.tradeDate);
      for (const [name, sp] of shortLine) rows.push(correlateSeries(trend, pts, name, sp, calendar));
    }
    correlation = { rows, sealDays: Object.fromEntries(shortLine.map(([n, sp]) => [n, sp.length])) };
    const f = (x: number | null, d = 3) => x === null ? "N/A" : x.toFixed(d);
    await writeFile(outDir + "/correlation.json", JSON.stringify(correlation, null, 2) + "\n", "utf8");
    await writeFile(outDir + "/correlation.md", [
      "# 打板 vs 趋势：相关性与回撤重合度", "",
      "日收益口径：趋势=组合净值日收益（空仓为0）；打板=按T+1日期聚合的等权收盘溢价（无信号日为0）。回撤阈值 5%。", "",
      "| 趋势 | 打板 | 交易日 | 同时有仓日 | Pearson(全) | Pearson(同时有仓) | Spearman | 回撤重合Jaccard | 趋势最差10%日打板均值 | 结论 |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|---|",
      ...rows.map(r => `| ${r.a} | ${r.b} | ${r.days} | ${r.activeDays} | ${f(r.pearsonAll)} | ${f(r.pearsonActive)} | ${f(r.spearmanAll)} | ${f(r.overlapJaccard)} | ${r.bOnAWorstDecileAvg === null ? "N/A" : (r.bOnAWorstDecileAvg * 100).toFixed(2) + "%"} | ${r.verdict} |`),
      "",
    ].join("\n"), "utf8");
    console.log("correlation: " + rows.length + " pairs → " + outDir + "/correlation.md");
  } catch (error) {
    correlation = { error: error instanceof Error ? error.message : String(error) };
    console.error("correlation: ERROR — " + correlation.error);
  }
}

// ---------- 与基线对比（仅非 baseline 预设，且 data/trend-backtest/summary.json 存在时） ----------
type CmpRow = { strategy: string; metric: string; baseline: number | null; candidate: number | null; change: string; flag: string };
let comparison: CmpRow[] | null = null;
if (outDir !== baselineDir) {
  try {
    const base = JSON.parse(await readFile(baselineDir + "/summary.json", "utf8")) as { strategies: Array<{ strategy: string; metrics?: TrendMetrics }> };
    const keys: Array<[keyof TrendMetrics, boolean]> = [["annualizedReturnPct", true], ["maxDrawdownPct", true], ["calmar", true], ["sharpe", true], ["winRatePct", true], ["profitLossRatio", true], ["turnoverPct", false], ["tradeCount", false]];
    comparison = [];
    for (const row of summary) {
      const cand = row.metrics as TrendMetrics | undefined, b = base.strategies.find(x => x.strategy === row.strategy)?.metrics;
      if (!cand || !b) continue;
      for (const [k, higherBetter] of keys) {
        const bv = b[k] as number | null, cv = cand[k] as number | null;
        const change = bv === null || cv === null ? "N/A" : (cv - bv >= 0 ? "+" : "") + (cv - bv).toFixed(3);
        const worse = bv !== null && cv !== null && higherBetter && (k === "calmar" ? (bv > 0 ? cv < bv * 0.9 : cv < bv - Math.abs(bv) * 0.1) : cv < bv);
        comparison.push({ strategy: String(row.strategy), metric: String(k), baseline: bv, candidate: cv, change, flag: k === "calmar" && worse ? "Calmar 下降超 10%：必须解释或回退" : worse ? "变差" : "" });
      }
    }
    await writeFile(outDir + "/compare-vs-baseline.md", ["# " + preset + variantSuffix + " vs baseline", "", "| Strategy | Metric | Baseline | " + preset + " | Δ | Flag |", "|---|---|---:|---:|---:|---|",
      ...comparison.map(r => `| ${r.strategy} | ${r.metric} | ${r.baseline ?? "N/A"} | ${r.candidate ?? "N/A"} | ${r.change} | ${r.flag} |`), ""].join("\n"), "utf8");
    console.log("comparison → " + outDir + "/compare-vs-baseline.md");
  } catch {
    console.warn("comparison skipped: run the baseline for the same window first so " + baselineDir + "/summary.json exists");
  }
}

const completedCount = summary.filter(x => x.status === "OK" || x.status === "INSUFFICIENT_DATA").length;
const failureCount = summary.length - completedCount;
const allNotRun = summary.every(x => ["BLOCKED", "ERROR", "STRATEGY_NOT_IMPLEMENTED"].includes(String(x.status)));
await writeFile(outDir + "/summary.json", JSON.stringify({
  status: failureCount ? (completedCount ? "PARTIAL_OR_BLOCKED" : "BLOCKED") : (summary.some(x => x.status === "INSUFFICIENT_DATA") ? "COMPLETED_WITH_INSUFFICIENT_DATA" : "OK"),
  failureCount,
  strategies: summary,
  defaults: trendStrategyDefaults,
  preset,
  window: { endDate: endDate ?? null, capFallback },
  params: Object.fromEntries(selected.map(s => [s, resolveParams(s, overridesFor(s))])),
  overrides: sets,
  tag: tag ?? null,
  correlation,
  comparison,
}, null, 2) + "\n", "utf8");
if (allNotRun) process.exitCode = 1;
