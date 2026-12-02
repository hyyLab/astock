// ============================================================
// 战法：题材首封（Sector First-Seal）
// 假设：同一题材当日第一只封板的个股，次日相对题材内跟风股享有溢价
// 数据：LimitUp（themes/industry + firstLimitTime）+ DailyStock（次日 OHLC）
// 统计纪律：
//   - 分析单元 = (tradeDate, sector)，同日同题材多股先合成再汇总，避免伪独立
//   - 比例类指标给 Wilson 95% 区间；事件数 < MIN_SAMPLE(30) 或覆盖交易日 < MIN_DAYS(20) 不写结论
//   - firstLimitTime 为 null/空则跳过该股；题材内有效封板时间不足 2 只则跳过该题材日
// v2 修正：
//   - 交易日历取 DailyMarket（原先取涨停池出现过的日期，缺口日会把 T+2 当成 T+1）
//   - 封板时间比较精确到秒；最早时间并列（同秒）的题材日无法判定首封，整体跳过
//   - 一字板（T 日 high==low）剔除：买不到，不应参与「首封吃肉」检验
//   - 同一只股票一天只计入一个题材事件（按题材涨停家数从大到小分配），多题材标签不再重复计数
//   - 次日行情优先 DailyBarAll（全市场），DailyStock 仅兜底；增加 T+1/2/3/5 持有收益
// ============================================================

