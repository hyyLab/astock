// DB-free smoke test for the trend engine: runs A/C/D under both presets on a deterministic
// synthetic market, checks determinism and that metrics are well-formed.
// Usage: bun scripts/test-trend-synthetic.ts
import { buildSyntheticTrendData } from "./lib/syntheticTrendData";
import { runTrendBacktestOnData, trendStrategyPresets, type TrendPresetId } from "../src/backtest/trendBacktest";

const data = buildSyntheticTrendData({ stocks: 300, seed: 11 });
let failures = 0;
for (const preset of Object.keys(trendStrategyPresets) as TrendPresetId[]) {
  for (const s of ["A_BREAKOUT_60", "C_PULLBACK_MA10", "D_SIZE_RPS_ROTATION"] as const) {
    const o = trendStrategyPresets[preset][s] ?? {};
    const a = runTrendBacktestOnData(data, s, o), b = runTrendBacktestOnData(data, s, o);
    const deterministic = JSON.stringify(a.metrics) === JSON.stringify(b.metrics);
    const sane = a.equityCurve.length === data.dates.length && a.trades.every(t => Number.isFinite(t.netReturn) && t.holdingDays >= 1);
    if (!deterministic || !sane) failures++;
    console.log(`${preset.padEnd(9)} ${s.padEnd(20)} trades=${String(a.metrics.tradeCount).padStart(3)} total=${a.metrics.totalReturnPct.toFixed(2)}% deterministic=${deterministic} sane=${sane}`);
  }
}
if (failures) { console.error(failures + " check(s) failed"); process.exitCode = 1; } else console.log("all checks passed");
