# Strategies 预计算 · C4 故障演练总验收

> 分支 `feat/strategies-precompute`，基线 `eae4ac5`（C3），main `c3c508f`。
> 目标：**Worker 崩溃 / 数据迟到 / 历史回填 / 策略升级 / PG 暂时不可用**，任何一种情况下
> `/api/strategies` 都不得重新陷入「每次全量现算挂死」。
>
> **只写代码，不跑真机**：全部演练用 `FakeStrategyDb` 离线驱动真实的 C2a Worker /
> C2b 采集钩子+对账 / C3 读路径，未连 PG、未执行 migration / reset / drop / baseline。

## 1. 怎么跑（可重复）

```bash
bun scripts/dev/drill-c4.ts --list            # 列出 5 个场景
bun scripts/dev/drill-c4.ts --drill 1         # 单场景重复跑（1..5）
bun scripts/dev/drill-c4.ts --all             # 全部 5 项（默认）
bun run strategies:drill-c4                   # 同上（package.json 便捷入口）
bun run strategies:test-c4                    # 总验收：6 段回归 + 5 项演练 + 单场景重跑 + 红线
```

`drill-c4.ts` 每项输出机器可读的 `DRILL_<n>_RESULT: PASS|FAIL (X PASS, Y FAIL, computeCalls=N)`，
`test-c4.ts` 逐项解析后汇总。两项脚本都不读 `DATABASE_URL`、不含任何 `DROP/TRUNCATE/reset` 语句。

## 2. 演练设施

| 部件 | 角色 |
|---|---|
| `scripts/dev/fake-strategy-db.ts` | C2a 起沿用的内存假库，精确模拟 C1 契约的 SQL（含事务回滚、行锁、租约、DENSE_RANK prune） |
| `runWorkerOnce()`（C2a 真实代码） | 崩溃恢复、领取、续租、门禁、TX2 原子发布、prune |
| `createStrategyPrecompute()`（C2b 真实代码） | 采集钩子、两路对账、时间槽幂等 |
| `readStrategy()`（C3 真实代码） | 三级读取、异常分类、缓存纪律、fallback 打点 |
| `strategyObservability`（C2c 真实代码） | 30min 滑窗 `fallbackRate>10%` ERROR 告警 |

演练不改写任何生产代码；每项都是「构造故障状态 → 调用真实代码 → 断言终态/SQL 调用/日志」。

---

## 3. 演练 1 · Worker 崩溃（构建中 kill / 租约过期） — **PASS（15 checks）**

**场景**：Worker 构建中被 kill，任务停在 `RUNNING` 且租约过期；另一个 Worker 接管。

| 步骤 | 期望 | 实测 |
|---|---|---|
| 1a 造两条过期 RUNNING（`attempts=5` / `attempts=2`），跑一轮只做恢复 | 恢复顺序固定 `RECOVER_LEASE_MARK_FAILED → RECOVER_LEASE_REQUEUE`；超 5 次先 FAILED、其余回 PENDING | `recover=FAILED→PENDING`；`exhausted=FAILED/attempts=5`，`retryable=PENDING/attempts=2`；两条 leaseToken 清空 |
| 1b 回捞任务继续处理，再跑一轮 | 只被领取 1 次并 DONE、只落 1 份 Snapshot；第二轮 `processed=0` | `processed=[1,0]`，`snapshots=1`，`retryable=DONE/attempts=3` |
| 1c 构建中把 `leaseToken` 改成新 Worker 的 token（fencing） | 旧 Worker 发布 CAS 拒绝、TX2 整体回滚（连 `UPSERT_SNAPSHOT` 也不留）；任务不丢，租约过期回捞后重建 | `fence=CAS_REJECTED → recover=DONE`，被拒时 `snapshots=0`，最终只有 `NEW-STRUCTURE` 1 份，旧 payload 没盖进来 |
| 1d 构建期间 revision 6→7 | 旧任务判 `SUPERSEDED`，rev7 的 READY 原样保留 | `outcome=SUPERSEDED`，`snapshots=[7]` |

**关键结论**：attempts 超阈值先 FAILED 再回 PENDING 的顺序保证「该失败的不会被回捞」；fencing token + TX2 回滚保证「旧盖不了新」；任务始终留在队列里，租约过期后由下一轮恢复，**不丢不重跑**。

