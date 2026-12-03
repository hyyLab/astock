# Strategies 预计算 · C2a 交付说明

> 分支 `feat/strategies-precompute`，基线 C1 `e53bb94`（main `c3c508f`）。
> 本段只做 **Worker + 租约 + 门禁 + 发布 + `--once`**；采集钩子 / 对账 / CLI 修正脚本钩子属 C2b / C2c，未做。
> **未动数据库**：本机存量库若 `migrate deploy` 报 P3005，按派单要求只报告主控，不 reset / 不 baseline。

## 1. 交付文件

| 文件 | 作用 |
|---|---|
| `src/app/api/strategies/route.ts`（改） | 仅把 `buildBayesPipeline` / `buildStrategyResponse` 换成从共享模块 import，**其余逐字未改**（ab02db8 的 40s/504/503/cooldown/abandon 逻辑零改动，由 `test-c2a-payload.ts` 断言） |
| `src/lib/services/strategyBuild.ts`（新） | 上述构建逻辑逐字抽离；`BAYES_DRAWS=2048`、`seed=0x5eed2026`、日期来源、字段顺序全部不变 |
| `src/lib/services/strategySqlRunner.ts`（新） | `SqlRunner` 端口 + Prisma 实现（TX1/TX2 用同一事务对象，抛错回滚） |
| `src/lib/services/strategyGate.ts`（新） | 硬门禁（批次完成）/ 软告警（行数异常）分离 |
| `src/lib/services/strategyWorker.ts`（新） | Worker 主循环：租约恢复 → TX1 领任务 → 门禁 → 续租 → 构建 → TX2 原子发布 → prune |
| `scripts/strategy-worker.ts`（新） | CLI：`--once` / 常驻 / `--once --self-test`（离线，不连 PG） |
| `scripts/dev/fake-strategy-db.ts`（新） | 离线 Fake DB：按 C1 SQL 常量精确分派、事务串行化模拟 `SKIP LOCKED`、抛错回滚 |
| `scripts/dev/test-c2a.ts`（新） | 一键 40 项验收（见 §3） |
| `scripts/dev/test-c2a-payload.ts`（新） | 文本逐字比对 + 运行时逐字段 deep diff |
| `scripts/dev/fixtures-strategy-test.ts`（新） | 裁决 20 真机 PG fixtures（只动 C1 三表，含 `--concurrent` 双 Worker） |
| `package.json`（改） | 追加 4 个便捷脚本；`picks:tomorrow` 原样未动 |
| `docs/strategies-precompute-c2a.md`（新） | 本文件 |

**C1 的 10 个文件一个字节都没改**（`verify-strategy-c1` 157 项仍全过即证明）。

## 2. 裁决落地对照

| 裁决 | 落地 |
|---|---|
| 3 领任务 `tradeDate DESC` + `SKIP LOCKED` | `SQL.CLAIM_JOB` 原样调用，`FOR UPDATE SKIP LOCKED`，`ORDER BY priority ASC, tradeDate DESC, createdAt ASC` |
| 3 gate-fail 退避 | `SQL.GATE_FAIL_REQUEUE`：`GREATEST(attempts-1,0)` + `notBeforeAt=NOW()+2min` |
| 3 租约恢复顺序 | TX 内先 `RECOVER_LEASE_MARK_FAILED`(`attempts>=5`) 再 `RECOVER_LEASE_REQUEUE`(`attempts<5`) |
| 5 fencing / 10min 租约 / 每 2min 续租 | 领取发 `randomUUID()` 作 `leaseToken`；`setInterval(RENEW_LEASE)` 每 2min；影响行数 0 立即标记失去租约 |
| 5 发布 CAS | `PUBLISH_CAS_DONE/SUPERSEDED` 条件 `status=RUNNING AND leaseToken 匹配 AND leaseExpiresAt>NOW()`，影响行数 ≠1 抛 `CasRejectedError` 使 TX2 整体回滚 |
| 4 Snapshot 只存成功 | 构建失败 / 循环引用 / CAS 拒绝都**不调用** `UPSERT_SNAPSHOT`；旧 READY 行原样保留 |
| 7 NaN 落库 | `normalizeStrategyPayload` 先递归扫原始值，NaN/Infinity→null **仍落库** + WARN 记录路径；仅循环引用 / BigInt 抛 `PayloadStructureError` 跳过 |
| 8 四元组唯一键 | 全部走 C1 `SQL.UPSERT_SNAPSHOT`（`ON CONFLICT` 四元组）；`rowCountFingerprint` 只用行数，判定输入变化靠 revision |
| 9 `--once` | `runWorkerOnce(deps,{drain:true})` 领完可领任务即返回，CLI `process.exit(0)` |
| 10 payload 抽离一致性 | 文本逐字符 + 运行时 550 行 canonical JSON 空 diff |
| 12 门禁 | 硬：`DailyMarket`+`SentimentDaily` 当日有行（采集事务无条件写入）= 批次完成；软：`DailyBarAll` 行数 < 近 20 日中位数×0.6 只 WARN；不足 20 日用 `STRATEGY_MIN_BAR_ROWS`（默认 1000）保底；**不检查** `LimitUp`/`BrokenLimit`/`BoardHistory` 行数，零行是合法策略输入 |
| 23 资源隔离 | CLI 头部写明 `nice -n 10` + `NODE_OPTIONS=--max-old-space-size=2048` 单实例部署建议 |

**SUPERSEDED**：发布前 `REVISION_CHECK` 发现 `DataRevision.revision ≠ job.dataRevision` → 不写 Snapshot，Job 置独立终态 `SUPERSEDED`（不计 attempts、不重跑）。行缺失视为「无前进证据」允许发布。

