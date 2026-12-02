# 任务书：优化 astock 策略算法（趋势 A/C/D + 短线打板战法）

> 仓库：github.com/hyyLab/astock
> **工作分支：`feat/strategy-optimization`（已由主控开好，从最新 main 拉出，直接在这个分支上干，不要动 main）**
> 主战场文件：
> - 趋势回测：`src/backtest/trendBacktest.ts`（A/C/D 三个 signal 函数）
> - 短线打板：`src/lib/services/strategySealStrength.ts`（封单相对强度）、`strategySectorFirstSeal.ts`（题材首封 vs 跟风）
> 规则来源与设计意图：任务书末尾附录 + 仓库内 `docs/trend-backtest-report.md`（当前基线）

## 背景

这是一个 A 股策略回测系统（Next.js + Prisma + PostgreSQL），两套算法：

**趋势战法**（`src/backtest/trendBacktest.ts`，T 日收盘出信号、T+1 开盘成交，窗口最近 220 交易日）：
- **A_BREAKOUT_60**：60 日新高突破 + 量能确认（已实现，能跑）
- **C_PULLBACK_MA10**：均线多头 + 缩量回踩（已实现，能跑；回踩基准线是 MA20，ID 保留旧名）
- **D_SIZE_RPS_ROTATION**：市值分层 + 动量轮动 + RPS 过滤（已实现，能跑）
- **B_LIMITUP_MIDCAP**：涨停中军（只有空壳，缺按日题材成分数据，跑不了，**本次不用管**）

**短线打板战法**（`src/lib/services/`，网站上有图表展示的那批）：
- **封单相对强度 strategySealStrength**：首板按当日封单强度分层，统计分层后的后续收益——已接进回测 bundle
- **题材首封 vs 跟风 strategySectorFirstSeal**：题材内首封股 vs 跟风股的收益对比——已接进回测 bundle
- 连板晋级率 / 反包战法 / 情绪温度分层：目前只是统计展示，没有做成买卖回测，**本次不用管**

回测口径：剔除 ST/次新/停牌/一字板/当日涨停；成本 0.15%/0.20%/0.30% 三档 + 滑点 0/5/10bp；初始资金 100 万，最大 5 仓、单仓 10%、目标总仓 50%。

## 要优化什么

**趋势 A/C/D**：只动三个策略的 `select` / `exit` 函数和 `trendStrategyDefaults` 参数：
1. 信号质量：减少假信号（A 股假突破极多）。可加过滤：突破量能改滚动分位、加 RPS 门槛、加指数择时（指数收盘 >MA200 才开仓）
2. 出场逻辑：现在偏简单（跌破 MA20 / 固定回撤 / 固定持有天数）。可试吊灯止损（持仓期最高收盘回撤 X%，X 按波动率自适应）、时间止损与价格止损组合
3. 参数稳健性：默认参数要过 ±20% 邻近参数分析，别调到过拟合的尖峰上，宁可稳健略差
4. 代码质量：三个 signal 函数有重复的 hist 查找逻辑，可抽公共工具函数

**短线打板两个**：
1. 分桶方法（BUCKETS）现在偏静态，可试滚动分位/自适应分桶，避免跨年失效
2. 统计口径和样本量：小样本桶的结论不可靠，加最小样本量门槛
3. 与趋势战法的相关性分析：算打板收益与趋势收益的相关系数/回撤重合度，验证互补性（这是候选清单里明确的验收项）

**不要动**：回测框架本身（runCore、metrics、成交假设、成本模型）、B_LIMITUP_MIDCAP、数据层（Prisma schema、采集脚本）、连板晋级率/反包/情绪温度三个展示统计。

## 验收标准（改完必须自己跑）

```bash
bun run backtest:trend all
```

- 对比基线（docs/trend-backtest-report.md）：年化收益、最大回撤、Calmar、Sharpe、胜率、盈亏比、换手率
- **任何一项明显变差（比如 Calmar 下降超过 10%）都要解释原因**，说不清就回退
- 分市场阶段（牛/震荡/熊）和分市值组的结果不能比基线差太多
- 参数敏感性：改完的默认参数 ±20% 扫一遍，不能出现悬崖
- 代码能过 `bunx tsc --noEmit`
- 打板两个策略：输出分层统计 + 与趋势战法的相关性数字

## 约束

- 不要引入新的第三方依赖
- 不要改数据库 schema
- 保持 CLI 输出格式兼容（summary.json 的字段别删）
- 提交信息用英文，一个逻辑改动一个 commit
- **只在 feat/strategy-optimization 分支上提交，完成后推 origin，不要合并到 main**

---

## 附录：战法规则原文

### A. 60 日新高突破 + 量能确认
- 入场：收盘创 60 日新高（突破幅度 ≤3%，不追大阳）；当日涨幅 <9.5%（保证非涨停可买）；量比 VR∈[1.5,4]；MA20>MA60；市值 50-800 亿
- 出场：跌破 MA20 或突破价×0.95；5 日内不再新高（时间止损）；持有 20 日

### C. 均线多头 + 缩量回踩
- 入场：MA20>MA60 且 MA20 斜率>0；回踩至 MA20±2% 内缩量（VOL≤0.7×20日均量）；确认日收阳站回 MA10/MA20；市值 30-500 亿
- 出场：连续 2 日跌破 MA20；或最高收盘回撤 7-10%；或持有 15-40 日

### D. 市值分层风格轮动
- 周频：市值分三档（大盘前 20%、中盘中间 50%、小盘后 30%），做多 20 日收益最高档（要求 R>0 且领先 ≥3pp）；档内选 RPS60≥80、多头排列、近 20 日回撤 ≤12%、量比 0.8-2.5 的前 5 只；日频 MA20 硬止损；周调仓且至少持有 5 个交易日

### 封单相对强度（现状）
- 首板按当日封单强度（封单额/流通市值等口径，见代码 BUCKETS）分桶，统计每桶后续 1/2/3/5 日收益

### 题材首封 vs 跟风（现状）
- 题材内最早涨停（首封）vs 后续涨停（跟风），分组统计后续收益，验证「首封吃肉、跟风喝汤」假设

---

## 顺手做：数据库 / 接口性能优化

背景：网站之前打开很慢，根因是策略接口对 DailyStock 做全表扫描。我们已经改了一部分（src/lib/services/dailyStockPairs.ts 提供了 loadDailyStockByPairs，按精确 (tradeDate, stockCode) 查；sealStrength 和 sectorFirstSeal 都已接入，见最近几个 perf commit），但没系统排查过。

请顺手做：

1. 全面排查全表扫描：grep 所有 findMany 没带 where 或带宽 where 的 Prisma 调用，重点看 DailyStock、DailyBarAll、LimitUp、BoardHistory 这几张大表，能改精确查询的都改掉
2. 索引检查：确认 DailyStock(tradeDate, stockCode)、DailyBarAll(tradeDate, stockCode)、LimitUp(tradeDate) 等高频查询列有没有复合索引，没有就写 Prisma migration 加上（这是唯一允许动 schema 的地方，仅限加索引）
3. 接口缓存：getStrategyBundle 已有共享读+缓存，检查缓存失效逻辑对不对，别把旧数据缓存住
4. 量化验证：优化前后各测一次 /api/strategies 的响应时间（本地 dev 起服务，curl 计时），给出前后对比数字

约束：只加索引、改查询，不改任何业务逻辑和返回格式。


# 趋势回测基线结果（2026-11-27 数据，给 Claude 当优化前的对照）

# A_BREAKOUT_60

- As of: 2026-11-27
- Data versions: live-v1, cap-backfill-v1, history-v2
- Status: OK

## Core metrics

| Metric | Value |
|---|---:|
| strategy | A_BREAKOUT_60 |
| startDate | 2025-12-30 |
| endDate | 2026-11-27 |
| tradingDays | 220 |
| validTradingDays | 220 |
| totalReturnPct | -32.997037477757864 |
| annualizedReturnPct | -36.78813732239601 |
| maxDrawdownPct | -32.997037477757864 |
| calmar | -1.1148921277309696 |
| sharpe | -4.276148023905082 |
| winRatePct | 14.102564102564102 |
| profitLossRatio | 0.759868077769071 |
| turnoverPct | 7.090909090909079 |
| averageHoldingDays | 5.153846153846154 |
| tradeCount | 78 |
| exposurePct | 45.45454545454545 |
| status | OK |

## Market stages

| Stage | Trades | Win rate | Avg net return | Annualized | MDD | Status |
|---|---:|---:|---:|---:|---:|---|
| 冰点 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| 修复 | 4 | 25.00% | -3.40% | N/A | N/A | 样本不足 |
| 升温 | 39 | 17.95% | -4.93% | -54.64% | -50.65% | OK |
| 高潮 | 28 | 3.57% | -7.19% | -60.02% | -55.08% | OK |
| 极强 | 7 | 28.57% | -0.98% | N/A | N/A | 样本不足 |
| UNLABELED | 0 | N/A | N/A | N/A | N/A | 样本不足 |

## Market-cap groups

| Group | Trades | Win rate | Avg net return | MDD | Calmar | Status |
|---|---:|---:|---:|---:|---:|---|
| <50亿 | 1 | 0.00% | -8.54% | N/A | N/A | 样本不足 |
| 50-100亿 | 36 | 11.11% | -6.46% | -62.22% | -0.982 | OK |
| 100-300亿 | 28 | 14.29% | -4.71% | -48.38% | -1.095 | OK |
| 300-500亿 | 9 | 22.22% | -3.18% | N/A | N/A | 样本不足 |
| 500-800亿 | 3 | 33.33% | -3.52% | N/A | N/A | 样本不足 |
| >800亿 | 1 | 0.00% | -2.24% | N/A | N/A | 样本不足 |
| UNKNOWN | 0 | N/A | N/A | N/A | N/A | 样本不足 |

## Parameter sensitivity (±20%)

| Parameter | Base | -20% status / Calmar | +20% status / Calmar |
|---|---:|---:|---:|
| breakoutMax | 1.03 | INSUFFICIENT_DATA / N/A | OK / -1.118 |
| dayReturnMax | 0.095 | OK / -1.117 | OK / -1.122 |
| vrMin | 1.5 | OK / -1.115 | OK / -1.115 |
| vrMax | 4 | OK / -1.115 | OK / -1.115 |

## Cost / slippage sensitivity

| Round-trip fee | Slippage per side | Status | Annualized | MDD | Calmar |
|---:|---:|---|---:|---:|---:|
| 0.15% | 0bp | OK | -36.79% | -33.00% | -1.115 |
| 0.15% | 5bp | OK | -37.34% | -33.51% | -1.114 |
| 0.15% | 10bp | OK | -37.89% | -34.02% | -1.114 |
| 0.20% | 0bp | OK | -37.07% | -33.26% | -1.115 |
| 0.20% | 5bp | OK | -37.62% | -33.77% | -1.114 |
| 0.20% | 10bp | OK | -38.17% | -34.28% | -1.114 |
| 0.30% | 0bp | OK | -37.63% | -33.78% | -1.114 |
| 0.30% | 5bp | OK | -38.18% | -34.29% | -1.114 |
| 0.30% | 10bp | OK | -38.72% | -34.79% | -1.113 |

## Exit reasons

| Reason | Trades | Win rate | Avg net return |
|---|---:|---:|---:|
| 跌破突破日收盘5% | 49 | 0.00% | -7.44% |
| 收盘跌破MA20 | 11 | 18.18% | -7.65% |
| 5日未创新高 | 15 | 46.67% | 1.60% |
| 持有满20日 | 1 | 100.00% | 10.33% |
| 样本期末按收盘估值 | 2 | 50.00% | 0.09% |

## Coverage / caveats

