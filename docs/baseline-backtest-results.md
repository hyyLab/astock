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


