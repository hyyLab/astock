# fix/page-blank · 页面切换白屏排查与最小修复（2026-12-03）

> 分支：`fix/page-blank` ｜ 基线：main `851382d` ｜ 作者：glm ｜ 范围：仅前端组件 + 文档 + 测试分支白名单，不改后端 / 不动数据库 / 不改 API 路由
>
> 现象（2026-12-03 13:42 实测，localhost:3000，Edge）：① 点进「连板天梯」后再点涨停池/题材/情绪等页面，页面不显示（空白/不渲染）；② 「明日选股」每次进入都显示「选股计算中」，计算期间整个应用疑似被堵住。

## 1. 复现路径与根因定位

### 1.1 排查方法

- 静态走查：`page.tsx`（hash 路由 + 条件渲染）、全部 14 个视图组件、`useReview`/`api.ts`/`Header`/`DateBar`/图表组件的事件监听、定时器、echarts 实例与清理逻辑。
- 动态复现：本地起 dev 与 production standalone 两种模式，用浏览器逐页点击（今日复盘 → 连板天梯 → 涨停池 → 主线题材 → 爆量 → 爆量不跌 → 异动监控 → 美股映射 → 战法验证 → 作战简报 → 明日选股 → 个股），采集 console/pageerror；另用合成 ReviewBundle 数据拦截 API 验证带数据渲染。
- 量化验证：按仓库口径（近 300 个交易日 × 全市场 ~5400 只 ≈ 162 万根日线）直接调用 `buildFeatures` 计时。

### 1.2 三问结论

**问题 1：页面卸载/切换时是否有全局状态污染？—— 没有。**

- 视图全部是局部 `useState`，没有 zustand store / module 级可变缓存（`api.ts` 的 `getJson` 是纯 fetch）；
- 所有事件监听都有成对清理：`Header.tsx:66-67`、`DateBar.tsx:58-64`（mousedown/keydown）、`page.tsx:44-46`（hashchange）；轮询定时器均有 cleanup（NewsTracker/NewsView/UsMarketView/VolumeHoldView/AnomalyView/intradayLive）；
- echarts 实例在 unmount 时 `ro.disconnect() + chart.dispose()`（KLineChart.tsx:20-24、SentimentTrend.tsx 同构）；
- 连板天梯页（LadderView → BoardLadder/PromotionRates/BrokenPool/DateBar）全部为无副作用的展示组件。

**问题 2：是否有未捕获异常让 React 整树白屏？—— 存在这个结构性风险，且与本现象互相叠加。**

- 全应用（`src/app` + `src/components/lb`）此前**没有任何 ErrorBoundary**。React 19 中任一视图渲染/effect 抛出未捕获异常且无边界兜底时，会把整棵根树卸载：dev 模式还能看到错误遮罩，生产模式（`bun run start`，即 standalone 直连 3000）表现就是整页空白、导航全部失效——与「点击之后页面不显示」的描述一致。
- 动态验证结果：**只要 API 正常返回，dev 与 production 两种模式下全部 12 个页面往返切换 0 报错、0 白屏**（含「天梯 → 其他页」的实测顺序）。因此单纯切换路径没有必现的渲染错误；白屏出现在「视图切换后请求一直等不到响应」或「真实数据触发某视图抛错」两种情形，前者正是问题 3 的连带后果（见 1.3），后者因无边界而放大为整树白屏。

**问题 3：/picks 的全市场计算是否主线程同步跑、阻塞路由？—— 是，实测阻塞 13 秒以上，且连带造成其他页面「空白」。**

- `/api/picks`（`src/app/api/picks/route.ts`）在 Next.js 服务器进程内直接调用 `getTomorrowPicks` → `loadTrendData`（300 交易日全市场日线，约 162 万行）+ `buildFeatures` + 规则筛选，全部为**单线程同步 CPU 计算**，没有 Worker、没有分片（策略预计算已有独立 worker 模式 `scripts/strategy-worker.ts`，picks 未复用）。
- 实测：仅 `buildFeatures` 一个函数对 162 万根日线就同步占用主线程 **13.1 秒**（bun 1.3.4，sandbox CPU），与 UI 文案「首次约需十几秒」吻合；叠加 SQL 回传与 RPS 排序，冷启动阻塞窗口更长。
- Node 事件循环被阻塞期间，同进程的**所有其他 API**（`/api/review/latest`、`/api/intraday`、`/api/news`、搜索…）全部排队挂起。此时点任何页面：hash 已切换、Header 高亮正常，但视图内的 `useReview` 请求一直等不到响应，页面停留在骨架屏 `LoadingState`——骨架块是浅灰底（#f5f6f8）上的白色卡片（#ffffff），视觉上就是「空白/不渲染」。这就是「点进天梯后点其他页面不显示」的最可能机制：13:42 处于交易时段，若 /picks 冷算正跑（或此前点开过 /picks），阻塞窗口正好覆盖整个点击序列；「计算期间整个应用疑似被堵住」与「每次进入都显示计算中」同理（缓存 key 含 `collectVersion`，采集/重启后必然重算一次，十几秒内整个应用无响应）。

