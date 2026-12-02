// ============================================================
// 流通市值回填（DailyStock.floatMarketCap）
//
// 数据源
//   1) 东方财富 F10「股本变动」RPT_F10_EH_EQUITY（datacenter.eastmoney.com）
//      每条记录 = 一次股本变动：END_DATE（变动生效日）、LISTED_A_SHARES（已上市流通 A 股，股）。
//   2) 东方财富日 K「不复权」push2his kline fqt=0（与 scripts/backfill-history.ts 同一接口与字段顺序）。
//      DailyBarAll 是前复权，不能直接乘股本，必须用不复权收盘价。
//   3) 每日增量用全市场快照 push2 clist：f21 流通市值（元）、f2 最新价 → 当前流通股本 = f21 / f2。
//
// 公式：流通市值(d) = 生效日 ≤ d 的最近一次 LISTED_A_SHARES × 不复权收盘价(d)，单位元，与 f21 / 现有字段一致。
//
// 写库规则（只碰 DailyStock，不改 schema）
//   - (日期, 股票) 已有行、floatMarketCap 为空 → 只更新 floatMarketCap（overwrite=true 时覆盖已有值）
//   - 没有行 → 新增完整行：不复权 OHLC、昨收、涨跌幅、成交量（手）、成交额、换手率、20 日量比、涨跌停/炸板标记，
//     rowOrigin=CAP_BACKFILL，fieldVersion=cap-backfill-v2（日增量为 cap-daily-v1）
//   - 新增用 createMany(skipDuplicates)，可重复执行；collect.ts 的 10 日滚动窗口会先删掉窗口内的 CAP_BACKFILL 行
//     再写池内股票，避免唯一键冲突；所以日增量应在每日采集之后运行。
// ============================================================

import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { detectBarStatus, round2 } from "@/lib/market/rules";

export const CAP_ORIGIN = "CAP_BACKFILL";
export const CAP_HISTORY_VERSION = "cap-backfill-v2";
export const CAP_DAILY_VERSION = "cap-daily-v1";

/** HTTP layer; replaced by fixtures in tests. Returns parsed JSON. */
export type HttpJson = (url: string, label: string) => Promise<unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Raised for responses that look like throttling / blocking, so callers can back off globally. */
export class ThrottleError extends Error {}
/**
 * Eastmoney HTTP with exponential backoff (2s, 4s, 8s, 16s + jitter, 5 attempts).
 * Throttling shows up as HTTP 403/429/5xx, an HTML page instead of JSON, timeouts or connection resets;
 * after the last attempt those are rethrown as ThrottleError.
 */
export function defaultHttp(gapMs = 350): HttpJson {
  return async (url, label) => {
    let last: unknown;
    for (let n = 1; n <= 5; n++) {
      try {
        const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Referer: "https://quote.eastmoney.com/", Accept: "application/json,text/plain,*/*" }, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new ThrottleError(`HTTP ${r.status}`);
        const text = await r.text();
        let j: unknown;
        try { j = JSON.parse(text); } catch { throw new ThrottleError("non-JSON response: " + text.slice(0, 80).replace(/\s+/g, " ")); }
        await sleep(gapMs);
        return j;
      } catch (e) {
        last = e;
        if (n < 5) await sleep(2000 * 2 ** (n - 1) + Math.random() * 1000);
      }
    }
    const msg = `${label}: ${last instanceof Error ? last.message : String(last)}`;
    throw last instanceof ThrottleError || /timeout|abort|ECONNRESET|socket|fetch failed/i.test(msg) ? new ThrottleError(msg) : new Error(msg);
  };
}

