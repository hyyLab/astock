# feat/picks-worker · /picks 冷启动全市场计算移出请求线程（2026-12-03）

> 分支：`feat/picks-worker`（基线 main `e3a990d`）｜ 作者：glm ｜ 参考方案：docs/page-blank-fix-2026-12-03.md §3 方案 A
>
> 范围：只改执行位置，不改结果。缓存 key（`picks:v4:*`）与 30min TTL 语义、collectVersion 失效语义、`TomorrowPicksResult` 返回结构（200 时）全部不变。不碰 prisma/、schema.prisma、migration、.env、DATABASE_URL；不碰 src/lib/services/strategyContract.ts（C1 契约零改动）。

## 1. 目标

- 冷启动 `/api/picks`（约 12~16s 的全市场 CPU 计算）不再占用请求线程：请求要么命中缓存直接 200，要么立即拿到 `202 + 进度 + 上次结果`，由进程内后台队列计算。
- 计算期间同进程其他 API（`/api/review/latest` 等）不被冻结：计算本体经协作式让出切成 ≤~25ms 的小片，其他请求在片间照常调度。
- 前端 PicksView 对 202 轮询并显示进度；有上次结果时先展示上次结果、算完自动替换。

## 2. 设计与 worker 生命周期

### 2.1 执行位置（请求线程 → 进程内队列）

```
GET /api/picks
  ├─ cacheGetTtl(picks:v4:*) 命中 ──────────────► 200（纯 TomorrowPicksResult JSON，与旧实现同形）
  └─ 未命中 ─► ensurePicksJob() 入队（不等待）──► 202 { status, stage, ratio, stale?, staleComputedAt? }
                 │
                 ▼  进程内单 worker 队列（FIFO、并发 1，globalThis 防重入）
     queued → running（TrendCoop 分块让出事件循环，逐段上报 stage/ratio）
            → done   ：结果写回同一 key（cacheSet，读取侧 30min TTL 不变）
                       + 上次结果快照写 picks:last:v4:<preset>:<next>
            → failed ：记录 error；下一次请求替换旧记录重新入队（人工重试，不自动自旋）
```

- **单飞**：同 key 已有 queued/running/done 记录时不重复入队；**串行**：optimized/baseline 两个作业不会并发各读 162 万根日线（内存不翻倍）。
- **不新增任何持久化**：作业记录只存元数据（stage/ratio/时间戳/错误），10 分钟后清理终态记录；结果在缓存里。参考 `strategyWorker.ts` 的状态机思想，但无需 DB 任务表，因此不动 schema。
- **stale 快照**（`picks:last:v4:*`，24h 内可信）：仅作为 202 响应里的「上次结果」展示用；`clearDataCaches()` 清 `picks:` 前缀时一并失效，采集后不会展示过期数据（失效语义与现有 `DATA_CACHE_PREFIXES` 完全一致，未改任何现有 key）。

### 2.2 计算为什么不阻塞其他请求：协作式让出（TrendCoop）

新接口 `TrendCoop = { yield(): Promise<void>; progress?(stage, ratio) }`，由作业注入、计算函数可选接收：

- `buildFeaturesAsync`：与同步 `buildFeatures` 共用同一套 `buildFeaturesStock` / `rpsRows`（提取自原函数体，逐行未改），逐股分块、每 ~25ms 让出一次并上报进度；Map 插入顺序与同步版一致。
- `buildHistUntilAsync`：与同步 `buildHistUntil` 共用 `histPushDay`（逐日 push 逻辑未改），逐日分块让出。
- `loadTrendData({ coop })`：整理日线（1.62 万根/块）、capFallback 回填、题材快照合并、覆盖度统计等大循环按位掩码/时间阈值让出；`getTomorrowPicks({ coop })` 在涨停事件候选、历史窗口重建、战法筛选段之间让出并上报阶段。
- **不注入 coop 的调用方（回测 `runTrendBacktest`、CLI `scripts/tomorrow-picks.ts`、合成测试）走原同步路径，行为与旧版完全一致。**

