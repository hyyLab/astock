# 趋势战法首批回测方案（轮次 1 / PLAN）

> **轮次 2 规则确认（2026-11-29）**：A/C 以主控提供的候选清单覆盖原方案旧版中与候选清单不一致的过滤条件；B 沿用本节方案 §2.2 的完整量化规则；D 严格以本方案 §2.4 为准（大盘前 20% / 中盘 50% / 小盘后 30%）。

> 项目：`prj-1795944658316-yhpm / 趋势战法回测`
> 仓库 / 分支：`hyyLab/astock` · `feat/trend-strategies`，基线 HEAD `dd2c72d`
> 本轮独立读取远端分支重做，产出即方案本体；只定口径与规则，本轮不实现代码、不产出收益结论。

## 0. 基线与候选来源

分支已落地的资产（本方案在其上扩展，不推翻）：

| 资产 | 位置 | 现状 |
|---|---|---|
| 全市场日线表 | `prisma/schema.prisma:496` `DailyBarAll` + `prisma/migrations/202611290001_daily_bar_all/migration.sql` | `(tradeDate, stockCode)` 主键，OHLCV + amount，东财 `push2his` 前复权 `klt=101,fqt=1` |
| 日线采集/导入 | `scripts/collect-daily-bars.ts`、`scripts/import-daily-bars.ts`、`docs/trend-strategies-daily-bars.md` | 默认区间 2021-11-29 ~ 2026-11-27；成交量单位手、成交额元 |
| 回测引擎 | `src/backtest/trendBacktest.ts` | 已实现 `A_BREAKOUT_60`、`B_LIMITUP_MIDCAP`，含 T+1 开盘成交、指标、市值分组、±20% 敏感性 |
| CLI | `scripts/run-trend-backtest.ts`（`bun run backtest:trend`） | 目前只接受两个 strategy id |
| 数据质量红线 | `docs/field_mapping.md`、`docs/trend-strategies-intraday-validation.md` | 历史字段 MISSING 哨兵；`IntradaySnap` 聚合只是采样代理，禁止当作官方 OHLC 成交价 |

候选清单 `notes/astock/trend-strategy-candidates.md` 属派活系统本地 notes，未随仓库提交（`git ls-tree -r HEAD` 与 `git log --all -- notes/...` 均无此路径）。本方案按候选池 5 条（A 60 日新高突破、B 涨停梯队中军、C 缩量回踩、D 市值分层 RPS 轮动、E 融资余额确认）与分支已落地的 A/B 对齐选定，排除 E（需外部两融日频数据）与北向资金流向（日频信号不可得）。清单若后续推到分支，按 ID 对齐即可，规则不变。

**首批选定 4 条：**

| ID | 名称 | 状态 | 数据源 |
|---|---|---|---|
| `A_BREAKOUT_60` | 60 日新高突破 + 市值分层 | 已实现，本轮只锁口径 | 日线 OHLCV + 流通市值 |
| `B_LIMITUP_MIDCAP` | 涨停梯队外溢「中军」 | 已实现，本轮只锁口径 | 日线 + `LimitUp`/`SentimentDaily` 派生 |
| `C_PULLBACK_MA10` | 缩量回踩 MA10 不破（低吸趋势） | 待实现 | 日线 OHLCV + 流通市值 |
| `D_SIZE_RPS_ROTATION` | 市值分层 + RPS60 风格轮动（周频） | 待实现 | 日线 OHLCV + 流通市值 |

四条全部只用日线 OHLCV + 流通市值 + 库内已派生的涨停/题材/情绪字段，零外部接口。

---

## 1. 统一回测口径（4 条共用，硬约束）

### 1.1 数据窗口与价格