const secuSuffix = (code: string) => (/^6/.test(code) ? "SH" : /^(4|8|92)/.test(code) ? "BJ" : "SZ");
const secid = (code: string) => (/^6/.test(code) ? "1." : "0.") + code;
const ymd = (d: string) => d.replace(/-/g, "");
const num = (v: unknown): number | null => { if (v === null || v === undefined || v === "" || v === "-") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

export interface EquityPoint { date: string; listedAShares: number }

/** 股本变动历史（升序）。LISTED_A_SHARES 缺失时回退 FREE_SHARES / UNLIMITED_SHARES。 */
export async function fetchEquityHistory(code: string, http: HttpJson): Promise<EquityPoint[]> {
  const out: EquityPoint[] = [];
  for (let page = 1; page <= 10; page++) {
    const q = new URLSearchParams({
      reportName: "RPT_F10_EH_EQUITY", columns: "SECUCODE,END_DATE,LISTED_A_SHARES,FREE_SHARES,UNLIMITED_SHARES",
      filter: `(SECUCODE="${code}.${secuSuffix(code)}")`, pageNumber: String(page), pageSize: "200",
      sortTypes: "1", sortColumns: "END_DATE", source: "HSF10", client: "PC",
    });
    const j = (await http("https://datacenter.eastmoney.com/securities/api/data/v1/get?" + q, "equity " + code)) as { success?: boolean; code?: number; message?: string; result?: { pages?: number; data?: Array<Record<string, unknown>> } | null };
    // success=false + 9201「返回数据为空」= 这只股票确实没有记录；其它 success=false 视为接口异常（不能当成「无数据」静默跳过）
    if (j?.success === false && j.code !== 9201 && !/数据为空/.test(j.message ?? "")) throw new Error(`equity ${code}: success=false code=${j.code} ${j.message ?? ""}`);
    const rows = j?.result?.data ?? [];
    for (const r of rows) {
      const date = String(r.END_DATE ?? "").slice(0, 10), shares = num(r.LISTED_A_SHARES) ?? num(r.FREE_SHARES) ?? num(r.UNLIMITED_SHARES);
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && shares && shares > 0) out.push({ date, listedAShares: shares });
    }
    if (!j?.result?.pages || page >= j.result.pages) break;
  }
  return [...new Map(out.map((x) => [x.date, x])).values()].sort((a, b) => a.date.localeCompare(b.date));
}

export interface RawBar { date: string; open: number; close: number; high: number; low: number; volume: number; amount: number; turnoverRate: number | null }

/** 不复权日 K（与 backfill-history.ts 同接口；字段 f51..f61 → date,open,close,high,low,vol,amount,振幅,涨跌幅,涨跌额,换手率）。 */
export async function fetchRawKline(code: string, start: string, end: string, http: HttpJson): Promise<RawBar[]> {
  const q = new URLSearchParams({ secid: secid(code), ut: "7eea3edcaed734bea9cbfc24409ed989", fields1: "f1,f2,f3,f4,f5,f6", fields2: "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61", klt: "101", fqt: "0", beg: ymd(start), end: ymd(end), lmt: "5000" });
  const j = (await http("https://push2his.eastmoney.com/api/qt/stock/kline/get?" + q, "kline " + code)) as { rc?: number; data?: { klines?: string[] } | null };
  // 被限流时常见 HTTP 200 + data:null（rc≠0）。以前当成「没有日线」并标记完成，会静默漏掉股票——现在一律当失败。
  if (!j?.data) throw new ThrottleError(`kline ${code}: data=null rc=${j?.rc ?? "?"}`);
  const out: RawBar[] = [];
  for (const line of j?.data?.klines ?? []) {
    const x = String(line).split(",");
    if (x.length < 7) continue;
    const [open, close, high, low, volume, amount] = [x[1], x[2], x[3], x[4], x[5], x[6]].map(Number);
    const date = x[0].slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || ![open, close, high, low, volume, amount].every(Number.isFinite) || close <= 0 || open <= 0 || high < low) continue;
    const t = num(x[10]);
    out.push({ date, open, close, high, low, volume, amount, turnoverRate: t !== null && t > 0 ? t : null });
  }
  return [...new Map(out.map((b) => [b.date, b])).values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** 生效日 ≤ date 的最近一次流通 A 股；早于第一条记录时用第一条并标记。 */
export function sharesAsOf(equity: EquityPoint[], date: string): { shares: number; beforeFirst: boolean } | null {
  if (!equity.length) return null;
  let lo = 0, hi = equity.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (equity[m].date <= date) lo = m + 1; else hi = m; }
  return lo === 0 ? { shares: equity[0].listedAShares, beforeFirst: true } : { shares: equity[lo - 1].listedAShares, beforeFirst: false };
}

export type DailyStockInsert = Prisma.DailyStockCreateManyInput;