```
DRILL_1_RESULT: PASS (15 PASS, 0 FAIL, computeCalls=4)
     evidence: 1a recover=FAILED→PENDING exhausted=FAILED retryable=PENDING
     evidence: 1b processed=[1,0], snapshots=1, retryable=DONE/attempts=3
     evidence: 1c fence=CAS_REJECTED→recover=DONE, snapshots=1
     evidence: 1d outcome=SUPERSEDED, snapshots=7
```

---

## 4. 演练 2 · 数据迟到（采集钩子漏触发） — **PASS（11 checks）**

**场景**：采集事务成功但钩子没触发，队列初始为空；有一个 T-13 的历史脏日期（超出「最近 3 日」兜底范围）。

| 步骤 | 期望 | 实测 |
|---|---|---|
| 对账 `reconcile-17` | 第①路全表 dirty 扫到 T-13、第②路最近 3 交易日兜底各建 1 条 = 4 条；清脏与建 Job 同事务 | `jobs=4 (dirty1+gap3)`，dirty 已清，兜底任务全 PENDING 且 `notBeforeAt=null` |
| 同 `slotKey` 重复触发 | 幂等跳过，零新增 SQL / 零新增 Job | `新增 SQL=0`，`Job 仍 4 条`，`hasRunReconcileSlot=true` |
| 同日 `reconcile-21` 独立槽 | 可执行但 `UPSERT_JOB DO NOTHING`，不重复建任务；重复也零 SQL | `Job 仍 4 条`，重复 `新增 SQL=0` |
| Worker drain 收敛 | 4 条全部 DONE，各落 1 份 Snapshot | `processed=4`，`snapshots=4` |

**关键结论**：漏钩子靠 `dirty 全表分批 100/轮` + `最近 3 交易日「有 DailyMarket 行但无当前版本 READY」` 两路并集收敛；
`<date>:reconcile-17` / `-21` 两个独立时间槽都幂等；历史脏日期（T-13）不会掉进死区。

```
DRILL_2_RESULT: PASS (11 PASS, 0 FAIL, computeCalls=4)
     evidence: jobs=4(dirty1+gap3), slots=17/21 幂等, worker processed=4, snapshots=4
     evidence: RECONCILE.DIRTY_BATCH=100, LOOKBACK=3, SLOTS=reconcile-17/reconcile-21
```

---

## 5. 演练 3 · 历史回填抬高 CollectLog 全局 MAX — **PASS（8 checks）**

**场景**：批量回填插入 `CollectLog(id=100, tradeDates=覆盖 4 个历史日+近日)` 抬高全局 MAX；
当前采集批次是 `id=101, latestDate=2026-12-03`。

| 步骤 | 期望 | 实测 |
|---|---|---|
| 调用采集钩子（`collectLogId=101`, `affectedTradeDates` 含 4 个历史日） | `COLLECT_BUMP_REVISION` 只对 `latestDate` 执行 1 次；历史日一律不 bump、不建 Job | `bumps=[["2026-12-03",101]]`，4 个历史日 `revision=3 / lastCollectLogId=90` 原样，`jobs=[2026-12-03]` |
| 同批次重复提交（scheduler + admin 都触发） | `WHERE lastCollectLogId < 本批次 id` + `DO NOTHING` 合并，不重复 bump | `revision 仍 1`、`Job 仍 1 条` |
| `latestDate` 不在 `affectedTradeDates` 内 | `HookSkipped`，零 bump 零 Job | 通过 |
| 源码 + 运行时 SQL 检查 | 代码里无 `MAX(id)` 查询（注释里提到不算），发出的 SQL 无任何 `MAX(...)` | 通过 |

**关键结论**：钩子只认**本批次** `collectLogId` 且只 bump `latestDate`；全局 `MAX(CollectLog.id)` 被回填抬高后，
历史交易日不会被无辜 bump 重算。历史日是否要重算交给对账第②路按「有行情行但无当前版本 READY」判定。

```
DRILL_3_RESULT: PASS (8 PASS, 0 FAIL, computeCalls=0)
     evidence: before=[2021-01-04/3/90, 2021-01-05/3/90, 2021-01-06/3/90, 2024-06-03/3/90]
     evidence: after =[2021-01-04/3/90, 2021-01-05/3/90, 2021-01-06/3/90, 2024-06-03/3/90]
     evidence: bumps=[["2026-12-03",101]], jobs=2026-12-03
```

---

## 6. 演练 4 · 策略升级（strategyVersion / schemaVersion） — **PASS（16 checks）**

**场景**：升级后库里同时存在旧结构（`schemaVersion=0`）READY 行、旧版本分组、新结构待建任务。
`CURRENT_STRATEGY_VERSION=s1` / `CURRENT_SNAPSHOT_SCHEMA_VERSION=1`。

