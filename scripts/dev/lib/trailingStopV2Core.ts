/**
 * 移动止损第二轮：样本构建 + 逐笔平行模拟 + 报告（纯函数，不连数据库）。
 * 由 scripts/dev/trailing-stop-v2.ts（读库）和 scripts/dev/test-trailing-stop-v2.ts（合成数据）调用。
 *
 * 样本与执行口径沿用第一轮 scripts/dev/trailing-stop-precheck.ts（analysis/trailing-stop-precheck@61002e6），
 * 只是把调用改成 main 上的 C2/C3 新签名。差异见 docs/trailing-stop-v2-design.md §6。
 */
import {
  deriveSigma,
  scoreSealQualityBatch,
  type SealQualityGrade,
} from "../../../src/backtest/limitUpPlaybookC1";
import { buildC2Plan, evaluateC2Open, isOneWordLimitUp } from "../../../src/backtest/limitUpPlaybookC2";
import {
  buildC3Plan,
  evaluateC3Execution,
  type C3DailyBar,
  type C3Plan,
} from "../../../src/backtest/limitUpPlaybookC3";
import { limitPctOf, round2 } from "../../../src/lib/market/rules";
import {
  isOneWordDown,
  nextSellableOpen,
  runTrail,
  type TrailBar,
  type TrailParams,
} from "./trailingStop";

export const HIST_LOOKBACK = 30;
export const FORWARD_DAYS = 5; // T+1..T+5
export const LAST = FORWARD_DAYS - 1; // forward 下标：0=T+1 … 4=T+5
export const COST_PCT = 0.1;
export const THIN_N = 30;