### 1.3 复现路径（按机制还原）

1. 打开 localhost:3000，进入「明日选股」（或采集/重启后任何人首次进入）→ 服务端开始 13 秒+ 的同步计算，事件循环被阻塞；
2. 阻塞窗口内点「连板天梯」→ 能看到页面（此前缓存的 review bundle）；
3. 再点「涨停池 / 主线题材 / 今日复盘」等 → hash 切换成功，但 `/api/review/latest` 挂起，页面停留在近隐形骨架屏 → 表现为「空白/不渲染」；
4. 计算结束后所有页面自行恢复（若此时某视图因真实数据边界情况抛错，则因无 ErrorBoundary 整树卸载 → 真·白屏，需手动刷新）。

## 2. 本轮最小修复（前端范围）

| 文件 | 改动 | 为什么 |
| --- | --- | --- |
| `src/components/lb/ViewErrorBoundary.tsx`（新增） | 视图级 class 错误边界：`getDerivedStateFromError` + `componentDidCatch`，降级为局部错误卡，提供「重试」与「返回今日复盘」 | 兜住问题 2 的结构性风险：任一视图抛错只损失当前视图，Header/导航/其他页面照常可用，不再整树卸载白屏 |
| `src/app/page.tsx` | 用 `<ViewErrorBoundary key={route.view}>` 包裹视图切换区 | `key=route.view` 使导航自动重挂、错误态自动清零，无需额外 reset；只包视图区，Header 不受影响 |
| `src/components/lb/useReview.tsx` | `LoadingState` 顶部增加「数据加载中…（服务器响应等待中，导航仍可点击）」提示行 | 让问题 3 的连带「空白」可辨识：等待态与渲染故障可区分，避免骨架屏被当成白屏 |
| `scripts/dev/test-c4.ts` | 分支白名单追加 `fix/page-blank` | 沿用 6bd1dde / feat/sentiment-v2 / feat/auto-push 的同一前例：离线分支纳入 C4 允许清单 |
| `docs/page-blank-fix-2026-12-03.md`（新增） | 本文档 | 交付口径：复现路径、根因、改动与遗留事项 |

## 3. /picks 改造建议（另开单，本轮不动 API）

结论：必须把冷启动全市场计算移出请求主线程，二选一（推荐 A）：

- **方案 A（复用既有 worker 模式，改动最小）**：仿照 `scripts/strategy-worker.ts` + `strategyWorker.ts` 的租约/状态机，给 picks 建独立 worker 进程/队列：route 收到请求先查 `picks:v4:*` 缓存，命中即回；未命中立即返回「202 计算中 + 上次结果/进度」，由 worker 算完写缓存。前端 PicksView 对 202 轮询（已有 reloadTick 机制可复用）。冷启动阻塞从「13 秒整应用冻结」变为「/picks 单页等待、其他页面完全不受影响」。
- **方案 B（进程内分片）**：`buildFeatures` 按股票代码分块，用 `setImmediate`/`scheduler.yield()` 每块让出事件循环（或 `worker_threads` 池）。实现简单但只能缩短单次冻结时长，不能消除争用，优先级低于 A。

配套小改进（可并入同一单）：`/api/review/latest` 冷算同样在请求线程做逐日汇总，建议加 60s 之外的启动预热（instrumentation 里对 latest 预热一次）。

## 4. 验证口径

```bash
bunx tsc --noEmit            # 0 报错
bun run scripts/dev/test-c3.ts   # 95 PASS, 0 FAIL（离线，不连 PG）
bun run scripts/dev/test-c4.ts   # 全绿（含新分支白名单）
```

手工验收：dev/production 下逐页点击往返（含 天梯 → 涨停池/题材/情绪），页面均正常渲染；人为在某视图注入渲染错误时，仅当前视图显示错误卡，导航与其他页面不受影响；/picks 计算期间其他页面出现的是带「数据加载中…」提示的等待态而非空白。

## 5. 遗留与边界

- 未改 `src/app/api/**`、`src/lib/**`、`src/backtest/**`、`prisma/**`、`scripts/`（除 test-c4 白名单）；
- /picks 的 Worker 改造按第 3 节另开单实施；本分支只保证「出错不扩散、等待可辨识」；
- `LoadingState` 文案同时覆盖今日复盘/天梯/涨停池/题材/个股等全部 `useReview` 视图，不动各视图自有 loading（PicksView/AnomalyView 等已有明确提示）。
