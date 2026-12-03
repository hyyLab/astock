# Strategies 预计算 · C2c 交付说明

> 分支 `feat/strategies-precompute`，基线 `7ba7d86`（C2b），main `c3c508f`。
> 本段只做 **CLI + 修正脚本钩子 + fixtures 扩展**；不做 C3 API 三级读取、不动 C2a Worker。
> **只写代码，不跑真机**：未连 PG、未执行 migration、未 reset / drop / baseline。

## 1. 条款来源

`problem/2026-12-03-precompute-final-verdict.md` 在仓库外（`F:\pet\Coopanion\...`），沙盒无副本。
按任务书转述的条款 14 / 20 / 24，以及 C1 `strategyContract.ts` 里已落地的对应常量
（`ALERT` / `RESET_FAILED_JOB` / `FORCE_RESET_FAILED_JOB` / `RECONCILE`）实施。

## 2. 交付文件

### 新增

| 文件 | 职责 |
|---|---|
| `src/lib/services/strategyC2cSql.ts` | C2c 专用 SQL 常量。**刻意不放进 C1 契约文件**，保持 `strategyContract.ts` 零改动 |
| `src/lib/services/strategyFixHook.ts` | 修正脚本统一失效钩子，复用 C2b `markStrategyDataDirty` 路径 |
| `src/lib/services/strategyFailurePolicy.ts` | 条款 14 失败分类器（纯函数）+ 重置计划 |
| `src/lib/services/strategyObservability.ts` | 条款 21 三条告警阈值（进程内滑窗 + ERROR 日志） |
| `src/lib/services/strategyCliCore.ts` | CLI 核心逻辑（可注入 `SqlRunner`，便于离线验收） |
| `scripts/strategy-cli.ts` | 运维 CLI：`status` / `reconcile` / `reset-failed` |
| `scripts/dev/test-c2c.ts` | 离线一键验收 75 项 |
| `docs/strategies-precompute-c2c.md` | 本文件 |

### 修改

| 文件 | 改动 |
|---|---|
| `scripts/backfill-float-cap.ts` | `daily` 用接口返回 `r.dates`；`history`/`purge` 按 `DailyMarket` 区间日历；`--dry-run`、`report`、`failures` 不标脏 |
| `scripts/retag-flash-themes.ts` | 重打全量快讯题材标签 → 标脏最近 N 个交易日（`STRATEGY_FIX_LOOKBACK_DAYS`，默认 20） |
| `scripts/import-daily-bars.ts` | 收集 CSV 全部 `tradeDate` → 标脏 |
| `scripts/collect-daily-bars.ts` | 只产出 CSV；标脏最近窗口，全量历史由 `import-daily-bars` 入库时标脏 |
| `scripts/collect-theme-membership.ts` | 只在**真的写了 DB 快照**时标脏（`--dry-run` / 无变化不标脏） |
| `scripts/backfill-abbr.ts` | **只加注释**：不纳入（nameAbbr 只是展示名） |
| `scripts/aggregate-intraday-bars.ts` | **只加注释**：暂不纳入（独立 CSV 报告，待确认是否被策略读取） |
| `scripts/dev/seed-synthetic-db.ts` | dev 环境直接 `invalidateAllStrategyState()` 全量失效 |
| `scripts/dev/fixtures-strategy-test.ts` | 裁决 20 扩展：连跑修正脚本改为真调 C2b 钩子 3 次、新增 FAILED 场景、`--classify`、`--all` 一键构造/清理 |
| `scripts/dev/fake-strategy-db.ts` | 支持 C2c 的 8 条 SQL（C2a/C2b 行为不变） |
| `scripts/dev/test-c2b.ts` | 第 13 组改为读 C2b 基线 `7ba7d86`，使回归在 C2c 挂载后仍成立（**条数仍 71**） |
| `src/lib/services/strategyDataRevision.ts` | **修 C2b 文档 §5 已预警的边界**：标脏事务内先幂等建行，全新交易日也能 `dirty=true` |
| `package.json` | 仅追加 `strategies:cli` / `strategies:test-c2c`；`picks:tomorrow` 原样 |

**C1 十文件零改动**（含 `prisma/schema.prisma` / migration / `strategyContract.ts`）；C2a Worker / SqlRunner / route.ts 零改动；picks 体系零改动；无 lock / tsconfig / 凭据改动。

## 3. 条款落地对照

### 条款 24 · 修正脚本钩子

判定按「是否参与 `buildStrategyResponse` 输入」：