- **主统计窗口 = 最近 220 个交易日**：与 `scripts/backfill-history.ts:31-32` 的 `target = dates.slice(-220)` 及现有 4 个打板战法的历史窗口对齐，保证互补性比较同窗。
- **预热窗口 = 之前 80 个交易日**：仅用于计算 `ma60 / ma20Slope10 / high60 / rps60 / return60`，**不产生交易、不计入净值**。读取总量 = 300 根/股；`dates` 截后 220 根进入 `runCore`。
- 价格序列统一取 `DailyBarAll` 前复权 OHLCV。`docs/trend-strategies-daily-bars.md` 已注明前复权价适合特征但**不等于历史真实成交价**：首批回测接受该近似，并把「不复权开盘价 / 供应商校验开盘价」列为敏感性项（§6）；严禁使用 `IntradaySnap` 聚合代理 open 作为成交价。
- 每个交易日报告日线覆盖率和市值非空率，分母均为当日 `StockBasic(status=active)` 且非 ST 股票数；任一低于 90% 标记 `data_gap`，该日不产生信号、不执行买卖。已有仓位只按个股当日可用日线盯市，缺行沿用最近收盘；data_gap 日期不计入有效交易日门槛。

### 1.2 成交模型

- **T 日收盘计算信号 → T+1 开盘价成交**（引擎 `pendingEntries/pendingExits` 已实现，不引入未来函数、遵守 T+1）。
- T 日信号过滤：收盘涨停/跌停标的均不入场；T+1 买入可执行条件：`!isSuspended && !isOneWord && |open - prevClose×(1+limitRate)| > 0.01`（只按成交时的开盘价是否封在涨停价判断，不用收盘涨停标记反推开盘不可买）。
- T+1 卖出可执行条件：`!isSuspended && !isOneWord && |open - prevClose×(1-limitRate)| > 0.011`（只按开盘价是否封在跌停价判断；若开盘可卖、盘中随后跌停，仍按开盘成交）。
- 出场信号在 T 日收盘触发，T+1 开盘执行；不可成交则挂起顺延，最多 2 个交易日，超过则撤单并按最近可用收盘估值，记 `exitReason=unfillable_timeout`。
- 涨跌停幅度 `limitRate`：主板 10%、创业/科创 20%、北交 30%（含 4/8/92 开头代码）、ST 5%（ST 标的另按过滤规则剔除）；开盘价与理论涨跌停价比较，容差 0.01。前复权因子在除权除息日前后变化时，理论限价可能偏离真实交易所限价，属于当前数据字段的残余限制。
- 期末仍持仓：按最后交易日收盘估值平仓，记 `exitReason=样本期末按收盘估值`（引擎已实现），避免悬空仓位。

### 1.3 剔除规则（信号与成交两处都要过）

| 项 | 判定 |
|---|---|
| ST / 退市 | `stockName` 含 `ST`/`退市`/`摘牌`，或 `status != active` |
| 次新 | 上市不足 **120 个交易日**（`listingDate` 为空时按该股样本内首根日线起算 <120 根）；引擎现状是 60 自然日，本方案统一收紧到 120 交易日并列为代码改动点 |
| 停牌 | 当日无 `DailyBarAll` 行，或 `volume<=0` / `close<=0` / OHLC 非有限值 |
| 一字板 | `|high-low| < 1e-6` |
| 当日涨停 | `|close - prevClose×(1+rate)| <= 0.01`（信号日不可买、买入日不可买） |
| 当日跌停 | `|close - prevClose×(1-rate)| <= 0.01` |
| 数据 MISSING | 历史 `sealAmount / firstLimitTime / upCount` 等 MISSING 字段不得作为任何趋势策略的入场条件（`docs/field_mapping.md`）；B 只用 `themes / boardCount`，不用首封时间 |

### 1.4 成本与仓位

