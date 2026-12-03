import { NextResponse } from "next/server";
import { db as prisma } from "@/lib/db";
import { cachedTtl } from "@/lib/cache";
import { collectVersion } from "@/lib/dataVersion";
import { getTomorrowPicks } from "@/backtest/tomorrowPicks";
import type { TrendPresetId } from "@/backtest/trendBacktest";

export const dynamic = "force-dynamic";

// loadTrendData reads ~300 days of full-market bars, so results are cached per (preset, latest bar date).
// The key changes as soon as a new DailyBarAll day lands, so new data is never hidden behind the TTL.
const PICKS_TTL_MS = 30 * 60_000;
const inFlight = new Map<string, Promise<unknown>>();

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
    let pending = inFlight.get(key);
    if (!pending) {
      pending = cachedTtl(key, PICKS_TTL_MS, () => getTomorrowPicks({ preset, maxPerStrategy: 5, nextTradeDate: next }));
      inFlight.set(key, pending);
      void pending.finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); }).catch(() => undefined);
    }
    return NextResponse.json(await pending);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "未知错误" }, { status: 500 });
  }
}
