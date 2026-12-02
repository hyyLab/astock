// Merge several backtest windows / presets into one table for multi-regime acceptance.
// Usage: bun scripts/summarize-trend-windows.ts   (reads every data/trend-backtest*/summary.json)
// Output: data/trend-backtest-windows.md
import { readdir, readFile, writeFile } from "node:fs/promises";
import type { RegimeGroup, TrendMetrics } from "../src/backtest/trendBacktest";

type Summary = { preset?: string; window?: { endDate: string | null; capFallback: boolean }; strategies: Array<{ strategy: string; status: string; metrics?: TrendMetrics; regimeGroups?: RegimeGroup[] }> };
const dirs = (await readdir("data", { withFileTypes: true })).filter(d => d.isDirectory() && d.name.startsWith("trend-backtest")).map(d => d.name).sort();
const runs: Array<{ dir: string; preset: string; end: string; s: Summary }> = [];
for (const dir of dirs) {
  try { const s = JSON.parse(await readFile(`data/${dir}/summary.json`, "utf8")) as Summary; runs.push({ dir, preset: s.preset ?? "baseline", end: s.window?.endDate ?? "latest", s }); } catch { /* no summary */ }
}
const f = (x: number | null | undefined, d = 2, pct = true) => (x === null || x === undefined ? "N/A" : x.toFixed(d) + (pct ? "%" : ""));
const lines = ["# 多窗口 / 多市况汇总", "", `窗口数 ${runs.length}。窗口若相互重叠，下方「按市况合并」会重复计算重叠的交易日，请尽量让各 --end 间隔 ≥220 个交易日。`, "",
  "## 每个窗口", "", "| 目录 | 预设 | 窗口区间 | 战法 | 状态 | 笔数 | 年化 | 最大回撤 | Calmar | Sharpe | 胜率 | 盈亏比 |", "|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|"];
for (const r of runs) for (const x of r.s.strategies) {
  const m = x.metrics;
  lines.push(`| ${r.dir} | ${r.preset} | ${m ? m.startDate + "→" + m.endDate : r.end} | ${x.strategy} | ${x.status} | ${m?.tradeCount ?? "—"} | ${f(m?.annualizedReturnPct)} | ${f(m?.maxDrawdownPct)} | ${f(m?.calmar, 3, false)} | ${f(m?.sharpe, 3, false)} | ${f(m?.winRatePct)} | ${f(m?.profitLossRatio, 3, false)} |`);
}
lines.push("", "## 按市况合并（同一预设 × 战法，跨窗口）", "", "| 预设 | 战法 | 市况 | 天数 | 复利收益 | 折算年化 | 笔数 | 胜率 | 窗口内最大回撤（最差） |", "|---|---|---|---:|---:|---:|---:|---:|---:|");
const pool = new Map<string, { days: number; growth: number; trades: number; wins: number; worstDd: number | null }>();
for (const r of runs) for (const x of r.s.strategies) for (const g of x.regimeGroups ?? []) {
  const k = `${r.preset}|${x.strategy}|${g.regime}`, p = pool.get(k) ?? { days: 0, growth: 1, trades: 0, wins: 0, worstDd: null };
  p.days += g.days; p.growth *= 1 + g.totalReturnPct / 100; p.trades += g.trades; p.wins += g.winRatePct === null ? 0 : Math.round(g.winRatePct / 100 * g.trades);
  if (g.maxDrawdownPct !== null) p.worstDd = p.worstDd === null ? g.maxDrawdownPct : Math.min(p.worstDd, g.maxDrawdownPct);
  pool.set(k, p);
}
for (const [k, p] of [...pool].sort()) {
  const [preset, strategy, regime] = k.split("|");
  lines.push(`| ${preset} | ${strategy} | ${regime} | ${p.days} | ${f((p.growth - 1) * 100)} | ${p.days >= 40 ? f((p.growth ** (252 / p.days) - 1) * 100) : "N/A"} | ${p.trades} | ${p.trades ? f(p.wins / p.trades * 100) : "N/A"} | ${f(p.worstDd)} |`);
}
lines.push("", "验收要点：optimized 相对 baseline 不能只在「熊」里变好；「牛」「震荡」也不能明显变差（例如年化下降、胜率下降同时出现）。", "");
await writeFile("data/trend-backtest-windows.md", lines.join("\n"), "utf8");
console.log("→ data/trend-backtest-windows.md (" + runs.length + " windows)");