- **基准成本 = 往返合计 0.15%**（买入 0.075% + 卖出 0.075%，含佣金、印花税、过户费），稳健档 **0.20%**。引擎 `feeRate` 即往返总成本：`netReturn = gross - feeRate`，日净值每边扣 `feeRate/2`。
- 口径歧义主动澄清：任务文字「成本双边 0.15-0.2%」若按「每边各 0.15–0.20%」理解即往返 0.30–0.40%，作为**高压档**单独跑一次并在报告中并列，避免口径误读。
- 开盘价成交不叠加额外滑点（避免双重计费）；滑点 0 / 5bp / 10bp 作为敏感性项（§6）。
- 初始资金 100 万；单票 ≤10%、最多 5 仓、组合总目标仓位 50%（引擎 `DEFAULT_CONFIG`）；未占用资金按 0 收益现金；无杠杆、无融券、不做日内回转。

### 1.5 指标定义（8 项 + 分组）

| 指标 | 定义 |
|---|---|
| 年化收益 | `(1+总收益)^(252/交易天数)-1` |
| 最大回撤 MDD | 日净值曲线 `equity/peak-1` 的最小值（≤0） |
| Calmar | 年化 / \|MDD\|，MDD=0 时为 `null` |
| Sharpe | `mean(日收益)/std(日收益)×√252`，无风险利率 0，方差 0 时 `null` |
| 胜率 | `netReturn>0` 笔数 / 总笔数 |
| 盈亏比 | 平均盈利 / \|平均亏损\|，缺任一方向为 `null` |
| 换手率 | `Σ(weight×2)/交易天数 ×100%` |
| 平均持仓天数 | 逐笔 `holdingDays` 均值（交易日） |

附加输出：`exposurePct`（有持仓天数占比）、`data_gap` 天数、不可成交次数、**退出原因分布**（每个 reason 的笔数/胜率/平均净收益）、逐笔明细 `TrendTrade[]`、日净值曲线。

**分市场阶段**：按**信号日**的 `SentimentDaily.sentimentStage` 打标签（冰点/修复/升温/高潮/极强，阈值 20/40/60/80 来自 `src/lib/calc/sentiment.ts` 的 `sentimentStage`（唯一权威））。每阶段输出 笔数 / 胜率 / 平均净收益 / 年化 / MDD；**每阶段 <20 笔标「样本不足」且不计算年化与 MDD**。缺失 stage 的日期单列 `UNLABELED`。

**按市值分组**：`<50亿 / 50-100 / 100-300 / 300-500 / 500-800 / >800亿`（引擎 `metrics()` 已实现），每组给出 笔数 / 胜率 / 平均净收益，并补充组内 MDD 与 Calmar。

---

## 2. 四条战法的可量化规则

字段名与 `src/backtest/trendBacktest.ts` 的 `TrendFeature` 一致：`ma10/ma20/ma60/ma20Slope10/ma60Slope10/volumeRatio/rps60/return5/return20/return60/amplitude20/high20Close/high60/low20/isOneWord/isLimitUp/isLimitDown/floatMarketCap/limitRate`。所有阈值在 §6 中做敏感性；`rollingBand()` 提供「该股此前 60 根样本的滚动分位数」替代固定阈值（A/B 已用）。

### 2.1 A `A_BREAKOUT_60` — 60 日新高突破 + 市值分层

> 轮次 2 规则按 2026-11-29 主控合并候选清单校准；不再叠加旧版的市场宽度、MA60 斜率、振幅分位过滤。

**入场**（T 收盘算，全部 AND）：
1. 该股此前 60 根日线齐全；`close / max(此前60根 high) ∈ (1, 1.03]`。
2. 当日涨幅 `close/prevClose-1 < 0.095`。
3. `volumeRatio ∈ [vLo, vHi]`，`[vLo,vHi]=rollingBand(此前60日 volumeRatio, 0.60, 0.95, 1.5, 4.0)`；样本 <20 根回退 `[1.5, 4.0]`。
4. `ma20 > ma60` 且 `close > ma20`；`floatMarketCap ∈ [50e8, 800e8]`。
5. 通过 §1.3 全部剔除项；按 `rps60` 降序，按仓位上限取前 N。