- data_gap days: 0
- Calendar trading days: 220
- Valid trading days: 220
- 最近220个交易日统计，之前80个交易日仅预热；交易日历取DailyMarket。
- 策略按2026-11-29候选清单执行：A不叠加市场宽度/振幅门槛；C以MA20±2%为回踩区间、缩量阈值0.7，确认日收阳并站回MA10/MA20；D按方案§2.4分档。
- DailyBarAll仅读取OHLCV/amount；市值仅回退DailyStock.floatMarketCap，NULL不估算；IntradaySnap不参与成交价。
- 历史流通市值覆盖率为99.3%，达到90%启动阈值；仍需留意单日覆盖缺口。
- 上市年龄优先按StockBasic.listingDate映射到DailyMarket交易日历；listingDate缺失时按该股可用日线计数，上市不足120交易日剔除；ST/退市、停牌、一字板及涨跌停不可成交。
- T+1成交只按开盘价与理论涨跌停价判断；开盘可成交、盘中随后触板仍按开盘成交。前复权数据在除权除息日可能使理论限价估算偏离真实限价。
- 前复权开盘价是T+1成交价近似，不是真实历史成交价；成本往返0.15%/0.20%及高压0.30%，滑点0/5/10bp。
- 有效交易日不足60或交易笔数不足20时，年化/MDD/Calmar标记数据不足。
- D为周频整组调仓，其余日频；待退出仓位在停牌/缺少日线时继续持有，复牌后仅在开盘可卖时按开盘价退出；不会按停牌前收盘价伪造成交。此类仓位在实际可卖出前持续占用一个组合仓位并计入5仓上限，可能长期阻挡新信号；不设置虚构的超时成交或自动释放仓位。样本期末仍未成交的仓位单独标记为最近可用收盘估值。
- 当前StockBasic.status为当前状态而非历史状态，无法恢复历史退市股，存在幸存者偏差；报告不得将样本称为无幸存者偏差。
- Sharpe使用与净值曲线完全相同的全部交易日收益（包括dataGap日的持仓盯市变化）；有效交易日门槛仍只统计非dataGap日。

- Daily coverage CSV: A_BREAKOUT_60-coverage.csv
- Full result JSON: A_BREAKOUT_60.json


# C_PULLBACK_MA10

- As of: 2026-11-27
- Data versions: live-v1, cap-backfill-v1, history-v2
- Status: OK

## Core metrics

| Metric | Value |
|---|---:|
| strategy | C_PULLBACK_MA10 |
| startDate | 2025-12-30 |
| endDate | 2026-11-27 |
| tradingDays | 220 |
| validTradingDays | 220 |
| totalReturnPct | -28.31189203148494 |
| annualizedReturnPct | -31.699914913574446 |
| maxDrawdownPct | -30.84734225754122 |
| calmar | -1.0276384477118057 |
| sharpe | -2.71311898376433 |
| winRatePct | 22.535211267605636 |
| profitLossRatio | 1.0227051880609084 |
| turnoverPct | 6.454545454545446 |
| averageHoldingDays | 6 |
| tradeCount | 71 |
| exposurePct | 45.45454545454545 |
| status | OK |

## Market stages

| Stage | Trades | Win rate | Avg net return | Annualized | MDD | Status |
|---|---:|---:|---:|---:|---:|---|
| 冰点 | 1 | 0.00% | -17.87% | N/A | N/A | 样本不足 |
| 修复 | 6 | 16.67% | -8.49% | N/A | N/A | 样本不足 |
| 升温 | 38 | 21.05% | -4.12% | -42.13% | -42.35% | OK |
| 高潮 | 22 | 22.73% | -4.72% | -37.92% | -38.61% | OK |
| 极强 | 4 | 50.00% | -1.10% | N/A | N/A | 样本不足 |
| UNLABELED | 0 | N/A | N/A | N/A | N/A | 样本不足 |

## Market-cap groups

| Group | Trades | Win rate | Avg net return | MDD | Calmar | Status |
|---|---:|---:|---:|---:|---:|---|
| <50亿 | 23 | 21.74% | -4.96% | -53.32% | -0.927 | OK |
| 50-100亿 | 22 | 22.73% | -4.72% | -42.76% | -0.938 | OK |
| 100-300亿 | 22 | 22.73% | -4.25% | -52.05% | -1.006 | OK |
| 300-500亿 | 4 | 25.00% | -5.60% | N/A | N/A | 样本不足 |
| 500-800亿 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| >800亿 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| UNKNOWN | 0 | N/A | N/A | N/A | N/A | 样本不足 |

## Parameter sensitivity (±20%)

| Parameter | Base | -20% status / Calmar | +20% status / Calmar |
|---|---:|---:|---:|
| pullbackLow | 0.98 | OK / -1.003 | INSUFFICIENT_DATA / N/A |
| pullbackHigh | 1.02 | INSUFFICIENT_DATA / N/A | OK / -0.944 |
| pullbackVolumeMax | 0.7 | OK / -0.979 | OK / -1.040 |
| maxDrawdown | 0.07 | OK / -1.042 | OK / -1.039 |
| maxHoldingDays | 20 | OK / -1.021 | OK / -1.031 |

## Cost / slippage sensitivity

| Round-trip fee | Slippage per side | Status | Annualized | MDD | Calmar |
|---:|---:|---|---:|---:|---:|
| 0.15% | 0bp | OK | -31.70% | -30.85% | -1.028 |
| 0.15% | 5bp | OK | -32.23% | -31.31% | -1.029 |
| 0.15% | 10bp | OK | -32.76% | -31.78% | -1.031 |
| 0.20% | 0bp | OK | -31.98% | -31.08% | -1.029 |
| 0.20% | 5bp | OK | -32.51% | -31.55% | -1.030 |
| 0.20% | 10bp | OK | -33.03% | -32.01% | -1.032 |
| 0.30% | 0bp | OK | -32.53% | -31.55% | -1.031 |
| 0.30% | 5bp | OK | -33.06% | -32.01% | -1.033 |
| 0.30% | 10bp | OK | -33.58% | -32.47% | -1.034 |

## Exit reasons

| Reason | Trades | Win rate | Avg net return |
|---|---:|---:|---:|
| 最高收盘回撤7% | 39 | 23.08% | -5.46% |
| 连续两日跌破MA20 | 25 | 4.00% | -7.54% |
| 持有满20日 | 2 | 100.00% | 21.74% |
| 样本期末按收盘估值 | 5 | 80.00% | 4.83% |

## Coverage / caveats

- data_gap days: 0
- Calendar trading days: 220
- Valid trading days: 220
- 最近220个交易日统计，之前80个交易日仅预热；交易日历取DailyMarket。
- 策略按2026-11-29候选清单执行：A不叠加市场宽度/振幅门槛；C以MA20±2%为回踩区间、缩量阈值0.7，确认日收阳并站回MA10/MA20；D按方案§2.4分档。
- DailyBarAll仅读取OHLCV/amount；市值仅回退DailyStock.floatMarketCap，NULL不估算；IntradaySnap不参与成交价。
- 历史流通市值覆盖率为99.3%，达到90%启动阈值；仍需留意单日覆盖缺口。
- 上市年龄优先按StockBasic.listingDate映射到DailyMarket交易日历；listingDate缺失时按该股可用日线计数，上市不足120交易日剔除；ST/退市、停牌、一字板及涨跌停不可成交。
- T+1成交只按开盘价与理论涨跌停价判断；开盘可成交、盘中随后触板仍按开盘成交。前复权数据在除权除息日可能使理论限价估算偏离真实限价。
- 前复权开盘价是T+1成交价近似，不是真实历史成交价；成本往返0.15%/0.20%及高压0.30%，滑点0/5/10bp。
- 有效交易日不足60或交易笔数不足20时，年化/MDD/Calmar标记数据不足。
- D为周频整组调仓，其余日频；待退出仓位在停牌/缺少日线时继续持有，复牌后仅在开盘可卖时按开盘价退出；不会按停牌前收盘价伪造成交。此类仓位在实际可卖出前持续占用一个组合仓位并计入5仓上限，可能长期阻挡新信号；不设置虚构的超时成交或自动释放仓位。样本期末仍未成交的仓位单独标记为最近可用收盘估值。
- 当前StockBasic.status为当前状态而非历史状态，无法恢复历史退市股，存在幸存者偏差；报告不得将样本称为无幸存者偏差。
- Sharpe使用与净值曲线完全相同的全部交易日收益（包括dataGap日的持仓盯市变化）；有效交易日门槛仍只统计非dataGap日。

- Daily coverage CSV: C_PULLBACK_MA10-coverage.csv
- Full result JSON: C_PULLBACK_MA10.json


# D_SIZE_RPS_ROTATION

- As of: 2026-11-27
- Data versions: live-v1, cap-backfill-v1, history-v2
- Status: INSUFFICIENT_DATA

## Core metrics

| Metric | Value |
|---|---:|
| strategy | D_SIZE_RPS_ROTATION |
| startDate | 2025-12-30 |
| endDate | 2026-11-27 |
| tradingDays | 220 |
| validTradingDays | 220 |
| totalReturnPct | 1.423205863217758 |
| annualizedReturnPct | N/A |
| maxDrawdownPct | N/A |
| calmar | N/A |
| sharpe | N/A |
| winRatePct | 60 |
| profitLossRatio | 1.924927754948085 |
| turnoverPct | 0.9090909090909091 |
| averageHoldingDays | 4.1 |
| tradeCount | 10 |
| exposurePct | 4.545454545454546 |
| status | INSUFFICIENT_DATA |

## Market stages

| Stage | Trades | Win rate | Avg net return | Annualized | MDD | Status |
|---|---:|---:|---:|---:|---:|---|
| 冰点 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| 修复 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| 升温 | 10 | 60.00% | 1.40% | N/A | N/A | 样本不足 |
| 高潮 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| 极强 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| UNLABELED | 0 | N/A | N/A | N/A | N/A | 样本不足 |

## Market-cap groups

| Group | Trades | Win rate | Avg net return | MDD | Calmar | Status |
|---|---:|---:|---:|---:|---:|---|
| <50亿 | 5 | 40.00% | 1.04% | N/A | N/A | 样本不足 |
| 50-100亿 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| 100-300亿 | 1 | 100.00% | 3.10% | N/A | N/A | 样本不足 |
| 300-500亿 | 1 | 100.00% | 3.36% | N/A | N/A | 样本不足 |
| 500-800亿 | 0 | N/A | N/A | N/A | N/A | 样本不足 |
| >800亿 | 3 | 66.67% | 0.77% | N/A | N/A | 样本不足 |
| UNKNOWN | 0 | N/A | N/A | N/A | N/A | 样本不足 |

## Parameter sensitivity (±20%)

| Parameter | Base | -20% status / Calmar | +20% status / Calmar |
|---|---:|---:|---:|
| rpsMin | 0.8 | INSUFFICIENT_DATA / N/A | INSUFFICIENT_DATA / N/A |
| tierGap | 0.03 | OK / 0.221 | INSUFFICIENT_DATA / N/A |
| maxDrawdown | 0.12 | INSUFFICIENT_DATA / N/A | INSUFFICIENT_DATA / N/A |
| volumeMin | 0.8 | INSUFFICIENT_DATA / N/A | INSUFFICIENT_DATA / N/A |
| volumeMax | 2.5 | INSUFFICIENT_DATA / N/A | INSUFFICIENT_DATA / N/A |

## Cost / slippage sensitivity

| Round-trip fee | Slippage per side | Status | Annualized | MDD | Calmar |
|---:|---:|---|---:|---:|---:|
| 0.15% | 0bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.15% | 5bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.15% | 10bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.20% | 0bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.20% | 5bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.20% | 10bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.30% | 0bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.30% | 5bp | INSUFFICIENT_DATA | N/A | N/A | N/A |
| 0.30% | 10bp | INSUFFICIENT_DATA | N/A | N/A | N/A |

## Exit reasons

| Reason | Trades | Win rate | Avg net return |
|---|---:|---:|---:|
| 日频硬止损跌破MA20 | 3 | 0.00% | -2.35% |
| 周频风格轮动调仓 | 7 | 85.71% | 3.00% |

## Coverage / caveats

