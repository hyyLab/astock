# Strategies 预计算 · C1 交付说明

> 分支 `feat/strategies-precompute`，基线 `c3c508f`（main）。
> 本段只做 **schema / migration / 常量契约 / 纯函数**，不含 Worker、采集钩子、对账 cron、API 读路径。
> 按裁决「每段交主控审核后再下一段」，C2a 之前必须先跑 Spike。

## 1. 本段交付物

| 文件 | 作用 |
|---|---|
| `prisma/schema.prisma`（+3 model） | `DataRevision` / `StrategyBuildJob` / `StrategySnapshot` |
| `prisma/migrations/202612030001_strategy_precompute/migration.sql` | 三表 DDL，约束/索引名对齐 Prisma 默认命名，幂等可重跑 |
| `src/lib/time/bj.ts` | 统一时区门面（UTC+8 偏移 + `getUTC*`），对账时间槽幂等键 |
| `src/lib/services/strategyVersion.ts` | 三版本常量 + 四元组唯一键 + 共享 `strategyCacheKey()` |
| `src/lib/services/strategyContract.ts` | 状态机 / 常量 / 事务边界 / 全部 SQL 片段，C2/C3 直接引用 |
| `src/lib/services/strategyPayload.ts` | payload 规范化（先扫原始再 stringify）+ `rowCountFingerprint` |
| `scripts/dev/verify-strategy-c1.ts` | 一键验收：schema↔migration 逐列比对 + 纯函数 + SQL 契约断言 |
| `scripts/dev/spike-strategy-payload.ts` | Spike：实测真实 payload 字节数与读取耗时 |
| `package.json` | 追加 `strategies:verify-c1` / `strategies:spike`；`picks:tomorrow` 原样未动 |

## 2. 裁决落地对照

- **唯一键四元组**：Job 与 Snapshot 的 `@@unique` 均为 `[tradeDate, strategyVersion, dataRevision, schemaVersion]`。
- **Snapshot 只存成功**：去掉 BUILDING/FAILED 态，`status` 恒为 `READY`；生命周期五态（含 `SUPERSEDED`）唯一归属 Job。
- **CAS / fencing**：`leaseToken` + `leaseExpiresAt`；发布条件 `status=RUNNING AND leaseToken 匹配 AND 租约未过期`，影响行数必须为 1。
- **对账两路并集**：`RECONCILE_DIRTY_SCAN`（全表 dirty=true，分批 100）+ `RECONCILE_GAP_SCAN`（近 3 交易日，按「有 DailyMarket 行但无当前版本 READY」判定）。
- **禁止全局 MAX(CollectLog.id)**：采集钩子按本批次 `collectLogId` 校验，`COLLECT_BUMP_REVISION` 带 `WHERE lastCollectLogId < EXCLUDED.lastCollectLogId` 保证同批次重复提交不重复 bump。
- **门禁退避**：`GATE_FAIL_REQUEUE` 含 `GREATEST(attempts-1,0)` + `notBeforeAt=now()+2min`；租约恢复顺序先 FAILED(>=5) 再 PENDING(<5)。
- **领任务**：`FOR UPDATE SKIP LOCKED` + `ORDER BY priority ASC, tradeDate DESC, createdAt ASC`。
- **API 异常分类契约**：`READ_ERROR_KIND.PG_UNAVAILABLE` ≠ `SNAPSHOT_MISS`，只有后者允许走 stale→受控现算。
- **NaN 策略**：非有限数路径先递归记录、替换为 `null` 后**仍然落库**；仅循环引用/BigInt 等结构性失败抛 `PayloadStructureError` 跳过落库。
- **指纹正名**：`rowCountFingerprint` 只做行数级一致性；输入变化判定靠 `DataRevision.revision`。
- **stale 硬约束**：`READ_STALE` 硬性 `schemaVersion = CURRENT`，且 C3 禁止把 stale 结果写入目标 key 内存缓存。
- **prune**：按 `(tradeDate, strategyVersion, schemaVersion)` 分组 `DENSE_RANK()` 各留 3 个 revision + 30 天窗口。
- **时区**：`BJ_TZ = Asia/Shanghai` 显式声明，实现复用既有 UTC+8 偏移，容器 UTC 不错天。

## 3. 事务边界（C2a 必须遵守）

```
TX1 领任务：CLAIM_JOB (FOR UPDATE SKIP LOCKED) + MARK_RUNNING，同一事务
事务外：数据就绪门禁（只读）→ buildStrategyResponse（重计算，不持锁）
TX2 发布：REVISION_CHECK → UPSERT_SNAPSHOT → PUBLISH_CAS_DONE/SUPERSEDED，同一事务
          CAS 影响行数必须 === 1，否则整个事务回滚
事务外：PRUNE_SNAPSHOTS（失败只告警）
租约恢复：RECOVER_LEASE_MARK_FAILED 先于 RECOVER_LEASE_REQUEUE
```

## 4. 运行验收

```bash
bun run strategies:verify-c1        # 157 PASS, 0 FAIL
bunx prisma generate                # 真机：生成新增 delegate（本段 TS 不依赖 delegate）
bunx prisma validate                # 真机：schema 语法
bunx tsc --noEmit                   # 真机：全仓 0 报错
bun run picks:tomorrow              # 真机：回归，picks 文件零改动
```

`verify-strategy-c1.ts` 不依赖 DB，逐列比对 schema 与 migration 的列名 / 类型 / NOT NULL / DEFAULT / 主键 / 唯一索引 / 普通索引，并断言全部 SQL 契约。

## 5. 本段未做 / 沙盒未能验证（需主控真机）

| 项 | 状态 |
|---|---|
| **Spike 实测** | ⚠️ **未执行**。需要本地 `bun run dev` + 可用 DB；主控请先跑 `bun run strategies:spike`。若 `maxBytes > 1MB`，C2a 之前必须决定读路径字段裁剪或按 strategy_key 拆行 |
| `prisma validate` / `prisma generate` | 沙盒 registry 403 装不上 Prisma CLI，未执行；schema↔migration 一致性改由验收脚本逐列比对 |
| 全仓 `bunx tsc --noEmit` | 沙盒依赖装不齐；已做 C1 文件严格 tsc 0 报错 + 全仓 A/B 差分 0 新增报错 |
| `bun run picks:tomorrow` | 沙盒无 DB，未执行；picks 相关文件零改动 |
| migration 实际应用到 PG | 未执行；不要 `db:reset`，用 `prisma migrate deploy` 或 `psql -f` |
| 双 Worker 并发领取 / `--once` 退出 / payload 逐字段一致性 / 前端 meta 缺失 | 属 C2a / C3 验收项；`scripts/dev/fixtures-strategy-test.ts` 在 C2a 交付 |

## 6. 明确未改动

- 所有 picks 文件、`src/lib/cache.ts`、`src/lib/collector/collect.ts`、`scripts/backfill-history.ts`
- `src/app/api/strategies/route.ts`（C3 才动）
- `src/lib/services/strategies.ts` 等计算口径（零改写）
- `main` 分支