**出场**（T 收盘触发，T+1 开盘卖，任一）：`close < ma20`；或 `close < signalClose×0.95`；或持有 ≥5 日且连续 5 日未再创收盘新高；或持有 ≥20 交易日。

**适合阶段**：修复后段 / 升温初段。**最大失效风险**：A 股假突破多，次日高开滑点吃掉 alpha；60 日新高信号在量化资金下自相关变弱。

### 2.2 B `B_LIMITUP_MIDCAP` — 涨停梯队外溢中军

**入场**（T 收盘算，全部 AND）：
1. 市场：`market.highestBoard >= 4` 且 `highestBoard >= 前一日 highestBoard`；`limitUpCount >= 30`；`brokenCount/(limitUpCount+brokenCount) < 0.30`。
2. 题材：`themeByDate[T]` 中涨停数 ≥3 的题材，且 `themeByDate[T-1]` 同题材也 ≥3（连续两日），优先取 `LimitUp.themes`，无则回退 `DailyConcept(kind="theme")`（引擎已实现）。
3. 个股归属该题材（或 `return5` 0.05 桶聚类回退）；`floatMarketCap ∈ [50e8, 500e8]`。
4. `close > ma20 > ma60`，`ma20Slope10 > 0`；`return20 ∈ [0.10, 0.45]`；`close >= high20Close×0.92`；`volumeRatio ∈ [vLo,vHi]`（同 A 的滚动分位，默认 `[1.2, 3.5]`）。
5. 近 5 日 + 当日无单日跌幅 < -7%；通过 §1.3 全部剔除项；该股此前 ≥60 根日线。
6. 排序 `题材涨停数 × rps60` 降序，最多取 3 只。

**出场**：`close < ma10`；或单日跌幅 <-7% 且 `volumeRatio > 2`；或 `highestBoard` 从 ≥4 降至 ≤2 且连续 2 日（全局清仓）；或 `close <= highClose×0.92`（入场后最高收盘回撤 8%）；或持有 ≥10 交易日。

**适合阶段**：升温→高潮的题材扩散期（龙头一字买不进，中军是唯一可成交仓位，与打板互补最强）。**最大失效风险**：龙头断板后中军补跌更晚更急，T+1 无法当日止损；题材规则归类错误会把无关票纳入。

### 2.3 C `C_PULLBACK_MA10` — 均线多头 + MA20 缩量回踩（轮次 2 校准）

> 保留 `C_PULLBACK_MA10` ID 兼容既有调用；按主控候选清单，实际回踩参考线是 MA20，而不是 MA10。

**入场**（T 收盘算，全部 AND）：
1. 该股此前 ≥60 根日线；通过 §1.3 全部剔除项；`floatMarketCap ∈ [30e8, 500e8]`。
2. 趋势前置：`close > ma60`；`ma20 > ma60`；`ma20Slope10 > 0`。
3. 回踩窗口：此前第 3–8 根日线内存在 `low ∈ [ma20×0.98, ma20×1.02]`；该回踩日 `volumeRatio <= 0.7`；回踩窗口内每日 `close/prevClose-1 > -0.07`。
4. 确认日（T 日）：`close > open` 且 `close > ma10`、`close > ma20`。
5. 排序 `rps60` 降序，最多取 3 只（配合 5 仓上限）。

**出场**：`close < ma20` 连续 2 日（计数器）；或 `close <= highClose×0.93`（最高收盘回撤 7%）；或持有 ≥20 交易日。

**适合阶段**：牛市初中期、主线二波；震荡市假信号较多。**最大失效风险**：前期妖股「二波」可能不成立，回踩直接 A 字杀；固定量能阈值跨制度周期可能失效。

### 2.4 D `D_SIZE_RPS_ROTATION` — 市值分层 + RPS60 风格轮动（新增，周频）

