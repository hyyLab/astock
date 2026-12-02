/**
 * Read-only research script for the limit-up / touched-limit candidate source.
 *
 * Usage:
 *   bun scripts/analyze-limitup-picks.ts
 *   bun scripts/analyze-limitup-picks.ts --days 252
 *
 * Safety:
 * - Runs all data reads in a PostgreSQL READ ONLY transaction.
 * - Uses only SELECT statements; does not depend on BrokenLimit.
 * - Rebuilds intraday touched-but-not-sealed events from DailyBarAll.
 * - Does not call loadTrendData (whose default window is intentionally shorter).
 *
 * Output:
 * - Prints the complete JSON report to stdout and writes the same report to
 *   data/limitup-picks-research/<asOf>.json.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { db } from "../src/lib/db";
import { getSealStrengthBacktest } from "../src/lib/services/strategySealStrength";
import { getSectorFirstSealBundle } from "../src/lib/services/strategySectorFirstSeal";

type BarRow = {
  tradeDate: string; stockCode: string; stockName: string | null; listingDate: string | null;
  open: number; high: number; low: number; close: number; volume: number; amount: number;
  prevClose: number | null; nextDate: string | null;
  nextOpen: number | null; nextHigh: number | null; nextLow: number | null; nextClose: number | null;
  floatMarketCap: number | null;
};
type LimitRow = {
  tradeDate: string; stockCode: string; stockName: string; firstLimitTime: string | null;
  openCount: number; sealAmount: number | null; floatMarketCap: number | null;
  volumeRatio: number | null; boardCount: number; isPromotion: boolean; isRebound: boolean;
  themes: string | null; industry: string | null;
};
type SentimentRow = {
  tradeDate: string; limitUpCount: number; limitDownCount: number; brokenLimitCount: number;
  sealRate: number; brokenRate: number; highestBoard: number;
  sentimentTemperature: number; sentimentStage: string; promotionDetails: string | null;
};
type Event = {
  date: string; code: string; kind: "sealed" | "broken"; bar: BarRow;
  limit?: LimitRow; themes: string[]; firstLimitTime: string | null; openCount: number;
  volumeRatio: number | null; boardCount: number; isPromotion: boolean; isRebound: boolean;
};
type Outcome = {
  event: Event; next: BarRow; gapPct: number; highVsOpenPct: number;
  highVsLowPct: number; highVsSignalClosePct: number; closeVsSignalClosePct: number;
};

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? fallback : fallback;
};
const requestedDays = Math.max(60, Math.min(500, Number(arg("--days", "252")) || 252));
const pct = (x: number | null) => x === null || !Number.isFinite(x) ? null : Number((x * 100).toFixed(3));
const num = (x: unknown): number | null => x === null || x === undefined ? null : Number(x);
const dateKey = (d: unknown) => String(d).slice(0, 10);
const key = (d: string, c: string) => d + "|" + c;
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const rate = (xs: boolean[]) => xs.length ? xs.filter(Boolean).length / xs.length : null;
const parseThemes = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try { const x: unknown = JSON.parse(raw); return Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []; }
  catch { return []; }
};
const timeMinutes = (raw: string | null) => {
  const m = raw?.match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const limitRate = (code: string) => {
  if (/^(300|301|688|689)/.test(code)) return 0.20;
  if (/^(4|8|920)/.test(code)) return 0.30;
  return 0.10;
};
const roundCent = (x: number) => Math.round(x * 100) / 100;
const validOhlc = (b: BarRow | undefined): b is BarRow =>
  !!b && [b.open, b.high, b.low, b.close].every(x => Number.isFinite(x) && x > 0) &&
  b.high >= Math.max(b.open, b.close, b.low) && b.low <= Math.min(b.open, b.close, b.high);
function summarizeValues(gaps: number[], highOpen: number[], highLow: number[], highSignal: number[], close: number[]) {
  return {
    n: highOpen.length,
    nextOpenGap: { meanPct: pct(mean(gaps)), medianPct: pct(median(gaps)) },
    nextHighVsOpen: { meanPct: pct(mean(highOpen)), medianPct: pct(median(highOpen)), ge3Pct: pct(rate(highOpen.map(x => x >= .03))), ge5Pct: pct(rate(highOpen.map(x => x >= .05))), ge8Pct: pct(rate(highOpen.map(x => x >= .08))) },
    nextHighVsNextLow: { meanPct: pct(mean(highLow)), medianPct: pct(median(highLow)), ge3Pct: pct(rate(highLow.map(x => x >= .03))), ge5Pct: pct(rate(highLow.map(x => x >= .05))) },
    nextHighVsSignalClose: { meanPct: pct(mean(highSignal)), medianPct: pct(median(highSignal)), ge3Pct: pct(rate(highSignal.map(x => x >= .03))), ge5Pct: pct(rate(highSignal.map(x => x >= .05))) },
    nextCloseVsSignalClose: { meanPct: pct(mean(close)), medianPct: pct(median(close)), positivePct: pct(rate(close.map(x => x > 0))) },
  };
}
const summarize = (rows: Outcome[]) => summarizeValues(
  rows.map(x => x.gapPct), rows.map(x => x.highVsOpenPct), rows.map(x => x.highVsLowPct),
  rows.map(x => x.highVsSignalClosePct), rows.map(x => x.closeVsSignalClosePct)
);
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y), m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function groupOutcomes<T>(rows: T[], group: (r: T) => string, outcome: (r: T) => Outcome | null) {
  const map = new Map<string, Outcome[]>();
  for (const row of rows) { const o = outcome(row); if (!o) continue; const k = group(row); const a = map.get(k) ?? []; a.push(o); map.set(k, a); }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([groupName, xs]) => ({ group: groupName, ...summarize(xs) }));
}
function promotionRate(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const a: unknown = JSON.parse(raw);
    if (!Array.isArray(a)) return null;
    let total = 0, promoted = 0;
    for (const x of a) if (x && typeof x === "object") {
      const r = x as { total?: unknown; promoted?: unknown };
      const t = Number(r.total), p = Number(r.promoted);
      if (Number.isFinite(t) && Number.isFinite(p) && t >= 0 && p >= 0) { total += t; promoted += p; }
    }
    return total > 0 ? promoted / total : null;
  } catch { return null; }
}

async function main() {
  const result = await db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    const dates = await tx.$queryRawUnsafe<Array<{ d: string }>>(
      'SELECT "tradeDate" AS d FROM "DailyBarAll" GROUP BY "tradeDate" ORDER BY "tradeDate" DESC LIMIT $1', requestedDays + 12
    );
    const ascending = dates.map(x => dateKey(x.d)).sort();
    if (ascending.length < 30) throw new Error(`Insufficient DailyBarAll calendar: ${ascending.length} dates`);
    const fromDate = ascending[0], asOf = ascending[ascending.length - 1];
    // Include all OHLC bars in the explicit research window. LAG/LEAD are calculated
    // within the selected dates; the first date has no prior close and the last no T+1.
    const bars = await tx.$queryRawUnsafe<BarRow[]>(
      `WITH raw AS (
         SELECT b."tradeDate", b."stockCode", s."stockName", s."listingDate",
                b."open", b."high", b."low", b."close", b."volume", b."amount",
                LAG(b."close") OVER (PARTITION BY b."stockCode" ORDER BY b."tradeDate") AS "prevClose",
                LEAD(b."tradeDate") OVER (PARTITION BY b."stockCode" ORDER BY b."tradeDate") AS "nextDate",
                LEAD(b."open") OVER (PARTITION BY b."stockCode" ORDER BY b."tradeDate") AS "nextOpen",
                LEAD(b."high") OVER (PARTITION BY b."stockCode" ORDER BY b."tradeDate") AS "nextHigh",
                LEAD(b."low") OVER (PARTITION BY b."stockCode" ORDER BY b."tradeDate") AS "nextLow",
                LEAD(b."close") OVER (PARTITION BY b."stockCode" ORDER BY b."tradeDate") AS "nextClose",
                ds."floatMarketCap"
         FROM "DailyBarAll" b
         LEFT JOIN "StockBasic" s ON s."stockCode" = b."stockCode"
         LEFT JOIN "DailyStock" ds ON ds."tradeDate" = b."tradeDate" AND ds."stockCode" = b."stockCode"
         WHERE b."tradeDate" >= $1 AND b."tradeDate" <= $2
       )
       SELECT * FROM raw ORDER BY "tradeDate", "stockCode"`,
      fromDate, asOf
    );
    const limitUps = await tx.$queryRawUnsafe<LimitRow[]>(
      `SELECT "tradeDate", "stockCode", "stockName", "firstLimitTime", "openCount",
              "sealAmount", "floatMarketCap", "volumeRatio", "boardCount",
              "isPromotion", "isRebound", "themes", "industry"
       FROM "LimitUp" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2
       ORDER BY "tradeDate", "stockCode"`, fromDate, asOf
    );
    const sentiments = await tx.$queryRawUnsafe<SentimentRow[]>(
      `SELECT "tradeDate", "limitUpCount", "limitDownCount", "brokenLimitCount",
              "sealRate", "brokenRate", "highestBoard", "sentimentTemperature",
              "sentimentStage", "promotionDetails"
       FROM "SentimentDaily" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2
       ORDER BY "tradeDate"`, fromDate, asOf
    );
    return { fromDate, asOf, dates: ascending, bars, limitUps, sentiments };
  }, { timeout: 120_000, maxWait: 10_000 });

  const barByKey = new Map(result.bars.map(b => [key(dateKey(b.tradeDate), b.stockCode), b]));
  const limitByKey = new Map(result.limitUps.map(x => [key(dateKey(x.tradeDate), x.stockCode), x]));
  const sentimentByDate = new Map(result.sentiments.map(x => [dateKey(x.tradeDate), x]));
  const events: Event[] = [];
  let noPrev = 0, excludedSt = 0, excludedIpo = 0, excludedBadBar = 0, sealedN = 0, brokenN = 0;
  const dateIndex = new Map(result.dates.map((d, i) => [d, i]));
  for (const b of result.bars) {
    const d = dateKey(b.tradeDate), code = b.stockCode, prev = num(b.prevClose);
    if (!prev || prev <= 0) { noPrev++; continue; }
    if (!validOhlc(b)) { excludedBadBar++; continue; }
    const name = b.stockName ?? "";
    if (/ST|\*ST|退市|摘牌/i.test(name)) { excludedSt++; continue; }
    const listingDate = b.listingDate ? dateKey(b.listingDate) : null;
    if (listingDate) {
      let lo = 0, hi = result.dates.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (result.dates[mid] < listingDate) lo = mid + 1; else hi = mid; }
      const age = result.dates[lo] ? (dateIndex.get(d) ?? -999) - lo : 999;
      if (age >= 0 && age < 5) { excludedIpo++; continue; }
    }
    const limitPrice = roundCent(prev * (1 + limitRate(code)));
    const touched = b.high >= limitPrice - 0.011;
    const limit = limitByKey.get(key(d, code));
    if (!touched && !limit) continue;
    const sealed = !!limit || b.close >= limitPrice - 0.011;
    const kind: Event["kind"] = sealed ? "sealed" : "broken";
    if (kind === "sealed") sealedN++; else brokenN++;
    const themes = limit ? parseThemes(limit.themes) : [];
    events.push({
      date: d, code, kind, bar: b, limit, themes,
      firstLimitTime: limit?.firstLimitTime ?? null,
      openCount: limit?.openCount ?? 0, volumeRatio: num(limit?.volumeRatio),
      boardCount: limit?.boardCount ?? 0, isPromotion: !!limit?.isPromotion, isRebound: !!limit?.isRebound,
    });
  }
  const outcomes: Outcome[] = [];
  let missingNext = 0, missingNextDate = 0;
  for (const e of events) {
    const b = e.bar, nextDate = b.nextDate ? dateKey(b.nextDate) : null;
    if (!nextDate) { missingNextDate++; continue; }
    const n = barByKey.get(key(nextDate, e.code));
    if (!validOhlc(n)) { missingNext++; continue; }
    outcomes.push({
      event: e, next: n,
      gapPct: n.open / b.close - 1,
      highVsOpenPct: n.high / n.open - 1,
      highVsLowPct: n.high / n.low - 1,
      highVsSignalClosePct: n.high / b.close - 1,
      closeVsSignalClosePct: n.close / b.close - 1,
    });
  }
  const signalDates = result.dates.slice(11, -1);
  const eventsByDate = new Map<string, Event[]>();
  for (const e of events) { const a = eventsByDate.get(e.date) ?? []; a.push(e); eventsByDate.set(e.date, a); }
  const barsByDate = new Map<string, BarRow[]>();
  for (const b of result.bars) { const a = barsByDate.get(dateKey(b.tradeDate)) ?? []; a.push(b); barsByDate.set(dateKey(b.tradeDate), a); }
  const listingAge = (b: BarRow, d: string) => {
    if (!b.listingDate) return 999;
    let lo = 0, hi = result.dates.length;
    const listed = dateKey(b.listingDate);
    while (lo < hi) { const mid = (lo + hi) >> 1; if (result.dates[mid] < listed) lo = mid + 1; else hi = mid; }
    return result.dates[lo] ? (dateIndex.get(d) ?? -999) - lo : 999;
  };
  const recency = [1, 2, 3, 5, 7, 10].map(n => {
    const rows: Outcome[] = [];
    const controlGaps: number[] = [], controlHighOpen: number[] = [], controlHighLow: number[] = [];
    const controlHighSignal: number[] = [], controlClose: number[] = [];
    const byStage = new Map<string, Outcome[]>(), byTemperature = new Map<string, Outcome[]>();
    const byLimitUpCount = new Map<string, Outcome[]>(), byPromotionRate = new Map<string, Outcome[]>();
    for (const signalDate of signalDates) {
      const idx = dateIndex.get(signalDate)!;
      const mostRecentByCode = new Map<string, Event>();
      for (let age = 0; age < n; age++) {
        const eventDate = result.dates[idx - age];
        if (!eventDate) continue;
        for (const e of eventsByDate.get(eventDate) ?? []) if (!mostRecentByCode.has(e.code)) mostRecentByCode.set(e.code, e);
      }
      const candidateCodes = new Set(mostRecentByCode.keys());
      for (const [code, latestEvent] of mostRecentByCode) {
        const signalBar = barByKey.get(key(signalDate, code));
        if (!validOhlc(signalBar) || !signalBar.nextDate) continue;
        const nextBar = barByKey.get(key(dateKey(signalBar.nextDate), code));
        if (!validOhlc(nextBar)) continue;
        const o: Outcome = {
          event: { ...latestEvent, date: signalDate, bar: signalBar }, next: nextBar,
          gapPct: nextBar.open / signalBar.close - 1,
          highVsOpenPct: nextBar.high / nextBar.open - 1,
          highVsLowPct: nextBar.high / nextBar.low - 1,
          highVsSignalClosePct: nextBar.high / signalBar.close - 1,
          closeVsSignalClosePct: nextBar.close / signalBar.close - 1,
        };
        rows.push(o);
        const s = sentimentByDate.get(signalDate);
        if (s) {
          const stageRows = byStage.get(s.sentimentStage) ?? []; stageRows.push(o); byStage.set(s.sentimentStage, stageRows);
          const t = Number(s.sentimentTemperature);
          const bucket = t < 20 ? "<20" : t < 40 ? "20-40" : t < 60 ? "40-60" : t < 80 ? "60-80" : ">=80";
          const tempRows = byTemperature.get(bucket) ?? []; tempRows.push(o); byTemperature.set(bucket, tempRows);
          const lu = Number(s.limitUpCount);
          const luBucket = lu < 30 ? "<30" : lu < 50 ? "30-49" : lu < 80 ? "50-79" : ">=80";
          const luRows = byLimitUpCount.get(luBucket) ?? []; luRows.push(o); byLimitUpCount.set(luBucket, luRows);
          const pr = promotionRate(s.promotionDetails);
          const prBucket = pr === null ? "晋级率缺失" : pr < .2 ? "<20%" : pr < .4 ? "20-40%" : pr < .6 ? "40-60%" : ">=60%";
          const prRows = byPromotionRate.get(prBucket) ?? []; prRows.push(o); byPromotionRate.set(prBucket, prRows);
        }
      }
      // Market-wide no-recent-event control, using the same ST/IPO/OHLC eligibility.
      for (const signalBar of barsByDate.get(signalDate) ?? []) {
        const code = signalBar.stockCode, name = signalBar.stockName ?? "";
        if (candidateCodes.has(code) || /ST|\\*ST|退市|摘牌/i.test(name) || listingAge(signalBar, signalDate) < 5) continue;
        if (!validOhlc(signalBar) || !signalBar.nextDate) continue;
        const nextBar = barByKey.get(key(dateKey(signalBar.nextDate), code));
        if (!validOhlc(nextBar)) continue;
        controlGaps.push(nextBar.open / signalBar.close - 1);
        controlHighOpen.push(nextBar.high / nextBar.open - 1);
        controlHighLow.push(nextBar.high / nextBar.low - 1);
        controlHighSignal.push(nextBar.high / signalBar.close - 1);
        controlClose.push(nextBar.close / signalBar.close - 1);
      }
    }
    return {
      windowTradingDays: n, candidate: summarize(rows),
      controlNoRecentEvent: summarizeValues(controlGaps, controlHighOpen, controlHighLow, controlHighSignal, controlClose),
      uniqueStockCount: new Set(rows.map(x => x.event.code)).size,
      bySentimentStage: [...byStage.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([group,xs])=>({group,...summarize(xs)})),
      byTemperature: [...byTemperature.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([group,xs])=>({group,...summarize(xs)})),
      byLimitUpCount: [...byLimitUpCount.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([group,xs])=>({group,...summarize(xs)})),
      byPromotionRate: [...byPromotionRate.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([group,xs])=>({group,...summarize(xs)})),
    };
  });
  const analysisDateSet = new Set(signalDates);
  const latestEventRows = outcomes.filter(o => analysisDateSet.has(o.event.date));

  // Reconcile the headline event totals against the actual A/B analysis cohorts.
  // The event universe spans warm-up + signal dates + asOf; A/B use only signal dates
  // and require a valid T+1 outcome. A additionally requires a LimitUp source row.
  // Missing A dimensions (firstLimitTime / volumeRatio / themes) are retained in explicit
  // null/empty buckets below; they are not silently dropped from the cohort.
  const outcomeKeys = new Set(outcomes.map(o => key(o.event.date, o.event.code)));
  const eventAccounting = {
    hypothesisA: {
      sealedEventTotal: events.filter(e => e.kind === "sealed").length,
      outsideSignalWindow: events.filter(e => e.kind === "sealed" && !analysisDateSet.has(e.date)).length,
      signalWindowWithoutLimitUpRow: events.filter(e => e.kind === "sealed" && analysisDateSet.has(e.date) && !e.limit).length,
      signalWindowWithLimitUpButNoT1Outcome: events.filter(e => e.kind === "sealed" && analysisDateSet.has(e.date) && !!e.limit && !outcomeKeys.has(key(e.date, e.code))).length,
      signalWindowWithLimitUpAndT1Outcome: events.filter(e => e.kind === "sealed" && analysisDateSet.has(e.date) && !!e.limit && outcomeKeys.has(key(e.date, e.code))).length,
      missingFirstLimitTimeInEligibleCohort: latestEventRows.filter(o => o.event.kind === "sealed" && o.event.limit && !o.event.firstLimitTime).length,
      missingVolumeRatioInEligibleCohort: latestEventRows.filter(o => o.event.kind === "sealed" && o.event.limit && o.event.volumeRatio === null).length,
      missingThemesInEligibleCohort: latestEventRows.filter(o => o.event.kind === "sealed" && o.event.limit && o.event.themes.length === 0).length,
    },
    hypothesisB: {
      brokenEventTotal: events.filter(e => e.kind === "broken").length,
      outsideSignalWindow: events.filter(e => e.kind === "broken" && !analysisDateSet.has(e.date)).length,
      signalWindowWithoutT1Outcome: events.filter(e => e.kind === "broken" && analysisDateSet.has(e.date) && !outcomeKeys.has(key(e.date, e.code))).length,
      signalWindowWithT1Outcome: events.filter(e => e.kind === "broken" && analysisDateSet.has(e.date) && outcomeKeys.has(key(e.date, e.code))).length,
    },
    definitions: {
      signalWindow: "仅 signalFromDate 至 signalToDate；warm-up 日期和 asOf 当日不进入 A/B 假设分组。",
      outcome: "事件必须存在同一股票的下一交易日日线，且 next OHLC 通过 validOhlc；缺少 T+1 结果的事件不进入 A/B。",
      hypothesisAEligibility: "sealed + signal window + LimitUp 表存在对应行 + 有效 T+1 outcome。首封时间/量比/题材字段缺失仍保留在缺失分组，不因这些字段缺失而剔除。",
      hypothesisBEligibility: "broken + signal window + 有效 T+1 outcome；不要求 LimitUp 表行。次日开盘缺口只用于事后分组，不可用于 T 日候选信号。",
    },
  };
  const aRows = latestEventRows.filter(o => o.event.kind === "sealed" && o.event.limit);
  const aGroups = groupOutcomes(aRows, o => {
    const mins = timeMinutes(o.event.firstLimitTime);
    const time = mins === null ? "首封时间缺失" : mins < 600 ? "早封≤10:00" : mins < 630 ? "10:00-10:30" : mins < 690 ? "10:30-11:30" : "午后≥13:00";
    const open = o.event.openCount > 0 ? "有炸板" : "无炸板";
    const vol = o.event.volumeRatio === null ? "量比缺失" : o.event.volumeRatio < 1 ? "量比<1" : o.event.volumeRatio < 1.5 ? "量比1-1.5" : o.event.volumeRatio < 2 ? "量比1.5-2" : "量比≥2";
    return [time, open, vol].join(" / ");
  }, o => o);
  const bRows = latestEventRows.filter(o => o.event.kind === "broken");
  const bGroups = groupOutcomes(bRows, o => {
    const gap = o.gapPct;
    return gap < -.05 ? "大幅低开≤-5%" : gap < -.02 ? "低开-5%至-2%" : gap < 0 ? "小幅低开0至-2%" : gap < .02 ? "平开至+2%" : "高开≥+2%";
  }, o => o);
  const bSummary = summarize(bRows);
  const sentimentGroups = new Map<string, Outcome[]>();
  const temperatureGroups = new Map<string, Outcome[]>();
  for (const o of outcomes) {
    const s = sentimentByDate.get(o.event.date);
    if (!s) continue;
    const a = sentimentGroups.get(s.sentimentStage) ?? []; a.push(o); sentimentGroups.set(s.sentimentStage, a);
    const t = Number(s.sentimentTemperature);
    const tb = t < 20 ? "温度<20" : t < 40 ? "20-40" : t < 60 ? "40-60" : t < 80 ? "60-80" : "≥80";
    const ta = temperatureGroups.get(tb) ?? []; ta.push(o); temperatureGroups.set(tb, ta);
  }
  const sentimentStats = [...sentimentGroups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([group, xs])=>({group,...summarize(xs)}));
  const temperatureStats = [...temperatureGroups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([group, xs])=>({group,...summarize(xs)}));
  const marketDayStats = result.sentiments.map(s => ({
    tradeDate: dateKey(s.tradeDate), stage: s.sentimentStage, temperature: Number(s.sentimentTemperature),
    limitUpCount: s.limitUpCount, brokenLimitCount: s.brokenLimitCount, highestBoard: s.highestBoard,
    promotionRate: promotionRate(s.promotionDetails),
  }));
  const sealStrengthGroups = groupOutcomes(aRows.filter(o => o.event.limit?.sealAmount && o.event.limit?.floatMarketCap && o.event.limit.sealAmount > 0 && o.event.limit.floatMarketCap > 0),
    o => {
      const strength = (o.event.limit!.sealAmount as number) / (o.event.limit!.floatMarketCap as number);
      return strength < .005 ? "封单/流通市值<0.5%" : strength < .02 ? "0.5%-2%" : strength < .05 ? "2%-5%" : "≥5%";
    }, o=>o);
  const themeGroups = groupOutcomes(aRows, o => o.event.themes.length ? "有主线题材标签" : "无主线题材标签", o=>o);
  const promotionGroups = groupOutcomes(aRows, o => o.event.isPromotion ? "晋级" : "未晋级", o=>o);
  const reboundGroups = groupOutcomes(aRows, o => o.event.isRebound ? "反包" : "非反包", o=>o);
  // Existing production research services are SELECT-only; reuse their own rolling-quantile
  // and theme-first-seal definitions rather than approximating those conclusions here.
  const existingAlgorithmEvidence = {
    sealStrength: await getSealStrengthBacktest(),
    sectorFirstSeal: await getSectorFirstSealBundle(),
  };
  const report = {
    meta: {
      generatedAt: new Date().toISOString(), fromDate: result.fromDate, asOf: result.asOf,
      calendarDaysIncludingWarmupAndOutcome: result.dates.length, requestedSignalTradingDays: signalDates.length, signalFromDate: signalDates[0], signalToDate: signalDates[signalDates.length - 1], warmupTradingDays: 11,
      barRows: result.bars.length, limitUpRows: result.limitUps.length, sentimentRows: result.sentiments.length,
      readOnly: true, brokenLimitTableUsed: false, universeNote: "按 DailyBarAll 日线覆盖重建；未按 StockBasic 当前 status 过滤历史退市股票。ST/名称排除依赖当前 StockBasic.stockName，历史名称变化可能造成偏差.",
      exclusions: { noPreviousClose: noPrev, stOrDelistedName: excludedSt, firstFiveListingDays: excludedIpo, invalidOhlc: excludedBadBar },
      eventCounts: { sealedTouch: sealedN, brokenTouch: brokenN, total: events.length },
      outcomeCoverage: { withNextDay: outcomes.length, missingNextBar: missingNext, missingNextDate },
      eventAccounting,
      definitions: {
        limitPrice: "前收×(1+板块涨幅)，按0.01元四舍五入；主板10%，创业板/科创板20%，北交所30%；ST及上市前5个交易日剔除。日线前复权理论涨停价遇除权除息日可能偏差。",
        event: "触板=high≥理论涨停价-0.011；封板=LimitUp存在或close达到理论涨停价；炸板=触板且close低于理论涨停价。",
        nextHighVsNextLow: "次日 low→high 的事后振幅，仅作潜在空间上界，不代表可在最低价成交。",
        nextHighVsOpen: "次日 open→high 的盘中冲高幅度；不含费用、滑点和买入可成交性。",
        nextHighVsSignalClose: "T日收盘→T+1最高价；是观察指标，不等同于低吸成交收益。",
        recency: "对每个信号日T，统计此前N个交易日(含T)出现过封板/触板的股票，并以T+1日线结果评价；对照组为同日全市场无近期事件股票，均排除ST与上市前5个交易日；按股票-信号日观测，存在重叠与同股重复，非独立样本。",
      },
    },
    recencyWindowComparison: recency,
    hypothesisA: {
      description: "封板股按首封时间、openCount、volumeRatio交叉分组；观察次日开盘到最高、最低到最高、T收盘到次日最高及收盘收益。",
      groups: aGroups,
      sealStrength: sealStrengthGroups, themes: themeGroups, promotion: promotionGroups, rebound: reboundGroups,
    },
    hypothesisB: {
      description: "日线重建触板炸板股，按次日开盘相对T收盘的缺口分组；重点观察低开后开盘到最高的冲高幅度。",
      allBroken: bSummary, gapGroups: bGroups,
    },
    sentimentGateEvidence: {
      byStage: sentimentStats, byTemperature: temperatureStats,
      dailyContext: marketDayStats,
      note: "温度分箱与情绪阶段是历史描述性分组；情绪闸门需结合样本量、冲高空间和亏损尾部审核，不将高潮简单视为买入信号。",
    },
    existingAlgorithmEvidence,
    scoringEvidence: {
      sealStrength: sealStrengthGroups, themePresence: themeGroups,
      promotion: promotionGroups, rebound: reboundGroups,
      note: "这些单因子分组只用于证据检查，不足以直接推出因果或唯一最优权重；正式权重需在审核统计结果后确定，建议采用透明分档加权而非拟合过度的多变量模型。",
    },
  };
  const outDir = "data/limitup-picks-research";
  await mkdir(outDir, { recursive: true });
  const outPath = `${outDir}/${result.asOf}.json`;
  await writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report, null, 2));
  console.error(`\n[limitup-picks-research] Read-only analysis complete: ${outPath}`);
  await db.$disconnect();
}
main().catch(async error => {
  console.error("[limitup-picks-research] FAILED", error);
  await db.$disconnect();
  process.exitCode = 1;
});
