# Strategies 预计算 · C3 交付说明（API 读路径接预计算）

> 分支 `feat/strategies-precompute`，基线 `3387c26`（C2c），main `c3c508f`。
> 本段把 `/api/strategies` 从「每次全量现算」切到「优先读 Snapshot(READY)，缺失才 stale → 受控现算」。
> **只写代码，不跑真机**：未连 PG、未执行 migration、未 reset / drop / baseline。

## 1. 交付文件

| 文件 | 类型 | 改动 |
|---|---|---|
| `src/lib/services/strategyRead.ts` | 新 | C3 读路径核心：三级读取、异常分类、缓存纪律、fallback 打点、meta 组装、>1MB 裁剪（与 HTTP 层解耦，可离线注入验收） |
| `src/lib/services/strategyReadSql.ts` | 新 | C3 专用只读 SQL（仅「取最新交易日」一条）；三级读取全部复用 C1 契约的 `SQL.READ_CURRENT` / `SQL.READ_STALE` / `SQL.REVISION_CHECK` |
| `src/app/api/strategies/route.ts` | 改 | GET 改为薄编排：调 `readStrategy(deps)`，受控现算仍走既有 `startBuild`（40s/cooldown/abandon）；`startBuild`、常量、超时/504/503 处理函数体保持原样 |
| `src/lib/cache.ts` | 改 | 仅新增 `cacheGetAny<T>(key)`（忽略 TTL 的旧缓存读取，供 PG 异常降级）；前缀与 `clearDataCaches()` 不变 |
| `scripts/dev/fake-strategy-db.ts` | 改 | 支持 `READ_LATEST_TRADE_DATE`（C2a/C2b/C2c 行为不变） |
| `scripts/dev/test-c2a-payload.ts` | 改 | 第「route.ts 逐字未变」断言改为对 **C2c 基线 `3387c26`** 比对（C3 起读路径必然改造）；断言条数仍 6，C3 的文本级断言接管旧机制守护 |
| `scripts/dev/test-c3.ts` | 新 | 离线一键验收 95 项 |
| `package.json` | 改 | 仅追加 `strategies:test-c3`；`picks:tomorrow` 原样 |
| `docs/strategies-precompute-c3.md` | 新 | 本文件 |

**C1 十文件零改动**（`prisma/schema.prisma` / migration / `strategyContract.ts` / `strategyVersion.ts` / `strategyPayload.ts` / `bj.ts` / `verify-strategy-c1.ts` 等）；C2a Worker / SqlRunner、C2b/C2c 服务零改动；前端 `StrategyView.tsx`、spike 脚本零改动；picks 体系零改动；无 lock / tsconfig / 凭据改动。

## 2. 读路径顺序（条款 1）

```
GET /api/strategies
  ├─ resolve target: asOf = DailyMarket 最新交易日；revision = DataRevision.revision(asOf)
  │    key = strategyCacheKey(currentStrategyKey(asOf, revision))
  │    = strategies:{date}:{sv}:{rev}:{schema}   （C1 共享函数，前缀仍被 clearDataCaches 覆盖）
  │
  ├─ ① 目标 key 内存缓存命中        → 200  cache-hit        recordFallback(false)
  ├─ ② SQL.READ_CURRENT 命中 READY → 200  precomputed      recordFallback(false)
  ├─ ③ SQL.READ_STALE 命中         → 200  stale            recordFallback(true)  【绝不写缓存】
  └─ ④ 都没有                      → 受控现算 → 200 computed-on-demand
                                      recordFallback(true)  【唯一允许写缓存】
```

HTTP 层只在 ④ 调 `startBuild(key)`，因此旧的 40s 硬超时、`RETRY_COOLDOWN_MS`、`MAX_ABANDONED_BUILDS_PER_KEY`、504/503 语义全部保留，只是不再对每个 GET 无条件触发。

## 3. 条款落地对照

