/**
 * 通用移动止损引擎（日线、收盘确认、次日开盘成交）。不依赖涨停场景，任意持仓可用。
 *
 * 两段式：
 *   阶段 1（未激活）：只用调用方的固定止损，本引擎不介入。
 *   阶段 2（已激活）：有效止损 = max(floor, 历史最高价 − k×ATR)，只上移不下移。
 *     floor = 激活时的下限（调用方传入，通常为 max(原固定止损, 净成本保本价)）。
 *
 * 触发与成交（与 V2.1 回测口径一致，隔夜跳空体现在成交价里）：
 *   - 收盘价 < 有效止损 − buffer → 次日开盘卖出；
 *   - 开盘价 ≤ 有效止损 − buffer（跳空穿越）→ 当日开盘卖出；
 *   - 一字跌停日卖不出：顺延到下一个非一字跌停日开盘；窗口末日仍一字跌停 → 末日收盘代理；
 *   - 到 lastIdx 仍未触发 → lastIdx 收盘时间平仓。
 *   止损线在「当日最高价已知、收盘前」更新，再用当日收盘价判定，均为收盘时点可得信息。
 *
 * buffer：按 σ 缩放，clamp(bufferSigmaMult × σ, bufferMin, bufferMax) × 收盘价；σ = clamp(ATR/close, 0.02, 0.08)。
 */
import { isAtLimitPrice } from "../../../src/lib/market/rules";

export interface TrailBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number;
  limitRate: number;
  /** 当日收盘时可得的 ATR14（含当日）。 */
  atr: number;
}

export interface TrailParams {
  /** 吊灯距离，ATR 倍数。Infinity = 不设移动止损（只用 floor，用于「纯延长持有」对照）。 */
  k: number;
  /** buffer 的 σ 倍数；0 = 不设缓冲。 */
  bufferSigmaMult: number;
  bufferMin: number;
  bufferMax: number;
}

export interface TrailInput {
  bars: TrailBar[];
  /** 激活日下标：该日的开盘/盘中已由调用方处理，引擎从该日收盘开始接管。 */
  activationIdx: number;
  /** 最长持有到该下标收盘。 */
  lastIdx: number;
  /** 激活时的止损下限（只升不降的起点）。 */
  floor: number;
  /** 激活前已出现的最高价（含激活日）。 */
  hwm0: number;
  params: TrailParams;
}

export type TrailExitReason =
  | "TRAIL_SL"        // 有效止损高于 floor 时触发
  | "FLOOR_SL"        // 触发时有效止损仍等于 floor（保本/原止损）
  | "TIME"            // 到 lastIdx 收盘
  | "QUEUED_PROXY";   // 末日仍一字跌停，收盘代理

export interface TrailExit {
  exitIdx: number;
  exitPrice: number;
  reason: TrailExitReason;
  /** 触发判定日（收盘破位日或跳空日）。 */
  triggerIdx: number | null;
  /** 触发时的有效止损。 */
  stopAtTrigger: number | null;
  /** 每日收盘后的有效止损（下标对齐 bars，激活前为 null）。 */
  stopPath: Array<number | null>;
}

export const DEFAULT_TRAIL_PARAMS: TrailParams = {
  k: 1.5,
  bufferSigmaMult: 0.3,
  bufferMin: 0.005,
  bufferMax: 0.015,
};

export function sigmaOf(atr: number, close: number): number {
  if (!(atr > 0) || !(close > 0)) return 0.02;
  return Math.max(0.02, Math.min(0.08, atr / close));
}

export function bufferAbs(bar: TrailBar, p: TrailParams): number {
  if (!(p.bufferSigmaMult > 0)) return 0;
  const frac = Math.max(p.bufferMin, Math.min(p.bufferMax, p.bufferSigmaMult * sigmaOf(bar.atr, bar.close)));
  return frac * bar.close;
}

export function isOneWordDown(b: Pick<TrailBar, "open" | "high" | "prevClose" | "limitRate">): boolean {
  return isAtLimitPrice(b.open, b.prevClose, b.limitRate, -1) && isAtLimitPrice(b.high, b.prevClose, b.limitRate, -1);
}