`scripts/perf/bench-picks-coop.ts`（离线、可复跑）用合成数据证明两件事：

| 规模 | 版本 | 总耗时 | 事件循环最大单次冻结 | 其他请求可感知的平均调度间隔 |
| --- | --- | --- | --- | --- |
| 全市场同口径 5400 股 × 300 日 = 1,620,000 根（与 page-blank 报告 13.1s 基准同规模） | ① 同步 buildFeatures（旧行为） | 12,046ms | **12,047ms（整个计算期间完全冻结）** | 2,417ms |
| 同上 | ② buildFeaturesAsync + TrendCoop（新行为） | 13,687ms（+13.6% 让出开销） | **163ms** | 27.5ms |

两次输出的 FNV 指纹（逐行顺序 + 全字段数值）完全一致——**只改执行位置，不改结果**。复跑：`bun scripts/perf/bench-picks-coop.ts [stocks=2700] [days=300]`（4GB 机器建议半规模，8GB 可跑全量）。

## 3. 改动文件:行号

| 文件 | 位置 | 改动 |
| --- | --- | --- |
| `src/backtest/trendBacktest.ts` | 156-228 | 新增 `TrendCoop` 接口（162-165）与 `FEATURE_YIELD_MS=25`；原 `buildFeatures` 函数体拆为 `groupBarsByStock`/`buildFeaturesStock`/`rpsRows`（逐行未改），同步 `buildFeatures`（199）行为不变，新增可让出 `buildFeaturesAsync`（212） |
| 同上 | 251-275 | `buildHistUntil` 拆出 `histPushDay`（258，逻辑未改），新增可让出 `buildHistUntilAsync`（263） |
| 同上 | 234, 445-448, 453-455, 473-522 | `Hist` 改导出；`LoadTrendOptions.coop`；整理日线/capFallback/valid 过滤/题材快照合并/覆盖度循环按块让出（仅注入 coop 时生效） |
| `src/backtest/tomorrowPicks.ts` | 23-26, 405-423, 507-509, 516-520, 620-650 | 导入 `TrendCoop`/`Hist`；`buildLimitUpEventCandidates` 改 async、逐事件日让出（409-422）；`BuildPicksOptions.hist` 预构建历史窗口（507）；`buildTomorrowPicks` 保持同步、用 `opts.hist ?? buildHistUntil(...)`（520）；`getTomorrowPicks` 透传 coop + 阶段进度（620-650） |
| `src/lib/picks/picksJobRunner.ts` | 新增 1-150 | 进程内计算队列：`ensurePicksJob`/`getPicksJob`/`drain`（FIFO 并发 1）/`prune`；done 写回 `picks:v4:*` 同 key + stale 快照；failed 记录待人工重试 |
| `src/app/api/picks/route.ts` | 重写 1-49 | `cachedTtl` 回源改为 `cacheGetTtl` 只读（33）：命中 200 与旧实现同形；未命中 `ensurePicksJob`（37）+ 202 返回进度/stale（39-48）；请求线程不再现算。key 规则与校验逻辑逐行保留 |
| `src/components/lb/PicksView.tsx` | 156-190, 204-212, 238-243 | 202 轮询（每 2s，`timer=setTimeout(poll,2000)` 177）；进度态 `prog`/`staleAt`（157-158）；无数据时进度屏（204-211）；有上次结果时先展示 + 金色横幅「后台正在重新计算…算完自动替换」（238-243）；failed 走原错误屏 + 重试 |
| `src/instrumentation.ts` | 8-15 | 启动 20s 后（与调度器缺口自检同时点）后台预热 `/api/review/latest` 冷算一次写缓存；失败只记日志，不重试、不阻塞启动 |
| `scripts/dev/test-c3.ts` | 498-501 | allowed 集合追加本单新文件（沿 2026-12-03 同一前例） |
| `scripts/dev/test-c4.ts` | 69, 147-149, 189-190 | **69：修复 main 上已存在的模板正则括号失衡**（`PASS \\(\\d+) PASS` 中 `\\d+` 后多一个未转义 `)`，一执行演练汇总就 SyntaxError，阻断验收；修复后与 104 行正则字面量同构）；allowed 集合与分支白名单追加 |
| `scripts/perf/bench-picks-coop.ts` | 新增 1-136 | 离线基准：同步 vs 可让出的冻结时长对比 + 指纹一致性断言（不连 DB，mock 同 drill-c4 手法） |
| `docs/picks-worker-2026-12-03.md` | 新增 | 本文档 |

