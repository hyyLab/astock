import { mkdir, writeFile } from "node:fs/promises";
import { runTrendBacktest, trendStrategyDefaults, type TrendStrategyId } from "../src/backtest/trendBacktest";

const ids: TrendStrategyId[] = ["A_BREAKOUT_60", "B_LIMITUP_MIDCAP", "C_PULLBACK_MA10", "D_SIZE_RPS_ROTATION"];
const arg = process.argv[2] ?? "all";
const selected = arg === "all" ? ids : ids.filter(x => x === arg);
if (!selected.length) throw new Error("Usage: bun scripts/run-trend-backtest.ts all|A_BREAKOUT_60|B_LIMITUP_MIDCAP|C_PULLBACK_MA10|D_SIZE_RPS_ROTATION");
const outDir = "data/trend-backtest";
await mkdir(outDir, { recursive: true });
const summary: unknown[] = [];
for (const strategy of selected) {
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
    "## Exit reasons",
    "",
    "| Reason | Trades | Win rate | Avg net return |",
    "|---|---:|---:|---:|",
    ...result.metrics.exitReasonGroups.map(x => "| "+x.reason+" | "+x.trades+" | "+x.winRatePct.toFixed(2)+"% | "+x.averageReturnPct.toFixed(2)+"% |"),
    "",
    "## Coverage / caveats",
    "",
    ...result.notes.map(x => "- "+x),
    "",
    "- Daily coverage CSV: " + strategy + "-coverage.csv",
    "- Full result JSON: " + strategy + ".json",
    "",
  ].join("\n");
  await writeFile(outDir + "/" + strategy + ".md", md, "utf8");
  summary.push({ strategy, metrics: result.metrics, jsonPath });
  console.log(strategy + ": " + result.metrics.status + ", trades=" + result.metrics.tradeCount + ", report=" + jsonPath);
}
await writeFile(outDir + "/summary.json", JSON.stringify({ strategies: summary, defaults: trendStrategyDefaults }, null, 2) + "\n", "utf8");
