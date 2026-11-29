import { runTrendBacktest } from "../src/backtest/trendBacktest";

const strategy = (process.argv[2] ?? "A_BREAKOUT_60") as "A_BREAKOUT_60" | "B_LIMITUP_MIDCAP";
if (strategy !== "A_BREAKOUT_60" && strategy !== "B_LIMITUP_MIDCAP") {
  throw new Error("Usage: bun scripts/run-trend-backtest.ts A_BREAKOUT_60|B_LIMITUP_MIDCAP");
}
const result = await runTrendBacktest(strategy);
console.log(JSON.stringify(result, null, 2));
