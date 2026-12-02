// ============================================================
// 全市场题材成分快照（B_LIMITUP_MIDCAP 用：非涨停股的题材归属）
//
// 来源：主线题材的归属规则本来就是 matchThemes(股票名, 行业)（src/lib/calc/themeRules.ts），
//   涨停股的 LimitUp.themes 也是这样算出来的；缺的只是「非涨停股的行业」——StockBasic.industry 只来自涨停池 hybk。
//   本模块用全市场快照（东方财富 clist f100 行业、f14 名称）把行业补齐，再对全市场套同一套规则。
//
// 存储（不改 schema）：DailyConcept 行，kind = "theme_universe"，每个 (快照日, 题材) 一行，
//   members = 成分股代码 JSON 数组；数值列置 0（这些行不是涨停统计）。
//   只在成分变化时写新快照；回测按「生效日 ≤ 当天的最近一次快照」取用。
//   review / anomaly 读 DailyConcept 时已排除本 kind，页面显示不受影响。
// ============================================================

import { db } from "@/lib/db";
import { matchThemes } from "@/lib/calc/themeRules";

export const THEME_UNIVERSE_KIND = "theme_universe";
export const THEME_UNIVERSE_VERSION = "theme-universe-v1";

export type Membership = Map<string, string[]>; // theme -> sorted codes

export function buildMembership(stocks: Array<{ code: string; name: string; industry: string | null }>): Membership {
  const m = new Map<string, string[]>();
  for (const s of stocks) for (const t of matchThemes(s.name, s.industry)) { const a = m.get(t) ?? []; a.push(s.code); m.set(t, a); }
  for (const a of m.values()) a.sort();
  return new Map([...m.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function sameMembership(a: Membership, b: Membership) {
  if (a.size !== b.size) return false;
  for (const [t, codes] of a) { const o = b.get(t); if (!o || o.length !== codes.length || o.some((c, i) => c !== codes[i])) return false; }
  return true;
}

/** All snapshots with effective date ≤ upTo, ascending. */
export async function loadThemeSnapshots(upTo = "9999-12-31"): Promise<Array<{ date: string; membership: Membership; approx: boolean }>> {
  const rows = await db.dailyConcept.findMany({ where: { kind: THEME_UNIVERSE_KIND, tradeDate: { lte: upTo } }, select: { tradeDate: true, conceptName: true, members: true, dataQuality: true }, orderBy: [{ tradeDate: "asc" }, { conceptName: "asc" }] });
  const byDate = new Map<string, { membership: Membership; approx: boolean }>();
  for (const r of rows) {
    const e = byDate.get(r.tradeDate) ?? { membership: new Map(), approx: r.dataQuality !== "GOOD" };
    let codes: string[] = [];
    try { const p = JSON.parse(r.members ?? "[]"); codes = Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : []; } catch { /* malformed row → empty */ }
    e.membership.set(r.conceptName, codes.sort());
    byDate.set(r.tradeDate, e);
  }
  return [...byDate.entries()].map(([date, e]) => ({ date, ...e }));
}

export async function writeSnapshot(date: string, membership: Membership, approx: boolean) {
  await db.$transaction([
    db.dailyConcept.deleteMany({ where: { tradeDate: date, kind: THEME_UNIVERSE_KIND } }),
    db.dailyConcept.createMany({
      data: [...membership].map(([theme, codes]) => ({
        tradeDate: date, conceptName: theme, kind: THEME_UNIVERSE_KIND, limitUpCount: 0, boardCount: 0, highestBoard: 0, brokenCount: 0, strengthScore: 0,
        members: JSON.stringify(codes), rowOrigin: "THEME_SNAPSHOT", dataQuality: approx ? "APPROX" : "GOOD", fieldVersion: THEME_UNIVERSE_VERSION,
      })),
    }),
  ]);
}

/**
 * As-of resolver for the backtest: themes of a stock on a date from the latest snapshot ≤ date.
 * Returns null for dates before the first snapshot.
 */
export function themeResolver(snapshots: Array<{ date: string; membership: Membership }>) {
  const dates = snapshots.map((s) => s.date);
  const inverted = snapshots.map((s) => { const m = new Map<string, string[]>(); for (const [t, codes] of s.membership) for (const c of codes) { const a = m.get(c) ?? []; a.push(t); m.set(c, a); } return m; });
  const indexFor = (d: string) => { let lo = 0, hi = dates.length; while (lo < hi) { const k = (lo + hi) >> 1; if (dates[k] <= d) lo = k + 1; else hi = k; } return lo - 1; };
  return {
    snapshotFor: (d: string) => { const i = indexFor(d); return i >= 0 ? dates[i] : null; },
    themesOf: (d: string, code: string): string[] | null => { const i = indexFor(d); return i >= 0 ? inverted[i].get(code) ?? [] : null; },
    /** code -> themes map of the snapshot in force on d */
    themesByCode: (d: string) => { const i = indexFor(d); return i >= 0 ? inverted[i] : null; },
  };
}
