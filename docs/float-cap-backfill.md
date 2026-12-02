# 历史流通市值回填（DailyStock.floatMarketCap）

目的：2022–2025 的历史窗口流通市值覆盖率为 0%，趋势回测启动预检（全窗口覆盖率 ≥ 90%）把多窗口牛熊验证全部挡住。本工具把历史欠账补上，并在之后每天自动补新的交易日。

- 代码：`src/lib/collector/floatCap.ts`（逻辑）、`scripts/backfill-float-cap.ts`（命令行）
- 只写 `DailyStock`，**不改 schema**

## 数据源与字段

| 用途 | 接口 | 字段 |
|---|---|---|
| 流通股本的历史 | 东方财富 F10「股本变动」`datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_F10_EH_EQUITY` | `END_DATE`：变动生效日；`LISTED_A_SHARES`：已上市流通 A 股（股），缺失时依次用 `FREE_SHARES` / `UNLIMITED_SHARES` |
| 真实（不复权）价格 | 东方财富日 K `push2his.eastmoney.com/api/qt/stock/kline/get`，`fqt=0`，与 `scripts/backfill-history.ts` 同一接口和字段顺序 | f51 日期、f52 开、f53 收、f54 高、f55 低、f56 量（手）、f57 额（元）、f61 换手率 |
| 每日增量 | 东方财富全市场快照 `push2.eastmoney.com/api/qt/clist/get` | f21 流通市值（元）、f2 最新价，得出当前流通股本 = f21 / f2 |

**公式**：流通市值(d) = 生效日 ≤ d 的最近一次 `LISTED_A_SHARES` × 不复权收盘价(d)，单位元，与现有字段和 f21 一致。

> 为什么不用 DailyBarAll 的价格：它是前复权价，乘上股本会把历史市值算小（分红、送转越多偏差越大）。

## 写库规则

| 情况 | 动作 |
|---|---|
| (日期, 股票) 已有行，且市值为空 | 只更新 `floatMarketCap`（加 `--overwrite` 才会覆盖已有值） |
| 没有行（非涨停/炸板/跌停池的股票） | 新增完整行：不复权 OHLC、昨收、涨跌幅、成交量额、换手、20 日量比、涨跌停/炸板标记；`rowOrigin=CAP_BACKFILL`，`fieldVersion=cap-backfill-v2`（日增量为 `cap-daily-v1`） |
| 早于该股第一条股本记录的日子 | 按第一条记录估算，`dataQuality=ESTIMATED` |

新增使用 `createMany(skipDuplicates)`，**可以重复执行**；history 模式按股票断点续跑。

### 与现有采集的配合（已修改 collect.ts，请注意）

`collect.ts` 每天会重写最近 10 个交易日。它会把这 10 天里每只进过池的股票的所有日线都写一遍，写法是 `createMany`，不跳过重复行。如果某只股票的 `CAP_BACKFILL` 行已经存在，之后这只股票又进了池，写入就会撞唯一键，**整笔采集事务失败**。

因此这次修改了 `collect.ts`：删除窗口时，`CAP_BACKFILL` 行和 `LIVE` 行一起删。代价是窗口内非池股票的市值会被清掉，所以**日增量必须在每日采集之后运行**：

- 自动：服务启动时设置环境变量 `CAP_DAILY_FILL=1`。调度器每次采集成功后会自动补最近 15 个交易日；补失败只打日志，不影响采集
- 手动 / cron：每天 17:35 采集完成后执行 `bun scripts/backfill-float-cap.ts --mode daily`

`scripts/backfill-history.ts` 只删除和重写 `rowOrigin=BACKFILL` 的行，`CAP_BACKFILL` 行不受影响。但重跑它以后，它重写的行市值会变回空。所以重跑 backfill-history 后，要再跑一次本工具的 history 模式（重复执行是安全的）。如果 backfill-history 的区间和股票池变了，先执行 `--mode purge --start .. --end ..`。