## 3. 验收实际输出（沙盒）

```text
bun run strategies:test-c2a     → 40 PASS, 0 FAIL / C2a VERIFY OK
bun run strategies:verify-c1    → 157 PASS, 0 FAIL / C1 VERIFY OK
bun run strategies:test-payload → 6 PASS, 0 FAIL / C2a PAYLOAD CONSISTENCY OK
```

| # | 验收项 | 实际输出（节选） |
|---|---|---|
| 1 | `bunx tsc --noEmit` 全仓 0 报错 | ⚠️ 沙盒装不齐依赖（见 §4）；证据 = C2a 新增/修改文件严格 tsc **0 报错** + 两份「无 node_modules 的 git archive」同构全仓差分 `C2a 219 / C1 219 → **NEW 0 / REMOVED 0**` |
| 2 | C1 157 断言不被破坏 | `157 PASS, 0 FAIL` |
| 3 | 双 Worker 并发领取 | `outcomes=[DONE]` / `A=1 B=0` / `CLAIM_JOB 3 次` / `snapshots=1` / `job=DONE, leaseToken=null`；`RENEW_LEASE 3 次` |
| 4 | 租约过期 | 恢复顺序两条 SQL 各 1 次；过期 RUNNING 被回捞并 `DONE`；新 token `c4bfc7ce…`；旧 `old-token` 发布 `affected=0`；Snapshot 仍 1 行 |
| 5 | gate-fail 退避 | `outcome=GATE_SKIP`；`attempts=0`；`notBeforeAt=1780000120000 (= now+120s)`；`status=PENDING`；`snapshots=0`；同一轮不被重领 |
| 6 | NaN | 落库 `{"arr":[1,null,3],"bad":null,"negInf":null,"nested":{"keep":2.5,"v":null},"ok":1,"posInf":null}`；WARN `count=5, paths=[arr[1],bad,negInf,nested.v,posInf]`；循环引用 → `FAILED` 且 `snapshots=0` |
| 7 | `--once` | `exit=0`，`signal=null`，`--once finished {"processed":1,...}`，`451ms` 结束 |
| 8 | payload 一致性 | 文本：`BAYES_DRAWS/…/buildBayesPipeline 逐字符一致`、`buildStrategyResponse 逐字符一致`、`route.ts 除抽离段外逐字未变`；运行时：`(空 diff：legacy 与抽离版本逐字段完全一致)`，左右各 550 行 |
| 附加 | CAS 回滚 / SUPERSEDED | `outcome=CAS_REJECTED`，`upsert called=1 但 snapshots=0`；`revision 1 -> 2` → `SUPERSEDED`，`UPSERT_SNAPSHOT 0 次` |

## 4. 沙盒未能验证 / 需主控真机跑

| 项 | 说明 |
|---|---|
| `bunx tsc --noEmit` 全仓 0 报错 | 沙盒 `node_modules` 是残壳（typescript/prisma 目录为空，registry 403）。已做：① C2a 全部新增/修改文件严格 tsc **0 报错**（全程序 21 条报错均来自既有 `strategies.ts` 链在 ambient stub 下的既有噪声，不在交付文件里）；② 用 `git archive HEAD` 与 `git archive e53bb94` 各建一份**不含 node_modules** 的同构副本，同一套 ambient 配置跑全仓 tsc：`219 vs 219，NEW 0 / REMOVED 0`。**硬门槛仍需本机干净工作区执行** |
| `bun run picks:tomorrow` | 沙盒无 DB；picks 相关文件零改动，`picks:tomorrow` 脚本行原样 |
| migration / 三表落库 | 未执行；P3005 基线由主控负责。C2a 代码不依赖迁移记账，靠 `verify-strategy-c1` 逐列比对保证 schema↔migration 一致 |
| 真 PG 双 Worker / fixtures | `scripts/dev/fixtures-strategy-test.ts --check / --setup / --verify / --concurrent / --cleanup` 需在三表已落库的真机跑；离线等价证明已由 `fake-strategy-db.ts` 给出 |
| `--once` 连真库 | `bun scripts/strategy-worker.ts --once` 需 `DATABASE_URL` + 至少一条 PENDING 任务；离线 `--self-test` 已证明退出码 0 与真正结束 |

## 5. 已知边界（非本段缺陷，记录给后续段）

1. `buildStrategyResponse()` 沿用既有日期来源（库内最新交易日），**不按 `job.tradeDate` 回溯计算** —— 派单明确要求"日期来源不被改"。C3 API 只读最新 `tradeDate` 的快照；历史日期任务会算出「当前最新」payload，按日期回溯计算属后续增量改造。
2. C2a 不创建任务：PENDING 任务目前需手工插入或由 C2b 采集钩子 / 对账产生。
3. 跨进程锁属 P2 未做；`FOR UPDATE SKIP LOCKED` 已能容忍误起两个实例，且发布 CAS 保证只有一个写入。
4. `prune` 在真 PG 上若因 `$2 * INTERVAL '1 day'` 类型报错，Worker 只 WARN 不中断（失败只告警，契约已写明）。
5. `rowCountFingerprint` 只做行数级一致性；「改值不改行数」靠 `DataRevision.revision` 判定。

## 6. 红线

- 未碰 `main`（实测仍 `c3c508f`）、未碰 `feat/picks-limitup-dip`、未碰任何 picks 文件；
- 未动数据库、未 reset / baseline；
- 未改 C1 schema / migration / `strategyContract.ts` / `strategyPayload.ts` / `strategyVersion.ts` / `bj.ts` / `verify-strategy-c1.ts`；
- 未做 C2b / C2c；完成停在 C2a 等审核。