**入场**（每周最后一个交易日 T 收盘算，下一交易日开盘调仓）：
1. 按当日全市场 `floatMarketCap` 横截面分位分三档：大盘前 20% / 中盘中间 50% / 小盘后 30%；分位每日滚动重算（防解禁跳档）。
2. 各档 `R_tier(20)` = 档内所有有效股票 `return20` 的等权均值；选出 `R_max` 档，要求 `R_max > 0` 且 `R_max - R_次高 >= 0.03`。风格不明确则空仓。
3. 档内选股：`rps60 >= 0.80`；`close > ma20 > ma60`；近 20 日最大收盘回撤 `<= 12%`（用窗口内 `max(close)/min(close)-1` 的倒数口径，实现时统一为 `1 - min(close)/max(close)`）；`MA(volumeRatio,20) ∈ [0.8, 2.5]`；上市 ≥120 交易日；通过 §1.3 全部剔除项。
4. 取 `rps60` 前 5 只等权，每票 10%、总仓位 50%；信号日 `stage` 打标签用于分组统计。

**出场**（周调仓 + 日频硬止损）：周调仓时不再满足 §2.4 入场条件即卖出；或 `R_tier(20) < 0` 或落后次高档 ≥3pp → 整档清仓；个股 `close < ma20` 触发日频硬止损（T+1 开盘，不可卖顺延）；持有满 5 交易日进入下一调仓窗口。

**实现方式**：D 通过 `trendStrategyDefinitions` 注册为 `schedule: "weekly"`；其余三条注册为 `daily`。通用引擎统一调用策略的 `select/exit` 函数，周频调仓分支负责同日先卖后买，新增策略不需要再修改核心撮合循环。

**适合阶段**：震荡结构性轮动市、修复后风格确立期；普涨高潮期跑不赢打板（互补点）。**最大失效风险**：风格骤变（微盘踩踏）时 20 日动量系统性追高；小盘档一字/无量导致信号不可成交。

---

## 3. 数据来源字段映射（astock PG，220 交易日日线）

| 回测字段 | PG 来源 | 说明 |
|---|---|---|
| `open/high/low/close/volume/amount` | `DailyBarAll` (`prisma/schema.prisma:496`) | 东财 `push2his` 前复权；volume 手、amount 元；主键 `(tradeDate,stockCode)` |
| `tradeDate` 序列 | `DailyBarAll` 去重排序 ∩ `DailyMarket.tradeDate` | 交易日日历以指数/市场表为准，缺日线日为停牌/缺失 |
| `floatMarketCap` | 仅 `DailyStock.floatMarketCap` | `DailyBarAll` schema 不含该列；不读取 `IntradaySnap` 补值；NULL 不估算，按覆盖率护栏处理 |
| `stockName / listingDate / status` | `StockBasic` | ST、次新、退市判定 |
| `limitUpCount / brokenCount` | `DailyMarket` | 市场宽度、炸板率 |
| `highestBoard / sentimentStage / sentimentTemperature` | `SentimentDaily` | B 的梯队条件、分阶段标签 |
| `themes / boardCount` | `LimitUp` | B 的题材连续性与连板高度；`themes` 为 JSON 数组 |
| 题材回退 | `DailyConcept(kind="theme")` + `StockConcept` | 引擎已实现回退链 |
| `ma*/rps60/return*/volumeRatio/...` | 由 `DailyBarAll` 在 `buildFeatures()` 内存派生 | 预热 80 根，零额外表 |

**220 日窗口核验**：`docs/field_mapping.md` 明确「其余战法的有效窗口需按字段非空后的实际样本数核验，不得统一宣称 220 天」。因此首次运行必须输出 `coverage-by-day.csv 风格的覆盖率表`：每日有效股票数、市值非空数、题材非空数、stage 非空数；任一关键字段非空率 <90% 的日期标 `data_gap`。**`IntradaySnap` 聚合代理值（首快照 open、采样 high/low、末快照 close）全程禁止作为成交价**（`docs/trend-strategies-intraday-validation.md`）。