| 脚本 | 处理 | 受影响日期来源 |
|---|---|---|
| `backfill-float-cap` | ✅ 标脏 | `daily` → `r.dates`；`history`/`purge` → `DailyMarket` 区间日历 |
| `retag-flash-themes` | ✅ 标脏 | 最近 N 交易日保守窗口（env 可放大），避免全量历史回填风暴 |
| `import-daily-bars` | ✅ 标脏 | CSV 里全部 `tradeDate` |
| `collect-daily-bars` | ✅ 标脏 | 最近窗口（本脚本只写 CSV，真正入库由 import-daily-bars 全量标脏） |
| `collect-theme-membership` | ✅ 标脏 | `date` / `--backfill-since`，仅真写 DB 快照时 |
| `backfill-abbr` | ❌ 只留注释 | `nameAbbr` 是展示名拼音，不参与策略计算 |
| `aggregate-intraday-bars` | ❌ 只留注释 | 生成独立 CSV 报告，待确认是否被读取 |
| `seed-synthetic-db` | ✅ 全量失效 | dev 重建整个库，直接清 C1 三张运行时表 |

统一钩子 `strategyFixHook.ts` **复用 C2b 的 `markStrategyDataDirty`**（Set 去重 → 向后 60 交易日展开 → 事务内一条 `unnest` 批量 `revision+1`），**不建 Job**，由 C2b 对账两路收敛。钩子失败一律内部 catch + ERROR 日志，绝不改变原脚本 `exitCode`。

`flagStrategyDirtyRecentDays` / `ForRange` / `ForAll` / `invalidateAllStrategyState` 四个便利入口，全部只读写 C1 三表 + 只读 `DailyMarket` 日历。

### 条款 14 · 失败重置区分确定性/偶发

`strategyFailurePolicy.ts`（纯函数，可离线单测）：

- **确定性**：`PayloadStructureError` / 循环引用 / BigInt 等结构化错误；或同一 `fp=<sha256>` 在 FAILED 任务里出现 ≥2 次；或 CLI `--fingerprint` 与失败记录一致且 `attempts>=2`。→ **不重置，`--force` 也不放行**。
- **偶发**：超时 / 连接抖动等。→ `RESET_FAILED_JOB`（回 PENDING、**保留 attempts**）；`--force` → `FORCE_RESET_FAILED_JOB`（清零 attempts）。

判定依据是 `StrategyBuildJob.lastError`，**不加列、不改 schema**。C2a Worker 目前把 `e.message` 原样写入，结构化错误已能直接识别；Worker 后续在 `lastError` 末尾追加 `fp=<rowCountFingerprint>` 即可让「指纹相同仍失败」全自动生效，无需改本文件或表结构。

### 条款 20 · fixtures

`scripts/dev/fixtures-strategy-test.ts`：

- `--setup`：缺行(gate-fail) / 租约过期 / 手工 revision+1 / **连跑修正脚本（真调 C2b 钩子 3 次 + 全新日期验证）** / FAILED 任务（确定性、偶发、同 fp 重复）
- `--verify` 打印 fixture 行状态；`--classify` **只读**输出 FAILED 分类（不自动重置）
- `--cleanup` 按 `C2A_FIXTURE%` 精确删除；`--all` 一键 `setup → verify → classify → cleanup`
- 只写 C1 三表，未来日期 2098/2099 天然缺行；P3005 / 表缺失只报告并退出 2，不 reset / 不 baseline / 不建表

### 条款 21 · 告警阈值（ERROR 日志）

`strategyObservability.ts`，阈值全部取自 C1 `ALERT`：

| 阈值 | 落地 |
|---|---|
| `fallbackRate > 10%` **持续 30min** | 进程内 30min 滑窗 + `firstBreachAt` 计时，连续超阈值满 30min 才 `console.error`，避免刷屏 |
| `PENDING > 20` | `evaluateQueueDepth()`，CLI `status` 每次用 DB 快照评估 |
| 连续 3 次 `gate-skip` | `recordGateSkip(tradeDate)` 同日连续计数；CLI 另用「DB 中带 `gate-skip:` 标记的 PENDING 行数」做快照评估 |

`fallbackRate` 当前是**代理口径**：C3 API 三级读取尚未接入，没有请求级埋点，CLI 用「最近窗口内 `reason` 含 on-demand 的任务 / 总任务数」估算，输出里明确标 `basis: "proxy: ..."`。C3 接入后改由 `STRATEGY_SOURCE.COMPUTED_ON_DEMAND` 的 `recordFallback()` 实时打点替换。

## 4. CLI 用法

```bash
bun scripts/strategy-cli.ts status
bun scripts/strategy-cli.ts reconcile [--slot reconcile-17|reconcile-21] [--date YYYY-MM-DD]
bun scripts/strategy-cli.ts reset-failed --job-id 123 [--force] [--fingerprint <sha256>]
bun scripts/strategy-cli.ts reset-failed --all [--force]
bun scripts/strategy-cli.ts --help
```

- `status`：三表行数 + `queueDepth`（PENDING/RUNNING/FAILED/DONE/SUPERSEDED）+ `fallbackRate` 代理 + FAILED 任务详情 + 阈值 ERROR 日志。
- `reconcile`：手动触发 C2b 两路并集，时间槽 `<date>:reconcile-17/-21` 幂等。
- `reset-failed`：条款 14 完整策略，输出每个任务的 `kind / reason / sql / reset`。