// ───────────────────────── 输入行 ─────────────────────────
export type LimitRow = {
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
export type DailyRow = {
  tradeDate: string;
  stockCode: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number | null;
};

// ───────────────────────── 样本 ─────────────────────────
export type Bar = TrailBar;

export type Sample = {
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
  /** T+1..T+5，atr 为各日收盘时可得的 ATR14（缺失时回填 T+1 ATR，与第一轮一致）。 */
  forward: Bar[];
  limitRate: number;
};

export type EntryAtrMode = "T1" | "T";

export interface BuildResult {
  samples: Sample[];
  funnel: Array<[string, number]>;
  skipped: Record<string, number>;
}

const near = (a: number, b: number, eps = 0.001) => Math.abs(a - b) <= eps;

/** Wilder ATR14（与第一轮 / C1 同公式），TR 用 prevClose。 */
export function wilderAtr14(bars: Array<{ high: number; low: number; prevClose: number }>): number | null {
  if (bars.length < 15) return null;
  const trs = bars.map((b) => Math.max(b.high - b.low, Math.abs(b.high - b.prevClose), Math.abs(b.low - b.prevClose)));
  if (trs.some((v) => !Number.isFinite(v))) return null;
  let atr = trs.slice(0, 14).reduce((s, v) => s + v, 0) / 14;
  for (let i = 14; i < trs.length; i++) atr = (atr * 13 + trs[i]) / 14;
  return Number.isFinite(atr) ? atr : null;
}

/**
 * 与第一轮相同的样本漏斗。entryAtr="T1"（默认，复现第一轮 2516 笔）：T+1 开盘校验用 ATR14(T+1)/σ(T+1)，
 * 含当日高低点，属事后口径；"T"：用 T 日值（main 上 evaluateC2Open 的默认口径，无前视）。
 */
export function buildSamples(
  dates: string[],
  firstT: string,
  lastT: string,
  limitRows: LimitRow[],
  barRows: DailyRow[],
  entryAtr: EntryAtrMode = "T1",
): BuildResult {
  const funnel: Array<[string, number]> = [];
  const dateIndex = new Map(dates.map((d, i) => [d, i]));
  const rows = limitRows.filter((r) => r.tradeDate.slice(0, 10) >= firstT && r.tradeDate.slice(0, 10) <= lastT);
  funnel.push([`T 日涨停池（${firstT} ~ ${lastT}）`, rows.length]);

  const namesByCode = new Map(rows.map((r) => [r.stockCode, r.stockName]));
  const barsByCode = new Map<string, Map<string, Bar>>();
  const sorted = [...barRows].sort((a, b) => (a.stockCode === b.stockCode
    ? String(a.tradeDate).localeCompare(String(b.tradeDate))
    : a.stockCode.localeCompare(b.stockCode)));
  let prevCode = "";
  let prevCloseRun: number | null = null;
  for (const r of sorted) {
    if (r.stockCode !== prevCode) { prevCode = r.stockCode; prevCloseRun = null; }
    const m = barsByCode.get(r.stockCode) ?? new Map<string, Bar>();
    const date = String(r.tradeDate).slice(0, 10);
    m.set(date, {
      date, open: r.open, high: r.high, low: r.low, close: r.close,
      prevClose: r.prevClose ?? prevCloseRun ?? r.close,
      limitRate: limitPctOf(r.stockCode, namesByCode.get(r.stockCode) ?? "") / 100,
      atr: NaN,
    });
    barsByCode.set(r.stockCode, m);
    prevCloseRun = r.close;
  }
  const atrAt = (byDate: Map<string, Bar>, idx: number): number | null => {
    if (idx < 14) return null;
    const w: Bar[] = [];
    for (let k = 14; k >= 0; k--) {
      const b = byDate.get(dates[idx - k]);
      if (!b) return null;
      w.push(b);
    }
    return wilderAtr14(w);
  };

  const scored = scoreSealQualityBatch(rows.map((r) => ({
    stockCode: r.stockCode, sealAmount: r.sealAmount ?? null, floatMarketCap: r.floatMarketCap ?? null,
    openCount: r.openCount ?? null, firstSealTime: r.firstLimitTime ?? null, amount: r.amount ?? null,
  })));
  funnel.push(["C1 可评级（真实 sealAmount / 首封时间齐全）", scored.results.filter((r) => !r.skip).length]);

  const skipped = { st: 0, oneWordT: 0, badRate: 0, missingBars: 0, atr: 0, c2: 0, noFill: 0, badC3: 0 };
  const samples: Sample[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.stockName.includes("ST")) { skipped.st++; continue; }
    const idx = dateIndex.get(r.tradeDate.slice(0, 10));
    if (idx === undefined || idx < HIST_LOOKBACK || idx + FORWARD_DAYS >= dates.length) { skipped.missingBars++; continue; }
    const byDate = barsByCode.get(r.stockCode) ?? new Map<string, Bar>();
    const needed = [0, -1, 1, 2, 3, 4, 5].map((off) => byDate.get(dates[idx + off]));
    if (needed.some((b) => !b)) { skipped.missingBars++; continue; }
    const [t0, , ...fwd0] = needed as Bar[];
    let rate = limitPctOf(r.stockCode, r.stockName) / 100;
    if (!near(round2(t0.prevClose * (1 + rate)), r.limitPrice, 0.011)) {
      rate = r.changePct > 25 ? 0.3 : r.changePct > 15 ? 0.2 : 0.1;
    }
    if (!near(round2(t0.prevClose * (1 + rate)), r.limitPrice, 0.011)) { skipped.badRate++; continue; }
    if (isOneWordLimitUp(t0.open, t0.low, t0.prevClose, rate)) { skipped.oneWordT++; continue; }
    const atrT = atrAt(byDate, idx);
    const sigmaT = deriveSigma(atrT, t0.close);
    if (atrT === null || sigmaT === null) { skipped.atr++; continue; }
    const c1 = scored.results[i];
    const grade: SealQualityGrade = c1.skip ? "B" : c1.grade;
    const plan2 = buildC2Plan({
      closeT: t0.close, lowT: t0.low, openT: t0.open, previousClose: t0.prevClose,
      limitRate: rate, sigma: sigmaT, atr14: atrT, grade,
    });
    if (plan2.status !== "READY") { skipped.c2++; continue; }
    const t1 = fwd0[0];
    const atr1 = atrAt(byDate, idx + 1);
    const sigma1 = deriveSigma(atr1, t1.close);
    if (atr1 === null || sigma1 === null) { skipped.atr++; continue; }
    const openEval = entryAtr === "T1"
      ? evaluateC2Open(plan2, t1.open, { sigma: sigma1, atr14: atr1 })
      : evaluateC2Open(plan2, t1.open);
    if (openEval.status !== "BUY" || openEval.entry === null || openEval.stop === null) { skipped.noFill++; continue; }
    const entry = openEval.entry;
    const stopS = openEval.stop;
    if (!(stopS > 0 && stopS < entry)) { skipped.badC3++; continue; }
    const plan = buildC3Plan({
      entry, stopS, open1: t1.open, close1: t1.close, low1: t1.low,
      atr14T1: atr1, limitUp1: round2(t0.close * (1 + rate)),
    });
    const forward: Bar[] = fwd0.map((b, off) => ({ ...b, limitRate: rate, atr: atrAt(byDate, idx + 1 + off) ?? atr1 }));
    samples.push({
      code: r.stockCode, name: r.stockName, tDate: t0.date, t1Date: t1.date,
      grade, c1Available: !c1.skip, sigmaT, sigma1, boardCount: r.boardCount,
      entry, stopS, R: entry - stopS, execTarget: plan.execTarget ?? round2(entry * 1.02),
      plan, forward, limitRate: rate,
    });
  }
  funnel.push(["T+1 开盘落入 C2 区间并完成买入（最终配对样本）", samples.length]);
  return { samples, funnel, skipped };
}

