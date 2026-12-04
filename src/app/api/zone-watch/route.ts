import { NextRequest, NextResponse } from "next/server";
import { getZoneWatch } from "@/lib/services/zoneWatch";
import type { TrendPresetId } from "@/backtest/trendBacktest";

export const dynamic = "force-dynamic";

// GET /api/zone-watch?preset=optimized|baseline&next=YYYY-MM-DD
// 返回：会话状态 / 快照新鲜度 / 落在低吸区间内的候选 / 一字板观察模式 / 无报价清单
export async function GET(req: NextRequest) {
  try {
    const p = req.nextUrl.searchParams;
    const preset: TrendPresetId = p.get("preset") === "baseline" ? "baseline" : "optimized";
    const next = p.get("next") ?? undefined;
    if (next !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(next)) {
      return NextResponse.json({ error: "next must be YYYY-MM-DD" }, { status: 400 });
    }
    const data = await getZoneWatch({ preset, next });
    // 前端 60s 轮询；服务端 30s 缓存已足够，禁止浏览器/CDN 再叠一层缓存
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "未知错误" }, { status: 500 });
  }
}


