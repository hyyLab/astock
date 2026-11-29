# IntradaySnap 盘中采样代理聚合（趋势战法数据准备）

## 目的

将 PostgreSQL 的 `IntradaySnap` 按 `tradeDate + stockCode` 聚合为本地 CSV，作为趋势战法数据质量审计用的盘中采样代理值；它不等于全市场完整日线。脚本不会创建或修改数据库表，也不会把大体量行情 CSV 提交到 Git。

## 执行

在 astock 项目根目录、连接目标 PostgreSQL 的环境中运行：

```bash
bun run aggregate:intraday-bars
```

默认区间为 2025-12-30 至 2026-11-27。可指定区间和输出目录：

```bash
bun scripts/aggregate-intraday-bars.ts --start 2025-12-30 --end 2026-11-27 --out-dir data/trend-backtest/intraday-aggregate
```

输出文件：

- `intraday-sampled-bar-proxy.csv`：按日、股票排序的盘中采样代理值，不能视为完整/官方 OHLC 日线。
- `coverage-by-day.csv`：每日快照行数、股票数、采样代理行数、缺失股票代理数、首末时段覆盖数及每股快照条数分位数。
- `open-price-check-20.csv`：最后一个交易日 20 只确定性抽样股票，含代理 OHLC 和首末快照时间，留空真实 OHLC 列供腾讯/东财人工填写，并包含首末采样时间和是否覆盖两个时段边缘。
- `validation-report.md`：本次聚合覆盖率和数据质量报告。

## 字段语义与重要约束

- `open`：当日最早 `pollTs` 的 `price`，只是首个可见快照代理值，不是真实开盘价。
- `high/low`：采样价格的最大/最小值；轮询间隔内可能漏掉真实高低点。
- `close`：当日最晚 `pollTs` 的 `price`，若末次采样早于收盘则可能偏离官方收盘价。
- `volume/amount`：**取当日最后一条快照的值，不做 SUM**。当前 Prisma Schema 将其注释为“当日累计成交量/成交额”；逐轮求和会把每轮重复携带的累计值重复计算。若采集端真实存的是每轮增量而非累计值，应先核实采集代码再调整。
- `floatMarketCap`：取当日最后一条快照值。
- 无快照股票不前向填充、不生成日线。这样不会把停牌或采集缺失伪装成零收益行情。

## 20 只股票人工核对及开盘误差

先用腾讯/东财核对 `open-price-check-20.csv` 中至少若干股票的同日 OHLC。若将真实开盘价整理为 CSV，至少包含：

```csv
tradeDate,stockCode,actualOpen
2026-11-27,000001,真实开盘价
```

然后运行：

```bash
bun scripts/aggregate-intraday-bars.ts --reference-file ./data/trend-backtest/open-reference.csv
```

报告会计算样本数、平均有符号误差、平均绝对误差、中位数、P90、P95 和最大绝对误差。参考文件应使用聚合样本相同的 `tradeDate + stockCode`。实际 OHLC 的人工核对仍需检查 `open/high/low/close` 四列；当前自动误差统计重点量化首快照 open 偏差；报告也会统计首样本不晚于 09:35、末样本不早于 14:55、两端均覆盖的股票日数。两端覆盖不代表全天连续采样。

## 采集筛选对日线完整性的影响

当前 `src/lib/collector/intradayPoll.ts` 不是无条件保存全市场每轮快照：它先按异动条件筛选 `keep`（例如涨幅绝对值、量比、触板、前期爆量等），再将筛选结果写入 `IntradaySnap`。因此，某股票的首条记录可能在开盘后才出现，末条记录也可能早于收盘；即使某日该股票有快照，聚合得到的 high/low 也只是观察样本极值。输出文件明确命名为 sampled proxy，不得把行数称为完整 OHLC 覆盖率。

## 停牌/空档口径

`missingActiveBasic` 是代理指标：当前 `StockBasic(status=active)` 且 `listingDate <= tradeDate`，但当天没有快照的股票数。StockBasic 没有完整历史上市/退市状态，因此该数字不能直接等同于停牌数；还可能包含退市状态变化、股票池差异或采集故障。脚本不对缺失日期做前向填充。下游回测必须把无日线视为不可形成信号/不可成交，并报告缺失覆盖率。

## 回测使用限制

这份聚合结果是事件筛选快照形成的代理值，不是交易所官方日线，也不能据此推断全市场连续日线覆盖。首快照 open、采样 high/low、末快照 close 都存在采样误差。在真实 OHLC 人工核验和首快照 open 偏差量化之前，不得把该 CSV 直接当成无偏的官方日线来宣称策略收益。若 open 偏差不可接受，T+1 成交价必须来自独立验证的官方/供应商日线 open；仅靠 IntradaySnap 无法还原真实次日开盘价。