// ───────────────────────── 成交记录 ─────────────────────────
export type Category = "TARGET" | "FIXED_SL" | "TRAIL_SL" | "TIME";

export type Trade = {
  category: Category;
  reason: string;
  exitIdx: number;
  grossPct: number;
  netPct: number;
  holdDays: number;
  mfePct: number;
  givebackPctPoints: number;
  /** 进入第二段（移动止损）管理。 */
  activated: boolean;
  /** 第二段内由止损线（吊灯或保本下限）卖出。 */
  trailExit: boolean;
  /** 第二段内由保本下限（未被吊灯抬高）卖出。 */
  floorExit: boolean;
  /** P 方案：execTarget 处只卖出一部分。 */
  partial: boolean;
};

export function makeTrade(s: Sample, exitIdx: number, price: number, category: Category, reason: string): Trade {
  const grossPct = ((price - s.entry) / s.entry) * 100;
  const mfeHigh = Math.max(...s.forward.slice(0, exitIdx + 1).map((b) => b.high));
  const mfePct = ((mfeHigh - s.entry) / s.entry) * 100;
  return {
    category, reason, exitIdx, grossPct, netPct: grossPct - COST_PCT, holdDays: exitIdx,
    mfePct, givebackPctPoints: Math.max(0, mfePct - grossPct),
    activated: false, trailExit: false, floorExit: false, partial: false,
  };
}

/** A 基线里需要识别的路径类型：只有这三类会被第二段接管，其余路径所有方案与 A 完全相同。 */
export type BaselineKind = "T2_CLOSE" | "ONE_WORD_HOLD" | "T2_TARGET" | "OTHER";

export interface BaselineResult {
  trade: Trade;
  kind: BaselineKind;
  c3Reason: string;
  unresolved: boolean;
}

