/**
 * 移动止损改造前置统计（只读数据库，不改策略代码）。
 *
 *   bun scripts/dev/trailing-stop-precheck.ts
 *
 * 输出：docs/trailing-stop-precheck-report.md
 * 数据库只读：仅 SELECT；不碰 prisma/schema/migration/.env。
 */
import { PrismaClient } from "@prisma/client";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deriveSigma,
  scoreSealQualityBatch,
  type SealQualityGrade,
} from "../../src/backtest/limitUpPlaybookC1";
import {
  buildC2Plan,
  evaluateC2Open,
  isOneWordLimitUp,
} from "../../src/backtest/limitUpPlaybookC2";
import {
  buildC3Plan,
  evaluateC3Execution,
  type C3DailyBar,
  type C3Plan,
} from "../../src/backtest/limitUpPlaybookC3";
import { limitPctOf, round2 } from "../../src/lib/market/rules";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIRST_T = "2025-12-30";
const HIST_LOOKBACK = 30;
const FORWARD_DAYS = 5;
const COST_PCT = 0.1;
const THIN_N = 30;

type LimitRow = {
  tradeDate: string;
  stockCode: string;
  stockName: string;
  limitPrice: number;
  closePrice: number;
  changePct: number;
  firstLimitTime: string | null;
  openCount: number | null;
  sealAmount: number | null;
  amount: number | null;
  floatMarketCap: number | null;
  boardCount: number;
};
type DailyRow = {
  tradeDate: string;
  stockCode: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number | null;
};
type Bar = {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number;
  limitRate: number;
};
type Category = "TARGET" | "FIXED_SL" | "TRAIL_SL" | "TIME";
type Trade = {
  category: Category;
  reason: string;
  exitPrice: number;
  exitDate: string;
  holdDays: number;
  grossPct: number;
  netPct: number;
  mfePct: number;
  givebackPctPoints: number;
  extended: boolean;
};
type Sample = {
  code: string;
  name: string;
  tDate: string;
  t1Date: string;
  grade: SealQualityGrade;
  c1Available: boolean;
  sigmaT: number;
  sigma1: number;
  boardCount: number;
  entry: number;
  stopS: number;
  R: number;
  execTarget: number;
  plan: C3Plan;
  forward: Bar[];
  atrByDay: number[];
  limitRate: number;
  funnel: string;
};
type Summary = {
  n: number;
  avgNet: number;
  medianNet: number;
  winRate: number;
  avgHold: number;
  maxLoss: number;
  avgGiveback: number;
  categories: Record<Category, number>;
};

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "N/A");
const pct2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "N/A");
const near = (a: number, b: number, eps = 0.001) => Math.abs(a - b) <= eps;

/** 与 V2.1 C1 相同的 Wilder ATR14，TR 使用 DailyStock.prevClose（避免日线缺口错配前收）。 */
function wilderAtr14(bars: Bar[]): number | null {
  if (bars.length < 15) return null;
  const trs = bars.map((b) => Math.max(
    b.high - b.low,
    Math.abs(b.high - b.prevClose),
    Math.abs(b.low - b.prevClose),
  ));
  if (trs.some((v) => !Number.isFinite(v))) return null;
  let atr = trs.slice(0, 14).reduce((sum, v) => sum + v, 0) / 14;
  for (let i = 14; i < trs.length; i++) atr = (atr * 13 + trs[i]) / 14;
  return Number.isFinite(atr) ? atr : null;
}

function makeTrade(
  category: Category,
  reason: string,
  exitPrice: number,
  exitDate: string,
  sample: Sample,
  dateIndex: Map<string, number>,
  extended = false,
): Trade {
  const grossPct = ((exitPrice - sample.entry) / sample.entry) * 100;
  const end = dateIndex.get(exitDate) ?? dateIndex.get(sample.t1Date)!;
  const mfeHigh = Math.max(...sample.forward
    .filter((b) => (dateIndex.get(b.date) ?? 0) <= end)
    .map((b) => b.high));
  const mfePct = ((mfeHigh - sample.entry) / sample.entry) * 100;
  return {
    category,
    reason,
    exitPrice: round2(exitPrice),
    exitDate,
    holdDays: end - dateIndex.get(sample.t1Date)!,
    grossPct,
    netPct: grossPct - COST_PCT,
    mfePct,
    givebackPctPoints: Math.max(0, mfePct - grossPct),
    extended,
  };
}

