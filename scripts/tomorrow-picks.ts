// 明日选股 CLI：按当前趋势战法在最新交易日选股，并给出水下低吸 / 横盘低吸 / 突破追涨三种买法的价位。
// Usage: bun scripts/tomorrow-picks.ts [--preset optimized|baseline] [--top 5] [--next YYYY-MM-DD]
//   --next  手工指定下一交易日（春节/清明/端午/中秋前后日历无法推断；影响 D 的周调仓日判定）
// Output: data/tomorrow-picks/<asOf>.json + .md
import { mkdir, writeFile } from "node:fs/promises";
import { getTomorrowPicks, type TomorrowPicksResult } from "../src/backtest/tomorrowPicks";
import type { TrendPresetId } from "../src/backtest/trendBacktest";

const argv = process.argv.slice(2), val = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const preset = (val("--preset") ?? "optimized") as TrendPresetId, top = Number(val("--top") ?? 5), nextTradeDate = val("--next");

export function picksToMarkdown(res: TomorrowPicksResult): string {
  const f = (x: number | null, d = 2) => (x === null ? "—" : x.toFixed(d));
  const lines = [
    `# 明日选股 · ${res.nextTradeDate}${res.nextTradeDateSource === "inferred" ? "（推断）" : ""}（基于 ${res.asOf} 收盘，预设 ${res.preset}）`, "",
    `**市场：${res.market.regime}** · 5日平均宽度 ${res.market.breadth5 === null ? "N/A" : (res.market.breadth5 * 100).toFixed(0) + "%"} · 情绪 ${res.market.sentimentStage ?? "N/A"} · 涨停 ${res.market.limitUpCount ?? "N/A"} · 总仓上限 ${res.market.maxTotalPositionPct}%`, "",
    ...res.market.advice.map((x) => "- " + x), "",
    "| 战法 | 入选 | 说明 | 回测参考 |", "|---|---:|---|---|",
    ...res.summary.map((s) => `| ${s.strategyName} | ${s.count} | ${s.note} | ${s.backtest ?? "—"} |`), "",
  ];
  if (res.eventCandidates.length) {
    lines.push("## 涨停/触板事件补充候选", "", "| 股票 | 事件日 | 类型 | 评分 | 量比 | T+1执行层 | 状态 |", "|---|---|---|---:|---:|---|---|");
    for (const c of res.eventCandidates) lines.push(`| ${c.stockName}（${c.stockCode}） | ${c.eventDate} | ${c.eventKind} | ${c.score.toFixed(1)} | ${c.volumeRatio === null ? "—" : c.volumeRatio.toFixed(2)} | ${c.executionTier} | ${c.watchOnly ? "观察" : "候选"} |`);
    lines.push("", "### 事件候选明细", "");
    const __details: string[] = [];
    for (const c of res.eventCandidates) {
      lines.push(`#### ${c.stockName}（${c.stockCode}）· ${c.eventDate} · ${c.eventKind} · ${c.score.toFixed(1)} 分${c.watchOnly ? " · 仅观察" : ""}`, "");
      lines.push(`- 评分构成：${Object.entries(c.scoreBreakdown).map(([k, v]) => k + " " + v).join(" / ")}；情绪调整 ${c.sentimentAdjustment} 分`);
      for (const reason of c.reasons) lines.push("- " + reason);
      lines.push("");
    }
    lines.push("事件候选评分是透明分档规则；T+1开盘缺口只在事件次日执行层显示，不进入事件日评分。", "");
  }
  for (const p of res.picks) {
    lines.push(`## ${p.stockName}（${p.stockCode}）· ${p.strategyName} #${p.rank}${p.watchOnly ? " · 仅观察" : ""}`, "",
      `收盘 ${p.close.toFixed(2)}（${p.changePct >= 0 ? "+" : ""}${p.changePct.toFixed(2)}%）· 涨停价 ${p.limitUpPrice} · MA5/10/20 ${p.ma5}/${p.ma10}/${p.ma20} · ATR ${p.atrPct.toFixed(1)}% · 建议单票 ${p.positionPct}%`, "",
      `形态：${p.setup}${p.themes.length ? "；题材 " + p.themes.join("/") : p.industry ? "；行业 " + p.industry : ""}`, "", "入选理由：", ...p.reasons.map((x) => "- " + x), "",
      `**首选买法：${p.preferred ?? "今日只观察"}**${p.watchReason ? `（${p.watchReason}）` : ""}`, "",
      "| 买法 | 可用 | 区间 / 触发价 | 最高追价 | 止损 | 风险 |", "|---|---|---|---:|---:|---:|",
      ...p.plans.map((pl) => `| ${pl.mode}${pl.mode === p.preferred ? " ★" : ""} | ${pl.available ? "是" : "否"} | ${pl.trigger !== null ? "站上 " + f(pl.trigger) : pl.zoneLow !== null ? f(pl.zoneLow) + "–" + f(pl.zoneHigh) : "—"} | ${f(pl.maxChase)} | ${f(pl.stop)} | ${pl.riskPct === null ? "—" : pl.riskPct.toFixed(1) + "%"} |`), "");
    for (const pl of p.plans) {
      if (!pl.available) { lines.push(`- ${pl.mode}：不可用——${pl.reason ?? ""}`); continue; }
      lines.push(`- **${pl.mode}** 买入条件（价位 / 时间）：`, ...pl.when.map((x) => "  - " + x),
        ...(pl.manualChecks.length ? ["  **需人工确认（系统不检查，不是自动信号）：**", ...pl.manualChecks.map((x) => "  - **" + x + "**")] : []),
        "  放弃条件：", ...pl.skipIf.map((x) => "  - " + x));
    }
    lines.push("", "卖出规则：", ...p.exitRules.map((x) => "- " + x), "");
  }
  lines.push("---", ...res.notes.map((x) => "- " + x), "");
  return lines.join("\n");
}

if (import.meta.main) {
  const res = await getTomorrowPicks({ preset, maxPerStrategy: top, nextTradeDate });
  await mkdir("data/tomorrow-picks", { recursive: true });
  const base = "data/tomorrow-picks/" + res.asOf + (preset === "optimized" ? "" : "-" + preset);
  await writeFile(base + ".json", JSON.stringify(res, null, 2) + "\n", "utf8");
  await writeFile(base + ".md", picksToMarkdown(res), "utf8");
  console.log(`明日选股 ${res.nextTradeDate}（${res.asOf} 收盘）市场${res.market.regime}，共 ${res.picks.length} 只 → ${base}.md`);
  for (const p of res.picks) {
    const pl = p.plans.find((x) => x.mode === p.preferred);
    const where = !pl ? "观察" : pl.trigger !== null ? `站上 ${pl.trigger} 追（≤${pl.maxChase}）` : `${pl.zoneLow}–${pl.zoneHigh} 低吸`;
    console.log(`  ${p.strategy.slice(0, 1)} ${p.stockCode} ${p.stockName.padEnd(6)} ${p.preferred ?? "观察"}: ${where}  止损 ${pl?.stop ?? "—"}`);
  }
  process.exit(0);
}
