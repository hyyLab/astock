# Strategies 预计算 · C2b 交付说明

> 分支 `feat/strategies-precompute`，基线 `eeeb447`（C2a + bun:test 类型修复），main `c3c508f`。
> 本段只做 **采集钩子 + 对账**；修正脚本挂钩属 C2c，API 三级读取属 C3，Worker 属 C2a（已交付）。
> **只写代码，不跑真机**：未连 PG、未执行 migration、未 reset / drop / baseline。

## 1. 交付文件

| 文件 | 类型 | 改动 |
|---|---|---|
| `src/lib/collector/collect.ts` | 改 | `CollectSummary` 增加 `collectLogId` / `affectedTradeDates`；在**同一采集交互事务内**捕获 `collectLog.create()` 的主键，事务提交后回填并返回 |
| `src/lib/services/strategyDataRevision.ts` | 新 | C1 `StrategyPrecomputeContract` 的实现：采集钩子 / 对账两路 / 批量标脏；可注入 `SqlRunner` 便于离线测试；生产侧懒加载单例 |
| `src/lib/scheduler.ts` | 改 | `runCollectJob` 采集提交后同步 await 钩子；新增 `runReconcileJob`；`tick()` 17/21 点小时窗口触发；`state()` 增加 `strategy` 段；`getSchedulerStatus()` 暴露对账说明 |
| `src/app/api/admin/collect/route.ts` | 改 | 采集成功后 `clearDataCaches()` 之后同步 `await submitCollectHookFromSummary(...)` |
| `scripts/collect-daily.ts` | 改 | 打印验收清单后同步 `await submitCollectHookFromSummary(...)`，失败不改 `exitCode` |
| `scripts/dev/fake-strategy-db.ts` | 改 | Fake DB 扩展支持 C2b 的 7 条 SQL（批次校验 / 两路扫描 / 清脏 / bump / 向后展开 / 批量标脏）+ `seedCollectLog` / `seedSnapshot`；C2a 行为不变 |
| `scripts/dev/test-c2b.ts` | 新 | 离线一键验收 71 项（见 §3） |
| `package.json` | 改 | 仅追加 `strategies:test-c2b`；`picks:tomorrow` 原样 |
| `docs/strategies-precompute-c2b.md` | 新 | 本文件 |

**C1 十文件零改动**（`prisma/schema.prisma` / migration / `strategyContract.ts` / `strategyPayload.ts` / `strategyVersion.ts` / `bj.ts` / `verify-strategy-c1.ts` 等）；**C2a 的 Worker / route.ts / SqlRunner 零改动**；picks 体系零改动；无 lock / tsconfig / prisma / 凭据改动。

## 2. 裁决条款落地对照