---

## 4. 参数敏感性方案

1. **单参数 ±20%**：引擎 `runTrendBacktest()` 已对 `DEFAULT_PARAMS[strategy]` 每个数值参数做 `value×0.8 / ×1.2` 单独扰动并输出 `minus20 / plus20` 的 `TrendMetrics`。C、D 加入后沿用同一机制，参数表见 §2 各条阈值与 `trendStrategyDefaults`。
2. **分位数替代**：对每个阈值型参数（`volumeRatio` 上下界、`return20` 区间、`amplitude20`、`floatMarketCap` 边界）同时跑「固定阈值版」与「该股/全市场滚动 60 日分位版」（`rollingBand()` 已提供），观察跨制度周期漂移。
3. **成本与成交摩擦**：往返 0.15% → 0.20% → 每边口径 0.30%；滑点 0 / 5bp / 10bp；次新阈值 60 / 120 交易日。
4. **组合约束**：`maxPositions` 3/5/8、`maxWeight` 8%/10%/15%；D 的分档 20/50/30 → 25/50/25、调仓周频 → 双周频。
5. **样本外分割**：前 110 交易日定参、后 110 交易日验证（walk-forward 一格）；另按 2024 年前后制度分段复算。基准参数只在定参段确定，禁止全样本网格选优后报告最优值（引擎 `notes` 已声明「不代表重新优化参数」）。
6. **稳健判据（全部满足才判稳健）**：Calmar 下降 ≤30%、胜率变化 ≤5pp、`tradeCount` 变化 ≤50%、MDD 恶化 ≤5pp、样本外段 Calmar >0；任一失败标「参数敏感」，报告中只呈现基准参数结果 + 敏感性区间，禁止挑选最优参数作为结论。

---

## 5. 与现有 4 个打板战法的对比口径（明确基准）

### 5.1 基准 4 个打板战法

以 `src/lib/services/strategies.ts` 编号 1–4 为准（也是 `/api/strategies` Bayes 输入的前 4 类）：

| # | 战法 | 原生统计单元 | 原生「胜」定义 |
|---|---|---|---|
| 1 | 连板晋级 `promotion` | 每档 N 板 → N+1 板 | 次日晋级成功 |
| 2 | 首板封板时间 `firstBoardTime` | 10:30前 / 10:30-14:30 / 14:30后 | 次日晋级成 2 板 |
| 3 | 反包 `rebound` | `isRebound` 涨停股 | 次日再涨停 |
| 4 | 情绪温度分层 `sentimentTemp` | 冰点 / 修复 / 升温 / 高潮 / 极强（`sentimentStage` 五档） | 次日「昨日涨停今日均涨」>0 |

`sealStrength`（封单相对强度，`strategySealStrength.ts`）与 `sectorFirstSeal`（题材首封，`strategySectorFirstSeal.ts`）属后续分支扩展，列为**附加对照第 5/6 类**，单列一表，不计入基准 4 个；若主控要求 6 类，按同样两层口径平铺即可。

### 5.2 两层对齐（关键：原生口径不可直接比）

- **L1 收益可比层**：把 4 个打板战法**重算成逐笔交易 + 日净值曲线**——T 日满足战法条件的股票为信号，T+1 开盘买入，持有 1 个交易日后 T+1（或 T+2 开盘）卖出；涨停开盘买不进记「不可成交」并剔除，与趋势口径完全一致。同 220 日窗口、同 §1.3 剔除、同 0.15% 成本、同 10%/5仓/50% 仓位，输出 §1.5 同一套 8 指标 + 阶段/市值分组。**禁止用原生「次日高开率 / 晋级率」冒充收益与趋势战法比胜率**。
- **L2 原生统计层**：保留原 Wilson 95% 区间、分层率、`n<20 不写结论` 纪律，单独列表作信号质量参照，不与 L1 混算。