## 4. 验证口径

```bash
bunx tsc --noEmit                  # 0 报错
bun run scripts/dev/test-c3.ts     # 95 PASS, 0 FAIL（离线，不连 PG；白名单已含本分支）
bun run scripts/dev/test-c4.ts     # 44 PASS, 0 FAIL，C4 VERIFY OK（含本分支白名单 + 69 行正则修复）
bun scripts/perf/bench-picks-coop.ts 5400 300   # 全市场同口径：冻结 12.0s → 163ms，指纹一致
```

### 真机实测步骤（F:\astock-src，验收用）

```bash
# 1) 旧实现对照（切回 main 或改造前）：先清缓存（重启 dev/standalone 即可），然后：
time curl -s localhost:3000/api/picks?preset=optimized -o /dev/null        # 阻塞 ~13s+
time curl -s localhost:3000/api/review/latest -o /dev/null                 # 期间发起：等 /picks 结束才返回

# 2) 新实现：重启后（缓存冷）：
time curl -s localhost:3000/api/picks?preset=optimized -o /dev/null        # 立即返回 202（<1s）
time curl -s "localhost:3000/api/picks?preset=optimized" | head -c 300     # 202 JSON：status/stage/ratio/stale
time curl -s localhost:3000/api/review/latest -o /dev/null                 # 期间发起：正常毫秒级返回（不再排队）
# 轮询直至 status 变化消失（200）：约 14s 后拿到与旧实现相同结构的选股 JSON
curl -s localhost:3000/api/picks?preset=optimized | head -c 200
# 3) 前端：进入「明日选股」看到进度提示（阶段 + 百分比）；期间往返连板天梯/涨停池/题材等页面均正常渲染
```

预期对比（沙箱合成数据同口径 + 上一单实测）：`/api/picks` 请求线程占用从 ~13s 降到 <100ms（202 立回）；`/api/review/latest` 在 picks 冷算期间的响应时间从「排队 13s+」恢复到正常毫秒级（具体数字以真机实测为准，主控验收时回填）。

## 5. 边界与遗留

- 单实例前提（同 `scripts/strategy-worker.ts` 裁决 23）：队列/作业记录在进程内存，多实例部署时各实例独立计算、互不共享进度（结果仍写各自缓存，行为正确但可能重复算）。
- `scripts/dev/test-c4.ts:69` 的正则括号失衡是 main 上已存在的缺陷（eae4ac5 之后引入，非本单引入）：`new RegExp` 一构造就抛 SyntaxError，导致 main 上 test-c4 无法跑完演练汇总；本单最小修复（删一个多余 `)`），否则本单验收无法全绿。
- 202 的 `stale` 只在 `picks:last:v4:*` 未过期（24h）时返回；首次冷启动（无历史结果）只有进度提示。
- `next` 手工指定下一交易日时与 preset 同理：key 里带 `next`，作业按 next 参数计算，语义与旧实现一致。
- buildFeaturesAsync 实测最大单次冻结 163ms（高于 25ms 目标，来自 bun GC 暂停等固有抖动），仍比旧行为改善 ~74×；如需进一步压低可另开单做 worker_threads/子进程真并行（本单按「方案 A 最小改动」不动部署形态）。
- 未改：prisma/、schema.prisma、migration、.env、`src/lib/services/strategyContract.ts`、`src/lib/cache.ts` 的 key/TTL 语义、`package.json`（`picks:tomorrow` 原样）。