## 运行步骤（本地执行）

```bash
# 0) 看现状：按月统计覆盖率 → data/cap-backfill/coverage.md
bun scripts/backfill-float-cap.ts --mode report

# 1) 先小样本验证口径（只算不写）：看 report 里「口径校验」偏差 >5% 的比例
bun scripts/backfill-float-cap.ts --mode history --codes 600519,000001,300750,688981,830799 --dry-run

# 2) 全量历史回填（默认区间 = DailyBarAll 最早 ~ 最新日期）
#    每只股票 2 个请求（顺序发出）；默认 1 个并发、请求间隔 350ms，5000 只约 1.5–2 小时；中断后直接重跑会从断点继续
bun scripts/backfill-float-cap.ts --mode history
bun scripts/backfill-float-cap.ts --mode failures                    # 按原因汇总失败
bun scripts/backfill-float-cap.ts --mode history --retry-failed --recheck   # 重试失败 + 复查「已完成但没补上」的股票

# 3) 每天采集后（或设置 CAP_DAILY_FILL=1 自动执行）
bun scripts/backfill-float-cap.ts --mode daily

# 4) 回填完成后，多窗口验证不再需要 --cap-fallback
bun run backtest:trend all --end 2024-07-31
```

产物：`data/cap-backfill/report.md`（新增 / 更新条数、失败清单、口径校验）、`coverage.md`、`progress-<区间>.json`。

**口径校验**：库里已有市值的日期（最近窗口的 cap-backfill-v1、池内股票的实时值），会和本工具算出的值逐日对比，报告偏差 > 5% 的比例。比例明显偏高时先别全量跑，把 report 发给 Claude。

## 已知局限

- 股票池取 DailyBarAll 中出现过的代码。已退市并从数据源消失的股票，股本接口可能查不到，会列在「无股本变动记录」里，这部分市值不补，和 DailyBarAll 本身的幸存者偏差一致
- 日增量用「今天的流通股本」去推最近 15 天的市值：这 15 天里如果有解禁或增发，变动之前那几天会有误差（标记为 `ESTIMATED`）。历史模式按每次股本变动精确计算，没有这个误差
- 东方财富接口无授权、有限流。限流时可能返回 HTTP 403/429/5xx、HTML 页面、超时，也可能是「HTTP 200 但 `data:null`」。处理方式：
  - 单个请求指数退避 5 次（2/4/8/16 秒）
  - 连续失败时所有并发一起冷却（10 秒起翻倍，最长 5 分钟），并自动降到 1 个并发
  - **连续 20 只失败就保存进度并退出**，休息 30–60 分钟后再用 `--retry-failed` 续跑，必要时加 `--gap-ms 800`
- 2026-12-02 之前的版本会把「HTTP 200 但 `data:null`」当成没有日线，并把这只股票标记为完成，导致被静默跳过。用旧版跑过的进度请加 `--recheck`：已完成、但区间内市值覆盖率 < 90% 的股票会重新排队

## 本地验证（已在合成数据上跑通）

```bash
# 需要一个名字里带 test 的空库
DATABASE_URL=postgresql://postgres:***@localhost:5432/astock_test bunx prisma db push
DATABASE_URL=... bun scripts/dev/seed-synthetic-db.ts          # 700 天合成行情，只有最近 300 天有市值
bun scripts/dev/float-cap-fixtures.ts --out /tmp/fx             # 东方财富格式的离线响应
DATABASE_URL=... bun scripts/backfill-float-cap.ts --mode history --fixtures /tmp/fx
```

在合成数据上的结果：
- 历史窗口原本被拦（市值覆盖率 22.7%）
- 回填后新增 111,720 行，补齐 8,000 行
- 和已有市值的 90,000 个同日样本对比，偏差 > 5% 的为 0 个
- 同一历史窗口回测正常跑完
- 日增量在模拟采集清空 10 天后能补回 3,000 行，重复执行不再新增