export function isOneWordUp(b: Pick<TrailBar, "open" | "low" | "prevClose" | "limitRate">): boolean {
  return isAtLimitPrice(b.open, b.prevClose, b.limitRate, 1) && isAtLimitPrice(b.low, b.prevClose, b.limitRate, 1);
}

/** 只上移的吊灯止损线。 */
function ratchet(prevStop: number, hwm: number, atr: number, k: number): number {
  if (!Number.isFinite(k) || !(atr > 0)) return prevStop;
  return Math.max(prevStop, hwm - k * atr);
}

export function runTrail(input: TrailInput): TrailExit {
  const { bars, activationIdx: a, lastIdx, floor, params } = input;
  if (!(a >= 0 && a <= lastIdx && lastIdx < bars.length)) throw new Error("runTrail: 下标越界");
  if (!(floor > 0)) throw new Error("runTrail: floor 无效");
  const stopPath: Array<number | null> = bars.map(() => null);
  let hwm = Math.max(input.hwm0, bars[a].high);
  let stop = ratchet(floor, hwm, bars[a].atr, params.k);
  stopPath[a] = stop;
  const reasonOf = (s: number): TrailExitReason => (s > floor + 1e-9 ? "TRAIL_SL" : "FLOOR_SL");

  if (a === lastIdx) {
    return { exitIdx: a, exitPrice: bars[a].close, reason: "TIME", triggerIdx: null, stopAtTrigger: null, stopPath };
  }
  let pending = bars[a].close < stop - bufferAbs(bars[a], params);
  let triggerIdx: number | null = pending ? a : null;
  let stopAtTrigger: number | null = pending ? stop : null;

  for (let i = a + 1; i <= lastIdx; i++) {
    const b = bars[i];
    if (isOneWordDown(b)) {
      // 卖不出：已触发则继续排队；未触发但收盘跌破也记触发。
      if (!pending && b.close < stop - bufferAbs(b, params)) {
        pending = true;
        triggerIdx = i;
        stopAtTrigger = stop;
      }
      stopPath[i] = stop;
      if (i === lastIdx) {
        return {
          exitIdx: i, exitPrice: b.close, reason: pending ? "QUEUED_PROXY" : "TIME",
          triggerIdx, stopAtTrigger, stopPath,
        };
      }
      continue;
    }
    const trig = stop - bufferAbs(b, params);
    if (pending || b.open <= trig) {
      if (!pending) {
        triggerIdx = i;
        stopAtTrigger = stop;
      }
      stopPath[i] = stop;
      return { exitIdx: i, exitPrice: b.open, reason: reasonOf(stopAtTrigger ?? stop), triggerIdx, stopAtTrigger, stopPath };
    }
    hwm = Math.max(hwm, b.high);
    stop = ratchet(stop, hwm, b.atr, params.k);
    stopPath[i] = stop;
    if (i === lastIdx) {
      return { exitIdx: i, exitPrice: b.close, reason: "TIME", triggerIdx: null, stopAtTrigger: null, stopPath };
    }
    if (b.close < stop - bufferAbs(b, params)) {
      pending = true;
      triggerIdx = i;
      stopAtTrigger = stop;
    }
  }
  // 不可达：循环在 lastIdx 一定返回。
  const last = bars[lastIdx];
  return { exitIdx: lastIdx, exitPrice: last.close, reason: "TIME", triggerIdx, stopAtTrigger, stopPath };
}

/**
 * 「下一个可卖开盘」：从 fromIdx 起找第一个非一字跌停日按开盘价成交；
 * 到 lastIdx 都是一字跌停 → lastIdx 收盘代理（queued=true）。
 */
export function nextSellableOpen(
  bars: Array<Pick<TrailBar, "open" | "high" | "close" | "prevClose" | "limitRate">>,
  fromIdx: number,
  lastIdx: number,
): { idx: number; price: number; queued: boolean } {
  for (let i = fromIdx; i <= lastIdx; i++) {
    if (!isOneWordDown(bars[i])) return { idx: i, price: bars[i].open, queued: i > fromIdx };
  }
  return { idx: lastIdx, price: bars[lastIdx].close, queued: true };
}
