# 数据库 / 接口性能优化（2026-12-02，纯代码阅读完成，需本地实测）

约束遵守：只改查询、加索引、修缓存失效；不改任何业务逻辑和返回格式。
`candidates` / `briefing` 的改动已用内存假库做「旧实现 vs 新实现」逐字节比对：4 个日期、两个接口输出完全一致。

## 1. 全表扫描排查结果

| 位置 | 问题 | 处理 |
|---|---|---|
| `services/candidates.ts`（`/api/briefing` 调用） | **最大热点**：每次请求 `DailyStock.findMany()` 全表全列（约 114 万行）+ LimitUp / DailyConcept / BoardHistory 全表；随后在逐日循环里 `dsAll.filter` / `dsAll.find`，复杂度约 O(交易日 × 行数) | DailyStock 只取 `DailyRow` 用到的 12 列；LimitUp 历史只取 `stockCode, stockName`（只用于名字表），全列只读目标日；DailyConcept 只读目标日；循环改为一次分组 + Map 查找（保持原数组顺序，求和顺序不变）。假库 18 万行实测 1590ms → 165ms（纯 CPU，不含 SQL 节省） |
| `services/briefing.ts` | BoardHistory / LimitUp / DailyMarket 全表读取，但只用到目标日 | 先读 SentimentDaily 确定交易日，再按 `tradeDate` 精确读三张表 |
| `/api/briefing` | 无缓存，每次请求都重算上面两项 | 加 5 分钟缓存，key = 日期 + 数据版本，采集后清除 |
| `services/strategies.ts`（`/api/strategies`） | LimitUp 全表 `SELECT *`，含 `themeEvidence` / `themesNewsEnriched` 等大 JSON 文本列，但整个 bundle 用不到 | 按用到的列投影（10 列）；BoardHistory 只取 3 列。行集合不变（统计需要全历史） |
| `services/volumeHold.ts`（快照失败回退分支） | 对候选股读 DailyStock 全部历史，只用最后一行 | `DISTINCT ON ("stockCode") … ORDER BY "tradeDate" DESC`，每只股票只取最新一行 |
| `services/strategySealStrength.ts` / `strategySectorFirstSeal.ts` | 已用 `loadDailyStockByPairs`（之前的 perf commit） | 次日行情改走 `DailyBarAll` 精确 (date, code) 对查询，走主键 |
| `stock.ts`、`anomaly.ts`、`review.ts`、`intraday*.ts`、`usmarket.ts` | 都带 `tradeDate` 或 `stockCode` 等值条件 | 无需改；`stockCode + ORDER BY tradeDate` 由新复合索引受益 |
| `backtest/trendBacktest.ts` | 读 300 个交易日全市场日线（回测/选股本来就需要） | 不变；RPS 计算从 O(n²) 改为排序 + 二分（结果逐笔一致） |

## 2. 索引检查

schema 中已有（若库由 `db push` 建立则应存在，用 `scripts/perf/check-indexes.sql` 确认）：

- `DailyStock` / `LimitUp` / `BoardHistory` / `BrokenLimit` / `LimitDown` / `VolumeSurge`：`UNIQUE(tradeDate, stockCode)`，覆盖按日期过滤和 `ORDER BY tradeDate`
- `DailyBarAll`：`PK(tradeDate, stockCode)` + `(stockCode, tradeDate)`
- `DailyConcept`：`UNIQUE(tradeDate, conceptName, kind)`；`DailyMarket` / `SentimentDaily`：`UNIQUE(tradeDate)`

新增（迁移 `prisma/migrations/202612020001_perf_composite_indexes`，仅加索引，`IF NOT EXISTS` 可重复执行）：

- `DailyStock(stockCode, tradeDate)`、`LimitUp(stockCode, tradeDate)`、`BoardHistory(stockCode, tradeDate)`
- 用途：个股页 `WHERE stockCode = ? ORDER BY tradeDate`（原来单列 `stockCode` 索引 + 额外排序）、volume-hold 回退分支的 `DISTINCT ON`

应用方式（任选其一；建议避开 15:35 / 17:35 采集时段，建索引期间会短暂阻塞该表写入）：

```bash
bunx prisma migrate deploy                          # 用迁移目录
# 或直接执行 SQL
psql "$DATABASE_URL" -f prisma/migrations/202612020001_perf_composite_indexes/migration.sql
```

## 3. 缓存失效检查

| 问题 | 修正 |
|---|---|
| `/api/strategies` 的 key 只有 `asOf`（BoardHistory 最新日）。同一交易日重采（17:35 重跑、10 日回补）后 key 不变，旧结果最多保留一个 TTL | key 改为 `strategies:v2:{asOf}:{collectVersion}`；`collectVersion` = 最新 `CollectLog.id`（主键查询），采集事务内写入，**独立 CLI 进程采集也能让服务端缓存失效** |
| `strategies:` 前缀从未在采集后清除 | 采集后统一清除 |
| `/api/admin/collect` 只清 `review:` / `stock:`，调度器清 6 个前缀，两者不一致 → 手动采集后异动 / 爆量不跌 / 盘中缓存会旧到 TTL | 新增 `clearDataCaches()`，两处都清同一组：review / stock / news / anomaly / volume-hold / intraday / strategies / briefing / picks |
| strategies TTL 60s → 高频访问时每分钟重算一次全历史统计 | 有了版本化 key，TTL 提到 5 分钟（只用来兜底采集器以外的手工改数，如题材重打标签脚本） |
| `cachedTtl` 是否会缓存失败结果 | 不会（loader 抛错不写入）；`inFlight` 并发去重正常 |

## 4. 本地测速步骤（前后对比）

```bash
# 0) 一次性：确认索引现状
psql "$DATABASE_URL" -f scripts/perf/check-indexes.sql > data/perf-indexes-before.txt

# 1) 基线（优化前）：在 main 上用生产构建测
git checkout main && bun install && bun run build
bun run start &                 # 等 "ready" 后再测；每轮测前都重启服务，保证 cold 是真冷启动
bun scripts/perf/bench-api.ts before --warm 5
kill %1

# 2) 优化后：切到本分支、加索引、重新构建
git checkout feat/strategy-optimization && bun install && bunx prisma generate
psql "$DATABASE_URL" -f prisma/migrations/202612020001_perf_composite_indexes/migration.sql
bun run build && bun run start &
bun scripts/perf/bench-api.ts after --warm 5
kill %1

# 3) 索引与执行计划（after）
psql "$DATABASE_URL" -f scripts/perf/check-indexes.sql > data/perf-indexes-after.txt
```

请把两次输出的 markdown 表（cold ms / warm median ms / size KB）和 `check-indexes.sql` 第 3 段的 `EXPLAIN ANALYZE` 结果发回。预期看点：

- `/api/briefing` cold 时间应下降最多（去掉 DailyStock 全列全表 + O(n²) 循环），warm 命中缓存应降到几十毫秒内
- `/api/strategies` cold 的响应体大小不变、SQL 传输量下降；warm 应稳定命中缓存
- `/api/stock/{code}` 的 DailyStock 计划应从 `Index Scan(stockCode) + Sort` 变为 `Index Scan using DailyStock_stockCode_tradeDate_idx`
- `/api/picks` 只在本分支存在，首次需读 300 日全市场日线（预计秒级到十几秒），之后命中 30 分钟缓存