- data_gap days: 0
- Calendar trading days: 220
- Valid trading days: 220
- 最近220个交易日统计，之前80个交易日仅预热；交易日历取DailyMarket。
- 策略按2026-11-29候选清单执行：A不叠加市场宽度/振幅门槛；C以MA20±2%为回踩区间、缩量阈值0.7，确认日收阳并站回MA10/MA20；D按方案§2.4分档。
- DailyBarAll仅读取OHLCV/amount；市值仅回退DailyStock.floatMarketCap，NULL不估算；IntradaySnap不参与成交价。
- 历史流通市值覆盖率为99.3%，达到90%启动阈值；仍需留意单日覆盖缺口。
- 上市年龄优先按StockBasic.listingDate映射到DailyMarket交易日历；listingDate缺失时按该股可用日线计数，上市不足120交易日剔除；ST/退市、停牌、一字板及涨跌停不可成交。
- T+1成交只按开盘价与理论涨跌停价判断；开盘可成交、盘中随后触板仍按开盘成交。前复权数据在除权除息日可能使理论限价估算偏离真实限价。
- 前复权开盘价是T+1成交价近似，不是真实历史成交价；成本往返0.15%/0.20%及高压0.30%，滑点0/5/10bp。
- 有效交易日不足60或交易笔数不足20时，年化/MDD/Calmar标记数据不足。
- D为周频整组调仓，其余日频；待退出仓位在停牌/缺少日线时继续持有，复牌后仅在开盘可卖时按开盘价退出；不会按停牌前收盘价伪造成交。此类仓位在实际可卖出前持续占用一个组合仓位并计入5仓上限，可能长期阻挡新信号；不设置虚构的超时成交或自动释放仓位。样本期末仍未成交的仓位单独标记为最近可用收盘估值。
- 当前StockBasic.status为当前状态而非历史状态，无法恢复历史退市股，存在幸存者偏差；报告不得将样本称为无幸存者偏差。
- Sharpe使用与净值曲线完全相同的全部交易日收益（包括dataGap日的持仓盯市变化）；有效交易日门槛仍只统计非dataGap日。

- Daily coverage CSV: D_SIZE_RPS_ROTATION-coverage.csv
- Full result JSON: D_SIZE_RPS_ROTATION.json




---

# 附：相关源码

## src/backtest/trendBacktest.ts