| 步骤 | 期望 | 实测 |
|---|---|---|
| 4a 只有 3 份 `schemaVersion=0` 的旧结构 READY | `READ_STALE` 硬性过滤 `schemaVersion=$4` → 都不吐前端，落到**受控现算 1 次** | `kind=computed`，响应无 `OLD-STRUCTURE`，`meta.schemaVersion=1`，`recordFallback(true)` |
| 4a 注入 `schemaVersion=0` 的污染 stale 行（模拟 SQL 被绕过） | 读路径二次校验拒绝，打 ERROR 日志，仍走现算 | `kind=computed`，无 `INCOMPATIBLE-SCHEMA`，1 条 ERROR |
| 4b 当前版本分组 rev1..5 + 另一个策略版本分组 rev1..4，Worker 建 rev6 新结构 | Worker 重建 DONE 后执行 `PRUNE_SNAPSHOTS`，**每个 (date,sv,schema) 分组各留最近 3 个 revision** | `currentGroup=[6,5,4]`、`s0Group=[4,3,2]`，各 3 份；rev6 载荷含 `NEW-STRUCTURE` |
| 4c 升级完成后再次读 | 命中新结构 READY → `precomputed`，**零现算** | `kind=precomputed`、`dataRevision=6`、`recordFallback(false)` |

**关键结论**：结构不兼容的旧行绝不吐前端；新结构由 Worker 重建，读路径升级完成后直接命中；
保留策略按 `(tradeDate, strategyVersion, schemaVersion)` 分组各留 `PRUNE.KEEP_REVISIONS=3`，不会无限膨胀。

```
DRILL_4_RESULT: PASS (16 PASS, 0 FAIL, computeCalls=3)
     evidence: 4a oldSchemaRows=3 → kind=computed, polluted→computed
     evidence: 4b snapshots=6, currentGroup=[4,5,6], s0Group=[2,3,4]
     evidence: 4c kind=precomputed, dataRevision=6, PRUNE.KEEP_REVISIONS=3
```

---

## 7. 演练 5 · PG 暂时不可用 — **PASS（13 checks）**

**场景**：`READ_CURRENT` 抛 `P1001 Can't reach database server`；一种是全新进程（无旧缓存），一种有 TTL 已过期的内存旧缓存。

| 步骤 | 期望 | 实测 |
|---|---|---|
| 5a PG 异常，无缓存 | `PG_UNAVAILABLE` → **503**，零受控现算，ERROR 日志明确禁止回退 | `status=503/PG_UNAVAILABLE`，`computeCalls=0` |
| 5b PG 异常，有过期旧缓存 | **200 旧缓存**（`stale-cache`），仍零现算、零缓存写入，`meta.errorKind=PG_UNAVAILABLE` | `status=200/stale-cache`，`computeCalls=0` |
| 5b `fallbackRate>10%` 持续 30min | 进程内 30min 滑窗持续超阈值后 ERROR 告警落地 | 12 次 fallback @t0 + 1 次 @t0+31min → `fallbackRate=1.00`，1 条 `[strategy-alert] ERROR ... 30min`，进 `observabilitySnapshot.alerts` |
| 5b 阈值以下 | 不误报 | 1 次 fallback + 30 次命中 → `fallbackRate=0.032`，零告警 |
| 5c 源码级 | HTTP 层 unavailable 直接 503 不进 `startBuild`；读核心把异常交 `degrade`，不在 catch 里无脑现算 | 通过 |

**关键结论**：DB 挂时**不会**继续打 DB 做全量现算（那会回到 40s 挂死老路），而是 503 或同 key 的旧内存缓存；
只有「快照不存在」(`SNAPSHOT_MISS`) 才允许 stale → 受控现算。fallback 打点直接喂给 C2c 的告警阈值。

```
DRILL_5_RESULT: PASS (13 PASS, 0 FAIL, computeCalls=0)
     evidence: 5a status=503/PG_UNAVAILABLE, 5b status=200/stale-cache
     evidence: 5b alerts=1, fallbackRate=1.00, windowMin=30, threshold=0.1
     evidence: 5c totalComputeCalls=0
```

---

## 8. 总判定：任何故障下 API 都不重新陷入全量计算挂死

```text
C4 DRILLS: 5/5 PASS, 63 checks, totalComputeCalls=11
C4 NO FULL-COMPUTE HANG: 5 类故障下受控现算调用均为 0 或受控 bounded
```