### 5.3 互补性 5 项量化指标

1. **信号日重叠率** = `|趋势开仓日 ∩ 打板开仓日| / |趋势开仓日 ∪ 打板开仓日|`，目标 <30%。
2. **日收益相关性**：趋势组合日收益 vs 打板组合日收益的 Pearson ρ（全样本 + 下跌日子样本），目标 ρ ≤0.3。
3. **阶段互补矩阵**：5 阶段 × 2 类的 年化 / 胜率 / MDD，检验「打板年化 <0 且趋势年化 >0」的阶段数 ≥1（预期出现在冰点/修复）。
4. **组合改善检验**：50/50 资金按日再平衡合并净值，要求合并 Calmar ≥ 两类单独最大值，且合并 MDD 不劣于两者；至少改善其一而另一不恶化方可判「互补」。
5. **回撤重叠天数占比**：两类同日负收益天数 / 总交易日，目标 <25%；另报平均持仓天数差（趋势 5–20 日 vs 打板 1 日），要求 ≥5 日以确认持仓周期正交。

---

## 6. 执行计划与验收门槛

| 步骤 | 文件 / 命令 | 交付 |
|---|---|---|
| 1 | `docs/trend-strategy-backtest-plan.md`（本方案） | 口径冻结 |
| 2 | `src/backtest/trendBacktest.ts`：新增 `C_PULLBACK_MA10` / `D_SIZE_RPS_ROTATION` 参数与信号/出场分支；`TrendTrade` 增 `stage`；`metrics()` 增阶段分组、退出原因分布；`loadTrendData()` 增 220+80 窗口裁剪与覆盖率；次新阈值 60→120 | 4 条策略可跑 |
| 3 | `scripts/run-trend-backtest.ts` 支持 4 个 id，输出 JSON 到 `data/trend-backtest/`（该目录已 gitignore） | `bun run backtest:trend C_PULLBACK_MA10` 等 |
| 4 | `scripts/compare-board-strategies.ts`（新增）：L1 重算 4 个打板战法 + §5.3 五项互补指标 | `comparison.json` |
| 5 | `docs/trend-backtest-report.md`：4 条基准结果、敏感性表、阶段/市值分组、互补性矩阵、覆盖率与数据缺口 | 结果报告 |

**验收门槛**：

1. 4 条策略各产出完整 8 指标 + 阶段分组 + 市值分组 + 退出原因分布 + 覆盖率表。
2. 数据红线：前复权成交价近似已披露；`IntradaySnap` 代理未用于成交；历史 MISSING 字段未进入入场条件；`data_gap` 日期全部作废并列出。
3. 稳健性：至少 2 条策略在样本外 110 日段 Calmar >0 且通过 §4 稳健判据。
4. 互补性：§5.3 至少 2 项达标，并给出阶段互补矩阵。
5. 所有数字附带样本量；任一分组样本 <20 笔标「样本不足」，不出年化/MDD 结论。

---

## 7. 已知偏差（写进报告，不隐藏）

- `DailyBarAll` 为**前复权**价，T+1 开盘成交用同一序列近似，与真实成交价存在公司行为偏差；首批接受，敏感性项覆盖。
- `IntradaySnap` 是异动筛选后的采样代理，首快照 open / 采样 high-low / 末快照 close 均有误差，**全程只作数据质量审计**。
- 历史 `firstLimitTime / sealAmount / openCount / upCount` 为 NULL 或 -1 哨兵，B 的题材归类依赖规则引擎 `themes`，存在错分组风险。
- 220 日窗口与「有效样本数」不是一回事：必须按字段非空核验后报告实际有效天数（`docs/field_mapping.md`）。
- 题材/梯队类条件依赖 `LimitUp` 派生字段，属于库内自建派生（零外部数据），但会随采集规则版本 `fieldVersion` 漂移，报告需记录数据版本与 `asOf`。