```typescriptimport { db } from "@/lib/db";

export type TrendStrategyId = "A_BREAKOUT_60" | "B_LIMITUP_MIDCAP" | "C_PULLBACK_MA10" | "D_SIZE_RPS_ROTATION";
type Params = Record<string, number>;
export interface TrendBar {
  tradeDate:string; stockCode:string; open:number; high:number; low:number; close:number; volume:number;
  amount:number|null; floatMarketCap:number|null; stockName:string; listingDate:string|null;
  status:string; isSt:boolean; isSuspended:boolean; limitRate:number; tradingAge:number;
}
export interface TrendFeature extends TrendBar {
  ma10:number; ma20:number; ma60:number; ma20Slope10:number; ma60Slope10:number;
  volumeRatio:number; rps60:number; return5:number; return20:number; return60:number;
  amplitude20:number; high20Close:number; high60:number; low20:number; drawdown20:number;
  isOneWord:boolean; isLimitUp:boolean; isLimitDown:boolean;
}
export interface MarketDay { tradeDate:string; limitUpCount:number; brokenCount:number; highestBoard:number; breadthAboveMa20:number; sentimentStage:string|null }
export interface CoverageDay {
  tradeDate:string; activeStocks:number; barStocks:number; capStocks:number; themeStocks:number;
  stageAvailable:boolean; barCoverage:number; capCoverage:number; dataGap:boolean;
}
export interface TrendDataSet {
  barsByDate:Map<string,TrendFeature[]>; dates:string[]; marketByDate:Map<string,MarketDay>;
  themeByDate:Map<string,Map<string,number>>; stockThemes:Map<string,string[]>;
  coverage:CoverageDay[]; warmupDates:string[]; asOf:string; fieldVersions:string[];
}
export interface TrendTrade {
  strategy:TrendStrategyId; stockCode:string; stockName:string; signalDate:string; stage:string;
  entryDate:string; entryPrice:number; exitDate:string; exitPrice:number; weight:number;
  grossReturn:number; netReturn:number; holdingDays:number; exitReason:string; floatMarketCap:number|null;
}
type GroupMetric={group:string;trades:number;winRatePct:number|null;averageReturnPct:number|null;maxDrawdownPct:number|null;calmar:number|null;status:string};
export interface TrendMetrics {
  strategy:TrendStrategyId; startDate:string; endDate:string; tradingDays:number; validTradingDays:number; totalReturnPct:number;
  annualizedReturnPct:number|null; maxDrawdownPct:number|null; calmar:number|null; sharpe:number|null;
  winRatePct:number|null; profitLossRatio:number|null; turnoverPct:number; averageHoldingDays:number|null;
  tradeCount:number; exposurePct:number; status:string; marketCapGroups:GroupMetric[];
  stageGroups:Array<{stage:string;trades:number;winRatePct:number|null;averageReturnPct:number|null;annualizedReturnPct:number|null;maxDrawdownPct:number|null;status:string}>;
  exitReasonGroups:Array<{reason:string;trades:number;winRatePct:number;averageReturnPct:number}>;
}
export interface TrendConfig { initialCapital:number; feeRate:number; slippageRate:number; maxPositions:number; maxWeight:number; maxPortfolioWeight:number }
export interface TrendBacktestResult {
  strategy:TrendStrategyId; metrics:TrendMetrics; trades:TrendTrade[];
  equityCurve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>;
  sensitivity:Array<{parameter:string;base:number;minus20:TrendMetrics;plus20:TrendMetrics}>;
  frictionSensitivity:Array<{feeRate:number;slippageRate:number;metrics:TrendMetrics}>;
  coverage:CoverageDay[]; notes:string[]; asOf:string; fieldVersions:string[];
}
type Position={
  code:string;name:string;signalDate:string;stage:string;entryDate:string;entryPrice:number;signalClose:number;
  weight:number;cap:number|null;highClose:number;age:number;noNewHigh:number;belowMa20:number;
  pendingExit:string|null;
};
type StrategySignalContext={rows:TrendFeature[];hist:Map<string,TrendFeature[]>;market:MarketDay;data:TrendDataSet;dayIndex:number;activeStocks:number};
type StrategyExitContext={r:TrendFeature;prev:TrendFeature;pos:Position;lowBoardDays:number;p:Params};
export interface TrendStrategyDefinition {
  schedule:"daily"|"weekly";
  select:(context:StrategySignalContext,params:Params)=>TrendFeature[];
  exit:(context:StrategyExitContext)=>string|null;
}
const DEFAULT_CONFIG:TrendConfig={initialCapital:1_000_000,feeRate:.0015,slippageRate:0,maxPositions:5,maxWeight:.1,maxPortfolioWeight:.5};
export const trendStrategyDefaults:Record<TrendStrategyId,Params>={
  A_BREAKOUT_60:{breakoutMax:1.03,dayReturnMax:.095,vrMin:1.5,vrMax:4},
  B_LIMITUP_MIDCAP:{limitUpsMin:30,brokenRateMax:.30,themeLimitUpsMin:3,return20Min:.10,return20Max:.45,vrMin:1.2,vrMax:3.5,highCloseRatio:.92},
  C_PULLBACK_MA10:{slopeMin:0,pullbackLow:.98,pullbackHigh:1.02,pullbackVolumeMax:.7,maxDrawdown:.07,maxHoldingDays:20},
  D_SIZE_RPS_ROTATION:{rpsMin:.8,tierGap:.03,maxDrawdown:.12,volumeMin:.8,volumeMax:2.5},
};
const pct=(a:number,b:number)=>b>0?a/b-1:0;
const avg=(a:number[])=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const quantile=(xs:number[],q:number)=>{const a=xs.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return NaN;const p=Math.max(0,Math.min(1,q))*(a.length-1),i=Math.floor(p);return a[i]+(a[Math.ceil(p)]-a[i])*(p-i);};
const key=(d:string,c:string)=>d+"|"+c;
function limitRate(code:string,name:string){const digits=code.replace(/\D/g,"");if(/^(688|689|300|301)/.test(digits))return .20;if(/^(4|8|92)/.test(digits))return .30;if(/ST/i.test(name))return .05;return .10;}
function validBar(b:TrendBar){return [b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.open>0&&b.high>0&&b.low>0&&b.close>0&&b.volume>0;}
function rollingBand(a:number[],lo:number,hi:number,fl:number,fh:number){const x=a.filter(Number.isFinite).slice(-60);return x.length>=20?[quantile(x,lo),quantile(x,hi)] as const:[fl,fh] as const;}
function buildFeatures(bars:TrendBar[]){
  const groups=new Map<string,TrendBar[]>();for(const b of bars){const a=groups.get(b.stockCode)||[];a.push(b);groups.set(b.stockCode,a);}
  const out=new Map<string,TrendFeature[]>();
  for(const rows of groups.values()){
    rows.sort((a,b)=>a.tradeDate.localeCompare(b.tradeDate));
    for(let i=0;i<rows.length;i++){
      const b=rows[i];if(!validBar(b))continue;
      const w=(n:number)=>rows.slice(Math.max(0,i-n+1),i+1),s10=w(10),s20=w(20),s60=w(60);
      const ma=(n:number)=>avg(w(n).map(x=>x.close)),old20=rows.slice(Math.max(0,i-29),Math.max(0,i-9)),old60=rows.slice(Math.max(0,i-69),Math.max(0,i-9));
      const prev=rows[i-1]?.close??b.close, f:TrendFeature={...b,ma10:ma(10),ma20:ma(20),ma60:ma(60),
        ma20Slope10:old20.length===20?pct(ma(20),avg(old20.map(x=>x.close))):0,
        ma60Slope10:old60.length===60?pct(ma(60),avg(old60.map(x=>x.close))):0,
        volumeRatio:rows.slice(Math.max(0,i-20),i).length===20&&avg(rows.slice(i-20,i).map(x=>x.volume))>0?b.volume/avg(rows.slice(i-20,i).map(x=>x.volume)):0,rps60:0,
        return5:rows.slice(Math.max(0,i-5),i+1).length===6?pct(b.close,rows[i-5].close):0,return20:rows.slice(Math.max(0,i-20),i+1).length===21?pct(b.close,rows[i-20].close):0,
        return60:rows.slice(Math.max(0,i-60),i+1).length===61?pct(b.close,rows[i-60].close):0,
        amplitude20:s20.length===20?Math.max(...s20.map(x=>x.high))/Math.min(...s20.map(x=>x.low))-1:Infinity,
        high20Close:s20.length?Math.max(...s20.map(x=>x.close)):0,high60:s60.length===60?Math.max(...s60.map(x=>x.high)):0,
        low20:s20.length===20?Math.min(...s20.map(x=>x.low)):0,
        drawdown20:s20.length===20?1-Math.min(...s20.map(x=>x.close))/Math.max(...s20.map(x=>x.close)):Infinity,
        isOneWord:Math.abs(b.high-b.low)<1e-6,isLimitUp:Math.abs(b.close-prev*(1+b.limitRate))<=.01,
        isLimitDown:Math.abs(b.close-prev*(1-b.limitRate))<=.01};
      const a=out.get(b.tradeDate)||[];a.push(f);out.set(b.tradeDate,a);
    }
  }
  for(const rows of out.values()){const all=rows.filter(x=>x.tradingAge>=61&&x.return60!==0).map(x=>x.return60);for(const r of rows){let n=0;for(const x of all)if(x<=r.return60)n++;r.rps60=all.length&&r.tradingAge>=61&&r.return60!==0?n/all.length:0;}}
  return out;
}
const baseEligible=(r:TrendFeature)=>r.status==="active"&&!r.isSt&&r.tradingAge>=120&&!r.isSuspended&&!r.isOneWord&&!r.isLimitUp&&!r.isLimitDown;
function buyableAtOpen(r:TrendFeature,prevClose:number){const upperLimit=prevClose*(1+r.limitRate);return !r.isSuspended&&r.open>0&&Math.abs(r.open-upperLimit)>.01;}
function sellableAtOpen(r:TrendFeature,prevClose:number){const lowerLimit=prevClose*(1-r.limitRate);return !r.isSuspended&&r.open>0&&Math.abs(r.open-lowerLimit)>.01;}
function signalA(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,p:Params){
 return rows.filter(r=>{const h=hist.get(r.stockCode)||[],prior=h.slice(-60),hi=prior.length===60?Math.max(...prior.map(x=>x.high)):0;
 const [lo,up]=rollingBand(prior.map(x=>x.volumeRatio),.6,.95,p.vrMin,p.vrMax),cap=r.floatMarketCap??NaN;
 return baseEligible(r)&&prior.length===60&&r.close/hi>1&&r.close/hi<=p.breakoutMax&&pct(r.close,prior[prior.length-1].close)<p.dayReturnMax
 &&r.volumeRatio>=lo&&r.volumeRatio<=up&&r.ma20>r.ma60&&r.close>r.ma20
 &&Number.isFinite(cap)&&cap>=50e8&&cap<=800e8;}).sort((a,b)=>b.rps60-a.rps60);
}
function signalB(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,m:MarketDay,data:TrendDataSet,di:number,p:Params){
 const pd=data.dates[di-1],pm=pd?data.marketByDate.get(pd):undefined;
 if(m.highestBoard<4||m.highestBoard<(pm?.highestBoard??0)||m.limitUpCount<p.limitUpsMin||m.brokenCount/Math.max(1,m.limitUpCount+m.brokenCount)>=p.brokenRateMax)return[];
 const themes=data.themeByDate.get(m.tradeDate)||new Map<string,number>();
 const qualified=[...themes].filter(([t,n])=>n>=p.themeLimitUpsMin&&!!pd&&(data.themeByDate.get(pd)?.get(t)??0)>=p.themeLimitUpsMin);
 if(!qualified.length)return[];
 const score=(r:TrendFeature)=>{const own=data.stockThemes.get(key(m.tradeDate,r.stockCode))||[],direct=qualified.filter(([t])=>own.includes(t)).reduce((v,[,n])=>Math.max(v,n),0);return direct*r.rps60;};
 return rows.filter(r=>{const h=hist.get(r.stockCode)||[],cap=r.floatMarketCap??NaN,[lo,hi]=rollingBand(h.map(x=>x.volumeRatio),.6,.95,p.vrMin,p.vrMax);
 return baseEligible(r)&&h.length>=60&&score(r)>0&&Number.isFinite(cap)&&cap>=50e8&&cap<=500e8&&r.close>r.ma20&&r.ma20>r.ma60&&r.ma20Slope10>0
 &&r.return20>=p.return20Min&&r.return20<=p.return20Max&&r.volumeRatio>=lo&&r.volumeRatio<=hi&&r.close>=r.high20Close*p.highCloseRatio
 &&![...h.slice(-5),r].some((x,i,a)=>i>0&&pct(x.close,a[i-1].close)<-.07);}).sort((a,b)=>score(b)-score(a)).slice(0,3);
}
function signalC(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,p:Params){
 return rows.filter(r=>{const h=hist.get(r.stockCode)||[],cap=r.floatMarketCap??NaN,window=h.slice(-8);
 const pull=window.some((x,i)=>i>=2&&i<=7&&x.low>=x.ma20*p.pullbackLow&&x.low<=x.ma20*p.pullbackHigh&&x.volumeRatio<=p.pullbackVolumeMax&&window.slice(i).every((day,j,arr)=>j===0||pct(day.close,arr[j-1].close)>-.07));
 return baseEligible(r)&&h.length>=60&&Number.isFinite(cap)&&cap>=30e8&&cap<=500e8&&r.close>r.ma60&&r.ma20>r.ma60&&r.ma20Slope10>p.slopeMin
 &&pull&&r.close>r.open&&r.close>r.ma10&&r.close>r.ma20;
 }).sort((a,b)=>b.rps60-a.rps60).slice(0,3);
}
function signalD(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,p:Params,activeStocks:number){
 const caps=rows.map(x=>x.floatMarketCap).filter((x):x is number=>x!==null&&Number.isFinite(x)&&x>0);
 if(!rows.length||caps.length/Math.max(1,activeStocks)<.5)return[];
 const q30=quantile(caps,.3),q80=quantile(caps,.8);
 const tier=(r:TrendFeature)=>r.floatMarketCap===null?null:r.floatMarketCap<=q30?"SMALL":r.floatMarketCap>=q80?"LARGE":"MID";
 const scores=["LARGE","MID","SMALL"].map(name=>{const a=rows.filter(r=>baseEligible(r)&&tier(r)===name&&r.return20!==0);return{name,a,ret:avg(a.map(x=>x.return20))};}).filter(x=>x.a.length).sort((a,b)=>b.ret-a.ret);
 if(scores.length<2||scores[0].ret<=0||scores[0].ret-scores[1].ret<p.tierGap)return[];
 return scores[0].a.filter(r=>{const h=hist.get(r.stockCode)||[],vol=avg(h.slice(-19).map(x=>x.volumeRatio).concat([r.volumeRatio]));
 return r.rps60>=p.rpsMin&&r.close>r.ma20&&r.ma20>r.ma60&&r.drawdown20<=p.maxDrawdown&&vol>=p.volumeMin&&vol<=p.volumeMax;
 }).sort((a,b)=>b.rps60-a.rps60).slice(0,5);
}
export const trendStrategyDefinitions:Record<TrendStrategyId,TrendStrategyDefinition>={
 A_BREAKOUT_60:{schedule:"daily",select:(c,p)=>signalA(c.rows,c.hist,p),exit:({r,pos})=>r.close<r.ma20?"收盘跌破MA20":r.close<pos.signalClose*.95?"跌破突破日收盘5%":pos.age>=5&&pos.noNewHigh>=5?"5日未创新高":pos.age>=20?"持有满20日":null},
 B_LIMITUP_MIDCAP:{schedule:"daily",select:(c,p)=>signalB(c.rows,c.hist,c.market,c.data,c.dayIndex,p),exit:({r,prev,pos,lowBoardDays})=>r.close<r.ma10?"收盘跌破MA10":pct(r.close,prev.close)<-.07&&r.volumeRatio>2?"单日跌幅超7%且VR>2":lowBoardDays>=2?"市场连板高度连续两日降至2及以下":r.close<=pos.highClose*.92?"最高收盘回撤8%":pos.age>=10?"持有满10日":null},
 C_PULLBACK_MA10:{schedule:"daily",select:(c,p)=>signalC(c.rows,c.hist,p),exit:({r,pos,p})=>pos.belowMa20>=2?"连续两日跌破MA20":r.close<=pos.highClose*(1-p.maxDrawdown)?"最高收盘回撤7%":pos.age>=p.maxHoldingDays?"持有满20日":null},
 D_SIZE_RPS_ROTATION:{schedule:"weekly",select:(c,p)=>signalD(c.rows,c.hist,p,c.activeStocks),exit:({r})=>r.close<r.ma20?"日频硬止损跌破MA20":null},
};
function ddOf(rs:number[]){let e=1,peak=1,dd=0;for(const r of rs){e*=1+r;peak=Math.max(peak,e);dd=Math.min(dd,e/peak-1);}return dd*100;}
function metrics(strategy:TrendStrategyId,trades:TrendTrade[],curve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>,dates:string[],validTradingDays:number,exposure:number,stageReturns:Map<string,number[]>,capReturns:Map<string,number[]>):TrendMetrics{
 let peak=1,dd=0;for(const x of curve){peak=Math.max(peak,x.equity);dd=Math.min(dd,x.equity/peak-1);}
 const total=curve.length?curve[curve.length-1].equity-1:0,rets=curve.map(x=>x.dailyReturn),mean=avg(rets),variance=avg(rets.map(x=>(x-mean)**2));
 const wins=trades.filter(x=>x.netReturn>0),loss=trades.filter(x=>x.netReturn<=0),enough=validTradingDays>=60&&trades.length>=20;
 const annual=enough&&total>-1?(1+total)**(252/dates.length)*100-100:null;
 const bands:[string,number,number][]=[["<50亿",0,50e8],["50-100亿",50e8,100e8],["100-300亿",100e8,300e8],["300-500亿",300e8,500e8],["500-800亿",500e8,800e8],[">800亿",800e8,Infinity]];
 const capGroups:GroupMetric[]=bands.map(([group,min,max])=>groupMetric(group,trades.filter(t=>t.floatMarketCap!==null&&t.floatMarketCap>=min&&t.floatMarketCap<max),capReturns.get(group)||[],dates.length,validTradingDays));
 capGroups.push(groupMetric("UNKNOWN",trades.filter(t=>t.floatMarketCap===null),capReturns.get("UNKNOWN")||[],dates.length,validTradingDays));
 const stages=["冰点","修复","升温","高潮","极强","UNLABELED"];
 const stageGroups=stages.map(stage=>{const a=trades.filter(t=>t.stage===stage),daily=stageReturns.get(stage)||[],ok=a.length>=20&&validTradingDays>=60,total=daily.reduce((v,r)=>v*(1+r),1)-1,ann=ok&&total>-1?((1+total)**(252/dates.length)-1)*100:null,stageDd=ok?ddOf(daily):null;return{stage,trades:a.length,winRatePct:a.length?a.filter(t=>t.netReturn>0).length/a.length*100:null,averageReturnPct:a.length?avg(a.map(t=>t.netReturn))*100:null,annualizedReturnPct:ann,maxDrawdownPct:stageDd,status:ok?"OK":"样本不足"};});
 const reasons=new Map<string,TrendTrade[]>();for(const t of trades){const a=reasons.get(t.exitReason)||[];a.push(t);reasons.set(t.exitReason,a);}
 return{strategy,startDate:dates[0]||"",endDate:dates[dates.length-1]||"",tradingDays:dates.length,validTradingDays,totalReturnPct:total*100,annualizedReturnPct:annual,
 maxDrawdownPct:enough?dd*100:null,calmar:enough&&dd<0&&annual!==null?annual/Math.abs(dd*100):null,sharpe:enough&&variance>0?mean/Math.sqrt(variance)*Math.sqrt(252):null,
 winRatePct:trades.length?wins.length/trades.length*100:null,profitLossRatio:wins.length&&loss.length?avg(wins.map(t=>t.netReturn))/Math.abs(avg(loss.map(t=>t.netReturn))):null,
 turnoverPct:dates.length?trades.reduce((s,t)=>s+t.weight*2,0)/dates.length*100:0,averageHoldingDays:trades.length?avg(trades.map(t=>t.holdingDays)):null,
 tradeCount:trades.length,exposurePct:exposure*100,status:enough?"OK":"INSUFFICIENT_DATA",marketCapGroups:capGroups,stageGroups,
 exitReasonGroups:[...reasons].map(([reason,a])=>({reason,trades:a.length,winRatePct:a.filter(t=>t.netReturn>0).length/a.length*100,averageReturnPct:avg(a.map(t=>t.netReturn))*100}))};
}
function groupMetric(group:string,a:TrendTrade[],daily:number[],days:number,validDays:number):GroupMetric{const ok=a.length>=20&&validDays>=60,dd=ok?ddOf(daily):null,total=daily.reduce((v,r)=>v*(1+r),1)-1,ann=ok&&total>-1?((1+total)**(252/days)-1)*100:null;return{group,trades:a.length,winRatePct:a.length?a.filter(t=>t.netReturn>0).length/a.length*100:null,averageReturnPct:a.length?avg(a.map(t=>t.netReturn))*100:null,maxDrawdownPct:dd,calmar:dd!==null&&dd<0&&ann!==null?ann/Math.abs(dd):null,status:ok?"OK":"样本不足"};}
function weekKey(date:string){const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+4-(d.getUTCDay()||7));const y=new Date(Date.UTC(d.getUTCFullYear(),0,1));return String(d.getUTCFullYear())+"-"+String(Math.ceil((((d.getTime()-y.getTime())/86400000)+1)/7));}
function runCore(data:TrendDataSet,strategy:TrendStrategyId,p:Params,cfg:TrendConfig){
 const definition=trendStrategyDefinitions[strategy];
 const positions=new Map<string,Position>(),trades:TrendTrade[]=[],curve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>=[];
 const stageKeys=["冰点","修复","升温","高潮","极强","UNLABELED"],capKeys=["<50亿","50-100亿","100-300亿","300-500亿","500-800亿",">800亿","UNKNOWN"];
 const stageReturns=new Map<string,number[]>(stageKeys.map(k=>[k,[]] as [string,number[]])),capReturns=new Map<string,number[]>(capKeys.map(k=>[k,[]] as [string,number[]]));
 const stageWeights=new Map<string,number[]>(stageKeys.map(k=>[k,[]] as [string,number[]])),capWeights=new Map<string,number[]>(capKeys.map(k=>[k,[]] as [string,number[]]));
 const hist=new Map<string,TrendFeature[]>(),pending=new Set<string>();let equity=1,exposure=0,validTradingDays=0,lastWeek="",seenFourBoard=false,lowBoardDays=0;
 for(const d of data.warmupDates){for(const r of data.barsByDate.get(d)||[]){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}}
 for(let i=0;i<data.dates.length;i++){
  const date=data.dates[i],rows=data.barsByDate.get(date)||[],by=new Map(rows.map(x=>[x.stockCode,x])),prevDate=data.dates[i-1],prevRows=prevDate?data.barsByDate.get(prevDate)||[]:[],prev=new Map(prevRows.map(x=>[x.stockCode,x]));
  const cov=data.coverage.find(x=>x.tradeDate===date),m=data.marketByDate.get(date)!;let pnl=0;const byStage=new Map<string,number>(),byCap=new Map<string,number>(),byStageWeight=new Map<string,number>(),byCapWeight=new Map<string,number>();
  const addPnl=(pos:Position,value:number)=>{pnl+=value;byStage.set(pos.stage,(byStage.get(pos.stage)||0)+value);byStageWeight.set(pos.stage,(byStageWeight.get(pos.stage)||0)+pos.weight);const c=pos.cap===null?"UNKNOWN":pos.cap<50e8?"<50亿":pos.cap<100e8?"50-100亿":pos.cap<300e8?"100-300亿":pos.cap<500e8?"300-500亿":pos.cap<800e8?"500-800亿":">800亿";byCap.set(c,(byCap.get(c)||0)+value);byCapWeight.set(c,(byCapWeight.get(c)||0)+pos.weight);};
  if(cov?.dataGap){pending.clear();if(positions.size)exposure++;for(const [code,pos] of positions){const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];pos.age++;if(r){if(pr)addPnl(pos,pos.weight*pct(r.close,pr.close));else addPnl(pos,0);pos.noNewHigh=r.close>pos.highClose?0:pos.noNewHigh+1;pos.highClose=Math.max(pos.highClose,r.close);pos.belowMa20=r.close<r.ma20?pos.belowMa20+1:0;}}for(const k of stageKeys){const w=byStageWeight.get(k)||0;stageReturns.get(k)!.push(w?(byStage.get(k)||0)/w:0);stageWeights.get(k)!.push(w);}for(const k of capKeys){const w=byCapWeight.get(k)||0;capReturns.get(k)!.push(w?(byCap.get(k)||0)/w:0);capWeights.get(k)!.push(w);}equity*=1+pnl;curve.push({tradeDate:date,equity,dailyReturn:pnl,validTradingDay:false});for(const r of rows){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}continue;}
  validTradingDays++;
  for(const [code,pos] of [...positions]){
   const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];
   if(!r){if(pos.entryDate!==date)pos.age++;continue;}
   if(!pr)continue;
   if(pos.pendingExit&&sellableAtOpen(r,pr.close)){
    const exit=r.open*(1-cfg.slippageRate),gross=pct(exit,pos.entryPrice);
    trades.push({strategy,stockCode:code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:date,exitPrice:exit,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason:pos.pendingExit,floatMarketCap:pos.cap});
    addPnl(pos,pos.weight*(pct(exit,pr.close)-cfg.feeRate/2));positions.delete(code);
   }else if(pos.pendingExit){addPnl(pos,pos.weight*pct(r.close,pr.close));}
   else addPnl(pos,pos.weight*pct(r.close,pr.close));
  }
  for(const code of [...pending]){pending.delete(code);if(positions.size>=cfg.maxPositions)continue;const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];if(!r||!pr||positions.has(code)||!buyableAtOpen(r,pr.close))continue;
   const weight=Math.min(cfg.maxWeight,cfg.maxPortfolioWeight/cfg.maxPositions),entry=r.open*(1+cfg.slippageRate),signalDate=prevDate||date,stageCandidate=data.marketByDate.get(signalDate)?.sentimentStage,stage=stageKeys.includes(stageCandidate||"")?stageCandidate!:"UNLABELED";
   positions.set(code,{code,name:r.stockName,signalDate,stage,entryDate:date,entryPrice:entry,signalClose:pr.close,weight,cap:r.floatMarketCap,highClose:r.close,age:1,noNewHigh:0,belowMa20:0,pendingExit:null});
   addPnl(positions.get(code)!,weight*(pct(r.close,entry)-cfg.feeRate/2));
  }
  for(const [code,pos] of positions){const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];if(!r||!pr||pos.entryDate===date)continue;pos.age++;pos.noNewHigh=r.close>pos.highClose?0:pos.noNewHigh+1;pos.highClose=Math.max(pos.highClose,r.close);pos.belowMa20=r.close<r.ma20?pos.belowMa20+1:0;}
  if(m.highestBoard>=4)seenFourBoard=true;if(seenFourBoard&&m.highestBoard<=2)lowBoardDays++;else lowBoardDays=0;
  for(const [code,pos] of positions){const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];if(!r||!pr||pos.pendingExit)continue;const why=definition.exit({r,prev:pr,pos,lowBoardDays,p});if(why){pos.pendingExit=why;}}
  const next=data.dates[i+1];
  if(next){
   const context:StrategySignalContext={rows,hist,market:m,data,dayIndex:i,activeStocks:cov?.activeStocks??rows.length};
   if(definition.schedule==="weekly"){const wk=weekKey(date);if(wk!==weekKey(next)&&wk!==lastWeek){const picks=definition.select(context,p),want=new Set(picks.map(x=>x.stockCode));for(const [code,pos] of positions)if(!want.has(code)&&pos.age>=5){pos.pendingExit="周频风格轮动调仓";}for(const r of picks)if(!positions.has(r.stockCode))pending.add(r.stockCode);lastWeek=wk;}}
   else{const picks=definition.select(context,p);for(const r of picks){if(positions.size+pending.size>=cfg.maxPositions)break;if(!positions.has(r.stockCode))pending.add(r.stockCode);}}
  }
  if(positions.size)exposure++;equity*=1+pnl;curve.push({tradeDate:date,equity,dailyReturn:pnl,validTradingDay:true});for(const k of stageKeys){const w=byStageWeight.get(k)||0;stageReturns.get(k)!.push(w?(byStage.get(k)||0)/w:0);stageWeights.get(k)!.push(w);}for(const k of capKeys){const w=byCapWeight.get(k)||0;capReturns.get(k)!.push(w?(byCap.get(k)||0)/w:0);capWeights.get(k)!.push(w);}
  for(const r of rows){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}
 }
 const last=data.dates[data.dates.length-1],end=data.barsByDate.get(last)||[],lastIndex=curve.length-1;
 for(const pos of positions.values()){const r=end.find(x=>x.stockCode===pos.code)||hist.get(pos.code)?.[hist.get(pos.code)!.length-1];if(!r)continue;const gross=pct(r.close,pos.entryPrice),exitReason=r.tradeDate===last?"样本期末按收盘估值":"样本期末最近可用收盘估值";trades.push({strategy,stockCode:pos.code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:last,exitPrice:r.close,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason,floatMarketCap:pos.cap});
  if(lastIndex>=0){const feeImpact=pos.weight*cfg.feeRate/2,previousEquity=lastIndex>0?curve[lastIndex-1].equity:1;curve[lastIndex].equity*=1-feeImpact;curve[lastIndex].dailyReturn=curve[lastIndex].equity/previousEquity-1;const stageWeight=stageWeights.get(pos.stage)?.[lastIndex]||0;if(stageWeight>0)stageReturns.get(pos.stage)![lastIndex]-=feeImpact/stageWeight;const capKey=pos.cap===null?"UNKNOWN":pos.cap<50e8?"<50亿":pos.cap<100e8?"50-100亿":pos.cap<300e8?"100-300亿":pos.cap<500e8?"300-500亿":pos.cap<800e8?"500-800亿":">800亿",capWeight=capWeights.get(capKey)?.[lastIndex]||0;if(capWeight>0)capReturns.get(capKey)![lastIndex]-=feeImpact/capWeight;}
 }
 return{trades,curve,validTradingDays,exposure:data.dates.length?exposure/data.dates.length:0,stageReturns,capReturns};
}
export async function loadTrendData():Promise<TrendDataSet>{
 // Read 420 market-calendar days to calculate the 120-day listing-age gate; OHLCV/features use only the latest 300 days.
 const markets=await db.dailyMarket.findMany({select:{tradeDate:true,limitUpCount:true,brokenCount:true},orderBy:{tradeDate:"desc"},take:420});
 const allCalendar=markets.map(x=>x.tradeDate).sort(),cal=allCalendar.slice(-300),fromDate=cal[0]??"9999-12-31";
 // DailyBarAll schema is OHLCV + amount only; floatMarketCap comes solely from DailyStock.
 const [bars,basics,dailyStocks,sentiments,limitUps,concepts]=await Promise.all([
  db.$queryRawUnsafe<Array<{tradeDate:string;stockCode:string;open:number;high:number;low:number;close:number;volume:number;amount:number}>>(
   'SELECT "tradeDate","stockCode","open","high","low","close","volume","amount" FROM "DailyBarAll" WHERE "tradeDate" >= $1 ORDER BY "tradeDate","stockCode"',fromDate),
  db.stockBasic.findMany({select:{stockCode:true,stockName:true,listingDate:true,status:true}}),
  db.dailyStock.findMany({where:{tradeDate:{gte:fromDate}},select:{tradeDate:true,stockCode:true,floatMarketCap:true,fieldVersion:true}}),
  db.sentimentDaily.findMany({where:{tradeDate:{gte:fromDate}},select:{tradeDate:true,highestBoard:true,sentimentStage:true}}),
  db.limitUp.findMany({where:{tradeDate:{gte:fromDate}},select:{tradeDate:true,stockCode:true,boardCount:true,themes:true}}),
  db.dailyConcept.findMany({where:{kind:"theme",tradeDate:{gte:fromDate}},select:{tradeDate:true,conceptName:true,limitUpCount:true,members:true}}),
 ]);
 const basic=new Map(basics.map(x=>[x.stockCode,x])),caps=new Map(dailyStocks.map(x=>[key(x.tradeDate,x.stockCode),x.floatMarketCap]));
 const stockThemes=new Map<string,string[]>();for(const x of limitUps){let ts:string[]=[];try{const parsed=x.themes?JSON.parse(x.themes):[];ts=Array.isArray(parsed)?parsed.filter((t):t is string=>typeof t==="string"):[];}catch{}if(ts.length)stockThemes.set(key(x.tradeDate,x.stockCode),ts);}
 const calendarIndex=new Map(allCalendar.map((d,i)=>[d,i]));
 const listingIndex=new Map(basics.map(b=>[b.stockCode,b.listingDate?allCalendar.findIndex(d=>d>=b.listingDate!):-1]));
 const age=new Map<string,number>(),raw:TrendBar[]=bars.map(x=>{const d=String(x.tradeDate).slice(0,10),b=basic.get(x.stockCode),fallback=(age.get(x.stockCode)||0)+1;age.set(x.stockCode,fallback);const start=listingIndex.get(x.stockCode)??-1,n=start>=0?(calendarIndex.get(d)??-1)-start+1:fallback;const name=b?.stockName||x.stockCode;
  const cap=caps.get(key(d,x.stockCode))??null;return{tradeDate:d,stockCode:x.stockCode,open:Number(x.open),high:Number(x.high),low:Number(x.low),close:Number(x.close),volume:Number(x.volume),amount:Number(x.amount),floatMarketCap:cap===null?null:Number(cap),stockName:name,listingDate:b?.listingDate??null,status:b?.status??"unknown",isSt:/ST|退市|摘牌/i.test(name),isSuspended:!Number.isFinite(Number(x.volume))||Number(x.volume)<=0,limitRate:limitRate(x.stockCode,name),tradingAge:n};});
 const active=basics.filter(x=>x.status==="active"&&!/ST|退市|摘牌/i.test(x.stockName)).length;
 const set=new Set(cal),valid=raw.filter(x=>set.has(x.tradeDate)&&x.status==="active"&&!x.isSt&&validBar(x));
 const barsAll=buildFeatures(valid),sent=new Map(sentiments.map(x=>[x.tradeDate,x]));
 const market=new Map<string,MarketDay>();for(const x of markets)if(set.has(x.tradeDate)){const s=sent.get(x.tradeDate);market.set(x.tradeDate,{tradeDate:x.tradeDate,limitUpCount:x.limitUpCount,brokenCount:x.brokenCount,highestBoard:s?.highestBoard??0,breadthAboveMa20:0,sentimentStage:s?.sentimentStage??null});}
 for(const [d,rs] of barsAll){const m=market.get(d);if(m)m.breadthAboveMa20=rs.length?rs.filter(x=>x.close>x.ma20).length/rs.length:0;}
 const themes=new Map<string,Map<string,number>>();for(const x of limitUps){if(!set.has(x.tradeDate))continue;let ts:string[]=[];try{const parsed=x.themes?JSON.parse(x.themes):[];ts=Array.isArray(parsed)?parsed.filter((t):t is string=>typeof t==="string"):[];}catch{}const a=themes.get(x.tradeDate)||new Map<string,number>();for(const t of ts)a.set(t,(a.get(t)||0)+1);themes.set(x.tradeDate,a);}
 for(const x of concepts){if(!set.has(x.tradeDate))continue;const a=themes.get(x.tradeDate)||new Map<string,number>();if(!a.has(x.conceptName))a.set(x.conceptName,x.limitUpCount);themes.set(x.tradeDate,a);let members:Array<{code?:string;stockCode?:string}>=[];try{const parsed=x.members?JSON.parse(x.members):[];members=Array.isArray(parsed)?parsed.filter((m):m is {code?:string;stockCode?:string}=>!!m&&typeof m==="object"):[];}catch{}for(const member of members){const code=member.code||member.stockCode;if(!code)continue;const k=key(x.tradeDate,code),tags=stockThemes.get(k)||[];if(!tags.includes(x.conceptName))tags.push(x.conceptName);stockThemes.set(k,tags);}}
 const coverage:CoverageDay[]=cal.map(d=>{const rs=barsAll.get(d)||[],cap=rs.filter(x=>x.floatMarketCap!==null&&Number.isFinite(x.floatMarketCap)&&x.floatMarketCap>0).length,theme=rs.filter(x=>(stockThemes.get(key(d,x.stockCode))||[]).length>0).length,barCoverage=active?rs.length/active:0,capCoverage=active?cap/active:0;
  return{tradeDate:d,activeStocks:active,barStocks:rs.length,capStocks:cap,themeStocks:theme,stageAvailable:!!sent.get(d)?.sentimentStage,barCoverage,capCoverage,dataGap:barCoverage<.9||capCoverage<.9};});
 const warmupDates=cal.slice(-300,-220),dates=cal.slice(-220),dateSet=new Set(dates);
 return{barsByDate:barsAll,dates,warmupDates,marketByDate:market,themeByDate:themes,stockThemes,coverage:coverage.filter(x=>dateSet.has(x.tradeDate)),asOf:dates[dates.length-1]||"",fieldVersions:[...new Set(dailyStocks.map(x=>(x as any).fieldVersion).filter(Boolean))]};
}
function assertBacktestCoverage(coverage:CoverageDay[]){
 const active=coverage.reduce((n,x)=>n+x.activeStocks,0),bars=coverage.reduce((n,x)=>n+x.barStocks,0),caps=coverage.reduce((n,x)=>n+x.capStocks,0);
 const barRate=active?bars/active:0,capRate=active?caps/active:0;
 if(barRate<.9||capRate<.9){
  const gaps=coverage.filter(x=>x.dataGap),sample=gaps.slice(0,5).map(x=>`${x.tradeDate}(bar=${(x.barCoverage*100).toFixed(1)}%,cap=${(x.capCoverage*100).toFixed(1)}%)`).join(", ");
  throw new Error(`趋势回测已阻断：当前库不可产出收益结论。全窗口加权覆盖率不足90%（日线 ${(barRate*100).toFixed(1)}%，市值 ${(capRate*100).toFixed(1)}%；dataGap ${gaps.length}/${coverage.length}日）。该阻断/零交易不得解释为策略表现；当前代码库没有可用的历史全市场流通市值数据源，需先补齐可信历史市值后再评估。示例：${sample||"无可用覆盖记录"}`);
 }
}
export async function runTrendBacktest(strategy:TrendStrategyId,overrides:Partial<Params>={},config:Partial<TrendConfig>={}):Promise<TrendBacktestResult>{
 // N1 safeguard: persisted theme membership currently derives only from that day's limit-up roster.
 // B excludes limit-up stocks, so its candidate universe is undefined without historical full-market membership snapshots.
 if(strategy==="B_LIMITUP_MIDCAP")throw new Error("STRATEGY_NOT_IMPLEMENTED: B_LIMITUP_MIDCAP requires date-keyed theme membership for non-limit-up stocks; current LimitUp.themes and DailyConcept.members cover limit-up stocks only. Do not interpret zero candidates/trades as no signal.");
 const data=await loadTrendData();assertBacktestCoverage(data.coverage);
 const capRate=data.coverage.reduce((n,x)=>n+x.capStocks,0)/Math.max(1,data.coverage.reduce((n,x)=>n+x.activeStocks,0));
 const cfg={...DEFAULT_CONFIG,...config},params={...trendStrategyDefaults[strategy],...overrides};
 const base=runCore(data,strategy,params,cfg),toMetrics=(r:ReturnType<typeof runCore>)=>metrics(strategy,r.trades,r.curve,data.dates,r.validTradingDays,r.exposure,r.stageReturns,r.capReturns);
 const sensitivity:TrendBacktestResult["sensitivity"]=[];for(const [name,value]of Object.entries(params)){if(!Number.isFinite(value)||value===0)continue;
  const lo=runCore(data,strategy,{...params,[name]:value*.8},cfg),hi=runCore(data,strategy,{...params,[name]:value*1.2},cfg);
  sensitivity.push({parameter:name,base:value,minus20:toMetrics(lo),plus20:toMetrics(hi)});}
 const frictionSensitivity:TrendBacktestResult["frictionSensitivity"]=[];for(const feeRate of [.0015,.002,.003])for(const slippageRate of [0,.0005,.001]){
  const r=runCore(data,strategy,params,{...cfg,feeRate,slippageRate});frictionSensitivity.push({feeRate,slippageRate,metrics:toMetrics(r)});}
 return{strategy,metrics:toMetrics(base),trades:base.trades,equityCurve:base.curve,sensitivity,frictionSensitivity,coverage:data.coverage,asOf:data.asOf,fieldVersions:data.fieldVersions,notes:[
  "最近220个交易日统计，之前80个交易日仅预热；交易日历取DailyMarket。",
  "策略按2026-11-29候选清单执行：A不叠加市场宽度/振幅门槛；C以MA20±2%为回踩区间、缩量阈值0.7，确认日收阳并站回MA10/MA20；D按方案§2.4分档。",
  "DailyBarAll仅读取OHLCV/amount；市值仅回退DailyStock.floatMarketCap，NULL不估算；IntradaySnap不参与成交价。",
  `历史流通市值覆盖率为${(capRate*100).toFixed(1)}%，${capRate>=.9?"达到90%启动阈值；仍需留意单日覆盖缺口。":"低于90%启动阈值；本次运行应被启动预检阻断，不能形成收益结论。"}`,
  "上市年龄优先按StockBasic.listingDate映射到DailyMarket交易日历；listingDate缺失时按该股可用日线计数，上市不足120交易日剔除；ST/退市、停牌、一字板及涨跌停不可成交。",
  "T+1成交只按开盘价与理论涨跌停价判断；开盘可成交、盘中随后触板仍按开盘成交。前复权数据在除权除息日可能使理论限价估算偏离真实限价。",
  "前复权开盘价是T+1成交价近似，不是真实历史成交价；成本往返0.15%/0.20%及高压0.30%，滑点0/5/10bp。",
  "有效交易日不足60或交易笔数不足20时，年化/MDD/Calmar标记数据不足。",
  "D为周频整组调仓，其余日频；待退出仓位在停牌/缺少日线时继续持有，复牌后仅在开盘可卖时按开盘价退出；不会按停牌前收盘价伪造成交。此类仓位在实际可卖出前持续占用一个组合仓位并计入5仓上限，可能长期阻挡新信号；不设置虚构的超时成交或自动释放仓位。样本期末仍未成交的仓位单独标记为最近可用收盘估值。",
  "当前StockBasic.status为当前状态而非历史状态，无法恢复历史退市股，存在幸存者偏差；报告不得将样本称为无幸存者偏差。",
  "Sharpe使用与净值曲线完全相同的全部交易日收益（包括dataGap日的持仓盯市变化）；有效交易日门槛仍只统计非dataGap日。",
 ]};
}
```

