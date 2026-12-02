import { db } from "@/lib/db";

/**
 * Cheap data-version token for cache keys: id of the latest CollectLog row (primary-key lookup).
 * collect.ts writes CollectLog inside the same transaction as the data, so the token changes exactly
 * when collected data changes — including collections run from a separate CLI process, whose
 * in-memory cache clearing cannot reach this server process.
 */
export async function collectVersion(): Promise<string> {
  try {
    const row = await db.collectLog.findFirst({ orderBy: { id: "desc" }, select: { id: true } });
    return String(row?.id ?? 0);
  } catch {
    return "0";
  }
}
