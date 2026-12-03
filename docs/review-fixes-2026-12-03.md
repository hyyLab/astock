# 2026-12-03 评审修复（fix/review-findings）

基线：main `a6519fa`。评审对象：a3951f1（元宝 · 策略预计算 C1–C4）与 41b657f（GPT · V2.1 打板 C1–C3），以及其后合入的开盘价判定 UI。

## 已修

| 评审条目 | 改动 | 文件 |
|---|---|---|
| #1 涨跌停价判定 | 新增 `limitPriceCents / limitPriceOf / isAtLimitPrice`：整数分 + 交易所四舍五入；`"adjusted"` 口径（±1 分 + 相对下限）用于前复权 DailyBarAll。`limitUpPriceOf/limitDownPriceOf`、`trendBacktest.atLimit` 同步改用。tomorrowPicks 的 `touched/sealed` 不再用 −0.011 元绝对容差。 | `src/lib/market/rules.ts`、`src/backtest/tomorrowPicks.ts`、`src/backtest/trendBacktest.ts`、C2/C3 |
| #2 + #4 预计算只维护最新日 | `markStrategyDataDirty` 不再向后展开 60 日逐日 bump：任何修正都只让**最新交易日** revision+1，并在同一事务直接建 P0 任务。worker 注入 `latestTradeDate`，领到非最新日任务直接 `SUPERSEDED`、不做构建。 | `strategyDataRevision.ts`、`strategyWorker.ts`、`scripts/strategy-worker.ts` |
| #3 C3 一字跌停 | 一字跌停在**所有分支**统一排队（原先只有 STOP_BROKEN，其余分支按开盘价记 OPEN_SL 成交）。 | `src/backtest/limitUpPlaybookC3.ts` |
| #5 新交易日回到现算老路 | 读路径新增 ③b：同日无兼容快照时取更早交易日最近一份 READY，按 stale 返回（meta 带 `staleFromTradeDate`），不写缓存、schemaVersion 照样硬过滤。 | `strategyRead.ts`、`strategyReadSql.ts` |
| #6 ATR 预热 | ATR14 用最近 99 根 + 当日（原先 15 根 = 14 日 TR 简单均值）。 | `tomorrowPicks.ts` |
| #7 C1 口径（部分） | 按（事件日 × 封板/炸板）分批打分，覆盖率只统计当日封板；补采 LimitUp 行占位 `openCount=0` 视为缺失；排序按 score/maxScore。 | `tomorrowPicks.ts`、`PicksView.tsx` |
| #9 无限重排 / 日志 | 门禁不就绪超过 24h 判 `FAILED(gate-timeout)`；续租失败但 CAS 通过时不再误报「no Snapshot written」。 | `strategyWorker.ts` |
| #10 C2 传参 | `evaluateC2Open(plan, open)`：low_T / σ / ATR14 存进计划。修复开盘价判定 UI 把 T+1 开盘价当 low_T 传入（S 被顶到 open×0.99）。C2/C3 改成可读写法，规则逐条注释。 | `limitUpPlaybookC2.ts`、`OpenVerdictSection.tsx`、`PicksView.tsx` |

## 跳过（需主控裁决）

- **#7 缺因子时按比例换算评级**：属于 C1 评级规则口径，未改。
- **#8 预计算命中写内存缓存**：与 test-c3 条款「命中快照不写内存缓存（缓存只留给 freshly computed）」冲突。
- **#9 strategyVersion 自动化**（源码 hash / CI 校验）：需要 CI 配置，未做。
- **#10 把交付红线检查移出回归测试**：test-c3/test-c4 是本次验收门槛，只按先例把本分支加进 test-c4 白名单。
- 对账第②路 `LOOKBACK_TRADING_DAYS=3`、`DIRTY_FORWARD_TRADING_DAYS` 等常量在 C1 契约文件里，契约零改动，未动；非最新日任务已由 worker 直接 SUPERSEDED，不再触发构建。

## 测试

- `bunx tsc --noEmit`：0 报错
- `test-c2a` 40 / `test-c2b` 71 / `test-c2c` 75 / `test-c3` 95 / `test-c4` 全绿（PASS 条数与上游级联校验一致）
- test-c2b §11、test-c2c §4 原先断言「向后展开 60 日」的旧语义，已原位替换为新语义断言（条数不变）
- 新增 `bun scripts/dev/test-review-fixes.ts`（`strategies:test-review-fixes`）：涨跌停价、非最新日 SUPERSEDED、门禁超时、跨日 stale
- `scripts/test-limitup-playbook-c{1,2,3}.ts`、`scripts/test-trend-synthetic.ts` 通过