| 条款 | 落地 |
|---|---|
| **16 采集钩子同步轻量 upsert** | 三个入口（scheduler / admin-collect / collect-daily）在 `runCollection()` 返回后**直接 `await`**，不用 `after()`。钩子是一个短事务：`COLLECT_LOG_BATCH_CHECK` → `COLLECT_BUMP_REVISION` → `REVISION_CHECK` → `UPSERT_JOB`，全为小 SQL，无网络抓取、无策略计算，不重新引入挂起。任何失败内部 catch 记日志（warn/error），**不抛给采集调用方**，靠 17/21 点对账补偿 |
| **2 禁止全局 MAX(CollectLog.id)** | 采集流程返回 `{collectLogId, affectedTradeDates}`；钩子只用 `WHERE id = $1` 校验**本批次**，并校验 `status='success'` 且 `tradeDates` 含 `latestDate`。**只对 `latestDate`** 调 `COLLECT_BUMP_REVISION`；`affectedTradeDates` 里的历史日仅作审计计数（`skippedHistoricalDates`），不 bump、不建 Job。历史日统一交给对账第②路「有 DailyMarket 行但无当前版本 READY」判定（`RECONCILE_GAP_SCAN` 契约 SQL 已实现，不含 `MAX(`） |
| **1 对账死区修复** | 两路**并集**且在同一轮执行：① `RECONCILE_DIRTY_SCAN` 全表 `dirty=true`，`LIMIT 100/批`，循环到不足一批（上限 20 批/轮），每批「建 Job + `RECONCILE_CLEAR_DIRTY`」同事务；② `RECONCILE_GAP_SCAN` 最近 3 交易日兜底。两路都走 `UPSERT_JOB ... DO NOTHING`，同一四元组只建一条任务（任务合并） |
| **13 时间槽幂等** | 调度器按 `hour>=17 && <18` / `hour>=21 && <22` **小时窗口**每 tick 尝试，不依赖精确分钟；`reconcileSlotKey(date, slot)` 生成 `<date>:reconcile-17` / `<date>:reconcile-21`；模块内 `globalThis` Set 去重（HMR 安全，最多保留 64 个），重复调用零 SQL。失败时取消槽位标记允许后续 tick 重试（对账本身幂等） |
| **17 notBeforeAt 不覆盖** | 对账全部走 C1 的 `UPSERT_JOB`（`ON CONFLICT DO NOTHING`，SQL 里根本没有 `notBeforeAt` 列）；既有任务的 `notBeforeAt` / `attempts` / `priority` / `reason` / `lease` 全部不动。P2 历史任务只靠 `priority=2` 排队，不被永久推迟 |
| **18 批量标脏** | `markStrategyDataDirty()`：先 `Set` 去重 → 事务内按 `DailyMarket` 日历对每个 T 向后展开 60 个交易日（env `STRATEGY_DIRTY_FORWARD_DAYS` 可覆盖）→ **一条** `unnest` 批量 `revision+1` + 标脏。**不创建 Job**，由对账两路收敛。本段只实现函数，**不挂任何修正脚本**（C2c） |
| **7 修正脚本清单** | 未纳入：backfill-float-cap / retag-flash-themes / import-daily-bars / collect-daily-bars / collect-theme-membership / backfill-history，全部零改动（离线断言验证） |

**优先级**：按自然日距北京今天，`<=1` → P0、`<=20` → P1、其余 P2（仅排队顺序，不参与正确性判定）。**队列积压**通过 `QUEUE_DEPTH` 在 `reconcile done` 日志打点。

## 3. 自测结果（沙盒，全离线）

```text
bun run strategies:test-c2b  → 71 PASS, 0 FAIL / C2b VERIFY OK
bun run strategies:verify-c1 → 157 PASS, 0 FAIL / C1 VERIFY OK
bun run strategies:test-c2a  → 40 PASS, 0 FAIL / C2a VERIFY OK
```

