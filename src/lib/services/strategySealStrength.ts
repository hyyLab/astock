// ============================================================
// 封单相对强度（Seal Strength）回测
//
// 信号：T 日首板涨停股，封单强度 = 封单额 / 流通市值。
// 分层（v2）：按「滚动分位」分档——T 日强度在此前 60 个交易日全部有效首板强度中的分位（不含 T 日，
//   无未来信息），分位 0–25/25–50/50–75/75–100% 对应 Q1–Q4。跨日可比，阈值随市场自适应漂移，
//   避免「固定阈值跨年失效」与「当日只有 2–3 只首板时被硬切四档」两种问题。
//   参考池不足 MIN_POOL 个样本时回退到当日横截面等频分档（旧口径），并计入 fallbackDays。
// 结果：T+1 高开率、收盘溢价、等权日收益净值最大回撤，以及 T+1/2/3/5 持有收益。
// 行情来源（v2）：优先 DailyBarAll（全市场），DailyStock 仅兜底——DailyStock 只存池内股票，
//   次日不在池中的股票会缺行，直接用它会系统性高估次日表现（幸存者偏差）。
// 一字板（T 日 high==low）剔除：无法按涨停价买入，统计它没有可执行意义。
//
// 统计纪律：
// - 先按日分层，避免用全样本分位点引入未来信息，也控制每日市场环境。
// - n 是有完整 T+1 OHLC 的股票样本数；signalN 另计缺失次日行情的信号。
// - Wilson 区间以“该档当日高开比例是否 >= 50%”为日级二元结果，
//   以交易日为独立聚类单位；它不是个股高开率的 Wilson 区间。
// - n < MIN_SAMPLE(30) 或覆盖交易日 < MIN_DAYS(20) 时 conclusion 为 null，不输出结论。
// ============================================================

import { Prisma } from "@prisma/client";
import type { BoardHistory, LimitUp } from "@prisma/client";
import { db as prisma } from "@/lib/db";
import { loadDailyStockByPairs, type DailyStockPair } from "@/lib/services/dailyStockPairs";
import { HORIZONS, MIN_DAYS, MIN_SAMPLE, forwardPairs, horizonReturns, loadDailyBarAllByPairs, summarizeHorizons, validBar, type BarLite, type HorizonStat } from "@/lib/services/dailyBarPairs";

export interface SealStrengthBucketStat {
  bucket: string;
  n: number;
  signalN: number;
  dayN: number;
  highOpenN: number;
  highOpenRate: number | null;
  /** 日级聚类 Wilson 区间：当日该档高开比例 >= 50% 记为成功日 */
  highOpenDayWilson: { successes: number; trials: number; low: number; high: number } | null;
  avgNextClosePremiumPct: number | null;
  /** 基于该档每日等权收盘溢价复利净值计算，百分数；回撤为 <= 0 */
  maxDrawdownPct: number | null;
  /** 次日最低价相对 T 日涨停收盘价的最差幅度，百分数 */
  worstNextLowPct: number | null;
  /** n < MIN_SAMPLE 或 dayN < MIN_DAYS 时不输出结论 */
  conclusion: string | null;
  /** 样本量是否达标（n >= MIN_SAMPLE 且 dayN >= MIN_DAYS） */
  sampleOk?: boolean;
  /** T+1/2/3/5 收盘相对 T 日收盘的持有收益（DailyBarAll 口径） */
  horizons?: HorizonStat[];
  /** 按 T+1 日期聚合的等权日收益（百分数），用于与趋势战法做相关性分析 */
  dailyReturns?: Array<{ tradeDate: string; returnPct: number }>;
}

export interface SealStrengthBacktest {
  asOf: string;
  dayCount: number;
  signalCount: number;
  validSampleCount: number;
  missingNextBarCount: number;
  strengthDefinition: string;
  bucketMethod: string;
  metricDefinition: string;
  statisticalNote: string;
  buckets: SealStrengthBucketStat[];
  /** 参考池不足而回退到当日横截面分档的交易日数 */
  fallbackDays?: number;
  /** 被剔除的一字板首板数 */
  excludedOneWordCount?: number;
  /** T+1 行情来自 DailyStock 兜底（DailyBarAll 缺失）的样本数 */
  dailyStockFallbackCount?: number;
  minSample?: number;
}

type Outcome = {
  tradeDate: string;
  stockCode: string;
  strength: number;
  highOpen: boolean;
  closePremiumPct: number;
  lowPct: number;
  nextDate: string;
  horizons: Record<number, number | null>;
};