## src/lib/services/strategySealStrength.ts

```typescript// ============================================================
// 封单相对强度（Seal Strength）回测
//
// 信号：T 日首板涨停股，封单强度 = 封单额 / 流通市值。
// 分层：每个交易日内部按强度排序，分为 Q1（弱）到 Q4（强）四档。
// 结果：T+1 高开率、收盘溢价、等权日收益净值最大回撤。
//
// 统计纪律：
// - 先按日分层，避免用全样本分位点引入未来信息，也控制每日市场环境。
// - n 是有完整 T+1 OHLC 的股票样本数；signalN 另计缺失次日行情的信号。
// - Wilson 区间以“该档当日高开比例是否 >= 50%”为日级二元结果，
//   以交易日为独立聚类单位；它不是个股高开率的 Wilson 区间。
// - n < 20 时 conclusion 为 null，不输出结论。
// ============================================================

import { Prisma } from "@prisma/client";
import type { BoardHistory, LimitUp } from "@prisma/client";
import { db as prisma } from "@/lib/db";
import { loadDailyStockByPairs, type DailyStockPair } from "@/lib/services/dailyStockPairs";

export interface SealStrengthBucketStat {
  bucket: string;
  n: number;
  signalN: number;
  dayN: number;
  highOpenN: number;
  highOpenRate: number | null;
  /** 日级聚类 Wilson 区间：当日该档高开比例 >= 50% 记为成功日 */
  highOpenDayWilson: { successes: number; trials: number; low: number; high: number } | null;
  avgNextClosePremiumPct: number | null;
  /** 基于该档每日等权收盘溢价复利净值计算，百分数；回撤为 <= 0 */
  maxDrawdownPct: number | null;
  /** 次日最低价相对 T 日涨停收盘价的最差幅度，百分数 */
  worstNextLowPct: number | null;
  /** n < 20 时不输出结论 */
  conclusion: string | null;
}

export interface SealStrengthBacktest {
  asOf: string;
  dayCount: number;
  signalCount: number;
  validSampleCount: number;
  missingNextBarCount: number;
  strengthDefinition: string;
  bucketMethod: string;
  metricDefinition: string;
  statisticalNote: string;
  buckets: SealStrengthBucketStat[];
}

type Outcome = {
  tradeDate: string;
  stockCode: string;
  strength: number;
  highOpen: boolean;
  closePremiumPct: number;
  lowPct: number;
};

const BUCKETS = [
  { key: "Q1", label: "Q1 弱封单（当日最低 25%）" },
  { key: "Q2", label: "Q2 偏弱（25%-50%）" },
  { key: "Q3", label: "Q3 偏强（50%-75%）" },
  { key: "Q4", label: "Q4 强封单（当日最高 25%）" },
] as const;

function wilsonInterval(successes: number, trials: number) {
  if (trials <= 0) return null;
  const z = 1.959963984540054;
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denominator;
  const margin =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials)) /
    denominator;
  return {
    successes,
    trials,
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

function maxDrawdownPct(dailyReturns: number[]): number | null {
  if (!dailyReturns.length) return null;
  let equity = 1;
  let peak = 1;
  let maxDrawdown = 0;
  for (const dailyReturn of dailyReturns) {
    equity *= 1 + dailyReturn / 100;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.min(maxDrawdown, equity / peak - 1);
  }
  return maxDrawdown * 100;
}

function summarizeBucket(bucket: (typeof BUCKETS)[number], signalN: number, rows: Outcome[]): SealStrengthBucketStat {
  const n = rows.length;
  const highOpenN = rows.filter((r) => r.highOpen).length;
  const byDay = new Map<string, Outcome[]>();
  for (const row of rows) {
    const dayRows = byDay.get(row.tradeDate) ?? [];
    dayRows.push(row);
    byDay.set(row.tradeDate, dayRows);
  }

  // 日级聚类：每个交易日只贡献一个二元观测，避免把同日股票当独立样本。
  const dayHighOpenRates = [...byDay.values()].map(
    (dayRows) => dayRows.filter((r) => r.highOpen).length / dayRows.length,
  );
  const successfulDays = dayHighOpenRates.filter((rate) => rate >= 0.5).length;
  const highOpenDayWilson = wilsonInterval(successfulDays, dayHighOpenRates.length);

  // 每个交易日先对该档股票等权，再构造日频净值，避免股票多的日期权重更大。
  const dailyCloseReturns = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, dayRows]) =>
      dayRows.reduce((sum, row) => sum + row.closePremiumPct, 0) / dayRows.length,
    );

  const avgNextClosePremiumPct = n
    ? rows.reduce((sum, row) => sum + row.closePremiumPct, 0) / n
    : null;
  const worstNextLowPct = n ? Math.min(...rows.map((r) => r.lowPct)) : null;

  return {
    bucket: bucket.label,
    n,
    signalN,
    dayN: byDay.size,
    highOpenN,
    highOpenRate: n ? highOpenN / n : null,
    highOpenDayWilson,
    avgNextClosePremiumPct,
    maxDrawdownPct: maxDrawdownPct(dailyCloseReturns),
    worstNextLowPct,
    conclusion:
      n < 20
        ? null
        : "达到 20 个有效个股样本门槛；该结果仍为描述性统计，不能单独证明策略显著有效。",
  };
}

export async function getSealStrengthBacktest(shared?: { limitUps: Array<{ tradeDate: string; stockCode: string; closePrice: number | null; sealAmount: number | null; floatMarketCap: number | null; boardCount: number | null }>; boardHistory: Array<{ tradeDate: string; stockCode: string; boardCount: number | null }>; }): Promise<SealStrengthBacktest> {
  const sqlStartedAt = Date.now();
  const [calendar, limitUps, boardHistory] = await Promise.all([
    prisma.dailyMarket.findMany({
      select: { tradeDate: true },
      orderBy: { tradeDate: "asc" },
    }),
    shared ? Promise.resolve(shared.limitUps) : prisma.limitUp.findMany({
      select: {
        tradeDate: true,
        stockCode: true,
        closePrice: true,
        sealAmount: true,
        floatMarketCap: true,
        boardCount: true,
      },
    }),
    shared ? Promise.resolve(shared.boardHistory) : prisma.boardHistory.findMany({
      select: { tradeDate: true, stockCode: true, boardCount: true },
      orderBy: { tradeDate: "asc" },
    }),
  ]);
  const dates = calendar.map((row) => row.tradeDate);
  const nextDateByDate = new Map<string, string>();
  for (let i = 0; i < dates.length - 1; i++) {
    nextDateByDate.set(dates[i], dates[i + 1]);
  }

  const boardByKey = new Map(
    boardHistory.map((row) => [`${row.tradeDate}|${row.stockCode}`, row]),
  );
  const limitUpsByDate = new Map<string, typeof limitUps>();
  for (const row of limitUps) {
    const dayRows = limitUpsByDate.get(row.tradeDate) ?? [];
    dayRows.push(row);
    limitUpsByDate.set(row.tradeDate, dayRows);
  }

  const outcomesByBucket = new Map<string, Outcome[]>(
    BUCKETS.map((bucket) => [bucket.key, []]),
  );
  const signalCounts = new Map<string, number>(BUCKETS.map((bucket) => [bucket.key, 0]));
  let signalCount = 0;
  let missingNextBarCount = 0;

  // 预扫描：先算出每天的有效首板候选，收集真正需要的次日 (日期, 股票) 对，
  // 再按对读取 DailyStock，避免全表 114 万行进 Node。
  const pairs: DailyStockPair[] = [];
  const candidateByDate = new Map<string, Array<{ row: (typeof limitUps)[number]; strength: number }>>();
  for (const tradeDate of dates) {
    const nextDate = nextDateByDate.get(tradeDate);
    if (!nextDate) continue; // 最后一个交易日没有可观察的 T+1 结果。
    const candidates = (limitUpsByDate.get(tradeDate) ?? [])
      .filter((row) => {
        const board = boardByKey.get(`${tradeDate}|${row.stockCode}`);
        return (
          row.boardCount === 1 &&
          board?.boardCount === 1 &&
          row.sealAmount !== null &&
          row.sealAmount !== undefined &&
          Number.isFinite(row.sealAmount) &&
          row.sealAmount > 0 &&
          row.floatMarketCap !== null &&
          row.floatMarketCap !== undefined &&
          Number.isFinite(row.floatMarketCap) &&
          row.floatMarketCap > 0 &&
          row.closePrice !== null &&
          Number.isFinite(row.closePrice) &&
          row.closePrice > 0
        );
      })
      .map((row) => ({
        row,
        strength: (row.sealAmount as number) / (row.floatMarketCap as number),
      }))
      .sort((a, b) => a.strength - b.strength || a.row.stockCode.localeCompare(b.row.stockCode));

    candidateByDate.set(tradeDate, candidates);
    for (const candidate of candidates) {
      pairs.push({ date: nextDate, code: candidate.row.stockCode });
    }
  }

  const pairSqlStartedAt = Date.now();
  const dailyStocks = await loadDailyStockByPairs<{
    tradeDate: string;
    stockCode: string;
    open: number;
    high: number;
    low: number;
    close: number;
  }>(Prisma.sql`d.open, d.high, d.low, d.close`, pairs);
  console.info("[strategies] sealStrength DailyStock SQL", { elapsedMs: Date.now() - pairSqlStartedAt, returnedRows: dailyStocks.length });
  const dailyStockByKey = new Map(
    dailyStocks.map((row) => [`${row.tradeDate}|${row.stockCode}`, row]),
  );
  console.info("[strategies] sealStrength SQL rows", { elapsedMs: Date.now() - sqlStartedAt, returnedRows: calendar.length + limitUps.length + boardHistory.length + dailyStocks.length, rowCounts: { calendar: calendar.length, limitUp: limitUps.length, boardHistory: boardHistory.length, dailyStockPairs: dailyStocks.length } });

  for (const [tradeDate, candidates] of candidateByDate) {
    const nextDate = nextDateByDate.get(tradeDate);
    if (!nextDate) continue;

    // 每日横截面分四档，阈值只使用当日可见的首板样本。
    candidates.forEach((candidate, index) => {
      const bucketIndex = Math.min(
        BUCKETS.length - 1,
        Math.floor((index * BUCKETS.length) / candidates.length),
      );
      const bucket = BUCKETS[bucketIndex];
      signalCount++;
      signalCounts.set(bucket.key, (signalCounts.get(bucket.key) ?? 0) + 1);

      const next = dailyStockByKey.get(`${nextDate}|${candidate.row.stockCode}`);
      if (
        !next ||
        !Number.isFinite(next.open) ||
        !Number.isFinite(next.high) ||
        !Number.isFinite(next.low) ||
        !Number.isFinite(next.close) ||
        next.open <= 0 ||
        next.high <= 0 ||
        next.low <= 0 ||
        next.close <= 0
      ) {
        missingNextBarCount++;
        return;
      }

      const base = candidate.row.closePrice as number;
      const outcome: Outcome = {
        tradeDate,
        stockCode: candidate.row.stockCode,
        strength: candidate.strength,
        highOpen: next.open > base,
        closePremiumPct: (next.close / base - 1) * 100,
        lowPct: (next.low / base - 1) * 100,
      };
      outcomesByBucket.get(bucket.key)!.push(outcome);
    });
  }

  const buckets = BUCKETS.map((bucket) =>
    summarizeBucket(
      bucket,
      signalCounts.get(bucket.key) ?? 0,
      outcomesByBucket.get(bucket.key) ?? [],
    ),
  );

  return {
    asOf: dates[dates.length - 1] ?? "",
    dayCount: dates.length,
    signalCount,
    validSampleCount: buckets.reduce((sum, bucket) => sum + bucket.n, 0),
    missingNextBarCount,
    strengthDefinition: "封单强度 = T 日封单金额 sealAmount（元）/ T 日流通市值 floatMarketCap（元）；仅保留两者均为正且非空的首板。",
    bucketMethod: "每个交易日内对有效首板按封单强度升序排序，等频分为 Q1-Q4；Q4 为当日最强四分之一。不是全历史固定阈值。",
    metricDefinition: "次日高开 = T+1 open > T 日涨停 closePrice；收盘溢价 = (T+1 close / T 日 closePrice - 1) × 100%；最大回撤基于各档每日等权收盘溢价复利净值。未计手续费、滑点、涨停买不到等执行约束。",
    statisticalNote: "个股 n 仅作样本量展示。同日股票相关，不以个股作为独立观测计算 Wilson 区间；区间按交易日聚类，每日该档高开比例 >= 50% 记为成功日，Wilson 区间的 trials 为交易日数。该日级区间衡量的是“多数股票高开日占比”，不是个股高开率区间。n < 20 不输出结论。",
    buckets,
  };
}
```

