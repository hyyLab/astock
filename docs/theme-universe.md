# 全市场题材成分快照（B_LIMITUP_MIDCAP 进回测）

## 为什么 B 之前跑不了

B 要选的是「热门题材里**还没涨停**的中军股」。原来题材数据只覆盖涨停股：
- `LimitUp.themes`：只有当天涨停的股票才有
- `DailyConcept.members`：也只列涨停的股票

所以对非涨停股，系统不知道它属于哪个题材，B 的候选池是空的。

## 做法

题材归属本来就由规则决定：`matchThemes(股票名称, 行业)`（`src/lib/calc/themeRules.ts`），涨停股的 `LimitUp.themes` 就是这样算出来的。缺的只是非涨停股的**行业**：`StockBasic.industry` 只从涨停池的 hybk 字段写入。

采集脚本做三件事：

1. 拉全市场快照（东方财富 clist：f12 代码、f14 名称、f100 行业），补齐 `StockBasic.industry`。默认只补空值；加 `--overwrite-industry` 会覆盖已有值
2. 对全市场套用同一套 `matchThemes` 规则，得到「题材 → 成分股」，和 `LimitUp.themes` 同一口径
3. 写成快照：`DailyConcept`，`kind = "theme_universe"`，每个（生效日, 题材）一行，`members` 是成分股代码的 JSON 数组。**只在成分变化时写新快照**

回测按「生效日 ≤ 当天的最近一次快照」取成分，和涨停股原有的题材合并。窗口里有快照的天数 ≥ 90% 时 B 才会运行，否则报 `STRATEGY_NOT_IMPLEMENTED`，并提示要跑哪个命令。

不改 schema。复盘页（行业列表）和异动页（板块效应）读 `DailyConcept` 时已排除这个 kind，页面显示不变。

## 运行

```bash
# 每天收盘采集之后（成分没变化就不写，可以放进 cron）
bun scripts/collect-theme-membership.ts

# 第一次运行时，另写一份「近似历史」快照，让历史窗口也能跑 B（只写一次；已有更早的快照就跳过）
bun scripts/collect-theme-membership.ts --backfill-since 2021-11-29

# 只看结果不写库
bun scripts/collect-theme-membership.ts --dry-run
```

每次运行会生成报告 `data/theme-universe/<日期>.md`，内容是各题材的成分股数，以及有题材归属的股票占比。

然后直接 `bun run backtest:trend B_LIMITUP_MIDCAP`（或 `all`）。

## 必须知道的局限（请在解读 B 的结果时带上）

1. **近似历史快照有前视偏差**：`--backfill-since` 用**今天的**名称、行业和题材规则去代表过去。规则文件是跟着市场主线不断增补的：今天加进去的题材，放到两年前时市场未必在炒。B 的回测报告会写明窗口里有多少天用的是近似快照（`dataQuality=APPROX`）。真正的逐日快照从第一次运行那天开始积累
2. 涨停股自己的 `LimitUp.themes` 也是用当时（或 backfill 时）的规则算的，所以「哪些题材在热」和「谁是成分股」两边口径一致。但两边都受规则演变的影响
3. 只覆盖规则引擎里的主线题材；东方财富概念板块（几百个）没有接进来
4. 退市股和更名股按当前名称计算

## 本地验证（合成数据）

- 没有快照时，B 正确拒跑，并提示命令
- 采集后：写入 1 份 GOOD 快照和 1 份 APPROX 快照，补行业 70 只；第二次运行判定成分未变化，没有重复写入
- 给某个题材加上涨停热度后 B 正常回测，40 笔交易**全部**落在该题材的成分股里，说明成分解析正确
- 复盘页 / 异动页读取的数据不受新行影响
