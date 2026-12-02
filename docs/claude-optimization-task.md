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

> **重要——关于 220 天窗口**：这 220 天基本是单边熊市（2026 年），直接在上面调参数会往「提前止损、熊市苟住」方向过拟合，熊市好看牛市就废。DailyBarAll 里有 5 年数据（2021-11 至 2026-11，采集脚本默认区间），验收时必须把窗口拉长覆盖牛/熊/震荡多种市况、分阶段验证，不能只看这 220 天的总年化。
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

## 顺手修：全仓 tsc 报错

`bunx tsc --noEmit` 当前有约 79 行报错，集中在 `src/lib/collector/collect.ts`（Prisma createMany 类型）、`src/lib/market/indexQuote.ts` 等历史遗留文件（不是你改的文件）。请顺手全部修掉，验收要求 `bunx tsc --noEmit` 零报错。只修类型问题，不改运行逻辑。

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

> 注意：你（Claude）没有本地数据库、无法运行项目，本节全部工作只基于代码阅读完成；需要实测的部分给出脚本和步骤，由我们本地执行后把结果发给你。

背景：网站之前打开很慢，根因是策略接口对 DailyStock 做全表扫描。我们已经改了一部分（src/lib/services/dailyStockPairs.ts 提供了 loadDailyStockByPairs，按精确 (tradeDate, stockCode) 查；sealStrength 和 sectorFirstSeal 都已接入，见最近几个 perf commit），但没系统排查过。

请顺手做：

1. 全面排查全表扫描：grep 所有 findMany 没带 where 或带宽 where 的 Prisma 调用，重点看 DailyStock、DailyBarAll、LimitUp、BoardHistory 这几张大表，能改精确查询的都改掉
2. 索引检查：确认 DailyStock(tradeDate, stockCode)、DailyBarAll(tradeDate, stockCode)、LimitUp(tradeDate) 等高频查询列有没有复合索引，没有就写 Prisma migration 加上（这是唯一允许动 schema 的地方，仅限加索引）
3. 接口缓存：getStrategyBundle 已有共享读+缓存，检查缓存失效逻辑对不对，别把旧数据缓存住
4. 量化验证：你这边没有本地数据库、跑不了服务，所以请把测速方法写成可执行的脚本/步骤（本地 dev 起服务 + curl 计时 /api/strategies），由我们本地跑，把前后对比数字发给你

约束：只加索引、改查询，不改任何业务逻辑和返回格式。




