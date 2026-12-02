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
    const presetParam = new URL(req.url).searchParams.get("preset");
    const preset: TrendPresetId = presetParam === "baseline" ? "baseline" : "optimized";
    const [latest, version] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{ d: string | null }>>('SELECT MAX("tradeDate") AS d FROM "DailyBarAll"'),
      collectVersion(),
    ]);
    const key = `picks:v1:${preset}:${latest[0]?.d ?? ""}:${version}`;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = cachedTtl(key, PICKS_TTL_MS, () => getTomorrowPicks({ preset, maxPerStrategy: 5 }));
      inFlight.set(key, pending);
      void pending.finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); }).catch(() => undefined);
    }
    return NextResponse.json(await pending);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "未知错误" }, { status: 500 });
  }
}