/** A：V2.1 现状（C3 分支目标 + C3 分支固定止损 + T+2 收盘时间退出）。 */
function runBaseline(sample: Sample, dateIndex: Map<string, number>): { trade: Trade; unresolved: boolean } {
  const days: C3DailyBar[] = sample.forward.slice(1).map((b) => ({
    date: b.date,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    previousClose: b.prevClose,
    limitRate: b.limitRate,
  }));
  if (sample.plan.branch === "STOP_BROKEN") {
    const t2 = sample.forward[1];
    const down = (b: Bar) => {
      const p = round2(b.prevClose * (1 - b.limitRate));
      return near(b.open, p) && near(b.high, p);
    };
    if (down(t2)) {
      const later = sample.forward.slice(2).find((b) => !down(b)) ?? sample.forward[FORWARD_DAYS - 1];
      return {
        trade: makeTrade("FIXED_SL", "一字跌停排队：非一字首日开盘/末日收盘代理", later.open, later.date, sample, dateIndex, true),
        unresolved: !sample.forward.slice(2).some((b) => !down(b)),
      };
    }
    return { trade: makeTrade("FIXED_SL", "T+1 收盘破 S，T+2 开盘卖出", t2.open, t2.date, sample, dateIndex), unresolved: false };
  }
  const exec = evaluateC3Execution(sample.plan, days);
  if (exec.status !== "EXITED" || exec.exitPrice === null || exec.exitDate === null) {
    const last = sample.forward[FORWARD_DAYS - 1];
    return {
      trade: makeTrade("TIME", "T+5 收盘代理（原执行未成交）", last.close, last.date, sample, dateIndex, true),
      unresolved: true,
    };
  }
  if (exec.reason === "INTRADAY_SL_FIRST_PROXY" && exec.exitDate) {
    const i = sample.forward.findIndex((b) => b.date === exec.exitDate);
    const next = sample.forward[i + 1] ?? sample.forward[FORWARD_DAYS - 1];
    return {
      trade: makeTrade("FIXED_SL", "盘中破固定止损，次日开盘卖出", next.open, next.date, sample, dateIndex),
      unresolved: i + 1 >= sample.forward.length,
    };
  }
  let category: Category;
  switch (exec.reason) {
    case "OPEN_TP":
    case "INTRADAY_TP":
    case "OPEN_BREAKEVEN":
      category = "TARGET";
      break;
    case "OPEN_SL":
    case "PANIC_OPEN_EXIT":
    case "PANIC_REBOUND_EXIT":
    case "PANIC_0945_MARKET_EXIT":
    case "ONE_WORD_DOWN_QUEUE":
      category = "FIXED_SL";
      break;
    default:
      category = "TIME";
  }
  return {
    trade: makeTrade(category, exec.reason, exec.exitPrice, exec.exitDate, sample, dateIndex, exec.extendedHold),
    unresolved: false,
  };
}