| 组 | 关键证据 |
|---|---|
| 2 | `COLLECT_LOG_BATCH_CHECK` 参数 `[101]`；所有 SQL 不含 `MAX(`；`COLLECT_BUMP_REVISION` 只对 `2026-12-03` 调 1 次；`DataRevision` 只 1 行 `revision=1 / lastCollectLogId=101`；建 1 条 P0 PENDING 四元组 `(s1,rev1,schema1)`；`skippedHistoricalDates=7`；历史日零 Job |
| 3 | 同批次连调两次，`revision` 仍 1、Job 仍 1 条（`DO NOTHING` 合并） |
| 4 | 不存在的批次 / `status=failed` / `tradeDates` 不含 latestDate → 零 revision 零 Job + warn 日志 |
| 5 | 另造 `CollectLog id=500` 模拟回填抬高全局 MAX，钩子仍只校验 101，历史日零 revision；对账 SQL 不含 `MAX(` |
| 6 | `dirty=true` 的 `2026-11-30 / 2026-11-20 / 2026-08-01`（含 T-100）全被扫到清脏并各建 1 条 Job；`LIMIT=100`；`dirtyRows=3 / gapRows=0`；**250 条脏日期分 3 批（100+100+50）全部收敛** |
| 7 | `GAP_SCAN LIMIT=3`；两路命中同一日期只合并成 1 条 Job；已有当前版本 READY 的日期不再建 |
| 8 | 预置带 `notBeforeAt=T0+9999999 / attempts=3` 的 PENDING 任务，对账后 `notBeforeAt` / `attempts` / `reason` / `priority` 全部不变 |
| 9 | `2026-12-06:reconcile-17` / `:reconcile-21` 格式正确；同 key 第二次调用 **0 条新 SQL**；不同 key 正常执行 |
| 10 | `tick()` 用小时窗口，无 `t === 17*60` / `t === 21*60` 精确分钟判定（原有 17:35 采集重试不受影响） |
| 11 | 重复输入 `["2026-09-10","2026-09-10","2026-09-12"]` → 只展开 2 次、批量 UPDATE 1 次、参数 63 个日期（2 + 60 后续交易日，无重复）、输入日期各 `revision+1` 而非 +2、标脏 63 行、**零 Job** |
| 12 | `CollectSummary` 含两字段；`createdCollectLogId` 在事务内赋值、提交后才回填；三入口同步 await；admin 未 import `after` |
| 13 | 6 个修正脚本均未引用 `markStrategyDataDirty` / `strategyDataRevision` |

## 4. 全仓 tsc（沙盒静态确认）

沙盒 `node_modules` 是残壳、`registry.npmjs.org` 403，**`bunx tsc --noEmit` 真命令跑不了**。沿用 C2a 已验收的做法：用 `git archive eeeb447` 与「加上本次改动」各建一份**不含 node_modules** 的同构副本，同一套 ambient 配置跑全仓 tsc 做错误签名差分 → `NEW 0 / REMOVED 0`；C2b 全部新增/修改文件另做严格 tsc 检查 0 报错。硬门槛仍由真机复核。

## 5. 已知边界（记录，非本段缺陷）

1. `markStrategyDataDirty` 严格复用 C1 的 `MARK_DIRTY_BATCH`：`INSERT ... ON CONFLICT DO UPDATE` 语义下，**此前完全没有 `DataRevision` 行的新日期**插入后 `dirty` 取库默认值 false，不会被对账第①路扫到。本段不挂任何修正脚本，暂不触发；C2c 挂钩前需决定是补一条「确保行存在且 dirty=true」的语句，还是由对账第②路兜底。已在源码注释标注。
2. 采集钩子对 `affectedTradeDates` 的历史交易日**不建 Job**（防跨日采集/回填风暴），它们只由对账两路按「缺当前版本 READY」收敛。这是条款 2 与「回填物理隔离」的共同要求。
3. 时间槽幂等集合是**进程内** `globalThis` Set：进程重启后同一 slot 会再跑一次，但对账本身幂等（`DO NOTHING` + 按日期清脏），不会重复建任务。跨进程互斥属 P2，未做。
4. `RECONCILE_GAP_SCAN` 对没有 `DataRevision` 行的日期用 `COALESCE(r.revision,0)` 建 `revision=0` 的任务；Worker 发布时 `REVISION_CHECK` 查不到行视为「无前进证据」允许发布，与 C3 默认读取目标（revision 0）自洽。
5. 对账第①路每轮最多 20 批（2000 行），避免一次 slot 被海量历史脏日期拖死；剩余 dirty 由下一个时间槽继续收敛。

## 6. 红线

- 未碰 `main`（`git ls-remote` 实测仍 `c3c508f`）、未碰 `feat/picks-limitup-dip`、未碰任何 picks 文件；
- 未动数据库、未执行 migration、未 reset / drop / baseline；
- 不改 C1 schema / migration / 契约，不改 C2a Worker / SqlRunner / route.ts；
- 未做 C2c；完成停在 C2b 等审核。
