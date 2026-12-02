import { NextResponse, NextRequest } from "next/server";
import { runCollection } from "@/lib/collector/collect";
import { clearDataCaches } from "@/lib/cache";
import { submitCollectHookFromSummary } from "@/lib/services/strategyDataRevision";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST/GET /api/admin/collect?days=10 — 手动触发每日采集
 * 生产环境应由定时任务（cron/APScheduler）在收盘后调用，本路由仅作运维兜底
 */
async function handle(req: { nextUrl?: URL }) {
  try {
    const days = Number(req.nextUrl?.searchParams.get("days") ?? 10) || 10;
    const summary = await runCollection({ backfillDays: Math.min(Math.max(days, 1), 30) });
    clearDataCaches(); // same invalidation set as the scheduler
    // C2b 条款 16：采集事务已提交，同步做一次轻量 upsert；不用 after() 作唯一保障。
    // 钩子只有几条小 SQL 且自行兜底失败，失败靠 17/21 点对账补偿，不影响本次 HTTP 成功语义。
    await submitCollectHookFromSummary(summary, "admin-collect");
    return NextResponse.json({ ok: true, summary });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return handle(req);
}

export async function GET(req: NextRequest) {
  return handle(req);
}