const BUCKETS = [
  { key: "Q1", label: "Q1 弱封单（滚动分位 0-25%）" },
  { key: "Q2", label: "Q2 偏弱（25%-50%）" },
  { key: "Q3", label: "Q3 偏强（50%-75%）" },
  { key: "Q4", label: "Q4 强封单（滚动分位 75-100%）" },
] as const;
/** 滚动参考窗口（交易日）与参考池最小样本 */
const ROLLING_DAYS = 60;
const MIN_POOL = 80;

function wilsonInterval(successes: number, trials: number) {
  if (trials <= 0) return null;
  const z = 1.959963984540054;
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denominator;
  const margin =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials)) /
    denominator;
  return {
    successes,
    trials,
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

function maxDrawdownPct(dailyReturns: number[]): number | null {
  if (!dailyReturns.length) return null;
  let equity = 1;
  let peak = 1;
  let maxDrawdown = 0;
  for (const dailyReturn of dailyReturns) {
    equity *= 1 + dailyReturn / 100;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.min(maxDrawdown, equity / peak - 1);
  }
  return maxDrawdown * 100;
}

/** 按 T+1 日期聚合：同日多只股票先等权，每个日期一个观测（用于相关性分析）。 */
function dailySeries(rows: Outcome[]) {
  const byNext = new Map<string, number[]>();
  for (const r of rows) { const a = byNext.get(r.nextDate) ?? []; a.push(r.closePremiumPct); byNext.set(r.nextDate, a); }
  return [...byNext.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([tradeDate, xs]) => ({ tradeDate, returnPct: xs.reduce((s, x) => s + x, 0) / xs.length }));
}

function summarizeBucket(bucket: (typeof BUCKETS)[number], signalN: number, rows: Outcome[]): SealStrengthBucketStat {
  const n = rows.length;
  const highOpenN = rows.filter((r) => r.highOpen).length;
  const byDay = new Map<string, Outcome[]>();
  for (const row of rows) {
    const dayRows = byDay.get(row.tradeDate) ?? [];
    dayRows.push(row);
    byDay.set(row.tradeDate, dayRows);
  }

  // 日级聚类：每个交易日只贡献一个二元观测，避免把同日股票当独立样本。
  const dayHighOpenRates = [...byDay.values()].map(
    (dayRows) => dayRows.filter((r) => r.highOpen).length / dayRows.length,
  );
  const successfulDays = dayHighOpenRates.filter((rate) => rate >= 0.5).length;
  const highOpenDayWilson = wilsonInterval(successfulDays, dayHighOpenRates.length);

  // 每个交易日先对该档股票等权，再构造日频净值，避免股票多的日期权重更大。
  const dailyCloseReturns = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, dayRows]) =>
      dayRows.reduce((sum, row) => sum + row.closePremiumPct, 0) / dayRows.length,
    );

  const avgNextClosePremiumPct = n
    ? rows.reduce((sum, row) => sum + row.closePremiumPct, 0) / n
    : null;
  const worstNextLowPct = n ? Math.min(...rows.map((r) => r.lowPct)) : null;

  return {
    bucket: bucket.label,
    n,
    signalN,
    dayN: byDay.size,
    highOpenN,
    highOpenRate: n ? highOpenN / n : null,
    highOpenDayWilson,
    avgNextClosePremiumPct,
    maxDrawdownPct: maxDrawdownPct(dailyCloseReturns),
    worstNextLowPct,
    conclusion:
      n < MIN_SAMPLE || byDay.size < MIN_DAYS
        ? null
        : `达到样本门槛（n≥${MIN_SAMPLE} 且覆盖≥${MIN_DAYS} 个交易日）；该结果仍为描述性统计，不能单独证明策略显著有效。`,
    sampleOk: n >= MIN_SAMPLE && byDay.size >= MIN_DAYS,
    horizons: summarizeHorizons(rows.map((r) => r.horizons)),
    dailyReturns: dailySeries(rows),
  };
}

type LimitUpLite = { tradeDate: string; stockCode: string; closePrice: number | null; sealAmount: number | null; floatMarketCap: number | null; boardCount: number | null };

/** Share of pool values <= x (pool sorted ascending). */
function percentileOf(sortedPool: number[], x: number) {
  let lo = 0, hi = sortedPool.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sortedPool[m] <= x) lo = m + 1; else hi = m; }
  return sortedPool.length ? lo / sortedPool.length : NaN;
}