/** B/C：同一 entry，S 固定为下限；盈利段吊灯，时间上限 T+5。 */
function runTrailing(sample: Sample, mode: "B" | "C", dateIndex: Map<string, number>): Trade {
  const { forward, entry, stopS, R, execTarget, limitRate } = sample;
  let stop = stopS;
  let trailActive = false;
  let hwm = forward[0].high;
  let pending = false;
  let extended = false;
  const kFor = (profitR: number): number | null => {
    if (mode === "B") return profitR > 0 ? 2.5 : null;
    if (profitR >= 3) return 1.0;
    if (profitR >= 2) return 1.3;
    if (profitR >= 1) return 1.8;
    return null;
  };

  for (let i = 1; i < forward.length; i++) {
    const bar = forward[i];
    const isOneWordUp = isOneWordLimitUp(bar.open, bar.low, bar.prevClose, limitRate);
    if (isOneWordUp && i < forward.length - 1) {
      extended = true;
      hwm = Math.max(hwm, bar.high);
      continue;
    }
    if (pending || bar.open <= stop) {
      return makeTrade(
        trailActive && stop > stopS + 1e-9 ? "TRAIL_SL" : "FIXED_SL",
        pending ? "收盘破位，次日开盘卖出" : "开盘跳空穿越有效止损",
        bar.open,
        bar.date,
        sample,
        dateIndex,
        extended,
      );
    }
    if (bar.open >= execTarget) {
      return makeTrade("TARGET", "开盘达到 execTarget", bar.open, bar.date, sample, dateIndex, extended);
    }
    if (sample.plan.branch === "BEARISH_RECOVERED" && bar.open >= entry) {
      return makeTrade("TARGET", "保本触发（BEARISH_RECOVERED）", bar.open, bar.date, sample, dateIndex, extended);
    }
    hwm = Math.max(hwm, bar.high);
    if (bar.low <= stop) {
      pending = true;
    } else if (bar.high >= execTarget) {
      return makeTrade("TARGET", "盘中达到 execTarget", execTarget, bar.date, sample, dateIndex, extended);
    }
    if (pending && i === forward.length - 1) {
      return makeTrade(
        trailActive && stop > stopS + 1e-9 ? "TRAIL_SL" : "FIXED_SL",
        "末日收盘破位，以收盘代理次日开盘",
        bar.close,
        bar.date,
        sample,
        dateIndex,
        extended,
      );
    }
    if (i === 1 && bar.close <= entry) {
      return makeTrade("TIME", "T+2 未在盈利段，按原时间退出收盘平仓", bar.close, bar.date, sample, dateIndex, false);
    }
    if (i === forward.length - 1) {
      return makeTrade("TIME", "T+5 时间上限收盘平仓", bar.close, bar.date, sample, dateIndex, extended);
    }
    const atr = sample.atrByDay[i];
    const k = kFor((bar.close - entry) / R);
    if (k !== null && Number.isFinite(atr) && atr > 0) {
      trailActive = true;
      stop = Math.max(stop, hwm - k * atr);
    }
  }
  const last = forward[forward.length - 1];
  return makeTrade("TIME", "T+5 时间上限收盘平仓", last.close, last.date, sample, dateIndex, extended);
}

function summarize(trades: Trade[]): Summary {
  const categories: Record<Category, number> = { TARGET: 0, FIXED_SL: 0, TRAIL_SL: 0, TIME: 0 };
  for (const t of trades) categories[t.category]++;
  return {
    n: trades.length,
    avgNet: mean(trades.map((t) => t.netPct)),
    medianNet: median(trades.map((t) => t.netPct)),
    winRate: trades.length ? (trades.filter((t) => t.netPct > 0).length / trades.length) * 100 : 0,
    avgHold: mean(trades.map((t) => t.holdDays)),
    maxLoss: trades.length ? Math.min(...trades.map((t) => t.netPct)) : 0,
    avgGiveback: mean(trades.filter((t) => t.grossPct > 0).map((t) => t.givebackPctPoints)),
    categories,
  };
}

function addThin(n: number): string {
  return n < THIN_N ? `（n=${n}，样本薄，结论仅供参考）` : `（n=${n}）`;
}

function markDownTable(headers: string[], rows: string[][]): string {
  return [
    "| " + headers.join(" | ") + " |",
    "| " + headers.map(() => "---").join(" | ") + " |",
    ...rows.map((r) => "| " + r.join(" | ") + " |"),
  ].join("\n");
}

