# 趋势战法回测报告

本报告由 `bun run backtest:trend all` 生成。运行时结果写入被 gitignore 的 `data/trend-backtest/`，每条战法分别输出 JSON、Markdown 和每日覆盖率 CSV；`summary.json` 汇总四条战法。

## 固定口径

- 统计窗口：最近 220 个 `DailyMarket` 交易日；之前 80 个交易日仅用于特征预热。
- 价格：`DailyBarAll` 前复权 OHLCV；T 日收盘生成信号，T+1 开盘成交。前复权开盘价只是近似成交价，不代表真实历史成交价。
- 市值：`DailyBarAll` 不含 `floatMarketCap`。只读取 `DailyStock.floatMarketCap`；NULL 不估算、不从 `IntradaySnap` 补值。
- 数据护栏：日线覆盖率或市值非空率低于 90% 的日期标记 `data_gap`，整日不产生信号和成交；D 策略还要求市值样本达到全市场 active 股票数的 50%，否则该周空仓。
- 股票过滤：ST/退市/摘牌、上市不足 120 个样本交易日、停牌、无效 OHLCV、一字板。涨停开盘不可买，跌停开盘不可卖。
- 组合：初始资金 100 万，最多 5 仓，单票 10%，目标总仓位 50%。
- 成本：往返 0.15% 基准、0.20% 稳健、0.30% 高压；滑点 0/5/10bp。
- 退出：信号 T 收盘触发、T+1 开盘执行；不可成交最多顺延 2 个交易日，超时按最近可用收盘估值并标记 `unfillable_timeout`。

## 报告字段

每条战法包括年化收益、最大回撤、Calmar、Sharpe、胜率、盈亏比、换手率、平均持仓天数、暴露率、逐笔交易、净值曲线、退出原因分布、六档市值分组及 UNKNOWN 组、五个情绪阶段及 UNLABELED、每日覆盖率、单参数 ±20% 敏感性和成本/滑点矩阵。

整体有效交易日不足 60 或交易笔数不足 20 时，整体年化、MDD、Calmar 不输出。阶段/市值分组少于 20 笔标记「样本不足」；阶段和市值分组 MDD/Calmar 使用按持仓信号阶段及入场市值归因的日收益曲线计算。

## 数据限制

- 历史 `DailyStock.floatMarketCap` 在 BACKFILL 世代多为 NULL。若市值非空率长期低于 90%，严格护栏会导致大量或全部日期进入 `data_gap`，回测无有效交易是数据覆盖结论，不应通过估算市值绕过。
- 历史 `firstLimitTime` 等盘中字段为 MISSING，不作为任何策略信号条件。B 策略只使用库内题材/连板/情绪派生字段。
- 220 日窗口不等于 220 个有效样本日；覆盖率 CSV 是判断回测是否有足够数据的依据。

## 运行

```bash
bun run backtest:trend all
bun run backtest:trend A_BREAKOUT_60
bun run backtest:trend B_LIMITUP_MIDCAP
bun run backtest:trend C_PULLBACK_MA10
bun run backtest:trend D_SIZE_RPS_ROTATION
```