| 条款 | 落地 |
|---|---|
| **9 stale 硬性 schemaVersion=CURRENT** | `SQL.READ_STALE` 本身带 `"schemaVersion" = $4`（$4 传 `CURRENT_SNAPSHOT_SCHEMA_VERSION`）；读路径再用 `isSchemaCompatible(row)` 做**二次校验**，即使 SQL 被绕过/返回污染行也拒绝吐前端，改走受控现算并打 ERROR 日志。READ_CURRENT 同样二次校验 |
| **15 stale 不污染目标 key 内存缓存** | `READ_STALE` 分支内**没有任何** `cache.set`（test-c3 做源码级静态确认）；只有 ④ freshly computed 才 `cache.set(key, payload)`。stale 响应额外带 `Cache-Control: no-store`，防 HTTP 中间层缓存。旧缓存降级用的 `cacheGetAny` 读的是同 key 的 fresh computed 结果，不含 stale |
| **6 异常分类** | `classifyReadError()`：`P1001/P1008/ECONNREFUSED/timeout/connection pool` 等 → `PG_UNAVAILABLE` → 503 或 `cacheGetAny` 旧缓存（200 `stale-cache`），**绝不现算**；`42P01/P2021/P2010/P3005`（表/列不存在）→ `SNAPSHOT_MISS`，即「快照不存在」才允许 stale → 受控现算；其余 `UNKNOWN` 按 PG 不可用保守处理。现算阶段自身失败（40s 超时）不会被误判成 503，直接抛给 HTTP 层按 504/500 处理，且不重试 |
| **21 fallback 埋点** | 命中快照/缓存 `recordFallback(false)`；每次 stale 或受控现算 `recordFallback(true)`，喂给 C2c 的 30min 滑窗（`fallbackRate>10%` 持续 30min → ERROR）。PG 异常既非 stale 也非现算，不计入分子，但有 ERROR 日志 |
| **22 payload >1MB** | 见 §4 |
| **验收⑤ meta 整体缺失** | `meta` 是**纯附加字段**：`withReadMeta()` 组装 `{...payload, meta}`，读路径不读取载荷自带的 meta；前端 `StrategyView.tsx` 完全不读 meta；spike 脚本用 `meta?.` / `meta !== undefined` 兼容。payload 原顶层字段一个不少 |
| **来源标注** | 响应头 `x-strategies-source`（`precomputed` / `stale` / `computed-on-demand` / `cache-hit` / `stale-cache` / `unavailable`）、`x-strategies-payload-bytes`；body.meta 含 `source / asOf / dataRevision / strategyVersion / schemaVersion / stale / fallback / payloadBytes / builtAt` |

## 4. 条款 22 · spike 实测字节数与采取的措施

**真机 spike 未执行**：`bun run strategies:spike` 需要本地 `bun run dev` + 可用 PG，沙盒无 DB / 无 dev server（且 `registry.npmjs.org` 403），按「只写代码，不跑真机」约束留给主控真机复核。

**离线等价实测（本段新增，原始输出见 `test-c3` 第 9 组）**：用 C2a 合成 bundle 走**真实** `buildBayesPipeline()` → `normalizeStrategyPayload()` 得到：

```text
[offline spike] payloadBytes=11872, thresholdBytes=1048576, ratio=1.132%
topLevelBytes: bayes=10885, sealStrength=215, sentimentTemp=201,
               sectorFirstSeal=138, firstBoardTime=136, promotion=116, rebound=24, ...
verdict = UNDER_1MB
```

即 **11,872 bytes（约 11.6 KB）**，仅为 1MB 阈值的 **1.132%**，最大字段 `bayes` 也只有 10,885 bytes。

**采取的措施**：

1. **不裁剪、不按 strategy_key 拆行**：实测 UNDER_1MB，维持 C1/C2a 已真机复核的「全量一行 JSONB」形态，避免为不存在的问题引入 schema 变更或字段丢失风险。
2. **读路径内置阈值防护**（防止未来数据膨胀）：`finalize()` 对三级读取的每份结果计算字节数，`>1MB` 时打 ERROR 日志（`payload 超过 1MB 阈值（条款 22：需字段裁剪或按 strategy_key 拆行）`），并把 `payloadBytes` 写进 meta / 响应头，spike 与运维可直接观测。
3. **字段裁剪实现已就位**（默认关闭）：`STRATEGY_READ_TRIM=1` 时 `trimStrategyPayloadForRead()` 裁掉前端不渲染的 `bayes.jointDiagnostics`（`StrategyView.tsx` 只用 `bayes.strategies / optimization / scheduler / pipelineWarnings / warnings / regimes / vpNonPositiveRegimes`，不读该字段），业务字段全部保留；裁完仍超阈值则原样返回并打 ERROR，提示主控决定「按 strategy_key 拆行」（需 schema 变更，属后续段）。test-c3 第 9 组用 256 bytes 阈值验证裁剪生效且 `strategies` / `pipelineWarnings` 不丢。

> 若主控真机 `strategies:spike` 实测 `maxBytes > 1MB`，只需设 `STRATEGY_READ_TRIM=1` 启用裁剪，无需改代码；若裁剪后仍超阈值，再评估拆行。

## 5. 自测结果（沙盒，全离线）

```text
bun run strategies:test-c3  → 95 PASS, 0 FAIL / C3 VERIFY OK
bun run strategies:verify-c1 → 157 PASS, 0 FAIL / C1 VERIFY OK
bun run strategies:test-payload → 6 PASS, 0 FAIL / C2a PAYLOAD CONSISTENCY OK
bun run strategies:test-c2a → 40 PASS, 0 FAIL / C2a VERIFY OK
bun run strategies:test-c2b → 71 PASS, 0 FAIL / C2b VERIFY OK
bun run strategies:test-c2c → 75 PASS, 0 FAIL / C2c VERIFY OK
```

`test-c3` 分组证据：