export async function getSealStrengthBacktest(shared?: { limitUps: LimitUpLite[]; boardHistory: Array<{ tradeDate: string; stockCode: string; boardCount: number | null }>; }): Promise<SealStrengthBacktest> {
  const sqlStartedAt = Date.now();
  const [calendar, limitUps, boardHistory] = await Promise.all([
    // 交易日历必须覆盖完整历史：T+1..T+5 前瞻收益与 60 日滚动分位都按 dates 下标定位，
    // 加时间窗口会截断历史、改变回测语义。全表只投影 tradeDate（唯一需要的列），
    // 不拉回指数/成交额等大字段；耗时见 [strategies] sealStrength SQL rows。
    prisma.dailyMarket.findMany({ select: { tradeDate: true }, orderBy: { tradeDate: "asc" } }),
    shared ? Promise.resolve(shared.limitUps) : prisma.limitUp.findMany({
      select: { tradeDate: true, stockCode: true, closePrice: true, sealAmount: true, floatMarketCap: true, boardCount: true },
    }),
    shared ? Promise.resolve(shared.boardHistory) : prisma.boardHistory.findMany({
      select: { tradeDate: true, stockCode: true, boardCount: true },
      orderBy: { tradeDate: "asc" },
    }),
  ]);
  // 输入查询（日历/涨停/连板）单独打点，与后面的 pair SQL 耗时区分开。
  console.info("[strategies] sealStrength input SQL", {
    elapsedMs: Date.now() - sqlStartedAt,
    calendarDays: calendar.length,
    limitUpRows: limitUps.length,
    boardHistoryRows: boardHistory.length,
  });
  const dates = calendar.map((row) => row.tradeDate);
  const indexOf = new Map(dates.map((d, i) => [d, i]));
  const boardByKey = new Map(boardHistory.map((row) => [`${row.tradeDate}|${row.stockCode}`, row]));
  const limitUpsByDate = new Map<string, LimitUpLite[]>();
  for (const row of limitUps) {
    const dayRows = limitUpsByDate.get(row.tradeDate) ?? [];
    dayRows.push(row);
    limitUpsByDate.set(row.tradeDate, dayRows);
  }

  // 1) 有效首板 + 强度（与 v1 相同的过滤口径）
  const candidatesByDate = new Map<string, Array<{ row: LimitUpLite; strength: number }>>();
  for (const tradeDate of dates) {
    const candidates = (limitUpsByDate.get(tradeDate) ?? [])
      .filter((row) => {
        const board = boardByKey.get(`${tradeDate}|${row.stockCode}`);
        return row.boardCount === 1 && board?.boardCount === 1
          && row.sealAmount != null && Number.isFinite(row.sealAmount) && row.sealAmount > 0
          && row.floatMarketCap != null && Number.isFinite(row.floatMarketCap) && row.floatMarketCap > 0
          && row.closePrice != null && Number.isFinite(row.closePrice) && row.closePrice > 0;
      })
      .map((row) => ({ row, strength: (row.sealAmount as number) / (row.floatMarketCap as number) }))
      .sort((a, b) => a.strength - b.strength || a.row.stockCode.localeCompare(b.row.stockCode));
    candidatesByDate.set(tradeDate, candidates);
  }

  // 2) 行情：DailyBarAll（T 与 T+1..T+5）优先，DailyStock 仅兜底 T+1
  const barPairs: Array<{ date: string; code: string }> = [];
  const dsPairs: DailyStockPair[] = [];
  for (const [tradeDate, candidates] of candidatesByDate) {
    const i = indexOf.get(tradeDate)!;
    if (!dates[i + 1]) continue; // 最后一个交易日没有可观察的 T+1 结果。
    for (const c of candidates) {
      barPairs.push(...forwardPairs(tradeDate, c.row.stockCode, dates, indexOf));
      dsPairs.push({ date: dates[i + 1], code: c.row.stockCode });
    }
  }
  const pairSqlStartedAt = Date.now();
  const [barRows, dailyStocks] = await Promise.all([
    loadDailyBarAllByPairs(barPairs),
    loadDailyStockByPairs<{ tradeDate: string; stockCode: string; open: number; high: number; low: number; close: number }>(Prisma.sql`d.open, d.high, d.low, d.close`, dsPairs),
  ]);
  console.info("[strategies] sealStrength pair SQL", { elapsedMs: Date.now() - pairSqlStartedAt, dailyBarAllRows: barRows.length, dailyStockRows: dailyStocks.length });
  const bars = new Map<string, BarLite>(barRows.map((r) => [`${r.tradeDate}|${r.stockCode}`, r]));
  const dailyStockByKey = new Map(dailyStocks.map((row) => [`${row.tradeDate}|${row.stockCode}`, row]));
  console.info("[strategies] sealStrength SQL rows", { elapsedMs: Date.now() - sqlStartedAt, rowCounts: { calendar: calendar.length, limitUp: limitUps.length, boardHistory: boardHistory.length, dailyBarAll: barRows.length, dailyStockPairs: dailyStocks.length } });

  // 3) 分档 + 结果
  const outcomesByBucket = new Map<string, Outcome[]>(BUCKETS.map((bucket) => [bucket.key, []]));
  const signalCounts = new Map<string, number>(BUCKETS.map((bucket) => [bucket.key, 0]));
  let signalCount = 0, missingNextBarCount = 0, fallbackDays = 0, excludedOneWordCount = 0, dailyStockFallbackCount = 0;

  for (let di = 0; di < dates.length - 1; di++) {
    const tradeDate = dates[di], nextDate = dates[di + 1];
    const all = candidatesByDate.get(tradeDate) ?? [];
    // 一字板剔除：T 日 high==low（以 DailyBarAll 判定；缺 T 日 bar 时保留）
    const candidates = all.filter((c) => {
      const t = bars.get(`${tradeDate}|${c.row.stockCode}`);
      const oneWord = validBar(t) && Math.abs(t.high - t.low) < 1e-6;
      if (oneWord) excludedOneWordCount++;
      return !oneWord;
    });
    if (!candidates.length) continue;

    const pool: number[] = [];
    for (let k = Math.max(0, di - ROLLING_DAYS); k < di; k++) for (const c of candidatesByDate.get(dates[k]) ?? []) pool.push(c.strength);
    pool.sort((a, b) => a - b);
    const rolling = pool.length >= MIN_POOL;
    if (!rolling) fallbackDays++;

    candidates.forEach((candidate, index) => {
      const rank = rolling ? percentileOf(pool, candidate.strength) : (index + 0.5) / candidates.length;
      const bucketIndex = Math.min(BUCKETS.length - 1, Math.max(0, Math.floor(rank * BUCKETS.length)));
      const bucket = BUCKETS[bucketIndex];
      signalCount++;
      signalCounts.set(bucket.key, (signalCounts.get(bucket.key) ?? 0) + 1);

      const code = candidate.row.stockCode;
      const baseBar = bars.get(`${tradeDate}|${code}`), nextBar = bars.get(`${nextDate}|${code}`);
      let base: number, next: { open: number; high: number; low: number; close: number } | undefined;
      if (validBar(baseBar) && validBar(nextBar)) { base = baseBar.close; next = nextBar; }
      else {
        const ds = dailyStockByKey.get(`${nextDate}|${code}`);
        base = candidate.row.closePrice as number;
        next = ds && [ds.open, ds.high, ds.low, ds.close].every((x) => Number.isFinite(x) && x > 0) ? ds : undefined;
        if (next) dailyStockFallbackCount++;
      }
      if (!next) { missingNextBarCount++; return; }

      outcomesByBucket.get(bucket.key)!.push({
        tradeDate, nextDate, stockCode: code, strength: candidate.strength,
        highOpen: next.open > base,
        closePremiumPct: (next.close / base - 1) * 100,
        lowPct: (next.low / base - 1) * 100,
        horizons: horizonReturns(tradeDate, code, dates, indexOf, bars),
      });
    });
  }

  const buckets = BUCKETS.map((bucket) => summarizeBucket(bucket, signalCounts.get(bucket.key) ?? 0, outcomesByBucket.get(bucket.key) ?? []));

  return {
    asOf: dates[dates.length - 1] ?? "",
    dayCount: dates.length,
    signalCount,
    validSampleCount: buckets.reduce((sum, bucket) => sum + bucket.n, 0),
    missingNextBarCount,
    strengthDefinition: "封单强度 = T 日封单金额 sealAmount（元）/ T 日流通市值 floatMarketCap（元）；仅保留两者均为正且非空的首板，剔除 T 日一字板（无法按涨停价买入）。",
    bucketMethod: `滚动分位：T 日强度在此前 ${ROLLING_DAYS} 个交易日全部有效首板强度中的分位（不含 T 日），0-25/25-50/50-75/75-100% 对应 Q1-Q4；参考池 < ${MIN_POOL} 个样本的交易日回退为当日横截面等频分档（本次 ${fallbackDays} 日）。`,
    metricDefinition: `次日高开 = T+1 open > T 日收盘（涨停价）；收盘溢价 = (T+1 close / T 日 close - 1) × 100%；持有收益 = T+${HORIZONS.join("/")} 收盘相对 T 日收盘。行情优先 DailyBarAll（全市场、同一复权序列），缺失时 T+1 回退 DailyStock（本次 ${dailyStockFallbackCount} 个样本）。最大回撤基于各档每日等权收盘溢价复利净值。未计手续费、滑点、涨停买不到等执行约束。`,
    statisticalNote: `个股 n 仅作样本量展示。同日股票相关，不以个股作为独立观测计算 Wilson 区间；区间按交易日聚类，每日该档高开比例 >= 50% 记为成功日，Wilson 区间的 trials 为交易日数。n < ${MIN_SAMPLE} 或覆盖交易日 < ${MIN_DAYS} 不输出结论。`,
    buckets,
    fallbackDays,
    excludedOneWordCount,
    dailyStockFallbackCount,
    minSample: MIN_SAMPLE,
  };
}