/** A：V2.1 现状（与第一轮 runBaseline 相同，调用改为 main 上的 C3）。 */
export function runBaseline(s: Sample): BaselineResult {
  const fw = s.forward;
  if (s.plan.branch === "STOP_BROKEN") {
    const t2 = fw[1];
    if (isOneWordDown(t2)) {
      const sell = nextSellableOpen(fw, 2, LAST);
      return {
        trade: makeTrade(s, sell.idx, sell.price, "FIXED_SL", "一字跌停排队：非一字首日开盘/末日收盘代理"),
        kind: "OTHER", c3Reason: "ONE_WORD_DOWN_QUEUE", unresolved: sell.queued && isOneWordDown(fw[sell.idx]),
      };
    }
    return { trade: makeTrade(s, 1, t2.open, "FIXED_SL", "T+1 收盘破 S，T+2 开盘卖出"), kind: "OTHER", c3Reason: "STOP_BROKEN_T2_OPEN", unresolved: false };
  }
  const days: C3DailyBar[] = fw.slice(1).map((b) => ({
    date: b.date, open: b.open, high: b.high, low: b.low, close: b.close,
    previousClose: b.prevClose, limitRate: b.limitRate,
  }));
  const exec = evaluateC3Execution(s.plan, days);
  if (exec.status === "QUEUED") {
    // main 上 C3 对任何分支的 T+2 一字跌停都返回排队；回测按「非一字首日开盘 / 末日收盘」代理。
    const sell = nextSellableOpen(fw, 2, LAST);
    return {
      trade: makeTrade(s, sell.idx, sell.price, "FIXED_SL", "T+2 一字跌停排队：非一字首日开盘/末日收盘代理"),
      kind: "OTHER", c3Reason: "ONE_WORD_DOWN_QUEUE", unresolved: isOneWordDown(fw[sell.idx]),
    };
  }
  if (exec.status !== "EXITED" || exec.exitPrice === null || exec.exitDate === null) {
    return { trade: makeTrade(s, LAST, fw[LAST].close, "TIME", "T+5 收盘代理（原执行未成交）"), kind: "OTHER", c3Reason: exec.reason, unresolved: true };
  }
  const idx = fw.findIndex((b) => b.date === exec.exitDate);
  if (exec.reason === "INTRADAY_SL_FIRST_PROXY") {
    if (idx + 1 > LAST) {
      return { trade: makeTrade(s, LAST, fw[LAST].close, "FIXED_SL", "末日盘中破止损，收盘代理"), kind: "OTHER", c3Reason: exec.reason, unresolved: true };
    }
    const sell = nextSellableOpen(fw, idx + 1, LAST);
    return { trade: makeTrade(s, sell.idx, sell.price, "FIXED_SL", "盘中破固定止损，次日开盘卖出"), kind: "OTHER", c3Reason: exec.reason, unresolved: false };
  }
  let category: Category;
  switch (exec.reason) {
    case "OPEN_TP": case "INTRADAY_TP": case "OPEN_BREAKEVEN": category = "TARGET"; break;
    case "OPEN_SL": case "PANIC_OPEN_EXIT": case "PANIC_REBOUND_EXIT": case "PANIC_0945_MARKET_EXIT": case "ONE_WORD_DOWN_QUEUE":
      category = "FIXED_SL"; break;
    default: category = "TIME";
  }
  let kind: BaselineKind = "OTHER";
  if (exec.reason === "CLOSE_PROXY" && idx === 1) kind = "T2_CLOSE";
  else if (exec.reason === "ONE_WORD_UP_HOLD") kind = "ONE_WORD_HOLD";
  else if ((exec.reason === "OPEN_TP" || exec.reason === "INTRADAY_TP") && idx === 1) kind = "T2_TARGET";
  return { trade: makeTrade(s, idx, exec.exitPrice, category, exec.reason), kind, c3Reason: exec.reason, unresolved: false };
}

// ───────────────────────── 第二段（新方案）─────────────────────────
export interface StageTwoParams {
  /** 激活门槛：收盘浮盈 ≥ a × ATR（ATR 为激活日 ATR14）。只用于 E（T+2 时间退出点）。 */
  a: number;
  trail: TrailParams;
  /** 激活后止损下限抬到净成本保本价 entry×(1+COST)。 */
  breakeven: boolean;
}

function floorOf(s: Sample, breakeven: boolean): number {
  const base = s.plan.slT2 ?? s.stopS;
  return breakeven ? Math.max(base, s.entry * (1 + COST_PCT / 100)) : base;
}

function trailTrade(s: Sample, activationIdx: number, hwm0: number, p: StageTwoParams, label: string): Trade {
  const ex = runTrail({ bars: s.forward, activationIdx, lastIdx: LAST, floor: floorOf(s, p.breakeven), hwm0, params: p.trail });
  const isStop = ex.reason === "TRAIL_SL" || ex.reason === "FLOOR_SL" || ex.reason === "QUEUED_PROXY";
  const t = makeTrade(s, ex.exitIdx, ex.exitPrice, isStop ? "TRAIL_SL" : "TIME", `${label}:${ex.reason}`);
  t.activated = true;
  t.trailExit = isStop;
  t.floorExit = ex.reason === "FLOOR_SL";
  return t;
}

const hwmThrough = (s: Sample, idx: number) => Math.max(...s.forward.slice(0, idx + 1).map((b) => b.high));

/** E：T+2 本该按时间收盘平仓、且收盘浮盈 ≥ a×ATR → 不卖，转入移动止损，最长 T+5。 */
export function runE(s: Sample, base: BaselineResult, p: StageTwoParams): Trade {
  if (base.kind !== "T2_CLOSE") return base.trade;
  const b2 = s.forward[1];
  if (!(b2.close - s.entry >= p.a * b2.atr)) return base.trade;
  return trailTrade(s, 1, hwmThrough(s, 1), p, "E");
}

