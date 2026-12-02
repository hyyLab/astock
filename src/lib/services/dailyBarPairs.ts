// ============================================================
// Forward-return helpers for the short-line (打板) strategies.
//
// Why: DailyStock only stores stocks that sat in a limit-up / broken / limit-down
// pool inside the collection window, so "next-day bar missing" is NOT random —
// stocks that went quiet the next day are the ones most likely to be missing.
// DailyBarAll is full-market, so outcomes are read from it first and DailyStock
// is only a fallback. Both T-day base and T+k closes come from the same
// (forward-adjusted) DailyBarAll series, so ratios are consistent.
// ============================================================

import { Prisma } from "@prisma/client";
import { db as prisma } from "@/lib/db";

export interface BarLite { tradeDate: string; stockCode: string; open: number; high: number; low: number; close: number }

const CHUNK_SIZE = 4000;

/** Read DailyBarAll rows for exact (date, code) pairs. */
export async function loadDailyBarAllByPairs(pairs: Array<{ date: string; code: string }>): Promise<BarLite[]> {
  const uniq = [...new Map(pairs.map((p) => [p.date + "|" + p.code, p])).values()];
  const out: BarLite[] = [];
  for (let i = 0; i < uniq.length; i += CHUNK_SIZE) {
    const chunk = uniq.slice(i, i + CHUNK_SIZE);
    if (!chunk.length) continue;
    const values = Prisma.join(chunk.map((p) => Prisma.sql`(${p.date}, ${p.code})`));
    const rows = await prisma.$queryRaw<BarLite[]>(Prisma.sql`
      SELECT b."tradeDate" AS "tradeDate", b."stockCode" AS "stockCode", b.open, b.high, b.low, b.close
      FROM "DailyBarAll" b
      JOIN (VALUES ${values}) AS v(date, code) ON b."tradeDate" = v.date AND b."stockCode" = v.code
    `);
    for (const r of rows) out.push({ tradeDate: String(r.tradeDate).slice(0, 10), stockCode: r.stockCode, open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close) });
  }
  return out;
}

export const HORIZONS = [1, 2, 3, 5] as const;

export interface HorizonStat {
  /** holding horizon in trading days after T */
  days: number;
  n: number;
  /** mean of (close[T+k] / close[T] - 1) × 100 */
  avgReturnPct: number | null;
  /** share of samples with positive return, 0..1 */
  winRate: number | null;
}

export function validBar(b: BarLite | undefined): b is BarLite {
  return !!b && [b.open, b.high, b.low, b.close].every((x) => Number.isFinite(x) && x > 0);
}

/** Collect (date, code) pairs for T and T+1..T+5 given a trading calendar index. */
export function forwardPairs(tradeDate: string, code: string, dates: string[], indexOf: Map<string, number>) {
  const i = indexOf.get(tradeDate);
  if (i === undefined) return [] as Array<{ date: string; code: string }>;
  const out = [{ date: tradeDate, code }];
  for (const k of HORIZONS) if (dates[i + k]) out.push({ date: dates[i + k], code });
  return out;
}

/** k-day close-to-close returns (percent) from DailyBarAll; null where the bar is missing. */
export function horizonReturns(tradeDate: string, code: string, dates: string[], indexOf: Map<string, number>, bars: Map<string, BarLite>): Record<number, number | null> {
  const i = indexOf.get(tradeDate), base = bars.get(tradeDate + "|" + code), out: Record<number, number | null> = {};
  for (const k of HORIZONS) {
    const d = i === undefined ? undefined : dates[i + k], b = d ? bars.get(d + "|" + code) : undefined;
    out[k] = validBar(base) && validBar(b) ? (b.close / base.close - 1) * 100 : null;
  }
  return out;
}

export function summarizeHorizons(samples: Array<Record<number, number | null>>): HorizonStat[] {
  return HORIZONS.map((k) => {
    const xs = samples.map((s) => s[k]).filter((x): x is number => x !== null && Number.isFinite(x));
    return { days: k, n: xs.length, avgReturnPct: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null, winRate: xs.length ? xs.filter((x) => x > 0).length / xs.length : null };
  });
}

/** Minimum sample before any bucket/group may print a conclusion. */
export const MIN_SAMPLE = 30;
/** Minimum number of distinct trading days behind a bucket/group (clustered sample). */
export const MIN_DAYS = 20;