import { db as prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";
import type { LimitUp } from "@prisma/client";
import { loadDailyStockByPairs, type DailyStockPair } from "@/lib/services/dailyStockPairs";
import { MIN_DAYS, MIN_SAMPLE, forwardPairs, horizonReturns, loadDailyBarAllByPairs, summarizeHorizons, validBar, type BarLite, type HorizonStat } from "@/lib/services/dailyBarPairs";

/** Wilson score interval for binomial proportion (default 95%). */
export function wilsonInterval(
  successes: number,
  n: number,
  z = 1.96
): { low: number; high: number } | null {
  if (n <= 0 || successes < 0 || successes > n) return null;
  const p = successes / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return {
    low: Math.max(0, (center - margin) / den),
    high: Math.min(1, (center + margin) / den),
  };
}

/** Normalize "H:MM" / "HH:MM" / "HH:MM:SS" → "HH:MM" for lexicographic compare; null if unusable. */
export function normalizeLimitTime(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/** Normalize to "HH:MM:SS" (seconds default to 00) for exact ordering; null if unusable. */
export function normalizeLimitTimeSec(raw: string | null | undefined): string | null {
  const hm = normalizeLimitTime(raw);
  if (!hm) return null;
  const sec = String(raw).trim().match(/^\d{1,2}:\d{2}:(\d{2})/);
  const ss = sec ? Math.min(59, Number(sec[1])) : 0;
  return `${hm}:${String(ss).padStart(2, "0")}`;
}

/** Parse LimitUp.themes JSON array; fallback to industry as single sector tag. */
function sectorsOf(row: { themes: string | null; industry: string | null }): string[] {
  const out: string[] = [];
  if (row.themes) {
    try {
      const parsed = JSON.parse(row.themes) as unknown;
      if (Array.isArray(parsed)) {
        for (const x of parsed) {
          if (typeof x === "string" && x.trim()) out.push(x.trim());
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  if (out.length === 0 && row.industry && row.industry.trim()) {
    out.push(row.industry.trim());
  }
  return [...new Set(out)];
}

export interface GroupMetrics {
  /** 分析单元数 = (tradeDate, sector) 事件数（非个股数） */
  n: number;
  /** 次日高开率（事件级二元结果的比例） */
  highOpenRate: number | null;
  highOpenWilson: { low: number; high: number } | null;
  /** 用于 Wilson 的成功次数 */
  highOpenSuccesses: number;
  /** 次日收盘溢价 %：相对前收（优先 DailyStock.changePct） */
  avgClosePremiumPct: number | null;
  /** 次日最大回撤 %：从开盘计 (low-open)/open*100，负数表示向下 */
  avgMaxDrawdownPct: number | null;
  /** 事件数 >= MIN_SAMPLE 且覆盖交易日 >= MIN_DAYS 才允许写结论 */
  conclusionReady: boolean;
  /** T+1/2/3/5 持有收益（DailyBarAll 收盘相对 T 日收盘；跟风先事件内平均） */
  horizons?: HorizonStat[];
  /** 按 T+1 日期聚合的日收益（百分数），用于相关性分析 */
  dailyReturns?: Array<{ tradeDate: string; returnPct: number }>;
}

export interface SectorFirstSealBundle {
  asOf: string;
  dayCount: number;
  /** 参与统计的 (日, 题材) 事件数 */
  eventCount: number;
  /** 至少 2 只有效封板时间的题材日才入样 */
  firstSeal: GroupMetrics;
  followers: GroupMetrics;
  /** 首封相对跟风的收盘溢价差（百分点，首封均值 - 跟风均值） */
  closePremiumSpreadPct: number | null;
  note: string;
  /** 剔除统计：一字板 / 首封时间并列 / 多题材重复 */
  excluded?: { oneWord: number; tiedFirst: number; duplicateTheme: number };
  minSample?: number;
}

interface EventLeg {
  highOpen: boolean;
  closePremiumPct: number;
  maxDrawdownPct: number;
  nextDate?: string;
  tradeDate?: string;
  horizons?: Record<number, number | null>;
}

interface LimitUpLite {
  tradeDate: string;
  stockCode: string;
  firstLimitTime: string | null;
  themes: string | null;
  industry: string | null;
}

interface DailyStockLite {
  tradeDate: string;
  stockCode: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number | null;
  changePct: number;
}

type LuRow = LimitUpLite & { t: string };

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function buildGroupMetrics(legs: EventLeg[]): GroupMetrics {
  const n = legs.length;
  const dayN = new Set(legs.map((l) => l.tradeDate ?? "")).size;
  if (n === 0) {
    return {
      n: 0,
      highOpenRate: null,
      highOpenWilson: null,
      highOpenSuccesses: 0,
      avgClosePremiumPct: null,
      avgMaxDrawdownPct: null,
      conclusionReady: false,
    };
  }

  // 事件级 highOpen 二元（跟风：事件内跟风平均高开率 >= 0.5 记为 1）+ Wilson
  let successes = 0;
  const closePremiums: number[] = [];
  const drawdowns: number[] = [];
  for (const l of legs) {
    if (l.highOpen) successes += 1;
    closePremiums.push(l.closePremiumPct);
    drawdowns.push(l.maxDrawdownPct);
  }

  const result: GroupMetrics = {
    n,
    highOpenRate: successes / n,
    highOpenWilson: wilsonInterval(successes, n),
    highOpenSuccesses: successes,
    avgClosePremiumPct: mean(closePremiums),
    avgMaxDrawdownPct: mean(drawdowns),
    conclusionReady: n >= MIN_SAMPLE && dayN >= MIN_DAYS,
    horizons: summarizeHorizons(legs.map((l) => l.horizons ?? {})),
    dailyReturns: (() => {
      const by = new Map<string, number[]>();
      for (const l of legs) if (l.nextDate) { const a = by.get(l.nextDate) ?? []; a.push(l.closePremiumPct); by.set(l.nextDate, a); }
      return [...by.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([tradeDate, xs]) => ({ tradeDate, returnPct: xs.reduce((s, x) => s + x, 0) / xs.length }));
    })(),
  };
  return result;
}

function legFromDs(ds: DailyStockLite): EventLeg | null {
  const prev =
    ds.prevClose != null && ds.prevClose > 0
      ? ds.prevClose
      : ds.open > 0
        ? ds.open / (1 + (ds.changePct ?? 0) / 100)
        : null;
  if (prev == null || prev <= 0 || ds.open == null || ds.open <= 0) return null;
  const highOpen = ds.open > prev;
  const closePremiumPct =
    ds.changePct != null && Number.isFinite(ds.changePct)
      ? ds.changePct
      : ((ds.close - prev) / prev) * 100;
  const maxDrawdownPct = ((ds.low - ds.open) / ds.open) * 100;
  if (!Number.isFinite(closePremiumPct) || !Number.isFinite(maxDrawdownPct)) return null;
  return { highOpen, closePremiumPct, maxDrawdownPct };
}

/** Leg from a full-market bar pair (T close as base; same adjusted series). */
function legFromBars(t: BarLite | undefined, next: BarLite | undefined): EventLeg | null {
  if (!validBar(t) || !validBar(next)) return null;
  return {
    highOpen: next.open > t.close,
    closePremiumPct: (next.close / t.close - 1) * 100,
    maxDrawdownPct: ((next.low - next.open) / next.open) * 100,
  };
}

/**
 * 题材首封回测：
 * 1) 按日解析涨停股所属题材（themes JSON，否则 industry）
 * 2) 同一只股票一天只归入一个题材：按题材当日涨停家数从大到小依次分配
 * 3) 同一 (日, 题材) 内按封板时间（精确到秒）最早者为「首封」，同秒并列则跳过该事件
 * 4) 其余有效时间的涨停股为「跟风」；跟风在事件内先平均，再跨事件汇总
 * 5) 次日指标优先 DailyBarAll，DailyStock 兜底
 */
export async function getSectorFirstSealBundle(sharedLimitUps?: LimitUp[]): Promise<SectorFirstSealBundle> {
  const sqlStartedAt = Date.now();
  const [calendar, limitUps] = await Promise.all([
    prisma.dailyMarket.findMany({ select: { tradeDate: true }, orderBy: { tradeDate: "asc" } }),
    sharedLimitUps ? Promise.resolve(sharedLimitUps as LimitUpLite[]) : prisma.limitUp.findMany({
      orderBy: [{ tradeDate: "asc" }, { stockCode: "asc" }],
      select: { tradeDate: true, stockCode: true, firstLimitTime: true, themes: true, industry: true },
    }),
  ]);
  const dates = calendar.map((r) => r.tradeDate);
  const indexOf = new Map(dates.map((d, i) => [d, i]));
  const dsKey = (d: string, c: string) => `${d}|${c}`;

  const byDateSector = new Map<string, Map<string, LuRow[]>>();
  for (const row of limitUps) {
    const t = normalizeLimitTimeSec(row.firstLimitTime);
    if (!t || !indexOf.has(row.tradeDate)) continue;
    const sectors = sectorsOf(row);
    if (sectors.length === 0) continue;
    if (!byDateSector.has(row.tradeDate)) byDateSector.set(row.tradeDate, new Map());
    const secMap = byDateSector.get(row.tradeDate)!;
    for (const sec of sectors) {
      if (!secMap.has(sec)) secMap.set(sec, []);
      secMap.get(sec)!.push({ ...row, t });
    }
  }

  // 预扫描：组装事件（含一只股票一天只计一次），收集 T 与 T+k 的行情对
  interface PendingEvent { date: string; nd: string; first: LuRow; followerRows: LuRow[] }
  const candidates: Array<{ date: string; rows: LuRow[] }> = [];
  const barPairs: Array<{ date: string; code: string }> = [];
  const dsPairs: DailyStockPair[] = [];
  let duplicateTheme = 0;
  for (const [date, secMap] of byDateSector) {
    const i = indexOf.get(date)!;
    if (!dates[i + 1]) continue;
    const used = new Set<string>();
    const sectors = [...secMap.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    for (const [, rows] of sectors) {
      const byCode = new Map<string, LuRow>();
      for (const r of rows) {
        if (used.has(r.stockCode)) { duplicateTheme++; continue; }
        const prev = byCode.get(r.stockCode);
        if (!prev || r.t < prev.t) byCode.set(r.stockCode, r);
      }
      const uniq = [...byCode.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.stockCode.localeCompare(b.stockCode)));
      if (uniq.length < 2) continue;
      for (const r of uniq) {
        used.add(r.stockCode);
        barPairs.push(...forwardPairs(date, r.stockCode, dates, indexOf));
        dsPairs.push({ date: dates[i + 1], code: r.stockCode });
      }
      candidates.push({ date, rows: uniq });
    }
  }

  const pairSqlStartedAt = Date.now();
  const [barRows, dailyStocks] = await Promise.all([
    loadDailyBarAllByPairs(barPairs),
    loadDailyStockByPairs<DailyStockLite>(Prisma.sql`d.open, d.high, d.low, d.close, d."prevClose", d."changePct"`, dsPairs),
  ]);
  console.info("[strategies] sectorFirstSeal pair SQL", { elapsedMs: Date.now() - pairSqlStartedAt, dailyBarAllRows: barRows.length, dailyStockRows: dailyStocks.length });
  const bars = new Map<string, BarLite>(barRows.map((r) => [dsKey(r.tradeDate, r.stockCode), r]));
  const dsMap = new Map<string, DailyStockLite>(dailyStocks.map((r) => [dsKey(r.tradeDate, r.stockCode), r]));
  console.info("[strategies] sectorFirstSeal SQL rows", { elapsedMs: Date.now() - sqlStartedAt, rowCounts: { limitUp: limitUps.length, dailyBarAll: barRows.length, dailyStockPairs: dailyStocks.length } });

  // 一字板剔除 + 同秒并列判定，得到最终事件
  let oneWord = 0, tiedFirst = 0;
  const pendingEvents: PendingEvent[] = [];
  for (const { date, rows } of candidates) {
    const tradable = rows.filter((r) => {
      const t = bars.get(dsKey(date, r.stockCode));
      const ow = validBar(t) && Math.abs(t.high - t.low) < 1e-6;
      if (ow) oneWord++;
      return !ow;
    });
    if (tradable.length < 2) continue;
    if (tradable[0].t === tradable[1].t) { tiedFirst++; continue; }
    pendingEvents.push({ date, nd: dates[indexOf.get(date)! + 1], first: tradable[0], followerRows: tradable.slice(1) });
  }

  const legOf = (date: string, nd: string, code: string): EventLeg | null => {
    const leg = legFromBars(bars.get(dsKey(date, code)), bars.get(dsKey(nd, code))) ?? (() => { const ds = dsMap.get(dsKey(nd, code)); return ds ? legFromDs(ds) : null; })();
    return leg ? { ...leg, tradeDate: date, nextDate: nd, horizons: horizonReturns(date, code, dates, indexOf, bars) } : null;
  };

  const firstLegs: EventLeg[] = [];
  const followLegs: EventLeg[] = [];
  for (const { date, nd, first, followerRows } of pendingEvents) {
    const firstLeg = legOf(date, nd, first.stockCode);
    if (!firstLeg) continue;
    const fLegs = followerRows.map((f) => legOf(date, nd, f.stockCode)).filter((x): x is EventLeg => !!x);
    if (fLegs.length === 0) continue;
    const avgClose = mean(fLegs.map((l) => l.closePremiumPct)), avgDd = mean(fLegs.map((l) => l.maxDrawdownPct));
    if (avgClose == null || avgDd == null) continue;
    const avgH: Record<number, number | null> = {};
    for (const k of Object.keys(fLegs[0].horizons ?? {}).map(Number)) {
      const xs = fLegs.map((l) => l.horizons?.[k]).filter((x): x is number => x != null && Number.isFinite(x));
      avgH[k] = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    }
    firstLegs.push(firstLeg);
    followLegs.push({ highOpen: fLegs.filter((l) => l.highOpen).length / fLegs.length >= 0.5, closePremiumPct: avgClose, maxDrawdownPct: avgDd, tradeDate: date, nextDate: nd, horizons: avgH });
  }

  const firstSeal = buildGroupMetrics(firstLegs);
  const followers = buildGroupMetrics(followLegs);
  const closePremiumSpreadPct = firstSeal.avgClosePremiumPct != null && followers.avgClosePremiumPct != null ? firstSeal.avgClosePremiumPct - followers.avgClosePremiumPct : null;
  const excluded = { oneWord, tiedFirst, duplicateTheme };
  const exclusionNote = `剔除：一字板 ${oneWord}、首封同秒并列 ${tiedFirst} 个题材日、跨题材重复 ${duplicateTheme} 条。`;
  const note = firstSeal.conclusionReady
    ? `事件数 n=${firstSeal.n} ≥ ${MIN_SAMPLE}。分析单元为 (交易日, 题材)；同日同题材跟风股已先平均再汇总，一只股票一天只计一个题材。${exclusionNote}`
    : `事件数 n=${firstSeal.n}（门槛 ${MIN_SAMPLE} 个事件且覆盖 ≥${MIN_DAYS} 个交易日），样本不足，不写结论；仅供描述性参考。${exclusionNote}`;

  return { asOf: dates[dates.length - 1] ?? "", dayCount: dates.length, eventCount: firstSeal.n, firstSeal, followers, closePremiumSpreadPct, note, excluded, minSample: MIN_SAMPLE };
}
