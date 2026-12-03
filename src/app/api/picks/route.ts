import { NextResponse } from "next/server";
import { db as prisma } from "@/lib/db";
import { cacheGetTtl } from "@/lib/cache";
import { collectVersion } from "@/lib/dataVersion";
import { ensurePicksJob } from "@/lib/picks/picksJobRunner";
import type { TrendPresetId } from "@/backtest/trendBacktest";

export const dynamic = "force-dynamic";

// loadTrendData reads ~300 days of full-market bars, so results are cached per (preset, latest bar date).
// The key changes as soon as a new DailyBarAll day lands, so new data is never hidden behind the TTL.
// 冷启动全市场计算不再在请求线程跑（旧实现会让同进程所有其他 API 排队十几秒，见
// docs/page-blank-fix-2026-12-03.md §3）：未命中时返回 202 + 进度/上次结果，
// 由 src/lib/picks/picksJobRunner.ts 的进程内队列后台计算，算完写回同一个缓存 key。
const PICKS_TTL_MS = 30 * 60_000;
/** 「上次结果」快照（picks:last:v4:*）的最长可信时长：24h。超期后冷启动只报进度不带旧结果。 */
const STALE_TTL_MS = 24 * 60 * 60_000;

export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams, presetParam = params.get("preset");
    // ?next=YYYY-MM-DD：手工指定下一交易日（春节/清明/端午/中秋前后，日历无法推断）
    const next = params.get("next") ?? undefined;
    if (next !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(next)) return NextResponse.json({ error: "next must be YYYY-MM-DD" }, { status: 400 });
    const preset: TrendPresetId = presetParam === "baseline" ? "baseline" : "optimized";
    const [latest, version] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{ d: string | null }>>('SELECT MAX("tradeDate") AS d FROM "DailyBarAll"'),
      collectVersion(),
    ]);
    const key = `picks:v4:${preset}:${latest[0]?.d ?? ""}:${version}:${next ?? ""}`;
    const staleKey = `picks:last:v4:${preset}:${next ?? ""}`;
    // 只读不回源：命中即与旧实现同形返回（纯 TomorrowPicksResult JSON）
    const hit = cacheGetTtl<Record<string, unknown>>(key, PICKS_TTL_MS);
    if (hit) return NextResponse.json(hit);
    // 未命中：入队后台计算（进程内单 worker 队列），立即返回 202 + 进度 + 上次结果。
    // 本请求线程不再执行任何全市场计算，其他 API 完全不受影响。
    const job = ensurePicksJob({ key, preset, next, staleKey });
    const stale = cacheGetTtl<{ result: Record<string, unknown>; computedAt: string }>(staleKey, STALE_TTL_MS);
    return NextResponse.json({
      status: job.status === "failed" ? "failed" : job.status === "queued" ? "queued" : "computing",
      stage: job.stage,
      ratio: job.ratio,
      queuedAt: job.queuedAt,
      startedAt: job.startedAt,
      error: job.error,
      stale: stale?.result ?? null,
      staleComputedAt: stale?.computedAt ?? null,
    }, { status: 202 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "未知错误" }, { status: 500 });
  }
}
