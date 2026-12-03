/**
 * V2.1 C3：T+1 收盘后生成四分支计划，T+2（必要时顺延到 T+5）执行。
 *
 * 分支优先级（buildC3Plan）：
 *   ① close1 ≤ S                → STOP_BROKEN（恐慌分支）
 *   ② close1 = T+1 涨停价        → CONTINUATION
 *   ③ close1 > open1            → BULLISH_UNSEALED
 *   ④ 其余                       → BEARISH_RECOVERED
 *   σ1 = clamp(ATR14(T+1)/close1, 0.02, 0.08)
 *
 * 执行优先级（evaluateC3Execution）：
 *   1. T+2 一字涨停：持有，后续首个非一字日开盘退出；T+5 仍一字则 T+5 收盘（假设成交）。
 *   2. T+2 一字跌停（任何分支）：按跌停价排队，只有后续出现明确成交证据才记成交。
 *      一字跌停当天卖不出去，不能按开盘价止损成交。
 *   3. 恐慌分支：开盘 > PanicFloor 开盘退出；否则 09:45 前反抽挂单有成交证据按挂单价；
 *      否则 09:45 市价（日线只能用 close 代理，已标注）。
 *   4. 其余分支：③开盘 ≥ entry 保本卖 → 开盘 ≥ TP2 止盈 → 开盘 ≤ SL_T2 止损 →
 *      盘中触 SL（双触发按 SL 优先保守代理）→ 盘中触 TP → 收盘代理。
 *
 * 价格口径：涨跌停判定默认按不复权价精确到分（"exact"）。传入前复权序列时用 "adjusted"。
 */
import { deriveSigma } from "./limitUpPlaybookC1";
import { isAtLimitPrice, type LimitMatchMode } from "@/lib/market/rules";

export type C3Branch = "CONTINUATION" | "BULLISH_UNSEALED" | "BEARISH_RECOVERED" | "STOP_BROKEN";

export interface C3PlanInput {
  entry: number;
  stopS: number;
  open1: number;
  close1: number;
  low1: number;
  atr14T1: number;
  limitUp1: number;
}

export interface C3Plan {
  branch: C3Branch;
  entry: number;
  close1: number;
  sigma1: number;
  execTarget: number | null;
  slT2: number | null;
  panicFloor: number | null;
  reboundExit: number | null;
  intradayStopRecovered: boolean;
}

const allFinite = (...values: number[]) => values.every(Number.isFinite);
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const sameCent = (a: number, b: number) => Math.round(a * 100) === Math.round(b * 100);

export function buildC3Plan(input: C3PlanInput): C3Plan {
  const { entry, stopS, open1, close1, low1, atr14T1, limitUp1 } = input;
  if (!allFinite(entry, stopS, open1, close1, low1, atr14T1, limitUp1) || entry <= 0 || stopS <= 0 ||
      close1 <= 0 || atr14T1 <= 0 || limitUp1 <= 0 || stopS >= entry) {
    throw new Error("C3 输入无效");
  }
  const sigma1 = deriveSigma(atr14T1, close1);
  if (sigma1 === null) throw new Error("无法计算 sigma1");
  const intradayStopRecovered = low1 <= stopS && close1 > stopS;

  let branch: C3Branch;
  let execTarget: number | null;
  let slT2: number | null;
  if (close1 <= stopS) {
    branch = "STOP_BROKEN";
    execTarget = null;
    slT2 = null;
  } else if (sameCent(close1, limitUp1)) {
    branch = "CONTINUATION";
    execTarget = round2(close1 * (1 + sigma1));
    slT2 = round2(Math.max(close1 * (1 - sigma1), entry * 0.995));
  } else if (close1 > open1) {
    branch = "BULLISH_UNSEALED";
    execTarget = round2(Math.max(close1 * (1 + 0.6 * sigma1), entry * (1 + 1.5 * sigma1)));
    slT2 = round2(Math.max(close1 * (1 - 0.8 * sigma1), entry * 0.995));
  } else {
    branch = "BEARISH_RECOVERED";
    execTarget = round2(Math.max(entry * 1.005, close1 * (1 + 0.5 * sigma1)));
    slT2 = round2(stopS);
  }

  const panic = branch === "STOP_BROKEN";
  return {
    branch, entry: round2(entry), close1: round2(close1), sigma1, execTarget, slT2,
    panicFloor: panic ? round2(close1 - 0.35 * atr14T1) : null,
    reboundExit: panic ? round2(Math.min(stopS, close1 + 0.3 * atr14T1)) : null,
    intradayStopRecovered,
  };
}