/** O：一字涨停延长持有，原规则在首个非一字日开盘卖；改为从最后一个一字日收盘起移动止损管理。 */
export function runO(s: Sample, base: BaselineResult, p: StageTwoParams): Trade {
  if (base.kind !== "ONE_WORD_HOLD") return base.trade;
  const j = base.trade.exitIdx; // 首个非一字日
  return trailTrade(s, j - 1, hwmThrough(s, j - 1), p, "O");
}

/** P（gemini 分歧验证）：T+2 达到 execTarget 时只卖 f，剩余 1−f 转入移动止损，最长 T+5。 */
export function runP(s: Sample, base: BaselineResult, p: StageTwoParams, sellFrac: number): Trade {
  if (base.kind !== "T2_TARGET") return base.trade;
  const rest = trailTrade(s, 1, hwmThrough(s, 1), p, "P");
  const a = base.trade;
  const gross = sellFrac * a.grossPct + (1 - sellFrac) * rest.grossPct;
  const mfe = Math.max(a.mfePct, rest.mfePct);
  return {
    ...rest,
    reason: `P${sellFrac}:${rest.reason}`,
    grossPct: gross,
    netPct: gross - COST_PCT,
    mfePct: mfe,
    givebackPctPoints: Math.max(0, mfe - gross),
    partial: true,
  };
}

/** 「纯延长持有」对照（无吊灯，只有 floor）：用于把移动止损本身的贡献和「多拿几天」分开。 */
export const holdOnly = (p: StageTwoParams): StageTwoParams => ({ ...p, trail: { ...p.trail, k: Infinity, bufferSigmaMult: 0 } });

// ───────────────────────── 第一轮规则复刻（归因用）─────────────────────────
/**
 * 逐行复刻第一轮 runTrailing（B=2.5×ATR、C=分段），mode 带 0 表示「同样的结构改动但不启用吊灯」，
 * 用来拆出第一轮 +0.22/+0.23pp 里有多少来自移动止损本身。
 */
export function runRound1(s: Sample, mode: "B" | "C" | "B0" | "C0"): Trade {
  const { forward, entry, stopS, R, execTarget, limitRate } = s;
  let stop = stopS;
  let trailActive = false;
  let hwm = forward[0].high;
  let pending = false;
  const kFor = (profitR: number): number | null => {
    if (mode === "B0" || mode === "C0") return null;
    if (mode === "B") return profitR > 0 ? 2.5 : null;
    if (profitR >= 3) return 1.0;
    if (profitR >= 2) return 1.3;
    if (profitR >= 1) return 1.8;
    return null;
  };
  const cat = (): Category => (trailActive && stop > stopS + 1e-9 ? "TRAIL_SL" : "FIXED_SL");
  for (let i = 1; i < forward.length; i++) {
    const bar = forward[i];
    if (isOneWordLimitUp(bar.open, bar.low, bar.prevClose, limitRate) && i < forward.length - 1) {
      hwm = Math.max(hwm, bar.high);
      continue;
    }
    if (pending || bar.open <= stop) return makeTrade(s, i, bar.open, cat(), pending ? "收盘破位，次日开盘卖出" : "开盘跳空穿越有效止损");
    if (bar.open >= execTarget) return makeTrade(s, i, bar.open, "TARGET", "开盘达到 execTarget");
    if (s.plan.branch === "BEARISH_RECOVERED" && bar.open >= entry) return makeTrade(s, i, bar.open, "TARGET", "保本触发");
    hwm = Math.max(hwm, bar.high);
    if (bar.low <= stop) pending = true;
    else if (bar.high >= execTarget) return makeTrade(s, i, execTarget, "TARGET", "盘中达到 execTarget");
    if (pending && i === forward.length - 1) return makeTrade(s, i, bar.close, cat(), "末日收盘破位代理");
    if (i === 1 && bar.close <= entry) return makeTrade(s, i, bar.close, "TIME", "T+2 未在盈利段，收盘平仓");
    if (i === forward.length - 1) return makeTrade(s, i, bar.close, "TIME", "T+5 时间上限收盘平仓");
    const atr = forward[i].atr;
    const k = kFor((bar.close - entry) / R);
    if (k !== null && Number.isFinite(atr) && atr > 0) {
      trailActive = true;
      stop = Math.max(stop, hwm - k * atr);
    }
  }
  const last = forward[forward.length - 1];
  return makeTrade(s, forward.length - 1, last.close, "TIME", "T+5 时间上限收盘平仓");
}
