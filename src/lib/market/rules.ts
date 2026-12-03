// ============================================================
// 涨停/跌停判定规则（方案第六步：不能只写 close == yesterday_close * 1.1）
// 覆盖：主板10% / 创业板·科创板20% / 北交所30% / ST 5%
// ============================================================

/** 根据股票代码推断市场 */
export function marketOf(code: string): "SH" | "SZ" | "BJ" {
  if (code.startsWith("6")) return "SH";
  if (code.startsWith("4") || code.startsWith("8") || code.startsWith("92")) return "BJ";
  return "SZ";
}

/** 腾讯行情代码（sh600000 / sz000001 / bj920002） */
export function txCode(code: string): string {
  return `${marketOf(code).toLowerCase()}${code}`;
}

/** 标准化 6 位纯数字代码（去掉 sh/sz/bj 前缀） */
export function plainCode(code: string): string {
  const m = code.match(/(\d{6})$/);
  return m ? m[1] : code;
}

/**
 * 该股票的涨跌幅限制（百分比数值）
 * - 科创板(68)/创业板(30)：20%
 * - 北交所(4/8/92开头)：30%
 * - 主板 ST：5%
 * - 主板其余：10%
 * 注：新股上市初期无涨跌幅限制的特殊情况，由涨停池数据源兜底（规则法仅做交叉验证）
 */
export function limitPctOf(code: string, name: string): number {
  if (code.startsWith("68") || code.startsWith("30")) return 20;
  if (marketOf(code) === "BJ") return 30;
  if (name.includes("ST")) return 5;
  return 10;
}

/** 四舍五入到分 */
export function round2(x: number): number {
  return Math.round((x + Number.EPSILON) * 100) / 100;
}

/**
 * 理论涨跌停价（整数分）。交易所口径：prevClose×(1±rate) 四舍五入到分。
 * 全程整数运算：浮点 round2 在 1.15×1.1、4.30×1.05 这类值上会少 1 分
 * （1.00–50.00 元 × 10/20/5% 约 1.47 万组合里错 9–10 个）。
 * rate 是小数（0.1 = 10%），按万分比取整，覆盖 5/10/20/30%。
 */
export function limitPriceCents(prevClose: number, rate: number, dir: 1 | -1): number {
  const prevCents = Math.round(prevClose * 100);
  const bp = Math.round(rate * 10000);
  return Math.floor((prevCents * (10000 + dir * bp) + 5000) / 10000);
}

/** 理论涨跌停价（元），rate 为小数。 */
export function limitPriceOf(prevClose: number, rate: number, dir: 1 | -1): number {
  return limitPriceCents(prevClose, rate, dir) / 100;
}

/**
 * 价格是否处在涨/跌停价上。
 * - "exact"：按分精确比对，用于不复权价格（交易所真实价、涨停池、实盘输入）。
 * - "adjusted"：用于前复权序列（DailyBarAll）。复权后再取整可能把真实涨停价挪开一档，
 *   因此允许 ±1 分，同时要求涨跌幅满足相对下限 rate − max(0.1pp, 半档/prevClose)，
 *   避免低价股把「差一档」误判为触板（例：3.00→3.29 不算涨停）。与 trendBacktest.atLimit 同口径。
 */
export type LimitMatchMode = "exact" | "adjusted";
export function isAtLimitPrice(
  px: number, prevClose: number, rate: number, dir: 1 | -1, mode: LimitMatchMode = "exact",
): boolean {
  if (!(prevClose > 0) || !(px > 0) || !(rate > 0) || !Number.isFinite(px) || !Number.isFinite(prevClose)) return false;
  const diff = Math.round(px * 100) - limitPriceCents(prevClose, rate, dir);
  if (diff === 0) return true;
  if (mode === "exact" || Math.abs(diff) > 1) return false;
  return dir * (px / prevClose - 1) >= rate - Math.max(0.001, 0.005 / prevClose);
}

/** 理论涨停价 */
export function limitUpPriceOf(prevClose: number, pct: number): number {
  return limitPriceOf(prevClose, pct / 100, 1);
}

/** 理论跌停价 */
export function limitDownPriceOf(prevClose: number, pct: number): number {
  return limitPriceOf(prevClose, pct / 100, -1);
}

export type BarStatus = "limitUp" | "broken" | "limitDown" | null;

export interface RawBar {
  open: number;
  high: number;
  low: number;
  close: number;
}

const EPS = 0.001;

/**
 * 基于「不复权日K」+ 涨跌幅规则 判定单日涨停状态
 * - limitUp   : 收盘封住涨停
 * - broken    : 盘中触板但收盘未封住（炸板）
 * - limitDown : 收盘跌停
 */
export function detectBarStatus(
  code: string,
  name: string,
  prevClose: number,
  bar: RawBar
): BarStatus {
  if (!prevClose || prevClose <= 0) return null;
  const pct = limitPctOf(code, name);
  const up = limitUpPriceOf(prevClose, pct);
  const down = limitDownPriceOf(prevClose, pct);
  if (Math.abs(bar.close - up) < EPS) return "limitUp";
  if (Math.abs(bar.high - up) < EPS && bar.close < up) return "broken";
  if (Math.abs(bar.close - down) < EPS) return "limitDown";
  return null;
}

/** HHMMSS 数字时间 → "HH:MM:SS"；0/空 → null */
export function fmtTime(t: number | undefined | null): string | null {
  if (!t || t <= 0) return null;
  const s = String(Math.floor(t)).padStart(6, "0");
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

/** YYYYMMDD → YYYY-MM-DD */
export function fmtDate(d: number | string): string {
  const s = String(d);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}