## src/lib/services/strategySectorFirstSeal.ts

```typescript// ============================================================
// 战法：题材首封（Sector First-Seal）
// 假设：同一题材当日第一只封板的个股，次日相对题材内跟风股享有溢价
// 数据：LimitUp（themes/industry + firstLimitTime）+ DailyStock（次日 OHLC）
// 统计纪律：
//   - 分析单元 = (tradeDate, sector)，同日同题材多股先合成再汇总，避免伪独立
//   - 比例类指标给 Wilson 95% 区间；n<20 不写结论（conclusionReady=false）
//   - firstLimitTime 为 null/空则跳过该股；题材内有效封板时间不足 2 只则跳过该题材日
// ============================================================

import { db as prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";
import type { LimitUp } from "@prisma/client";
import { loadDailyStockByPairs, type DailyStockPair } from "@/lib/services/dailyStockPairs";

/** Wilson score interval for binomial proportion (default 95%). */
export function wilsonInterval(
  successes: number,
  n: number,
  z = 1.96
): { low: number; high: number } | null {
  if (n <= 0 || successes < 0 || successes > n) return null;
  const p = successes / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return {
    low: Math.max(0, (center - margin) / den),
    high: Math.min(1, (center + margin) / den),
  };
}

/** Normalize "H:MM" / "HH:MM" / "HH:MM:SS" → "HH:MM" for lexicographic compare; null if unusable. */
export function normalizeLimitTime(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/** Parse LimitUp.themes JSON array; fallback to industry as single sector tag. */
function sectorsOf(row: { themes: string | null; industry: string | null }): string[] {
  const out: string[] = [];
  if (row.themes) {
    try {
      const parsed = JSON.parse(row.themes) as unknown;
      if (Array.isArray(parsed)) {
        for (const x of parsed) {
          if (typeof x === "string" && x.trim()) out.push(x.trim());
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  if (out.length === 0 && row.industry && row.industry.trim()) {
    out.push(row.industry.trim());
  }
  return [...new Set(out)];
}

export interface GroupMetrics {
  /** 分析单元数 = (tradeDate, sector) 事件数（非个股数） */
  n: number;
  /** 次日高开率（事件级二元结果的比例） */
  highOpenRate: number | null;
  highOpenWilson: { low: number; high: number } | null;
  /** 用于 Wilson 的成功次数 */
  highOpenSuccesses: number;
  /** 次日收盘溢价 %：相对前收（优先 DailyStock.changePct） */
  avgClosePremiumPct: number | null;
  /** 次日最大回撤 %：从开盘计 (low-open)/open*100，负数表示向下 */
  avgMaxDrawdownPct: number | null;
  /** n>=20 才允许写结论 */
  conclusionReady: boolean;
}

export interface SectorFirstSealBundle {
  asOf: string;
  dayCount: number;
  /** 参与统计的 (日, 题材) 事件数 */
  eventCount: number;
  /** 至少 2 只有效封板时间的题材日才入样 */
  firstSeal: GroupMetrics;
  followers: GroupMetrics;
  /** 首封相对跟风的收盘溢价差（百分点，首封均值 - 跟风均值） */
  closePremiumSpreadPct: number | null;
  note: string;
}

interface EventLeg {
  highOpen: boolean;
  closePremiumPct: number;
  maxDrawdownPct: number;
}

interface LimitUpLite {
  tradeDate: string;
  stockCode: string;
  firstLimitTime: string | null;
  themes: string | null;
  industry: string | null;
}

interface DailyStockLite {
  tradeDate: string;
  stockCode: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number | null;
  changePct: number;
}

type LuRow = LimitUpLite & { t: string };

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function buildGroupMetrics(legs: EventLeg[]): GroupMetrics {
  const n = legs.length;
  if (n === 0) {
    return {
      n: 0,
      highOpenRate: null,
      highOpenWilson: null,
      highOpenSuccesses: 0,
      avgClosePremiumPct: null,
      avgMaxDrawdownPct: null,
      conclusionReady: false,
    };
  }

  // 事件级 highOpen 二元（跟风：事件内跟风平均高开率 >= 0.5 记为 1）+ Wilson
  let successes = 0;
  const closePremiums: number[] = [];
  const drawdowns: number[] = [];
  for (const l of legs) {
    if (l.highOpen) successes += 1;
    closePremiums.push(l.closePremiumPct);
    drawdowns.push(l.maxDrawdownPct);
  }

  const result: GroupMetrics = {
    n,
    highOpenRate: successes / n,
    highOpenWilson: wilsonInterval(successes, n),
    highOpenSuccesses: successes,
    avgClosePremiumPct: mean(closePremiums),
    avgMaxDrawdownPct: mean(drawdowns),
    conclusionReady: n >= 20,
  };
  return result;
}

function legFromDs(ds: DailyStockLite): EventLeg | null {
  const prev =
    ds.prevClose != null && ds.prevClose > 0
      ? ds.prevClose
      : ds.open > 0
        ? ds.open / (1 + (ds.changePct ?? 0) / 100)
        : null;
  if (prev == null || prev <= 0 || ds.open == null || ds.open <= 0) return null;
  const highOpen = ds.open > prev;
  const closePremiumPct =
    ds.changePct != null && Number.isFinite(ds.changePct)
      ? ds.changePct
      : ((ds.close - prev) / prev) * 100;
  const maxDrawdownPct = ((ds.low - ds.open) / ds.open) * 100;
  if (!Number.isFinite(closePremiumPct) || !Number.isFinite(maxDrawdownPct)) return null;
  return { highOpen, closePremiumPct, maxDrawdownPct };
}

/**
 * 题材首封回测：
 * 1) 按日解析涨停股所属题材（themes JSON，否则 industry）
 * 2) 同一 (日, 题材) 内按 normalize(firstLimitTime) 最早且非 null 者为「首封」
 * 3) 其余有效时间的涨停股为「跟风」；跟风在事件内先平均，再跨事件汇总
 * 4) 次日指标来自 DailyStock（open/high/low/close/prevClose/changePct）
 */
export async function getSectorFirstSealBundle(sharedLimitUps?: LimitUp[]): Promise<SectorFirstSealBundle> {
  const sqlStartedAt = Date.now();
  const limitUps: LimitUpLite[] = sharedLimitUps ?? await prisma.limitUp.findMany({
    orderBy: [{ tradeDate: "asc" }, { stockCode: "asc" }],
    select: {
      tradeDate: true,
      stockCode: true,
      firstLimitTime: true,
      themes: true,
      industry: true,
    },
  });

  const dates = [...new Set(limitUps.map((r) => r.tradeDate))].sort();
  const nextDate = new Map<string, string>();
  for (let i = 0; i < dates.length - 1; i++) {
    nextDate.set(dates[i], dates[i + 1]);
  }

  const dsKey = (d: string, c: string) => `${d}|${c}`;

  const byDateSector = new Map<string, Map<string, LuRow[]>>();

  for (const row of limitUps) {
    const t = normalizeLimitTime(row.firstLimitTime);
    if (!t) continue;
    const sectors = sectorsOf(row);
    if (sectors.length === 0) continue;
    if (!byDateSector.has(row.tradeDate)) byDateSector.set(row.tradeDate, new Map());
    const secMap = byDateSector.get(row.tradeDate)!;
    for (const sec of sectors) {
      if (!secMap.has(sec)) secMap.set(sec, []);
      const luRow: LuRow = {
        tradeDate: row.tradeDate,
        stockCode: row.stockCode,
        firstLimitTime: row.firstLimitTime,
        themes: row.themes,
        industry: row.industry,
        t,
      };
      secMap.get(sec)!.push(luRow);
    }
  }

  // 预扫描：先按原逻辑算出每个 (日, 题材) 事件的首封与跟风名单，
  // 收集真正需要的次日 (日期, 股票) 对，再按对读取 DailyStock，避免全表 114 万行进 Node。
  interface PendingEvent {
    nd: string;
    first: LuRow;
    followerRows: LuRow[];
  }
  const pendingEvents: PendingEvent[] = [];
  const pairs: DailyStockPair[] = [];

  for (const [date, secMap] of byDateSector) {
    const nd = nextDate.get(date);
    if (!nd) continue;

    for (const [, rows] of secMap) {
      const byCode = new Map<string, LuRow>();
      for (const r of rows) {
        const prev = byCode.get(r.stockCode);
        if (!prev || r.t < prev.t) byCode.set(r.stockCode, r);
      }
      const uniq = [...byCode.values()].sort((a, b) =>
        a.t < b.t ? -1 : a.t > b.t ? 1 : a.stockCode.localeCompare(b.stockCode)
      );
      if (uniq.length < 2) continue;

      const first = uniq[0];
      const followerRows = uniq.slice(1);
      pendingEvents.push({ nd, first, followerRows });
      pairs.push({ date: nd, code: first.stockCode });
      for (const f of followerRows) {
        pairs.push({ date: nd, code: f.stockCode });
      }
    }
  }

  const pairSqlStartedAt = Date.now();
  const dailyStocks = await loadDailyStockByPairs<{
    tradeDate: string;
    stockCode: string;
    open: number;
    high: number;
    low: number;
    close: number;
    prevClose: number | null;
    changePct: number;
  }>(Prisma.sql`d.open, d.high, d.low, d.close, d."prevClose", d."changePct"`, pairs);
  console.info("[strategies] sectorFirstSeal DailyStock SQL", { elapsedMs: Date.now() - pairSqlStartedAt, returnedRows: dailyStocks.length });
  const dsMap = new Map<string, DailyStockLite>();
  for (const r of dailyStocks) {
    dsMap.set(dsKey(r.tradeDate, r.stockCode), r as DailyStockLite);
  }

  console.info("[strategies] sectorFirstSeal SQL rows", { elapsedMs: Date.now() - sqlStartedAt, returnedRows: limitUps.length + dailyStocks.length, rowCounts: { limitUp: limitUps.length, dailyStockPairs: dailyStocks.length } });
  const firstLegs: EventLeg[] = [];
  const followLegs: EventLeg[] = [];

  for (const { nd, first, followerRows } of pendingEvents) {
    const firstDs = dsMap.get(dsKey(nd, first.stockCode));
    if (!firstDs) continue;
    const firstLeg = legFromDs(firstDs);
    if (!firstLeg) continue;

    const fLegs: EventLeg[] = [];
    for (const f of followerRows) {
      const ds = dsMap.get(dsKey(nd, f.stockCode));
      if (!ds) continue;
      const leg = legFromDs(ds);
      if (leg) fLegs.push(leg);
    }
    if (fLegs.length === 0) continue;

      const followHighOpenRate = fLegs.filter((l) => l.highOpen).length / fLegs.length;
      const avgClose = mean(fLegs.map((l) => l.closePremiumPct));
      const avgDd = mean(fLegs.map((l) => l.maxDrawdownPct));
      if (avgClose == null || avgDd == null) continue;

      const followLeg: EventLeg = {
        highOpen: followHighOpenRate >= 0.5,
        closePremiumPct: avgClose,
        maxDrawdownPct: avgDd,
      };

      firstLegs.push(firstLeg);
      followLegs.push(followLeg);
  }

  const firstSeal = buildGroupMetrics(firstLegs);
  const followers = buildGroupMetrics(followLegs);

  const closePremiumSpreadPct =
    firstSeal.avgClosePremiumPct != null && followers.avgClosePremiumPct != null
      ? firstSeal.avgClosePremiumPct - followers.avgClosePremiumPct
      : null;

  const asOf = dates[dates.length - 1] ?? "";
  const note =
    firstSeal.n < 20
      ? `事件数 n=${firstSeal.n} < 20，样本不足，不写结论；仅供描述性参考。分析单元为 (交易日, 题材)，同题材跟风已事件内平均。`
      : `事件数 n=${firstSeal.n} ≥ 20。分析单元为 (交易日, 题材)；同日同题材跟风股已先平均再汇总，避免伪独立样本。`;

  return {
    asOf,
    dayCount: dates.length,
    eventCount: firstSeal.n,
    firstSeal,
    followers,
    closePremiumSpreadPct,
    note,
  };
}
```

