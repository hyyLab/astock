// 一次性：按最新 themeRules 重打存量快讯(flash)的题材标签
// 背景：福建概念 newsKeywords 曾含裸"海峡"，霍尔木兹海峡等国际新闻误挂；
//       收窄规则后重刷存量快讯（个股新闻 stock 行由证据链生成，不动）
import { db } from "../src/lib/db";
import { matchThemesInText } from "../src/lib/calc/themeRules";
// C2c 条款 24：NewsItem.themes 参与题材归类证据链 → 纳入标脏。
// 本脚本重打「全量」存量快讯标签，没有明确的受影响交易日来源，故用 DailyMarket
// 最近 N 个交易日的保守窗口（STRATEGY_FIX_LOOKBACK_DAYS 可放大；向后 60 日
// 由 C2b markStrategyDataDirty 自动展开）。避免全量标脏造成回填风暴。
import { flagStrategyDirtyRecentDays, recentDaysWindow } from "../src/lib/services/strategyFixHook";

const rows = await db.newsItem.findMany({ where: { kind: "flash" } });
let changed = 0;
for (const r of rows) {
  const themes = matchThemesInText(r.content);
  const next = themes.length ? JSON.stringify(themes) : null;
  if (next !== r.themes) {
    await db.newsItem.update({ where: { id: r.id }, data: { themes: next } });
    changed++;
  }
}
console.log(`快讯重打标签完成：共 ${rows.length} 条，更新 ${changed} 条`);
console.log(`[C2c] 策略标脏窗口：DailyMarket 最近 ${recentDaysWindow()} 个交易日（可用 STRATEGY_FIX_LOOKBACK_DAYS 放大）`);
await flagStrategyDirtyRecentDays("retag-flash-themes");
process.exit(0);