export interface C3DailyBar {
  date: string; open: number; high: number; low: number; close: number;
  previousClose: number; limitRate: number;
  reboundFilled?: boolean; reboundFillPrice?: number | null; reboundFillTime?: string | null;
  downQueueFilled?: boolean; downQueueFillPrice?: number | null;
}

export type C3ExitReason =
  | "ONE_WORD_UP_HOLD" | "ONE_WORD_DOWN_QUEUE" | "PANIC_OPEN_EXIT" | "PANIC_REBOUND_EXIT"
  | "PANIC_0945_MARKET_EXIT" | "OPEN_TP" | "OPEN_SL" | "OPEN_BREAKEVEN" | "INTRADAY_SL_FIRST_PROXY"
  | "INTRADAY_TP" | "CLOSE_PROXY" | "FORCED_T5_CLOSE";

export interface C3Execution {
  status: "EXITED" | "HOLDING" | "QUEUED";
  reason: C3ExitReason;
  exitPrice: number | null;
  exitDate: string | null;
  extendedHold: boolean;
  sampleGroup: "T2_CLOSE_SAMPLE" | "EXTENDED_HOLD" | "NOT_T2_CLOSE";
  reportLabel: string;
  trace: string[];
}

function validBarRefs(b: C3DailyBar) {
  return allFinite(b.previousClose, b.limitRate) && b.previousClose > 0 && b.limitRate > 0;
}
/** 一字涨停：开盘与最低价都在涨停价。 */
function isOneWordUp(b: C3DailyBar, mode: LimitMatchMode) {
  return validBarRefs(b) && isAtLimitPrice(b.open, b.previousClose, b.limitRate, 1, mode) &&
    isAtLimitPrice(b.low, b.previousClose, b.limitRate, 1, mode);
}
/** 一字跌停：开盘与最高价都在跌停价。 */
function isOneWordDown(b: C3DailyBar, mode: LimitMatchMode) {
  return validBarRefs(b) && isAtLimitPrice(b.open, b.previousClose, b.limitRate, -1, mode) &&
    isAtLimitPrice(b.high, b.previousClose, b.limitRate, -1, mode);
}

function exited(reason: C3ExitReason, price: number, date: string, label: string): C3Execution {
  return {
    status: "EXITED", reason, exitPrice: round2(price), exitDate: date, extendedHold: false,
    sampleGroup: "T2_CLOSE_SAMPLE", reportLabel: label, trace: [],
  };
}

/** 一字跌停排队：只有出现明确成交证据才记成交，否则保持 QUEUED，不假定成交。 */
function queueAtLimitDown(days: C3DailyBar[], branch: C3Branch, mode: LimitMatchMode): C3Execution {
  const trace = [`T+2 一字跌停（分支 ${branch}）：跌停价排队，当日无法按开盘价成交`];
  for (let n = 0; n < days.length; n++) {
    const d = days[n];
    if (d.downQueueFilled === true && d.downQueueFillPrice !== null && d.downQueueFillPrice !== undefined) {
      return {
        status: "EXITED", reason: "ONE_WORD_DOWN_QUEUE", exitPrice: round2(d.downQueueFillPrice),
        exitDate: d.date, extendedHold: true, sampleGroup: "NOT_T2_CLOSE",
        reportLabel: "跌停价排队，后续交易日有明确成交证据", trace,
      };
    }
    if (n > 0) trace.push(isOneWordDown(d, mode) ? "后续仍一字跌停，继续排队" : "后续未提供排队成交证据，仍按未成交顺延");
  }
  return {
    status: "QUEUED", reason: "ONE_WORD_DOWN_QUEUE", exitPrice: null, exitDate: null,
    extendedHold: true, sampleGroup: "NOT_T2_CLOSE",
    reportLabel: "跌停价排队顺延；无明确成交证据不假定成交", trace,
  };
}

