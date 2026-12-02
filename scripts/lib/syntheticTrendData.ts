// Deterministic synthetic market for DB-free smoke / regression tests of the trend engine.
// Not a market model: it only needs to exercise breakouts, pullbacks and size tiers.
import { buildFeatures, type TrendBar, type TrendDataSet, type MarketDay, type CoverageDay } from "../../src/backtest/trendBacktest";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
function gauss(r: () => number) { const u = Math.max(1e-12, r()), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

/** Raw synthetic bars + calendar (also used to seed a throwaway test database). Prices are on the 0.01 grid. */
export function generateSyntheticBars(opts: { stocks?: number; days?: number; seed?: number } = {}) {
  const nStocks = opts.stocks ?? 500, nDays = opts.days ?? 300, r = rng(opts.seed ?? 42);
  const calendar: string[] = [];
  const d = new Date(Date.UTC(2025, 0, 2));
  while (calendar.length < nDays) { const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) calendar.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  const market = calendar.map(() => 0); let mk = 0;
  for (let i = 0; i < nDays; i++) { mk = 0.97 * mk + 0.004 * gauss(r); market[i] = mk; }
  const bars: TrendBar[] = [];
  const shares = new Map<string, number>();
  for (let s = 0; s < nStocks; s++) {
    const code = String(600000 + s), sharesFloat = Math.round((2 + r() * 60) * 1e8);
    shares.set(code, sharesFloat);
    let price = 5 + r() * 45, drift = 0, baseVol = 5e4 * (0.5 + r());
    for (let i = 0; i < nDays; i++) {
      if (r() < 0.02) drift = (r() - 0.45) * 0.012; // regime switch per stock
      const ret = Math.max(-0.095, Math.min(0.095, drift + market[i] + 0.022 * gauss(r)));
      const prev = price; price = Math.max(1, prev * (1 + ret));
      const open = prev * (1 + 0.006 * gauss(r)), high = Math.max(open, price) * (1 + Math.abs(0.008 * gauss(r))), low = Math.min(open, price) * (1 - Math.abs(0.008 * gauss(r)));
      const volume = baseVol * Math.exp(0.35 * gauss(r) + 12 * Math.abs(ret) + (r() < 0.03 ? 0.9 : 0));
      bars.push({ tradeDate: calendar[i], stockCode: code, open: +open.toFixed(2), high: +high.toFixed(2), low: +low.toFixed(2), close: +price.toFixed(2), volume, amount: volume * price * 100,
        floatMarketCap: sharesFloat * price, stockName: "S" + code, listingDate: "2010-01-01", status: "active", isSt: false, isSuspended: false, limitRate: 0.1, tradingAge: 500 + i });
    }
  }
  return { calendar, bars, shares, nStocks, nDays };
}

export function buildSyntheticTrendData(opts: { stocks?: number; days?: number; seed?: number } = {}): TrendDataSet {
  const { calendar, bars, nStocks, nDays } = generateSyntheticBars(opts);
  const barsByDate = buildFeatures(bars);
  const stages = ["冰点", "修复", "升温", "高潮", "极强"];
  const marketByDate = new Map<string, MarketDay>();
  calendar.forEach((t, i) => { const rs = barsByDate.get(t) || []; marketByDate.set(t, { tradeDate: t, limitUpCount: 40, brokenCount: 10, highestBoard: 3, breadthAboveMa20: rs.length ? rs.filter(x => x.close > x.ma20).length / rs.length : 0, sentimentStage: stages[i % 5] }); });
  const dates = calendar.slice(-220), warmupDates = calendar.slice(0, nDays - 220);
  const coverage: CoverageDay[] = dates.map(t => ({ tradeDate: t, activeStocks: nStocks, barStocks: nStocks, capStocks: nStocks, themeStocks: 0, stageAvailable: true, barCoverage: 1, capCoverage: 1, dataGap: false }));
  return { barsByDate, dates, warmupDates, marketByDate, themeByDate: new Map(), stockThemes: new Map(), coverage, asOf: dates[dates.length - 1], fieldVersions: ["synthetic"] };
}