## src/lib/services/dailyStockPairs.ts

```typescript// ============================================================
// 按精确 (tradeDate, stockCode) 对批量读取 DailyStock。
// 替代全表 findMany：调用方先算出真正需要的次日行情对（最多约涨停股数），
// 再用 VALUES JOIN 一次取回，避免把 114 万行拉进 Node 建 Map。
// ============================================================

import { Prisma } from "@prisma/client";
import { db as prisma } from "@/lib/db";

export interface DailyStockPair {
  date: string;
  code: string;
}

const CHUNK_SIZE = 4000; // 每块参数数 = CHUNK_SIZE * 2，远低于 PG 65535 上限

/**
 * selectSql 例：Prisma.sql`d.open, d.high, d.low, d.close`
 * 返回行含 tradeDate / stockCode 及 selectSql 指定列（别名同列名）。
 */
export async function loadDailyStockByPairs<R>(
  selectSql: Prisma.Sql,
  pairs: DailyStockPair[],
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < pairs.length; i += CHUNK_SIZE) {
    const chunk = pairs.slice(i, i + CHUNK_SIZE);
    if (chunk.length === 0) continue;
    const values = Prisma.join(
      chunk.map((p) => Prisma.sql`(${p.date}, ${p.code})`),
    );
    const rows = await prisma.$queryRaw<R[]>(Prisma.sql`
      SELECT d."tradeDate" AS "tradeDate", d."stockCode" AS "stockCode", ${selectSql}
      FROM "DailyStock" d
      JOIN (VALUES ${values}) AS v(date, code)
        ON d."tradeDate" = v.date AND d."stockCode" = v.code
    `);
    out.push(...rows);
  }
  return out;
}
```