export function evaluateC3Execution(
  plan: C3Plan, days: C3DailyBar[], priceMode: LimitMatchMode = "exact",
): C3Execution {
  if (!days.length) throw new Error("缺少 T+2 日线");
  const b = days[0];
  if (!allFinite(b.open, b.high, b.low, b.close, b.previousClose, b.limitRate) || b.open <= 0 ||
      b.high < b.low || b.previousClose <= 0 || b.limitRate <= 0) {
    throw new Error("T+2 OHLC 无效");
  }

  // 1. T+2 一字涨停优先于其它一切退出。
  if (isOneWordUp(b, priceMode)) {
    const trace = ["T+2 一字涨停优先，持有至后续开盘"];
    for (let n = 1; n < Math.min(days.length, 4); n++) {
      const d = days[n];
      if (isOneWordUp(d, priceMode)) {
        trace.push(`T+${n + 2} 仍一字，继续持有`);
        continue;
      }
      return {
        ...exited("ONE_WORD_UP_HOLD", d.open, d.date, "延长持有：后续开盘退出"),
        extendedHold: true, sampleGroup: "EXTENDED_HOLD", trace,
      };
    }
    if (days.length >= 4) {
      const d = days[3];
      return {
        status: "EXITED", reason: "FORCED_T5_CLOSE", exitPrice: round2(d.close), exitDate: d.date,
        extendedHold: true, sampleGroup: "EXTENDED_HOLD",
        reportLabel: "T+5 收盘市价委托，回测假设必成交", trace,
      };
    }
    return {
      status: "HOLDING", reason: "ONE_WORD_UP_HOLD", exitPrice: null, exitDate: null,
      extendedHold: true, sampleGroup: "EXTENDED_HOLD", reportLabel: "等待 T+3 至 T+5 开盘数据", trace,
    };
  }

  // 2. 一字跌停：所有分支都卖不出，统一排队。
  if (isOneWordDown(b, priceMode)) return queueAtLimitDown(days, plan.branch, priceMode);

  // 3. 恐慌分支。
  if (plan.branch === "STOP_BROKEN") {
    if (plan.panicFloor === null || plan.reboundExit === null) throw new Error("Panic 参数缺失");
    if (b.open > plan.panicFloor) return exited("PANIC_OPEN_EXIT", b.open, b.date, "PanicFloor 上方，开盘退出");
    if (b.reboundFilled === true && b.reboundFillPrice !== null && b.reboundFillPrice !== undefined &&
        b.reboundFillTime && b.reboundFillTime <= "09:45") {
      return exited("PANIC_REBOUND_EXIT", b.reboundFillPrice, b.date, "09:45 前反抽挂单有成交证据");
    }
    return exited("PANIC_0945_MARKET_EXIT", b.close, b.date,
      "09:45 未成交强制市价；日线 close 仅为价格代理，非真实 09:45 成交价");
  }

  // 4. 其余三个分支。
  if (plan.execTarget === null || plan.slT2 === null) throw new Error("TP2/SL_T2 缺失");
  if (plan.branch === "BEARISH_RECOVERED" && b.open >= plan.entry) {
    return exited("OPEN_BREAKEVEN", b.open, b.date, "分支③开盘不低于 entry，开盘保本卖");
  }
  if (b.open >= plan.execTarget) return exited("OPEN_TP", b.open, b.date, "开盘止盈");
  if (b.open <= plan.slT2) return exited("OPEN_SL", b.open, b.date, "开盘止损");
  const hitStop = b.low <= plan.slT2;
  const hitTarget = b.high >= plan.execTarget;
  if (hitStop) {
    return exited("INTRADAY_SL_FIRST_PROXY", plan.slT2, b.date,
      hitTarget ? "日线双触发按 SL 优先保守代理，不代表真实盘中顺序" : "盘中触发 SL_T2");
  }
  if (hitTarget) return exited("INTRADAY_TP", plan.execTarget, b.date, "盘中触发 TP2");
  return exited("CLOSE_PROXY", b.close, b.date, "日终平仓近似，非 14:45 实价");
}

export function summarizeC3Executions(plans: C3Plan[], executions: C3Execution[]) {
  const reasons: Record<string, number> = {};
  for (const e of executions) reasons[e.reason] = (reasons[e.reason] ?? 0) + 1;
  return {
    t2CloseSamples: executions.filter((e) => e.sampleGroup === "T2_CLOSE_SAMPLE").length,
    extendedHoldSamples: executions.filter((e) => e.sampleGroup === "EXTENDED_HOLD").length,
    intradayStopRecovered: plans.filter((p) => p.branch === "BEARISH_RECOVERED" && p.intradayStopRecovered).length,
    dualTriggerConservativeProxy: executions.filter((e) =>
      e.reason === "INTRADAY_SL_FIRST_PROXY" && e.reportLabel.includes("双触发")).length,
    exitsByReason: reasons,
  };
}