export function rowFromBar(code: string, name: string, bars: Array<{ date: string; open: number; high: number; low: number; close: number; volume: number; amount: number; turnoverRate: number | null }>, i: number, cap: number, fieldVersion: string, dataQuality: string): DailyStockInsert | null {
  const b = bars[i], p = bars[i - 1];
  if (!p) return null; // 没有昨收无法算涨跌幅/涨跌停，跳过（只影响区间第一根）
  const vols = bars.slice(Math.max(0, i - 20), i).map((x) => x.volume);
  const status = detectBarStatus(code, name, p.close, b);
  return {
    tradeDate: b.date, stockCode: code, open: b.open, high: b.high, low: b.low, close: b.close, prevClose: p.close,
    changePct: round2((b.close / p.close - 1) * 100), volume: b.volume, amount: b.amount > 0 ? b.amount : null,
    turnoverRate: b.turnoverRate, floatMarketCap: cap,
    volumeRatio: vols.length === 20 && vols.reduce((s, v) => s + v, 0) > 0 ? round2(b.volume / (vols.reduce((s, v) => s + v, 0) / 20)) : null,
    isLimitUp: status === "limitUp", isLimitDown: status === "limitDown", isBroken: status === "broken",
    rowOrigin: CAP_ORIGIN, dataQuality, fieldVersion,
  };
}

export async function writeCaps(inserts: DailyStockInsert[], updates: Array<{ date: string; code: string; cap: number }>, overwrite: boolean) {
  let inserted = 0, updated = 0;
  for (let i = 0; i < inserts.length; i += 1000) inserted += (await db.dailyStock.createMany({ data: inserts.slice(i, i + 1000), skipDuplicates: true })).count;
  for (let i = 0; i < updates.length; i += 2000) {
    const chunk = updates.slice(i, i + 2000);
    const values = Prisma.join(chunk.map((u) => Prisma.sql`(${u.date}, ${u.code}, ${u.cap}::float8)`));
    updated += await db.$executeRaw(Prisma.sql`
      UPDATE "DailyStock" AS d SET "floatMarketCap" = v.cap
      FROM (VALUES ${values}) AS v(td, code, cap)
      WHERE d."tradeDate" = v.td AND d."stockCode" = v.code AND (${overwrite} OR d."floatMarketCap" IS NULL OR d."floatMarketCap" <= 0)`);
  }
  return { inserted, updated };
}

export interface StockBackfillResult {
  code: string; bars: number; inserted: number; updated: number; noEquity: boolean; beforeFirstRecord: number;
  /** 计算值与库内已有市值的比值（同日对照，用于校验口径），无已有值时为空 */
  checkRatios: number[];
}

/** 单只股票历史回填。 */
export async function backfillStockHistory(code: string, name: string, start: string, end: string, http: HttpJson, opts: { overwrite?: boolean; dryRun?: boolean } = {}): Promise<StockBackfillResult> {
  const fetchFrom = new Date(Date.parse(start + "T00:00:00Z") - 45 * 86400000).toISOString().slice(0, 10); // 多取 ~30 个交易日算昨收/量比
  // 顺序请求（不并发），降低瞬时请求密度
  const equity = await fetchEquityHistory(code, http);
  const bars = equity.length ? await fetchRawKline(code, fetchFrom, end, http) : [];
  const res: StockBackfillResult = { code, bars: 0, inserted: 0, updated: 0, noEquity: equity.length === 0, beforeFirstRecord: 0, checkRatios: [] };
  if (!equity.length || !bars.length) return res;
  const existing = await db.dailyStock.findMany({ where: { stockCode: code, tradeDate: { gte: start, lte: end } }, select: { tradeDate: true, floatMarketCap: true } });
  const have = new Map(existing.map((r) => [r.tradeDate, r.floatMarketCap]));
  const inserts: DailyStockInsert[] = [], updates: Array<{ date: string; code: string; cap: number }> = [];
  bars.forEach((b, i) => {
    if (b.date < start || b.date > end) return;
    const s = sharesAsOf(equity, b.date);
    if (!s) return;
    res.bars++;
    if (s.beforeFirst) res.beforeFirstRecord++;
    const cap = s.shares * b.close;
    if (!have.has(b.date)) { const row = rowFromBar(code, name, bars, i, cap, CAP_HISTORY_VERSION, s.beforeFirst ? "ESTIMATED" : "GOOD"); if (row) inserts.push(row); return; }
    const old = have.get(b.date);
    if (old !== null && old !== undefined && old > 0) res.checkRatios.push(cap / old);
    if (opts.overwrite || old === null || old === undefined || old <= 0) updates.push({ date: b.date, code, cap });
  });
  if (!opts.dryRun) { const w = await writeCaps(inserts, updates, !!opts.overwrite); res.inserted = w.inserted; res.updated = w.updated; }
  else { res.inserted = inserts.length; res.updated = updates.length; }
  return res;
}

