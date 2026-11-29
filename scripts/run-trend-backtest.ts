import { mkdir, rm, writeFile } from "node:fs/promises";
import { runTrendBacktest, trendStrategyDefaults, type TrendStrategyId } from "../src/backtest/trendBacktest";

const ids: TrendStrategyId[] = ["A_BREAKOUT_60", "B_LIMITUP_MIDCAP", "C_PULLBACK_MA10", "D_SIZE_RPS_ROTATION"];
const arg = process.argv[2] ?? "all";
const selected = arg === "all" ? ids : ids.filter(x => x === arg);
if (!selected.length) throw new Error("Usage: bun scripts/run-trend-backtest.ts all|A_BREAKOUT_60|B_LIMITUP_MIDCAP|C_PULLBACK_MA10|D_SIZE_RPS_ROTATION");
const outDir = "data/trend-backtest";
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
const summary: Array<Record<string, unknown>> = [];
for (const strategy of selected) {
  try {
  const result = await runTrendBacktest(strategy);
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
  summary.push({ strategy, status: result.metrics.status, metrics: result.metrics, jsonPath });
  console.log(strategy + ": " + result.metrics.status + ", trades=" + result.metrics.tradeCount + ", report=" + jsonPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = /STRATEGY_NOT_IMPLEMENTED/.test(message) ? "STRATEGY_NOT_IMPLEMENTED" : /趋势回测已阻断/.test(message) ? "BLOCKED" : "ERROR";
    summary.push({ strategy, status, result: "NOT_RUN", error: message });
    console.error(strategy + ": " + status + " — " + message);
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
}, null, 2) + "\n", "utf8");
if (allNotRun) process.exitCode = 1;