CLI 只走 `SqlRunner` 端口，不直接 import PrismaClient；无 `DATABASE_URL` 或遇 P3005 只报告并退出 2。

## 5. C2b §5 边界修复（本段唯一改动到 C2b 文件的地方）

C1 的 `MARK_DIRTY_BATCH` 是 `INSERT ... ON CONFLICT DO UPDATE`，**此前没有 `DataRevision` 行的日期**插入时 `dirty` 取库默认值 `false`，对账第①路扫不到。C2b 只实现函数、未挂脚本，所以没触发；C2c 挂载后必然真实触发。

修复：`markStrategyDataDirty` **在同一事务内**、批量 UPDATE 之前先跑 `ENSURE_REVISION_ROWS`（幂等建行），让所有日期都走 `DO UPDATE` 分支（`revision+1`、`dirty=true`）。SQL 常量定义在 `strategyC2cSql.ts`，**C1 契约文件零改动**；条款 18「事务内批量 / Set 去重后 revision+1」不变。离线验收第 4 组证明：3 个全新交易日连跑 3 次 → 全部 `dirty=true`、`revision=3`、对账只生成 3 条（按最终 revision 合并）。

同时 `test-c2b.ts` 第 13 组从「读当前工作区」改为「读 C2b 基线 `7ba7d86`」，否则 C2c 挂载后该回归会永远失败；断言语义与条数（71）均不变。

## 6. 自测结果（沙盒，全离线）

```text
bun run strategies:test-c2c  → 75 PASS, 0 FAIL / C2c VERIFY OK
bun run strategies:test-c2b  → 71 PASS, 0 FAIL / C2b VERIFY OK
bun run strategies:verify-c1 → 157 PASS, 0 FAIL / C1 VERIFY OK
bun run strategies:test-c2a  → 40 PASS, 0 FAIL / C2a VERIFY OK
bun run strategies:test-payload → 6 PASS, 0 FAIL / C2a PAYLOAD CONSISTENCY OK
```

关键证据：

```text
=== 4. C2b §5 边界修复 ===
PASS: 全部 dirty=true（C2c 之前新行会是 false 而被对账漏掉）：[["2026-12-01",true],["2026-12-02",true],["2026-12-03",true]]
PASS: 连跑 3 次各 revision+3，Set 去重让同一日期没有 +6
PASS: 3 个脏日期各按最终 revision 建 1 条 Job（连跑 3 次只算最后一次，实际 3 条）

=== 6. CLI reset-failed ===
PASS: --force 清零 attempts 并回 PENDING
PASS: 剩余 2 条 FAILED：1 条重置 / 1 条确定性被拦（实际 reset=1, blocked=1）
PASS: 确定性任务 --force 仍被拒绝（条款 14 硬约束）

=== 7. CLI status ===
PASS: queueDepth PENDING=22 / FAILED=1
PASS: fallbackRate 代理 = 3/23 ≈ 0.1304
PASS: PENDING>20 触发 ERROR 告警

=== 8. 条款 21 三条阈值 ===
PASS: fallbackRate>10% 持续 30min → ERROR（实际 1 条告警）
PASS: PENDING>20 → ERROR
PASS: 连续 3 次 gate-skip → ERROR
```

全仓 tsc：沙盒 `node_modules` 残壳、`registry.npmjs.org` 403，`bunx tsc --noEmit` 真命令跑不了；用 `git archive 7ba7d86` 与「加上本次改动」两份同构副本做错误签名差分 → `NEW 0 / REMOVED 0`（详见交付回复里的原始输出）。硬门槛由真机复核。

## 7. 已知边界（记录，非本段缺陷）

1. `fallbackRate` 是代理指标，C3 接入后应替换为请求级打点；`recordGateSkip()` 目前由 CLI 的 DB 快照近似评估，C2a Worker 未埋点（本段不改已验收的 Worker）。
2. `retag-flash-themes` 用「最近 20 交易日」保守窗口而非全量快讯日期，避免回填风暴；如需覆盖全历史，设 `STRATEGY_FIX_LOOKBACK_DAYS` 放大，或改走 `flagStrategyDirtyAll()`。
3. `collect-daily-bars` 只产出 CSV，全量历史日期的标脏由 `import-daily-bars` 入库时完成；这里只标脏最近窗口，避免重复与风暴。
4. `INVALIDATE_ALL_STATEMENTS` 只在 dev `seed-synthetic-db` 调用；三表不存在时（P3005 存量库）只打 ERROR，不建表。
5. fixtures 新增的 FAILED 场景只写 C1 三表，`--classify` 是只读命令，不会重置真实任务。

## 8. 红线

- 未碰 `main`（`git ls-remote` 实测仍 `c3c508f`）、未碰 `feat/picks-limitup-dip`、picks 体系零改动；
- 未连 PG、未执行 migration、未 reset / drop / baseline；
- 不改 C1 schema / migration / 契约，不改 C2a Worker / SqlRunner / route.ts；
- 无 lock / tsconfig / prisma / 凭据改动；完成停在 C2c 等审核。