async function main() {
  const prisma = new PrismaClient();
  const funnel: Array<[string, number]> = [];
  try {
    const dateRows = await prisma.$queryRawUnsafe<Array<{ d: string }>>(
      `SELECT DISTINCT "tradeDate" AS d FROM "DailyStock" WHERE "tradeDate" >= $1 ORDER BY 1`,
      "2025-11-01",
    );
    const dates = dateRows.map((r) => String(r.d).slice(0, 10));
    const firstIdx = dates.indexOf(FIRST_T);
    if (firstIdx < HIST_LOOKBACK || dates.length < HIST_LOOKBACK + FORWARD_DAYS + 1) {
      throw new Error("交易日历或历史窗口不足");
    }
    const histStart = dates[firstIdx - HIST_LOOKBACK];
    const lastT = dates[dates.length - 1 - FORWARD_DAYS];
    const dateIndex = new Map(dates.map((d, i) => [d, i]));

    const limitRows = await prisma.$queryRawUnsafe<LimitRow[]>(
      `SELECT "tradeDate","stockCode","stockName","limitPrice","closePrice","changePct",
        "firstLimitTime","openCount","sealAmount","amount","floatMarketCap","boardCount"
       FROM "LimitUp" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2 ORDER BY "tradeDate","stockCode"`,
      FIRST_T,
      lastT,
    );
    funnel.push([`T 日涨停池（${FIRST_T} ~ ${lastT}）`, limitRows.length]);
    const codes = [...new Set(limitRows.map((r) => r.stockCode))];
    const barRows = await prisma.$queryRawUnsafe<DailyRow[]>(
      `SELECT "tradeDate","stockCode","open","high","low","close","prevClose"
       FROM "DailyStock" WHERE "stockCode" = ANY($1::text[]) AND "tradeDate" >= $2 AND "tradeDate" <= $3
       ORDER BY "stockCode","tradeDate"`,
      codes,
      histStart,
      dates[dates.length - 1],
    );
    const barsByCode = new Map<string, Bar[]>();
    const namesByCode = new Map(limitRows.map((r) => [r.stockCode, r.stockName]));
    for (const r of barRows) {
      const arr = barsByCode.get(r.stockCode) ?? [];
      arr.push({
        date: String(r.tradeDate).slice(0, 10),
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        prevClose: r.prevClose ?? (arr.length ? arr[arr.length - 1].close : r.close),
        limitRate: limitPctOf(r.stockCode, namesByCode.get(r.stockCode) ?? "") / 100,
      });
      barsByCode.set(r.stockCode, arr);
    }
    const atrForIndex = (byDate: Map<string, Bar>, idx: number): number | null => {
      if (idx < 14) return null;
      const window: Bar[] = [];
      for (let k = 14; k >= 0; k--) {
        const b = byDate.get(dates[idx - k]);
        if (!b) return null;
        window.push(b);
      }
      return wilderAtr14(window);
    };

    const scored = scoreSealQualityBatch(limitRows.map((r) => ({
      stockCode: r.stockCode,
      sealAmount: r.sealAmount ?? null,
      floatMarketCap: r.floatMarketCap ?? null,
      openCount: r.openCount ?? null,
      firstSealTime: r.firstLimitTime ?? null,
      amount: r.amount ?? null,
    })));
    funnel.push(["C1 可评级（真实 sealAmount / 首封时间齐全）", scored.results.filter((r) => !r.skip).length]);

    const samples: Sample[] = [];
    let skipped = { st: 0, oneWordT: 0, badRate: 0, missingBars: 0, atr: 0, c2: 0, noFill: 0, badC3: 0 };
    for (let i = 0; i < limitRows.length; i++) {
      const r = limitRows[i];
      if (r.stockName.includes("ST")) { skipped.st++; continue; }
      const idx = dateIndex.get(r.tradeDate.slice(0, 10));
      if (idx === undefined || idx < HIST_LOOKBACK || idx + FORWARD_DAYS >= dates.length) { skipped.missingBars++; continue; }
      const bars = barsByCode.get(r.stockCode) ?? [];
      const byDate = new Map(bars.map((b) => [b.date, b]));
      const needed = [0, -1, 1, 2, 3, 4, 5].map((off) => byDate.get(dates[idx + off]));
      if (needed.some((b) => !b)) { skipped.missingBars++; continue; }
      const [t, prevT, t1, t2, t3, t4, t5] = needed as Bar[];
      let rate = limitPctOf(r.stockCode, r.stockName) / 100;
      if (!near(round2(t.prevClose * (1 + rate)), r.limitPrice, 0.011)) {
        rate = r.changePct > 25 ? 0.3 : r.changePct > 15 ? 0.2 : 0.1;
      }
      if (!near(round2(t.prevClose * (1 + rate)), r.limitPrice, 0.011)) { skipped.badRate++; continue; }
      for (const b of [t, prevT, t1, t2, t3, t4, t5]) b.limitRate = rate;
      if (isOneWordLimitUp(t.open, t.low, t.prevClose, rate)) { skipped.oneWordT++; continue; }
      const atrT = atrForIndex(byDate, idx);
      const sigmaT = deriveSigma(atrT, t.close);
      if (atrT === null || sigmaT === null) { skipped.atr++; continue; }
      const c1 = scored.results[i];
      const grade: SealQualityGrade = c1.skip ? "B" : c1.grade;
      const c1Available = !c1.skip;
      const plan = buildC2Plan({
        closeT: t.close, lowT: t.low, openT: t.open, previousClose: t.prevClose,
        limitRate: rate, sigma: sigmaT, atr14: atrT, grade,
      });
      if (plan.status !== "READY") { skipped.c2++; continue; }
      const atr1 = atrForIndex(byDate, idx + 1);
      const sigma1 = deriveSigma(atr1, t1.close);
      if (atr1 === null || sigma1 === null) { skipped.atr++; continue; }
      const openEval = evaluateC2Open(plan, t1.open, t.low, sigma1, atr1);
      if (openEval.status !== "BUY" || openEval.entry === null || openEval.stop === null) { skipped.noFill++; continue; }
      const entry = openEval.entry;
      const stopS = openEval.stop;
      if (!(stopS > 0 && stopS < entry)) { skipped.badC3++; continue; }
      const c3 = buildC3Plan({
        entry, stopS, open1: t1.open, close1: t1.close, low1: t1.low,
        atr14T1: atr1, limitUp1: round2(t.close * (1 + rate)),
      });
      const forward = [t1, t2, t3, t4, t5];
      const atrByDay = forward.map((_, off) => atrForIndex(byDate, idx + 1 + off) ?? atr1);
      samples.push({
        code: r.stockCode, name: r.stockName, tDate: t.date, t1Date: t1.date,
        grade, c1Available, sigmaT, sigma1, boardCount: r.boardCount,
        entry, stopS, R: entry - stopS, execTarget: c3.execTarget ?? round2(entry * 1.02),
        plan: c3, forward, atrByDay, limitRate: rate,
        funnel: "",
      });
    }
    funnel.push(["T+1 开盘落入 C2 区间并完成买入（最终配对样本）", samples.length]);

    const tradesA: Trade[] = [];
    const tradesB: Trade[] = [];
    const tradesC: Trade[] = [];
    let unresolved = 0;
    for (const s of samples) {
      const a = runBaseline(s, dateIndex);
      if (a.unresolved) unresolved++;
      tradesA.push(a.trade);
      tradesB.push(runTrailing(s, "B", dateIndex));
      tradesC.push(runTrailing(s, "C", dateIndex));
    }

    const sumA = summarize(tradesA);
    const sumB = summarize(tradesB);
    const sumC = summarize(tradesC);
    const n = samples.length;
    const safePct = (x: number) => (n ? ((x / n) * 100).toFixed(1) : "0.0");

    const categoryRows: string[][] = [];
    for (const [label, s] of [["A 基线（V2.1 现状）", sumA], ["B 两段式 2.5×ATR", sumB], ["C 分段收紧 1.8/1.3/1.0×ATR", sumC]] as const) {
      categoryRows.push([
        label,
        `${s.n}`,
        `${s.categories.TARGET} (${safePct(s.categories.TARGET)}%)`,
        `${s.categories.FIXED_SL} (${safePct(s.categories.FIXED_SL)}%)`,
        `${s.categories.TRAIL_SL} (${safePct(s.categories.TRAIL_SL)}%)`,
        `${s.categories.TIME} (${safePct(s.categories.TIME)}%)`,
      ]);
    }

    const metricRows: string[][] = [];
    for (const [label, s] of [["A 基线", sumA], ["B 2.5×ATR", sumB], ["C 分段收紧", sumC]] as const) {
      metricRows.push([
        label, `${s.n}`, pct2(s.avgNet), pct2(s.medianNet), pct1(s.winRate),
        pct2(s.avgHold), pct2(s.maxLoss), pct2(s.avgGiveback),
      ]);
    }

    const deltaB = tradesB.map((t, i) => t.netPct - tradesA[i].netPct);
    const deltaC = tradesC.map((t, i) => t.netPct - tradesA[i].netPct);
    const betterC = deltaC.filter((d) => d > 0);
    const worseC = deltaC.filter((d) => d < 0);
    const givebackSaved = tradesC.reduce((sum, t, i) => sum + Math.max(0, tradesA[i].givebackPctPoints - t.givebackPctPoints), 0);
    const givebackSavedN = tradesC.filter((t, i) => t.givebackPctPoints < tradesA[i].givebackPctPoints).length;
    const earlyLoss = tradesC.reduce((sum, t, i) => sum + Math.max(0, tradesA[i].netPct - t.netPct), 0);
    const earlyLossN = deltaC.filter((d) => d < 0).length;
    const pairedRows: string[][] = [
      ["B − A 净收益差", `${n}`, pct2(mean(deltaB)), pct2(median(deltaB)), `${deltaB.filter((d) => d > 0).length} / ${deltaB.filter((d) => d < 0).length}`],
      ["C − A 净收益差", `${n}`, pct2(mean(deltaC)), pct2(median(deltaC)), `${betterC.length} / ${worseC.length}`],
      ["C − A：移动止损减少回吐（百分点）", `${givebackSavedN}`, pct2(givebackSaved / n), "—", `合计 ${pct1(givebackSaved)} 个百分点`],
      ["C − A：提前卖出损失（百分点）", `${earlyLossN}`, pct2(-earlyLoss / n), "—", `合计 ${pct1(earlyLoss)} 个百分点`],
    ];

    const sigmaBucket = (s: Sample) => (s.sigma1 < 0.035 ? "低 σ <3.5%" : s.sigma1 < 0.055 ? "中 σ 3.5–5.5%" : "高 σ ≥5.5%");
    const boardBucket = (s: Sample) => (s.boardCount <= 1 ? "首板" : s.boardCount === 2 ? "2 板" : "3 板+");
    const stratRows = (key: (s: Sample) => string) => {
      const groups = new Map<string, number[]>();
      samples.forEach((s, i) => {
        const k = key(s);
        const arr = groups.get(k) ?? [];
        arr.push(i);
        groups.set(k, arr);
      });
      return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh")).map(([name, ids]) => {
        const a = ids.map((i) => tradesA[i]);
        const c = ids.map((i) => tradesC[i]);
        const b = ids.map((i) => tradesB[i]);
        const trailShare = (xs: Trade[]) => ((xs.filter((t) => t.category === "TRAIL_SL").length / xs.length) * 100).toFixed(1);
        return [
          name + addThin(ids.length),
          pct2(mean(a.map((t) => t.netPct))),
          pct2(mean(c.map((t) => t.netPct))),
          pct2(mean(c.map((t, i) => t.netPct - a[i].netPct))),
          `${trailShare(b)}% / ${trailShare(c)}%`,
        ];
      });
    };
    const strataHeaders = ["分层", "A 净收益%", "C 净收益%", "C−A 百分点", "B/C 移动止损触发占比"];
    const sigmaRows = stratRows(sigmaBucket);
    const boardRows = stratRows(boardBucket);
    const strictIds = samples.map((s, i) => (s.c1Available ? i : -1)).filter((i) => i >= 0);
    const strictRows: string[][] = strictIds.length ? [[
      "C1 真实可评级子集" + addThin(strictIds.length),
      pct2(mean(strictIds.map((i) => tradesA[i].netPct))),
      pct2(mean(strictIds.map((i) => tradesC[i].netPct))),
      pct2(mean(strictIds.map((i) => tradesC[i].netPct - tradesA[i].netPct))),
      `${((strictIds.filter((i) => tradesC[i].category === "TRAIL_SL").length / strictIds.length) * 100).toFixed(1)}%`,
    ]] : [["C1 真实可评级子集", "0", "0", "0", "N/A"]];

    const trailB = sumB.categories.TRAIL_SL;
    const trailC = sumC.categories.TRAIL_SL;
    const bShare = n ? (trailB / n) * 100 : 0;
    const cShare = n ? (trailC / n) * 100 : 0;
    const verdict = bShare < 10 && cShare < 10
      ? "两套移动止损触发占比均 <10%，移动止损只服务少数延长持有场景，不足以独立承担主退出。建议保留 execTarget + S 为主，移动止损作为盈利 >1R 后的辅助保护。"
      : cShare >= 10 && cShare > bShare
        ? "C 分段收紧的触发占比明显更高，1.8/1.3/1.0×ATR 能把盈利段保护落到更多交易上，可优先做 C 的小步改造。"
        : "B 的 2.5×ATR 与 C 至少一套触发占比 ≥10%，值得继续做逐笔验证，但需先看分层异质性与提前卖出损失。";
    const paramAdvice = cShare > bShare && mean(deltaC) >= mean(deltaB)
      ? "参数建议：先用 C（+1R→1.8×ATR、+2R→1.3×ATR、+3R→1.0×ATR），B 的 2.5×ATR 在同一批样本上触发更少且收益不占优。"
      : mean(deltaB) > mean(deltaC)
        ? "参数建议：若只做一档，2.5×ATR 的收益差略好，但触发率偏低；更稳妥的是先上 C 的低门槛档（+1R 后 1.8×ATR）再做 A/B 对照。"
        : "参数建议：两套参数的净收益差都接近 0，不建议直接上线；先把 C 的第一档门槛从 +1R 降到 +0.5R 再做一轮统计。";

    const report = [
      "# 移动止损改造前置统计（涨停低吸 V2.1）",
      "",
      `> 分支：analysis/trailing-stop-precheck ｜ 基线：main a6519fa ｜ 运行：\`bun scripts/dev/trailing-stop-precheck.ts\` ｜ 数据截止：${dates[dates.length - 1]}`,
      "> 只读统计：未改策略代码，未碰 prisma/schema/migration/.env，未合并 main。",
      "",
      "## 1. 口径与样本",
      "",
      `- 样本：T 日 \`LimitUp\` 封板股（${FIRST_T} 起，涨停池实际起始日），剔除 ST / T 日一字板 / 无法确认涨停价 / 历史或未来 5 日行情缺失；T+1 开盘落在 C2 区间且通过 C2 二次校验才计入。`,
      `- C1 封成比字段在库中仅 ${dates[dates.length - 1] >= "2026-11-05" ? "2026-11-05 起" : "部分日期"}可用；不可评级样本按 B 档参数（alpha=0.15、beta=0.80）执行，单独报告真实可评级子集。`,
      `- ATR：Wilder ATR14（与 C1 同公式），TR 使用日线 high/low 与 \`DailyStock.prevClose\`，避免日线缺口错配前收；σ = clamp(ATR14/close, 0.02, 0.08)；T+1 开仓校验沿用仓库 C2 口径（使用 T+1 ATR14，存在事后口径限制）。`,
      `- 成交：T+1 开盘买入；T+1 只记账不卖出，收盘破 S 则 T+2 开盘卖；此后止损/破位均按次日开盘成交（末日用收盘代理并单独计数）。止盈按 C3 原代理价成交。`,
      `- 时间退出：A 为 T+2 收盘；B/C 为盈利段启用吊灯后的最长 T+5 收盘；T+2 一字涨停延长至首个非一字日开盘，T+5 仍一字则收盘强平。`,
      `- B：有效止损 \`max(S, HWM − 2.5×ATR)\`（盈利段启用）。C：收盘确认 +1R→1.8×ATR、+2R→1.3×ATR、+3R→1.0×ATR，\`max(S, trail)\` 且 trail 只上移；HWM 仅含 T+1 起持仓期（T+1 当日 high 含开盘买入前部分，按日线不可再细分）。`,
      `- 净收益已扣双边费用 0.1 个百分点；最大单笔亏损为净收益最小值；MFE 回吐 = max(0, 持仓期 MFE − 实际毛收益)，单位：entry 的百分点。`,
      "",
      "### 样本漏斗",
      "",
      markDownTable(["步骤", "笔数"], funnel.map(([k, v]) => [k, String(v)])),
      "",
      `剔除明细：ST ${skipped.st} / T 日一字 ${skipped.oneWordT} / 涨停价不符 ${skipped.badRate} / 行情缺失 ${skipped.missingBars} / ATR 缺失 ${skipped.atr} / C2 SKIP ${skipped.c2} / T+1 未成交或二次 SKIP ${skipped.noFill} / 其他 ${skipped.badC3}。`,
      `配对样本 ${n} 笔；A 中原执行未产生成交价而用 T+5 收盘代理 ${unresolved} 笔。样本不足的分层统一标注「样本薄」（n<${THIN_N}）。`,
      "",
      "## 2. 统计① 触发率普查",
      "",
      markDownTable(["规则", "样本", "execTarget 触发", "固定止损", "移动止损", "时间平仓"], categoryRows),
      "",
      `核心答案：B 移动止损触发 ${trailB} 笔（${pct1(bShare)}%），C 移动止损触发 ${trailC} 笔（${pct1(cShare)}%）。`,
      `${bShare < 10 && cShare < 10 ? "两者均低于 10%，移动止损只服务少数延长持有场景。" : "至少一套规则的触发占比达到 10%，需要结合逐笔收益差判断。"}`,
      "",
      "## 3. 统计② 逐笔平行模拟（同一 entry）",
      "",
      markDownTable(["规则", "笔数", "平均净收益%", "净收益中位数%", "胜率%", "平均持有交易日", "最大单笔亏损%", "盈利单平均 MFE 回吐(百分点)"], metricRows),
      "",
      "### 配对差异（A 为基准）",
      "",
      markDownTable(["对比项", "涉及笔数", "均值(百分点/笔)", "中位数", "改善/恶化笔数"], pairedRows),
      "",
      `- C 相对 A 的回吐改善合计 ${pct1(givebackSaved)} 个百分点（${givebackSavedN} 笔，受影响单笔平均 ${pct2(givebackSaved / Math.max(1, givebackSavedN))}）；提前卖出造成的利润损失合计 ${pct1(earlyLoss)} 个百分点（${earlyLossN} 笔，受影响单笔平均 ${pct2(earlyLoss / Math.max(1, earlyLossN))}）。总量上${givebackSaved > earlyLoss ? "回吐改善更大" : "提前卖出损失更大"}；按受影响单笔比较${givebackSaved / Math.max(1, givebackSavedN) > earlyLoss / Math.max(1, earlyLossN) ? "回吐改善更大" : "提前卖出损失更大"}。`,
      `- B 与 A 的平均净收益差 ${pct2(mean(deltaB))} 个百分点；C 与 A 的平均净收益差 ${pct2(mean(deltaC))} 个百分点。`,
      "",
      "### σ 分层（按 T+1 σ 固定阈值）",
      "",
      markDownTable(strataHeaders, sigmaRows),
      "",
      "### 连板高度分层（LimitUp.boardCount）",
      "",
      markDownTable(strataHeaders, boardRows),
      "",
      "### C1 真实可评级子集（数据仅 2026-11-05 起）",
      "",
      markDownTable(["子集", "A 净收益%", "C 净收益%", "C−A 百分点", "C 移动止损触发占比"], strictRows),
      "",
      "## 4. 结论与参数建议",
      "",
      `- ${verdict}`,
      `- ${paramAdvice}`,
      `- 分层异质性：${sigmaRows.map((r) => `${r[0]} C−A ${r[3]} 个百分点`).join("；")}；${boardRows.map((r) => `${r[0]} C−A ${r[3]} 个百分点`).join("；")}。`,
      `- 数据限制：涨停池 C1/QoS 字段覆盖不足一年且集中在最近一个月；B/C 的 T+2 后持有依赖 T+3~T+5 日线，未考虑盘中出现顺序；一字跌停排队按首日开盘/末日收盘代理；结论仅对这批样本有效。`,
      "",
      "## 5. 复现命令与红线",
      "",
      "```bash",
      "bun scripts/dev/trailing-stop-precheck.ts",
      "bunx tsc --noEmit",
      "bun run scripts/dev/test-c3.ts",
      "bun run scripts/dev/test-c4.ts",
      "```",
      "",
      "> 脚本只执行 SELECT；未改动 src/ 策略代码、prisma/schema/migration/.env；分支不合并 main。",
      "",
    ].join("\n");

    const outPath = resolve(ROOT, "docs/trailing-stop-precheck-report.md");
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, report, "utf8");
    console.log(`samples=${n} A=${JSON.stringify(sumA.categories)} B=${JSON.stringify(sumB.categories)} C=${JSON.stringify(sumC.categories)}`);
    console.log(`deltaB=${pct2(mean(deltaB))} deltaC=${pct2(mean(deltaC))} givebackSaved=${pct1(givebackSaved)} earlyLoss=${pct1(earlyLoss)}`);
    console.log(`report=${outPath}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("[trailing-stop-precheck] FAILED", error);
  process.exitCode = 1;
});