`totalComputeCalls=11` 全部来自「快照确实缺失且 DB 健康」的**受控现算**（演练 1 回捞重建 4 次、
演练 2 迟到任务收敛 4 次、演练 4 旧结构被过滤后 3 次），每次都由 C3 的三级读取第③级触发，
受 `startBuild` 的 40s 硬超时 / cooldown / abandoned cap 约束；**PG 不可用演练为 0**。

- Worker 崩溃 → 任务恢复，API 读旧 READY / stale，不逐请求全量算；
- 数据迟到 → 对账建任务，API 读旧 READY / stale，不逐请求全量算；
- 历史回填 → 历史日不 bump，不会产生海量重算；
- 策略升级 → 旧结构过滤 + 新结构由 Worker 建好后命中，不逐请求全量算；
- PG 不可用 → 503 / 旧缓存，**零现算**（最关键的一条）。

## 9. 回归与自测

```text
bun run strategies:test-c4   → 44 PASS, 0 FAIL / C4 VERIFY OK
bun run strategies:drill-c4  → 5/5 PASS, 63 checks / C4 DRILL VERIFY OK
bun run strategies:verify-c1 → 157 PASS, 0 FAIL / C1 VERIFY OK
bun run strategies:test-payload → 6 PASS, 0 FAIL / C2a PAYLOAD CONSISTENCY OK
bun run strategies:test-c2a  → 40 PASS, 0 FAIL / C2a VERIFY OK
bun run strategies:test-c2b  → 71 PASS, 0 FAIL / C2b VERIFY OK
bun run strategies:test-c2c  → 75 PASS, 0 FAIL / C2c VERIFY OK
bun run strategies:test-c3   → 95 PASS, 0 FAIL / C3 VERIFY OK
```

`test-c4.ts` 另外验证：`--drill 1/3/5` 单独重跑 PASS、`--list` 列出 5 场景、交付文档 5 章节齐全、
红线扫描（无越界文件 / 无危险 DDL / 不读 DATABASE_URL / picks 原样 / 分支正确）。

**全仓 tsc**：沙盒 `node_modules` 残壳、`registry.npmjs.org` 403，真命令 `bunx tsc --noEmit exit=0`
跑不了。沿用 C2c/C3 做法：`git archive eae4ac5` 与「加上本次改动」两份**不含 node_modules** 的同构副本
做全仓 tsc 错误签名差分：

```text
AFTER unique error signatures = 219
BEFORE unique error signatures = 219
NEW errors = 0
REMOVED errors = 0
RESULT = NO NEW TYPE ERRORS
（BEFORE / AFTER 各 609 行原始输出；两个新增脚本在 AFTER 输出里零报错）
```

**真机 `bunx tsc --noEmit` 干净这一硬门槛由主控 / CodeBuddy 复核**（与前三段口径一致）。

## 10. 交付文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `scripts/dev/drill-c4.ts` | 新增 | 5 项故障演练，`--drill N` 独立重跑 / `--all` / `--list`，输出机器可读 PASS/FAIL |
| `scripts/dev/test-c4.ts` | 新增 | 总验收：6 段回归 + 5 项演练汇总 + 单场景重跑 + 红线 + 文档完整性 |
| `docs/strategies-precompute-c4.md` | 新增 | 本文件 |
| `package.json` | 修改 | 仅追加 `strategies:drill-c4` / `strategies:test-c4`；`picks:tomorrow` 原样 |

**零改动**：C1 契约/schema/migration、C2a Worker/SqlRunner、C2b/C2c 全部服务、C3 读路径与 route.ts、
`cache.ts`、fake-db、前端、spike 脚本、picks 体系、lock / tsconfig / 凭据。

## 11. 红线与已知边界

- 未碰 `main`（交付复核用 `git ls-remote` 确认仍 `c3c508f`）、未碰 `feat/picks-limitup-dip`；
- 未连真实 PG、未执行 migration / reset / drop / baseline；演练只用内存假库；
- 不改 lock / tsconfig / prisma schema、不动凭据与 picks 相关文件；
- 真机仍需复核：`bunx tsc --noEmit`、`bun run strategies:spike`（payload 字节数）、
  C4 之后若进入生产，按 `scripts/dev/fixtures-strategy-test.ts --all` 做一次真机 PG 验收。
- `drill-c4.ts` 的 computeCalls 是「演练内注入的 stub 构建」计数，不是真机 `buildStrategyResponse()`
  的 SQL 耗时；它证明的是「触发次数有界」，不是性能基准。

**停在 C4，交主控审核。**
