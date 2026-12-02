import { getBriefing } from "@/lib/services/briefing";
import { cachedTtl } from "@/lib/cache";
import { collectVersion } from "@/lib/dataVersion";
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const date = searchParams.get("date") ?? undefined;
    // Was uncached: every request re-read full history tables. Keyed by data version, cleared after collection.
    const briefing = await cachedTtl(`briefing:${date ?? "latest"}:${await collectVersion()}`, 5 * 60_000, () => getBriefing(date));
    if (!briefing) {
      return NextResponse.json({ error: "no data" }, { status: 404 });
    }
    return NextResponse.json(briefing);
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
