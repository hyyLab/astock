// ============================================================
// /picks 冷启动全市场计算的进程内后台队列（单 worker、串行执行）。
//
// 背景：getTomorrowPicks 要读取近 300 个交易日全市场日线（~162 万根）并做
// 特征生成 / RPS 排名 / 涨停事件打分 / 战法筛选，冷启动约 13s+ 的 CPU 计算。
// 旧实现直接在请求线程跑（src/app/api/picks/route.ts），期间同进程所有其他
// API 排队、整个应用点不动（docs/page-blank-fix-2026-12-03.md §3）。
//
// 现在的执行位置：
//   route 收到请求 → 查 picks:v4:* 缓存（cacheGetTtl，30min，key 与语义不变）
//     ├─ 命中 → 200 直接返回（与旧实现同形，纯 TomorrowPicksResult JSON）
//     └─ 未命中 → ensurePicksJob 入队，立即返回 202 + 进度 + 上次结果（stale）
//   本队列 FIFO 串行：同一时间最多跑一个全市场计算（optimized/baseline 两个
//   作业不会并发各读 162 万根日线，内存不会翻倍）。
//
// 作业生命周期（参考 strategyWorker.ts 的状态机思想；任务记录在内存、
// 不动 prisma/schema；单实例部署，同 scripts/strategy-worker.ts 裁决 23）：
//   queued → running（逐段上报 stage / ratio，计算本身经 TrendCoop 分块让出
//             事件循环，不阻塞其他请求）→ done | failed
//   - done：结果写回 picks:v4:* 的同一个 key（cacheSet；读取侧 30min TTL
//     语义与旧 cachedTtl 一致），并把「上次结果」快照写入 staleKey
//     （picks:last:v4:<preset>:<next>，下次冷启动 202 时随进度返回；
//     采集后随 picks: 前缀一起被 clearDataCaches 失效）。
//   - failed：记录错误信息；下一次请求 ensurePicksJob 会替换旧记录重新入队
//     （前端只在 queued/running 时自动轮询，失败须人工点「重试」，不会自旋打 DB）。
//   - 单飞：同 key 已有 queued / running / done 记录时不重复入队。
// ============================================================

import { cacheSet, cacheGetAny } from "@/lib/cache";
import { getTomorrowPicks } from "@/backtest/tomorrowPicks";
import type { TrendCoop, TrendPresetId } from "@/backtest/trendBacktest";

export interface PicksJobView {
  key: string;
  preset: TrendPresetId;
  next: string | null;
  status: "queued" | "running" | "done" | "failed";
  /** 人类可读阶段：排队等待 / 读取全市场日线 / 生成技术特征 / … / 完成 / 计算失败 */
  stage: string;
  /** 粗粒度进度 0~1（仅供前端提示，非精确百分比） */
  ratio: number;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

interface PicksJobRecord extends PicksJobView {
  staleKey: string;
}

interface PicksJobsGlobal {
  __lbPicksJobs?: Map<string, PicksJobRecord>;
  __lbPicksQueue?: string[];
  __lbPicksDraining?: boolean;
}

// globalThis 防重入（与 scheduler.ts 同一先例）：dev HMR / 路由模块重建时不产生第二份队列
const g = globalThis as PicksJobsGlobal;

function jobStore(): Map<string, PicksJobRecord> {
  if (!g.__lbPicksJobs) g.__lbPicksJobs = new Map();
  return g.__lbPicksJobs;
}

/** 事件循环微让出：setImmediate 在当前宏任务后、下次 I/O 轮询前执行，
 *  排队的请求（/api/review/latest 等）能立刻被调度。 */
function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function getPicksJob(key: string): PicksJobView | null {
  const rec = jobStore().get(key);
  return rec ? { ...rec } : null;
}

/**
 * 查缓存未命中时由 route 调用：没有进行中/刚完成的同 key 作业就入队并返回作业视图。
 * failed 的旧记录会被替换（等价于人工重试）；本函数永不等待计算本身。
 */
export function ensurePicksJob(params: { key: string; preset: TrendPresetId; next?: string; staleKey: string }): PicksJobView {
  const s = jobStore();
  const existing = s.get(params.key);
  if (existing && (existing.status === "queued" || existing.status === "running")) {
    return { ...existing };
  }
  // done 但缓存里已经没有结果（dev HMR 重建过 cache 模块、或 TTL 过期被清）：
  // 作业记录还在 globalThis 上，结果却丢了——这种「空 done」必须替换重算，否则永远 202。
  if (existing && existing.status === "done" && cacheGetAny(params.key)) {
    return { ...existing };
  }
  const rec: PicksJobRecord = {
    key: params.key, preset: params.preset, next: params.next ?? null,
    status: "queued", stage: "排队等待", ratio: 0,
    queuedAt: Date.now(), startedAt: null, finishedAt: null, error: null,
    staleKey: params.staleKey,
  };
  s.set(params.key, rec);
  const q = g.__lbPicksQueue ?? (g.__lbPicksQueue = []);
  if (!q.includes(params.key)) q.push(params.key);
  prune();
  void drain();
  return { ...rec };
}

/** FIFO 排空队列；同一时间只有一个作业在跑（并发 1）。 */
async function drain(): Promise<void> {
  if (g.__lbPicksDraining) return;
  g.__lbPicksDraining = true;
  try {
    const s = jobStore(), q = g.__lbPicksQueue ?? (g.__lbPicksQueue = []);
    for (;;) {
      const key = q.shift();
      if (!key) break;
      const rec = s.get(key);
      if (!rec || rec.status !== "queued") continue; // 已被替换 / 清理
      rec.status = "running";
      rec.startedAt = Date.now();
      const coop: TrendCoop = {
        yield: yieldTick,
        progress: (stage, ratio) => {
          rec.stage = stage;
          rec.ratio = Math.min(1, Math.max(0, ratio));
        },
      };
      try {
        const result = await getTomorrowPicks({
          preset: rec.preset, maxPerStrategy: 5, nextTradeDate: rec.next ?? undefined, coop,
        });
        // 与旧 cachedTtl 写入同一 store / 同一 key（读取侧仍按 30min TTL 判新鲜度）
        cacheSet(rec.key, result);
        cacheSet(rec.staleKey, { result, computedAt: new Date().toISOString() });
        rec.status = "done";
        rec.stage = "完成";
        rec.ratio = 1;
        rec.finishedAt = Date.now();
        rec.error = null;
        console.log(`[picks-worker] 计算完成 key=${rec.key} 用时 ${((rec.finishedAt - (rec.startedAt ?? rec.queuedAt)) / 1000).toFixed(1)}s`);
      } catch (e) {
        rec.status = "failed";
        rec.stage = "计算失败";
        rec.finishedAt = Date.now();
        rec.error = e instanceof Error ? e.message : String(e);
        console.error(`[picks-worker] 计算失败 key=${rec.key} error=${rec.error}`);
      }
    }
  } finally {
    g.__lbPicksDraining = false;
  }
}

/** 作业记录只存元数据（结果在 cache 里），10 分钟后清掉终态记录，防 Map 无界增长。 */
function prune(): void {
  const s = jobStore();
  const horizon = Date.now() - 10 * 60_000;
  for (const [k, rec] of s) {
    if ((rec.status === "done" || rec.status === "failed") && (rec.finishedAt ?? 0) < horizon) s.delete(k);
  }
}