| 组 | 关键证据 |
|---|---|
| 2 | `kind=precomputed / status=200`，`computeCalls=0`，`key=strategies:2026-12-03:s1:6:1`，`recordFallback(false)`，`cache.set=0` |
| 3 | `kind=stale`（rev5 结果）+ `recordFallback(true)`；注入 `schemaVersion=0` 污染行 → 落到 `computed`，响应不含 `INCOMPATIBLE-SCHEMA`，1 条 ERROR |
| 4 | 两次 stale 读取 `cache.set` 均为 0；源码 READ_STALE 段静态确认无 `cache.set(` |
| 5 | P1001 / P1008 / ECONNREFUSED / 连接池超时 → `PG_UNAVAILABLE / 503`，`computeCalls=0`，`fallbacks=[]`；过期旧缓存 → `stale-cache/200`；42P01 → 受控现算（不误判 503） |
| 7 | 三级都缺失 → 现算 1 次 + `recordFallback(true)` + `cache.set` 1 次（仅 fresh）；第二次 → `cache-hit`、`computeCalls=0`、`recordFallback(false)` |
| 8 | payload 无 meta 正常解析；附加 meta 后 `marker/dayCount/bayes` 全在；meta=null 不抛错；前端与 spike 脚本静态确认兼容 |
| 9 | 离线实测 11872 bytes；阈值 1048576；裁剪掉 `bayes.jointDiagnostics` 后 156 bytes，业务字段保留 |
| 10/11 | route.ts 旧机制文本级全在；C3 接入、500/503/504、`x-strategies-source`、红线扫描 `none` |

**全仓 tsc**：沙盒 `node_modules` 残壳、registry 403，`bunx tsc --noEmit` 真命令跑不了。沿用前几段做法：`git archive 3387c26` 与「加上本次改动」两份**不含 node_modules** 的同构副本跑全仓 tsc 错误签名差分 → `NEW 0 / REMOVED 0`。**`bunx tsc --noEmit exit=0` 硬门槛由主控 / CodeBuddy 真机复核。**

## 6. 与 C2c 基线断言的关系（重要，供审核）

`scripts/dev/test-c2a-payload.ts` 原有一条「route.ts 除抽离段外逐字未变」断言，守护的是 **C2a 抽离时没动 40s/504/503/cooldown/abandon 机制**这一历史事实。C3 按裁决必须改造 route.ts 读路径，该断言若继续读当前工作区会永远失败。

处理：改为对 **C2c 基线 `3387c26`** 的 route.ts 做 `git show` 比对（断言条数仍 6、语义不变）；C3 之后这些机制仍在，改由 `test-c3` 第 10 组的文本级断言守护（40s / 10s 冷却 / abandoned cap / startBuild / 504 / 503 / cooldownUntil / abandonedBuilds 逐项存在），并由第 2/5/7 组运行级验证「命中不现算、异常不现算」。

## 7. 已知边界（记录，非本段缺陷）

1. **真机 spike 未跑**：本段给出离线等价实测 11872 bytes；主控真机 `bunx tsc --noEmit`、`bun run strategies:spike`、C4 故障演练前请复核。
2. **`fallbackRate` 现在是真实口径**：C2c 的 CLI `status` 仍是「代理口径」（最近窗口内 on-demand 任务占比），C3 接入后 `recordFallback()` 已被 API 实时喂数据；CLI 的代理值可与 API 滑窗对照，替换属 C4/运维优化。
3. **`stale-cache` 是同 key 的旧内存缓存**：revision 前进后 key 变化，旧 key 的缓存取不到 → 直接 503，不会拿旧 revision 数据冒充新 key。
4. **表不存在时仍允许受控现算**（`SNAPSHOT_MISS`）：存量库未做 Prisma baseline（P3005/42P01）时接口仍可用；这不是「PG 挂」，也不违反条款 6。若此时 DB 真的挂，现算自身失败会被交回 HTTP 层 504/500，不会无限重试。
5. **1MB 裁剪默认关闭**：基于离线实测；真机实测超阈值时用 env 开启，或评估按 strategy_key 拆行（需 schema 变更）。
6. **缓存键切换**：新 key 为 `strategies:{date}:{sv}:{rev}:{schema}`（C1 共享函数），旧 key `strategies:v2:{asOf}:{collectVersion}` 的残留条目会在 TTL 内自然失效，两者前缀相同，`clearDataCaches()` 都能清。

## 8. 红线

- 未碰 `main`（`git ls-remote` 实测仍 `c3c508f`）、未碰 `feat/picks-limitup-dip`、picks 体系零改动；
- 未连 PG、未执行 migration、未 reset / drop / baseline；
- 不改 C1 schema / migration / 契约，不改 C2a Worker / SqlRunner、C2b/C2c 服务；
- 无 lock / tsconfig / prisma / 凭据改动；完成停在 C3 等主控审核，通过后进 C4。