export interface SnapshotRow { code: string; name: string; close: number; floatCap: number; open: number | null; high: number | null; low: number | null; prevClose: number | null; volume: number | null; amount: number | null; turnoverRate: number | null; industry: string | null }

/** 全市场快照（沪深京 A 股），含流通市值 f21 与行业 f100。 */
export async function fetchMarketSnapshot(http: HttpJson): Promise<SnapshotRow[]> {
  const base = { pz: "500", po: "1", np: "1", fltt: "2", invt: "2", fid: "f12", fs: "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048", fields: "f2,f5,f6,f8,f12,f14,f15,f16,f17,f18,f21,f100" };
  const out: SnapshotRow[] = [];
  let pages = 1;
  for (let pn = 1; pn <= pages; pn++) {
    const j = (await http("https://push2.eastmoney.com/api/qt/clist/get?" + new URLSearchParams({ ...base, pn: String(pn) }), "clist " + pn)) as { data?: { total?: number; diff?: Array<Record<string, unknown>> } | null };
    const diff = j?.data?.diff ?? [];
    if (pn === 1) pages = Math.max(1, Math.ceil(Number(j?.data?.total ?? diff.length) / 500));
    for (const x of diff) {
      const code = String(x.f12 ?? "").padStart(6, "0"), close = num(x.f2), cap = num(x.f21);
      if (!/^\d{6}$/.test(code)) continue;
      out.push({ code, name: String(x.f14 ?? "").trim(), close: close ?? 0, floatCap: cap ?? 0, open: num(x.f17), high: num(x.f15), low: num(x.f16), prevClose: num(x.f18), volume: num(x.f5), amount: num(x.f6), turnoverRate: num(x.f8), industry: x.f100 && String(x.f100) !== "-" ? String(x.f100).trim() : null });
    }
  }
  return out;
}

export interface DailyFillResult { dates: string[]; inserted: number; updated: number; skippedNoShares: number; snapshotDate: string | null }

/**
 * 每日增量：用今天快照推出每只股票的当前流通股本（f21/f2），补最近 days 个交易日（collect.ts 的 10 日滚动窗口会清掉这些日期的 CAP_BACKFILL 行）。
 * 价格：已有行用库内不复权收盘；缺行用 DailyBarAll（近期前复权≈不复权，标记 ESTIMATED）；today 在 DailyBarAll 缺失时用快照当日 OHLC。
 * 近 15 日内若发生股本变动（解禁/增发），早于变动的日期会有小误差。
 */
export async function fillRecentDays(http: HttpJson, opts: { days?: number; today?: string; dryRun?: boolean } = {}): Promise<DailyFillResult> {
  const days = opts.days ?? 15;
  const snap = await fetchMarketSnapshot(http);
  const shares = new Map(snap.filter((s) => s.close > 0 && s.floatCap > 0).map((s) => [s.code, s.floatCap / s.close]));
  const names = new Map(snap.map((s) => [s.code, s.name]));
  const latestMarket = (await db.dailyMarket.findFirst({ orderBy: { tradeDate: "desc" }, select: { tradeDate: true } }))?.tradeDate ?? null;
  const target = opts.today ?? latestMarket;
  const barDates = (await db.$queryRaw<Array<{ d: string }>>`SELECT DISTINCT "tradeDate" AS d FROM "DailyBarAll" WHERE "tradeDate" <= ${target ?? "9999-12-31"} ORDER BY 1 DESC LIMIT ${days + 21}`).map((x) => String(x.d).slice(0, 10)).reverse();
  const dates = barDates.slice(-days);
  // 当日日线尚未导入时用快照补当天。只在「北京时间当天 15:05 之后」才可信（盘中快照是实时价，不是收盘价）；
  // 显式传 today 视为调用方已确认。
  const bj = new Date(Date.now() + 8 * 3600_000), bjDate = bj.toISOString().slice(0, 10), bjMin = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  const snapshotTrusted = opts.today !== undefined || (target === bjDate && bjMin >= 15 * 60 + 5);
  const snapshotDate = target && !barDates.includes(target) && snapshotTrusted ? target : null;
  if (target && !barDates.includes(target) && !snapshotTrusted) console.warn(`[float-cap] ${target} 的日线尚未导入且当前不是该日收盘后，跳过当天（其余日期照常补）`);
  if (snapshotDate) dates.push(snapshotDate);
  if (!dates.length) return { dates, inserted: 0, updated: 0, skippedNoShares: 0, snapshotDate };

  const from = barDates[0];
  const bars = await db.$queryRaw<Array<{ tradeDate: string; stockCode: string; open: number; high: number; low: number; close: number; volume: number; amount: number }>>`
    SELECT "tradeDate","stockCode",open,high,low,close,volume,amount FROM "DailyBarAll" WHERE "tradeDate" >= ${from} AND "tradeDate" <= ${dates[dates.length - 1]} ORDER BY "stockCode","tradeDate"`;
  const byCode = new Map<string, Array<{ date: string; open: number; high: number; low: number; close: number; volume: number; amount: number; turnoverRate: number | null }>>();
  for (const b of bars) { const a = byCode.get(b.stockCode) ?? []; a.push({ date: String(b.tradeDate).slice(0, 10), open: +b.open, high: +b.high, low: +b.low, close: +b.close, volume: +b.volume, amount: +b.amount, turnoverRate: null }); byCode.set(b.stockCode, a); }
  if (snapshotDate) for (const s of snap) {
    if (!(s.close > 0) || s.open === null || s.high === null || s.low === null || !(s.open > 0)) continue; // 停牌/未交易
    const a = byCode.get(s.code) ?? [];
    if (!a.length && s.prevClose) a.push({ date: "0000-00-00", open: s.prevClose, high: s.prevClose, low: s.prevClose, close: s.prevClose, volume: 0, amount: 0, turnoverRate: null });
    a.push({ date: snapshotDate, open: s.open, high: s.high, low: s.low, close: s.close, volume: s.volume ?? 0, amount: s.amount ?? 0, turnoverRate: s.turnoverRate });
    byCode.set(s.code, a);
  }
  const existing = await db.dailyStock.findMany({ where: { tradeDate: { in: dates } }, select: { tradeDate: true, stockCode: true, close: true, floatMarketCap: true } });
  const have = new Map(existing.map((r) => [r.tradeDate + "|" + r.stockCode, r]));
  const dateSet = new Set(dates), inserts: DailyStockInsert[] = [], updates: Array<{ date: string; code: string; cap: number }> = [];
  let skippedNoShares = 0;
  for (const [code, a] of byCode) {
    const sh = shares.get(code);
    a.forEach((b, i) => {
      if (!dateSet.has(b.date)) return;
      if (!sh) { skippedNoShares++; return; }
      const row = have.get(b.date + "|" + code);
      if (row) { if (row.floatMarketCap === null || row.floatMarketCap <= 0) updates.push({ date: b.date, code, cap: sh * row.close }); return; }
      const r = rowFromBar(code, names.get(code) ?? code, a, i, sh * b.close, CAP_DAILY_VERSION, "ESTIMATED");
      if (r) inserts.push(r);
    });
  }
  if (opts.dryRun) return { dates, inserted: inserts.length, updated: updates.length, skippedNoShares, snapshotDate };
  const w = await writeCaps(inserts, updates, false);
  return { dates, inserted: w.inserted, updated: w.updated, skippedNoShares, snapshotDate };
}

/** 月度覆盖率：DailyBarAll 的 (日期, 股票) 中有正流通市值的比例；prefix 用于只看某一段代码。 */
export async function capCoverageByMonth(start: string, end: string, prefix?: string) {
  const scope = prefix ? Prisma.sql`AND b."stockCode" LIKE ${prefix + "%"}` : Prisma.empty;
  const rows = await db.$queryRaw<Array<{ m: string; bars: bigint; caps: bigint }>>`
    SELECT substr(b."tradeDate", 1, 7) AS m, count(*) AS bars, count(d."floatMarketCap") AS caps
    FROM "DailyBarAll" b LEFT JOIN "DailyStock" d ON d."tradeDate" = b."tradeDate" AND d."stockCode" = b."stockCode" AND d."floatMarketCap" > 0
    WHERE b."tradeDate" >= ${start} AND b."tradeDate" <= ${end} ${scope} GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => ({ month: r.m, bars: Number(r.bars), caps: Number(r.caps), coverage: Number(r.bars) ? Number(r.caps) / Number(r.bars) : 0 }));
}

/** 删除区间内本工具写入的整行（重跑 backfill-history 之前用；已有行上补的市值不受影响）。 */
export async function purgeCapRows(start: string, end: string) {
  return (await db.dailyStock.deleteMany({ where: { tradeDate: { gte: start, lte: end }, rowOrigin: CAP_ORIGIN } })).count;
}

