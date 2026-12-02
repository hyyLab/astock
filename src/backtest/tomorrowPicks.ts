// ============================================================
// 明日选股（Tomorrow Picks）
//
// 用当前趋势战法（A 突破 / C 回踩 / D 轮动）在最新交易日收盘后选股，
// 并为每只候选给出三种可执行的买入方案及触发价位：
//   1. 水下低吸 —— 次日回落到昨收下方的支撑区间（突破位 / MA10 / MA20 / MA5）再买
//   2. 横盘低吸 —— 近 6 日箱体横盘时，回到箱体下沿区域且缩量再买
//   3. 突破追涨 —— 盘中放量站上触发价（今日最高 / 箱顶）后买入，设最高追价
// 外加：止损价、放弃条件、卖出规则、单票仓位，以及按市场宽度给出的整体仓位建议。
//
// 重要口径：
//   - 选股条件 = 回测里的 select()，同一套参数预设；回测成交口径是「T+1 开盘价买入」。
//     三种盘中买法是执行层细化，本身没有经过回测验证，触发价位是规则推导而非预测。
//   - 价格来自 DailyBarAll 前复权序列；最新交易日的前复权价 = 实际价，可直接挂单参考。
//   - 只供研究，不构成投资建议。
// ============================================================

import { readFile } from "node:fs/promises";
import { db } from "@/lib/db";
import {
  breadthAvg, buildHistUntil, histOf, loadTrendData, resolveParams, trendStrategyDefinitions, weekKey,
  type StrategySignalContext, type TrendDataSet, type TrendFeature, type TrendPresetId, type TrendStrategyId,
} from "./trendBacktest";

export type BuyMode = "水下低吸" | "横盘低吸" | "突破追涨";

export interface BuyPlan {
  mode: BuyMode;
  available: boolean;
  /** 不可用 / 不建议时的原因 */
  reason: string | null;
  /** 低吸区间（元） */
  zoneLow: number | null;
  zoneHigh: number | null;
  /** 追涨触发价（元）：盘中站上才买 */
  trigger: number | null;
  /** 追涨最高追价（元）：超过不追 */
  maxChase: number | null;
  /** 止损价（元，收盘跌破执行） */
  stop: number | null;
  /** 从区间中值 / 触发价到止损的风险幅度，百分数 */
  riskPct: number | null;
  /** 买入需同时满足的条件 */
  /** 价位 / 开盘 / 时间等客观条件（看行情软件即可判断） */
  when: string[];
  /** 必须人工盯盘确认的条件（分时形态、盘中量能等）——系统不检查，不是自动信号 */
  manualChecks: string[];
  /** 出现任一情况就放弃 */
  skipIf: string[];
}

export interface TomorrowPick {
  strategy: TrendStrategyId;
  strategyName: string;
  rank: number;
  stockCode: string;
  stockName: string;
  close: number;
  changePct: number;
  ma5: number; ma10: number; ma20: number; ma60: number;
  atrPct: number;
  rps60: number;
  volumeRatio: number;
  floatMarketCapYi: number | null;
  capEstimated: boolean;
  /** 主线题材（涨停题材 + 全市场题材快照）；用于「同题材最多 2 只」 */
  themes: string[];
  industry: string | null;
  limitUpPrice: number;
  limitDownPrice: number;
  /** 形态一句话描述 */
  setup: string;
  /** 入选理由（可在数据中逐条核对） */
  reasons: string[];
  plans: BuyPlan[];
  /** 推荐优先使用的买法；null 表示今天只观察 */
  preferred: BuyMode | null;
  exitRules: string[];
  /** 建议单票仓位（占总资金 %） */
  positionPct: number;
  watchOnly: boolean;
  watchReason: string | null;
}

export type LimitUpEventKind = "封板" | "炸板";
export interface LimitUpEventCandidate {
  stockCode: string;
  stockName: string;
  eventDate: string;
  recencyDays: 0 | 1;
  eventKind: LimitUpEventKind;
  close: number;
  changePct: number;
  limitPrice: number;
  themes: string[];
  industry: string | null;
  firstLimitTime: string | null;
  openCount: number | null;
  volumeRatio: number | null;
  volumeRatioSource: "LimitUp" | "DailyBarAll-derived" | "missing";
  isPromotion: boolean;
  isRebound: boolean;
  sealStrengthPct: number | null;
  score: number;
  scoreAdjustment: number;
  scoreBreakdown: Record<string, number>;
  sentimentTemperature: number | null;
  sentimentAdjustment: number;
  /** T-1 事件的 T+1 开盘缺口；仅执行层信息，不参与 T 日信号评分。 */
  executionGapPct: number | null;
  executionTier: string;
  watchOnly: boolean;
  reasons: string[];
}
 
export interface TomorrowPicksResult {
  asOf: string;
  nextTradeDate: string;
  /** 下一交易日的来源：override = 手工指定；inferred = 按工作日 + 历年固定节假日推断 */
  nextTradeDateSource: "override" | "inferred";
  preset: TrendPresetId;
  market: {
    breadth: number | null;
    breadth5: number | null;
    sentimentStage: string | null;
    limitUpCount: number | null;
    brokenRate: number | null;
    regime: "强" | "中性" | "弱";
    maxTotalPositionPct: number;
    advice: string[];
  };
  picks: TomorrowPick[];
  /** 涨停/触板事件补充来源；与趋势 A/C/D 同屏展示，不改变趋势战法信号。 */
  eventCandidates: LimitUpEventCandidate[];
  summary: Array<{ strategy: TrendStrategyId; strategyName: string; count: number; note: string; backtest: string | null }>;
  notes: string[];
}

const STRATEGY_NAMES: Record<TrendStrategyId, string> = {
  A_BREAKOUT_60: "A · 60日新高突破",
  B_LIMITUP_MIDCAP: "B · 涨停中军",
  C_PULLBACK_MA10: "C · 均线多头缩量回踩",
  D_SIZE_RPS_ROTATION: "D · 市值风格轮动",
};
const PICK_STRATEGIES: TrendStrategyId[] = ["A_BREAKOUT_60", "C_PULLBACK_MA10", "D_SIZE_RPS_ROTATION"];

const r2 = (x: number) => Math.round(x * 100) / 100;
const pctStr = (x: number, d = 1) => (x * 100).toFixed(d) + "%";
const fmt = (x: number) => x.toFixed(2);
const avg = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

/** Next weekday after date. */
function nextWeekday(date: string) {
  const d = new Date(date + "T00:00:00Z");
  do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

/**
 * Next trading day after asOf, using the DailyBarAll trading calendar (past days only — the future is not in the DB).
 * Walks forward weekday by weekday and skips a date whose month-day never traded in the earlier years where it was
 * a weekday (and was closed at least once): fixed-date holidays 元旦 / 劳动节 / 国庆. Lunar holidays (春节 / 清明 / 端午 / 中秋) move every
 * year and cannot be inferred — pass nextTradeDate explicitly around them.
 */
export function estimateNextTradeDate(asOf: string, calendar: string[]): { date: string; skipped: string[] } {
  if (calendar.length < 250) return { date: nextWeekday(asOf), skipped: [] };
  const trading = new Set(calendar), first = calendar[0], last = calendar[calendar.length - 1];
  const years = [...new Set(calendar.map((d) => d.slice(0, 4)))];
  // 固定节假日：该月日落在工作日的年份里「从未开市」且至少休市一次（国庆 10-05~07 常逢周末，不能要求多年都是工作日）。
  // 农历节日对应的公历日期在其它年份照常交易，所以不会被误判。
  const fixedHoliday = (md: string) => {
    let closed = 0, open = 0;
    for (const y of years) {
      const d = `${y}-${md}`;
      if (d <= first || d >= last || Number.isNaN(Date.parse(d + "T00:00:00Z"))) continue;
      const wd = new Date(d + "T00:00:00Z").getUTCDay();
      if (wd === 0 || wd === 6) continue;
      if (trading.has(d)) open++; else closed++;
    }
    return closed >= 1 && open === 0;
  };
  const skipped: string[] = [];
  let d = asOf;
  for (let k = 0; k < 15; k++) { d = nextWeekday(d); if (fixedHoliday(d.slice(5))) { skipped.push(d); continue; } return { date: d, skipped }; }
  return { date: nextWeekday(asOf), skipped: [] };
}

/** Latest date whose bar count looks complete (≥ 80% of the window median). */
function latestCompleteIndex(data: TrendDataSet) {
  const counts = data.dates.map((d) => data.barsByDate.get(d)?.length ?? 0);
  const sorted = [...counts].sort((a, b) => a - b), median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  for (let i = data.dates.length - 1; i >= 0; i--) if (counts[i] >= median * 0.8 && counts[i] > 0) return i;
  return -1;
}

interface Geometry {
  r: TrendFeature; h: TrendFeature[]; close: number; atrPct: number; ma5: number;
  limitUp: number; limitDown: number;
  box: { high: number; low: number; range: number; isBox: boolean };
  priorHigh60: number;
}

function geometry(r: TrendFeature, h: TrendFeature[]): Geometry {
  const seq = [...h, r], last6 = seq.slice(-6), prior60 = h.slice(-60);
  const high = Math.max(...last6.map((x) => x.high)), low = Math.min(...last6.map((x) => x.low));
  const atrPct = r.atr20 > 0 ? r.atr20 / r.close : 0.03;
  const range = low > 0 ? high / low - 1 : Infinity;
  // 横盘：近 6 日（含今日）振幅不超过 max(6%, 2.5×ATR%) 且不超过 12%，今日涨跌幅 < 4%，收在 MA20 上方
  const isBox = last6.length === 6 && range <= Math.min(0.12, Math.max(0.06, 2.5 * atrPct)) && Math.abs(r.close / (h[h.length - 1]?.close ?? r.close) - 1) < 0.04 && r.close > r.ma20;
  return {
    r, h, close: r.close, atrPct,
    ma5: avg(seq.slice(-5).map((x) => x.close)),
    limitUp: r2(r.close * (1 + r.limitRate)), limitDown: r2(r.close * (1 - r.limitRate)),
    box: { high, low, range, isBox },
    priorHigh60: prior60.length ? Math.max(...prior60.map((x) => x.high)) : NaN,
  };
}

/** Support level under the close that a 水下低吸 anchors on, per strategy. */
function supportOf(strategy: TrendStrategyId, g: Geometry): { level: number; label: string } {
  const c = g.close, r = g.r;
  const below = (xs: Array<{ level: number; label: string }>) => xs.filter((x) => Number.isFinite(x.level) && x.level > 0 && x.level < c).sort((a, b) => b.level - a.level)[0];
  if (strategy === "A_BREAKOUT_60") return below([{ level: g.priorHigh60, label: "60日突破位" }, { level: r.ma10, label: "MA10" }]) ?? { level: r.ma20, label: "MA20" };
  if (strategy === "C_PULLBACK_MA10") return below([{ level: r.ma10, label: "MA10" }, { level: r.ma20, label: "MA20" }]) ?? { level: r.ma20, label: "MA20" };
  return below([{ level: g.ma5, label: "MA5" }, { level: r.ma10, label: "MA10" }]) ?? { level: r.ma20, label: "MA20" };
}

/** Hard stop consistent with each strategy's exit rule (close basis). */
function stopOf(strategy: TrendStrategyId, g: Geometry, entry: number): number {
  const r = g.r;
  if (strategy === "A_BREAKOUT_60") return r2(Math.max(r.ma20, g.close * 0.95) * 0.995); // 跌破 MA20 或跌破突破日收盘 5%
  if (strategy === "C_PULLBACK_MA10") return r2(Math.max(entry * 0.93, r.ma20 * 0.98));  // 有效跌破 MA20，且风险不超过 7%
  return r2(Math.max(entry * 0.93, r.ma20 * 0.99));                                     // D：MA20 硬止损，且风险不超过 7%
}

function planDip(strategy: TrendStrategyId, g: Geometry, weak: boolean): BuyPlan {
  const s = supportOf(strategy, g), c = g.close;
  // 区间：支撑位下 1% 到「昨收下 0.5% / 支撑上 2%」较低者；最深不超过昨收下 8%
  const zoneHigh = r2(Math.min(c * 0.995, s.level * 1.02)), zoneLow = r2(Math.max(s.level * 0.99, c * 0.92));
  const ok = s.level < c && zoneHigh > zoneLow;
  const stop = ok ? stopOf(strategy, g, (zoneHigh + zoneLow) / 2) : null;
  const mid = (zoneHigh + zoneLow) / 2;
  const valid = ok && stop !== null && stop < zoneLow;
  return {
    mode: "水下低吸", available: valid,
    reason: valid ? null : s.level >= c ? `支撑位 ${s.label}=${fmt(s.level)} 不在昨收下方，水下低吸没有参考支撑` : !ok ? `最近支撑 ${s.label}=${fmt(s.level)} 距昨收 ${pctStr(s.level / c - 1)}，超过 8%，回落到那里通常意味着走坏` : "止损价高于低吸区间下沿，风险收益比不成立",
    zoneLow: valid ? zoneLow : null, zoneHigh: valid ? zoneHigh : null, trigger: null, maxChase: null,
    stop: valid ? stop : null, riskPct: valid && stop ? (mid / stop - 1) * 100 : null,
    when: valid ? [
      `次日低开或盘中回落到 ${fmt(zoneLow)}–${fmt(zoneHigh)}（昨收 ${fmt(c)} 下方，即水下），靠近${s.label} ${fmt(s.level)}`,
      weak ? "弱市：只买区间下半部，分两笔，第二笔等尾盘确认不破支撑" : "可分两笔：区间上沿先买一半，靠近支撑再补一半",
    ] : [],
    manualChecks: valid ? ["分时止跌：至少 10–15 分钟不再创新低、下跌缩量，或重新站上分时均价线（没止跌就不买）"] : [],
    skipIf: valid ? [
      `开盘直接低于 ${fmt(zoneLow)}（低开超 ${pctStr(1 - zoneLow / c)}）——支撑已被跳空击穿，放弃`,
      "大盘同时急跌（主要指数日内跌超 1.5%）或所属板块集体跳水",
      `盘中跌破 ${fmt(stop!)} 不接；已买入的收盘仍在其下方则次日止损`,
    ] : [],
  };
}

function planBox(strategy: TrendStrategyId, g: Geometry): BuyPlan {
  const b = g.box;
  if (!b.isBox) return {
    mode: "横盘低吸", available: false,
    reason: `近6日振幅 ${pctStr(b.range)}${g.r.close <= g.r.ma20 ? "、收盘不在 MA20 上方" : ""}，不是横盘整理形态（需 ≤${pctStr(Math.min(0.12, Math.max(0.06, 2.5 * g.atrPct)))}）`,
    zoneLow: null, zoneHigh: null, trigger: null, maxChase: null, stop: null, riskPct: null, when: [], manualChecks: [], skipIf: [],
  };
  const zoneLow = r2(b.low), zoneHigh = r2(b.low + 0.35 * (b.high - b.low)), stop = r2(Math.max(b.low * 0.98, ((zoneLow + zoneHigh) / 2) * 0.92)); // 箱底下 2%，且风险不超过 8%
  return {
    mode: "横盘低吸", available: zoneHigh > zoneLow, reason: null, zoneLow, zoneHigh, trigger: null, maxChase: null, stop,
    riskPct: ((zoneLow + zoneHigh) / 2 / stop - 1) * 100,
    when: [
      `箱体 ${fmt(b.low)}–${fmt(b.high)}（近6日振幅 ${pctStr(b.range)}）内整理，价格回到下沿区域 ${fmt(zoneLow)}–${fmt(zoneHigh)}`,
      "箱体中上部不追；可能要等 1–3 个交易日才回到下沿，未回落就不买",
    ],
    manualChecks: ["回落缩量：盘中量比 < 1，或成交额低于前一日同期；放量下杀不买"],
    skipIf: [
      `放量跌破箱底 ${fmt(b.low)}（量比 > 1.5）——横盘转破位，放弃`,
      `收盘跌破 ${fmt(stop)} 止损`,
    ],
  };
}

function planChase(strategy: TrendStrategyId, g: Geometry, weak: boolean): BuyPlan {
  const c = g.close, base = g.box.isBox ? Math.max(g.r.high, g.box.high) : g.r.high;
  const trigger = r2(base + 0.01), maxChase = r2(Math.min(trigger * 1.03, c * 1.06, g.limitUp * 0.985));
  const riskW = Math.min(0.06, Math.max(0.03, 1.5 * g.atrPct)), stop = r2(Math.max(trigger * (1 - riskW), stopOf(strategy, g, trigger)));
  const fits = trigger < maxChase && trigger < g.limitUp * 0.985;
  const available = fits && !weak;
  return {
    mode: "突破追涨", available,
    reason: weak ? "市场宽度偏弱（弱市），突破失败率高，今日不追涨，只做低吸" : !fits ? `触发价 ${fmt(trigger)} 已贴近涨停价 ${fmt(g.limitUp)} 或超过追价上限，不追` : null,
    zoneLow: null, zoneHigh: null, trigger, maxChase, stop, riskPct: (trigger / stop - 1) * 100,
    when: [
      `盘中价格站上 ${fmt(trigger)}（突破${g.box.isBox ? "箱顶/" : ""}今日最高 ${fmt(base)}）`,
      `开盘涨幅 ≤ 3%（即开盘价 ≤ ${fmt(c * 1.03)}），且价格不超过最高追价 ${fmt(maxChase)}`,
    ],
    manualChecks: [`站稳：站上 ${fmt(trigger)} 后 5 分钟不回落到其下方`, "放量：触发时盘中量比 ≥ 1.5，或成交额明显高于前一日同期"],
    skipIf: [
      `开盘或盘中直接越过 ${fmt(maxChase)}——不追，等回踩`,
      "14:30 之后才触发——尾盘突破可靠性差，留到下一交易日再看",
      "冲高后快速回落到触发价下方（冲高回落）：还没买就放弃；已买入的受 T+1 限制当天不能卖，次日开盘仍在触发价下方就卖出",
      `买入后收盘跌破 ${fmt(stop)} 止损`,
    ],
  };
}

function exitRulesOf(strategy: TrendStrategyId, g: Geometry, p: Record<string, number>): string[] {
  const r = g.r;
  if (strategy === "A_BREAKOUT_60") return [
    `收盘跌破 MA20（今 ${fmt(r.ma20)}，随均线上移）卖出`,
    `收盘跌破突破日收盘的 ${p.atrStopMult > 0 ? "ATR 自适应止损线" : "95%"}（≈ ${fmt(g.close * 0.95)}）卖出`,
    ...(p.trailAtrMult > 0 ? [`盈利后从持有期最高收盘回撤 ${p.trailAtrMult}×ATR（今 ATR≈${fmt(r.atr20)}）卖出（吊灯止损）`] : []),
    `持有满 ${p.noNewHighDays} 日后连续 ${p.noNewHighDays} 日未创新高卖出；最长持有 ${p.maxHoldingDays} 个交易日`,
  ];
  if (strategy === "C_PULLBACK_MA10") return [
    `连续 2 日收盘跌破 MA20（今 ${fmt(r.ma20)}）卖出`,
    p.ddAtrMult > 0 ? `从持有期最高收盘回撤 ${pctStr(p.maxDrawdown, 0)}–${pctStr(p.ddMax || 0.1, 0)}（按 ATR 自适应）卖出` : `从持有期最高收盘回撤 ${pctStr(p.maxDrawdown, 0)} 卖出`,
    `最长持有 ${p.maxHoldingDays} 个交易日`,
  ];
  return [
    `收盘跌破 MA20（今 ${fmt(r.ma20)}）次日卖出（日频硬止损）`,
    "每周最后一个交易日重排：不再入选且已持有 ≥5 个交易日的卖出",
  ];
}

function reasonsOf(strategy: TrendStrategyId, g: Geometry): string[] {
  const r = g.r, cap = r.floatMarketCap;
  const common = [`RPS60 ${(r.rps60 * 100).toFixed(0)}（60日涨幅强于 ${(r.rps60 * 100).toFixed(0)}% 的股票）`, `流通市值 ${cap ? (cap / 1e8).toFixed(0) + " 亿" : "未知"}${r.capEstimated ? "（按最近已知市值×价格估算）" : ""}`];
  if (strategy === "A_BREAKOUT_60") return [
    `收盘 ${fmt(g.close)} 突破此前 60 日最高 ${fmt(g.priorHigh60)}，突破幅度 ${pctStr(g.close / g.priorHigh60 - 1)}（≤3%，不追大阳）`,
    `量比 ${r.volumeRatio.toFixed(2)}，MA20 ${fmt(r.ma20)} > MA60 ${fmt(r.ma60)}，收在当日振幅 ${(r.closePos * 100).toFixed(0)}% 位置`,
    ...common,
  ];
  if (strategy === "C_PULLBACK_MA10") return [
    `MA20 ${fmt(r.ma20)} > MA60 ${fmt(r.ma60)} 且 MA20 向上（10日斜率 ${pctStr(r.ma20Slope10)}）`,
    "近几日缩量回踩 MA20±2%（量比 ≤0.7），今日收阳站回 MA10/MA20",
    `今日量比 ${r.volumeRatio.toFixed(2)}`,
    ...common,
  ];
  return [
    "所在市值档 20 日平均收益领先其他档（风格占优）",
    `多头排列（收盘 > MA20 > MA60），近20日最大回撤 ${pctStr(r.drawdown20)}`,
    ...common,
  ];
}

function setupOf(strategy: TrendStrategyId, g: Geometry): string {
  const r = g.r;
  if (strategy === "A_BREAKOUT_60") return `60日新高突破，距突破位 ${pctStr(g.close / g.priorHigh60 - 1)}，今日 ${pctStr(r.close / (g.h[g.h.length - 1]?.close ?? r.close) - 1)}`;
  if (strategy === "C_PULLBACK_MA10") return `多头缩量回踩 MA20 后收阳确认，距 MA10 ${pctStr(g.close / r.ma10 - 1)}`;
  return `强势风格档龙头，${g.box.isBox ? "近6日横盘整理" : "趋势运行中"}，距 MA5 ${pctStr(g.close / g.ma5 - 1)}`;
}

function preferredOf(strategy: TrendStrategyId, plans: BuyPlan[], g: Geometry, weak: boolean): BuyMode | null {
  const ok = (m: BuyMode) => plans.find((p) => p.mode === m)?.available ?? false;
  const order: BuyMode[] =
    strategy === "A_BREAKOUT_60" ? (g.close / g.priorHigh60 >= 1.015 || weak ? ["水下低吸", "突破追涨", "横盘低吸"] : ["突破追涨", "水下低吸", "横盘低吸"])
    : strategy === "C_PULLBACK_MA10" ? ["水下低吸", "横盘低吸", "突破追涨"]
    : g.box.isBox ? ["横盘低吸", "水下低吸", "突破追涨"] : ["水下低吸", "突破追涨", "横盘低吸"];
  return order.find(ok) ?? null;
}


// --- 涨停事件补充候选：独立于趋势 A/C/D 的 select()，只作为同一 picks 页面/报告的补充来源。 ---
type LimitUpMetaRow = {
  tradeDate: string; stockCode: string; stockName: string; firstLimitTime: string | null;
  openCount: number; sealAmount: number | null; floatMarketCap: number | null;
  volumeRatio: number | null; boardCount: number; isPromotion: boolean; isRebound: boolean;
  themes: string | null; industry: string | null;
};
type SentimentTemperatureRow = { tradeDate: string; sentimentTemperature: number };
const parseThemeList = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
  } catch { return []; }
};
const timeToMinutes = (raw: string | null) => {
  const m = raw?.match(/^(\\d{1,2}):(\\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
function buildLimitUpEventCandidates(
  data: TrendDataSet,
  limitRows: LimitUpMetaRow[],
  temperatureRows: SentimentTemperatureRow[],
  industries: Map<string, string | null>,
): LimitUpEventCandidate[] {
  const latestIndex = latestCompleteIndex(data);
  if (latestIndex < 1) return [];
  const currentDate = data.dates[latestIndex], previousDate = data.dates[latestIndex - 1];
  const targetDates = [currentDate, previousDate];
  const limitMap = new Map(limitRows.map((x) => [x.tradeDate.slice(0, 10) + "|" + x.stockCode, x]));
  const temperatureMap = new Map(temperatureRows.map((x) => [x.tradeDate.slice(0, 10), Number(x.sentimentTemperature)]));
  const earliestByGroup = new Map<string, number>();
  for (const row of limitRows) {
    const mins = timeToMinutes(row.firstLimitTime);
    if (mins === null) continue;
    const themes = parseThemeList(row.themes);
    const group = themes[0] ?? row.industry ?? industries.get(row.stockCode) ?? null;
    if (!group) continue;
    const k = row.tradeDate.slice(0, 10) + "|" + group;
    earliestByGroup.set(k, Math.min(earliestByGroup.get(k) ?? Infinity, mins));
  }
  const candidates: LimitUpEventCandidate[] = [];
  for (const eventDate of targetDates) {
    const dayIndex = data.dates.indexOf(eventDate);
    const history = buildHistUntil(data, dayIndex);
    const bars = data.barsByDate.get(eventDate) ?? [];
    const nextBars = data.barsByDate.get(currentDate) ?? [];
    const nextByCode = new Map(nextBars.map((x) => [x.stockCode, x]));
    for (const bar of bars) {
      if (bar.isSt || bar.tradingAge < 5) continue;
      const prior = histOf(history, bar.stockCode);
      const previous = prior[prior.length - 1];
      if (!previous || previous.close <= 0) continue;
      const theoreticalLimit = r2(previous.close * (1 + bar.limitRate));
      const touched = bar.high >= theoreticalLimit - 0.011;
      const meta = limitMap.get(eventDate + "|" + bar.stockCode);
      if (!touched && !meta) continue;
      const sealed = !!meta || bar.close >= theoreticalLimit - 0.011;
      const eventKind: LimitUpEventKind = sealed ? "封板" : "炸板";
      const themes = meta ? parseThemeList(meta.themes) : (data.stockThemes.get(eventDate + "|" + bar.stockCode) ?? []);
      const industry = meta?.industry ?? industries.get(bar.stockCode) ?? null;
      const group = themes[0] ?? industry;
      const ratioFromMeta = meta?.volumeRatio;
      const priorVolumes = prior.slice(-20).map((x) => x.volume).filter((x) => Number.isFinite(x) && x > 0);
      const derivedRatio = priorVolumes.length >= 10
        ? bar.volume / (priorVolumes.reduce((a, b) => a + b, 0) / priorVolumes.length)
        : null;
      const volumeRatio = ratioFromMeta !== null && ratioFromMeta !== undefined
        ? Number(ratioFromMeta) : derivedRatio;
      const volumeRatioSource: LimitUpEventCandidate["volumeRatioSource"] =
        ratioFromMeta !== null && ratioFromMeta !== undefined ? "LimitUp" : derivedRatio !== null ? "DailyBarAll-derived" : "missing";
      const sealStrengthPct = meta?.sealAmount != null && meta.floatMarketCap != null && meta.floatMarketCap > 0
        ? meta.sealAmount / meta.floatMarketCap * 100 : null;
      const recencyDays = eventDate === currentDate ? 0 : 1;
      const recencyScore = recencyDays === 0 ? 20 : 10;
      const eventTypeScore = eventKind === "封板" ? 15 : 5;
      const volumeScore = volumeRatio === null ? 7.5 : volumeRatio >= 2 ? 15 : volumeRatio >= 1.5 ? 12 : volumeRatio >= 1 ? 9 : 5;
      const openCountScore = eventKind === "炸板" || !meta ? 5 : meta.openCount === 0 ? 6 : meta.openCount <= 2 ? 10 : 8;
      const themeScore = themes.length ? 10 : 5;
      const firstTime = meta?.firstLimitTime ?? null;
      const firstMinutes = timeToMinutes(firstTime);
      const earliest = group ? earliestByGroup.get(eventDate + "|" + group) : undefined;
      const sectorFirstScore = firstMinutes === null || earliest === undefined ? 2.5 : firstMinutes === earliest ? 5 : 2;
      const promotionScore = meta?.isPromotion ? 10 : 5;
      const reboundScore = meta?.isRebound ? 10 : 5;
      const sealStrengthScore = sealStrengthPct === null ? 2.5
        : sealStrengthPct < 0.5 ? 5 : sealStrengthPct < 2 ? 4 : sealStrengthPct < 5 ? 3 : 1;
      const rawScore = recencyScore + eventTypeScore + volumeScore + openCountScore + themeScore
        + sectorFirstScore + promotionScore + reboundScore + sealStrengthScore;
      const temperature = temperatureMap.has(eventDate) ? temperatureMap.get(eventDate)! : null;
      // 情绪闸门是软约束：<20 扣分但不封杀；缺失按中性处理。
      const sentimentAdjustment = temperature === null ? 0 : temperature < 20 ? -10 : temperature < 40 ? -5 : 0;
      const scoreAdjustment = sentimentAdjustment;
      const executionGapPct = recencyDays === 1
        ? ((nextByCode.get(bar.stockCode)?.open ?? NaN) / bar.close - 1)
        : NaN;
      const gap = Number.isFinite(executionGapPct) ? executionGapPct : null;
      let executionTier = recencyDays === 0 ? "待T+1开盘确认；≤-5%高风险观察，-5%至-2%先观察，≥+2%按延续而非低吸处理" : "缺少T+1开盘价";
      if (gap !== null) {
        executionTier = gap <= -0.05 ? "大幅低开≤-5%：高风险观察，不列普通低吸"
          : gap < -0.02 ? "低开-5%至-2%：观察，等待企稳"
          : gap < 0 ? "低开-2%至0：低吸观察，必须确认止跌"
          : gap < 0.02 ? "平开至+2%：普通执行候选"
          : "高开≥+2%：偏延续，不按低吸处理";
      }
      const watchOnly = recencyDays === 1 || (gap !== null && gap < -0.02);
      const score = Math.max(0, Math.min(100, rawScore + scoreAdjustment));
      const reasons = [
        recencyDays === 0 ? "当日事件：主窗口，未使用未来行情字段" : "前一交易日事件：降权，仅保留观察，不与当日事件同级",
        eventKind === "封板" ? "日线/LimitUp 记录确认封板" : "日线触及理论涨停价但收盘未封住，按炸板处理",
        volumeRatio === null ? "量比缺失：中性计分" : `量比 ${volumeRatio.toFixed(2)}（${volumeRatioSource}）`,
        themes.length ? "具备主线题材标签" : "无题材标签：按中性档计分",
        temperature === null ? "情绪温度缺失：中性回退" : `情绪温度 ${temperature.toFixed(1)}，软约束调整 ${sentimentAdjustment} 分`,
        recencyDays === 1 && gap !== null ? `T+1开盘缺口 ${(gap * 100).toFixed(2)}%，仅用于执行层：${executionTier}` : "T+1开盘缺口尚未知，不参与T日评分",
      ];
      candidates.push({
        stockCode: bar.stockCode, stockName: meta?.stockName ?? bar.stockName, eventDate, recencyDays,
        eventKind, close: bar.close, changePct: (bar.close / previous.close - 1) * 100,
        limitPrice: theoreticalLimit, themes, industry, firstLimitTime: firstTime,
        openCount: meta?.openCount ?? null, volumeRatio, volumeRatioSource,
        isPromotion: !!meta?.isPromotion, isRebound: !!meta?.isRebound, sealStrengthPct,
        score, scoreAdjustment, scoreBreakdown: {
          recency: recencyScore, eventType: eventTypeScore, volumeRatio: volumeScore,
          openCountReseal: openCountScore, theme: themeScore, sectorFirstSeal: sectorFirstScore,
          promotion: promotionScore, rebound: reboundScore, sealStrength: sealStrengthScore,
        },
        sentimentTemperature: temperature, sentimentAdjustment, executionGapPct: gap,
        executionTier, watchOnly, reasons,
      });
    }
  }
  // 同一股票若连续两日触板，只保留最近事件；不让 T-1 记录重复挤占当日主窗口。
  const latestByStock = new Map<string, LimitUpEventCandidate>();
  for (const candidate of candidates) {
    const existing = latestByStock.get(candidate.stockCode);
    if (!existing || candidate.eventDate > existing.eventDate) latestByStock.set(candidate.stockCode, candidate);
  }
  return [...latestByStock.values()].sort((a, b) => b.score - a.score || b.eventDate.localeCompare(a.eventDate) || a.stockCode.localeCompare(b.stockCode)).slice(0, 20);
}

export interface BuildPicksOptions {
  preset?: TrendPresetId;
  maxPerStrategy?: number;
  /** Optional one-line backtest summaries per strategy (e.g. from data/trend-backtest/summary.json). */
  backtest?: Partial<Record<TrendStrategyId, string>>;
  /** All known trading dates (DailyBarAll), ascending — used to infer the next trading day. */
  calendar?: string[];
  /** Explicit next trading day (overrides inference; use around lunar holidays). */
  nextTradeDate?: string;
  /** stockCode → industry (StockBasic), fallback grouping for the same-theme cap. */
  industries?: Map<string, string | null>;
  eventCandidates?: LimitUpEventCandidate[];
}

/** 同一题材 / 板块最多几只进入买入清单（其余转为观察） */
export const MAX_PICKS_PER_THEME = 2;

/** Pure: compute picks from an already-loaded data set (DB-free, testable). */
export function buildTomorrowPicks(data: TrendDataSet, opts: BuildPicksOptions = {}): TomorrowPicksResult {
  const preset = opts.preset ?? "optimized", maxPer = opts.maxPerStrategy ?? 5;
  const i = latestCompleteIndex(data);
  if (i < 0) throw new Error("没有可用的最新交易日日线数据");
  const date = data.dates[i], rows = data.barsByDate.get(date) ?? [], hist = buildHistUntil(data, i), m = data.marketByDate.get(date);
  const cov = data.coverage.find((x) => x.tradeDate === date);
  const ctx: StrategySignalContext = { rows, hist, market: m ?? { tradeDate: date, limitUpCount: 0, brokenCount: 0, highestBoard: 0, breadthAboveMa20: 0, sentimentStage: null }, data, dayIndex: i, activeStocks: cov?.activeStocks ?? rows.length };

  const breadth5 = breadthAvg(data, i), breadth = m?.breadthAboveMa20 ?? NaN, stage = m?.sentimentStage ?? null;
  const brokenRate = m ? m.brokenCount / Math.max(1, m.limitUpCount + m.brokenCount) : NaN;
  const weak = (Number.isFinite(breadth5) && breadth5 < 0.35) || stage === "冰点" || stage === "退潮";
  const strong = Number.isFinite(breadth5) && breadth5 >= 0.55 && !weak;
  const regime: "强" | "中性" | "弱" = weak ? "弱" : strong ? "强" : "中性";
  const maxTotal = weak ? 20 : strong ? 50 : 30, perPos = weak ? 5 : 10;
  const inferred = estimateNextTradeDate(date, opts.calendar ?? data.dates);
  const nextTradeDate = opts.nextTradeDate ?? inferred.date;
  // D 的调仓日：今天是本周最后一个交易日 ⇔ 下一交易日落在下一周（与回测 runCore 用真实日历的判定一致）
  const rebalanceDay = weekKey(date) !== weekKey(nextTradeDate);

  const picks: TomorrowPick[] = [];
  const summary: TomorrowPicksResult["summary"] = [];
  for (const strategy of PICK_STRATEGIES) {
    const p = resolveParams(strategy, {}, preset), def = trendStrategyDefinitions[strategy];
    const gated = p.regimeBreadthMin > 0 && !(breadth5 >= p.regimeBreadthMin);
    const selected = def.select(ctx, p).slice(0, maxPer);
    let note = selected.length ? `入选 ${selected.length} 只` : gated ? `市场宽度门槛未通过（5日均 ${Number.isFinite(breadth5) ? pctStr(breadth5) : "N/A"} < ${pctStr(p.regimeBreadthMin, 0)}），今日不出信号` : "今日无满足条件的股票";
    if (strategy === "D_SIZE_RPS_ROTATION" && selected.length && !rebalanceDay) note += "；非周调仓日，仅观察";
    summary.push({ strategy, strategyName: STRATEGY_NAMES[strategy], count: selected.length, note, backtest: opts.backtest?.[strategy] ?? null });
    selected.forEach((r, k) => {
      const g = geometry(r, histOf(hist, r.stockCode));
      const plans = [planDip(strategy, g, weak), planBox(strategy, g), planChase(strategy, g, weak)];
      const watchOnly = strategy === "D_SIZE_RPS_ROTATION" && !rebalanceDay;
      const preferred = watchOnly ? null : preferredOf(strategy, plans, g, weak);
      picks.push({
        strategy, strategyName: STRATEGY_NAMES[strategy], rank: k + 1, stockCode: r.stockCode, stockName: r.stockName,
        close: r.close, changePct: (r.close / (g.h[g.h.length - 1]?.close ?? r.close) - 1) * 100,
        ma5: r2(g.ma5), ma10: r2(r.ma10), ma20: r2(r.ma20), ma60: r2(r.ma60), atrPct: g.atrPct * 100, rps60: r.rps60, volumeRatio: r.volumeRatio,
        floatMarketCapYi: r.floatMarketCap ? r.floatMarketCap / 1e8 : null, capEstimated: !!r.capEstimated,
        themes: data.stockThemes.get(date + "|" + r.stockCode) ?? [], industry: opts.industries?.get(r.stockCode) ?? null,
        limitUpPrice: g.limitUp, limitDownPrice: g.limitDown,
        setup: setupOf(strategy, g), reasons: reasonsOf(strategy, g), plans, preferred,
        exitRules: exitRulesOf(strategy, g, p), positionPct: perPos,
        watchOnly, watchReason: watchOnly ? "D 为周频调仓，今天不是本周最后一个交易日，按规则不在此时开仓，仅观察" : preferred === null ? "三种买法今日都不满足条件，仅观察" : null,
      });
    });
  }

  // 同一题材 / 板块最多 MAX_PICKS_PER_THEME 只进入买入清单：按战法顺序（A→C→D）与名次优先，超出的转为观察。
  // 分组：主线题材；没有题材归属时用行业。
  const groupMembers = new Map<string, string[]>();
  for (const pk of picks) {
    if (pk.watchOnly || !pk.preferred) continue;
    const groups = pk.themes.length ? pk.themes : pk.industry ? [pk.industry] : [];
    const full = groups.find((g) => (groupMembers.get(g)?.length ?? 0) >= MAX_PICKS_PER_THEME);
    if (full) {
      pk.watchOnly = true; pk.preferred = null;
      pk.watchReason = `同题材/板块「${full}」已有 ${MAX_PICKS_PER_THEME} 只（${groupMembers.get(full)!.join("、")}），按规则只观察`;
      continue;
    }
    for (const g of groups) { const a = groupMembers.get(g) ?? []; a.push(pk.stockName); groupMembers.set(g, a); }
  }

  const advice = weak
    ? ["市场偏弱：只做低吸，不追涨；单票 ≤5%，总仓 ≤20%", "优先选水下低吸里止损距离最近（riskPct 最小）的票"]
    : strong
      ? ["市场偏强：可按计划执行追涨与低吸；单票 ≤10%，总仓 ≤50%（最多 5 只）", "同一题材/板块最多 2 只（已自动执行，超出的转为观察）"]
      : ["市场中性：低吸为主，追涨只做 A 的突破且严格按触发价；单票 ≤10%，总仓 ≤30%", "同一题材/板块最多 2 只（已自动执行，超出的转为观察）"];
  if (Number.isFinite(brokenRate) && brokenRate > 0.35) advice.push(`炸板率 ${pctStr(brokenRate, 0)} 偏高，追涨更要等确认`);

  return {
    asOf: date, nextTradeDate, nextTradeDateSource: opts.nextTradeDate ? "override" : "inferred", preset,
    market: { breadth: Number.isFinite(breadth) ? breadth : null, breadth5: Number.isFinite(breadth5) ? breadth5 : null, sentimentStage: stage, limitUpCount: m?.limitUpCount ?? null, brokenRate: Number.isFinite(brokenRate) ? brokenRate : null, regime, maxTotalPositionPct: maxTotal, advice },
    picks, eventCandidates: opts.eventCandidates ?? [], summary,
    notes: [
      `选股 = 回测同一套 select() 条件（参数预设：${preset}）；回测成交口径为「T+1 开盘价买入」。`,
      "水下低吸 / 横盘低吸 / 突破追涨是执行层细化，未经回测验证；价位由支撑位、箱体、ATR 规则推导，不是对明日走势的预测。",
      opts.nextTradeDate
        ? `下一交易日按手工指定为 ${nextTradeDate}。价格为前复权序列，最新交易日即实际价。`
        : `下一交易日推断为 ${nextTradeDate}（工作日 + 历年固定节假日${inferred.skipped.length ? "，已跳过 " + inferred.skipped.join("、") : ""}）。春节/清明/端午/中秋前后请用 --next 手工指定。价格为前复权序列，最新交易日即实际价。`,
      "涨停/触板事件候选只纳入当日主窗口与前一交易日降权层；T-2 及更早不进默认池，且与趋势 A/C/D 分组展示。",
      "事件评分采用固定 100 分透明分档；T+1 开盘缺口不参与事件日评分。后续独立时间段验证必须同时报告次日冲高幅度与收盘正收益比例，两项目标同等重要，不得在验证段调权。",
      "三种买法里标「需人工确认」的条件（分时止跌、站稳 5 分钟、盘中量能）系统不检查，必须人工盯盘，不能当自动信号。",
      "市值缺失时按最近已知市值×价格变化估算（capEstimated=true 标注）。",
      "仅供研究学习，不构成投资建议。",
    ],
  };
}

/** Read one-line backtest summaries if a previous `bun run backtest:trend` left data/trend-backtest/summary.json. */
async function readBacktestLines(preset: TrendPresetId): Promise<Partial<Record<TrendStrategyId, string>>> {
  const dir = preset === "baseline" ? "data/trend-backtest" : "data/trend-backtest-" + preset;
  try {
    const s = JSON.parse(await readFile(dir + "/summary.json", "utf8")) as { strategies: Array<{ strategy: TrendStrategyId; metrics?: { winRatePct: number | null; annualizedReturnPct: number | null; maxDrawdownPct: number | null; tradeCount: number; endDate: string; status: string } }> };
    const out: Partial<Record<TrendStrategyId, string>> = {};
    for (const x of s.strategies) if (x.metrics) {
      const mt = x.metrics, f = (v: number | null, d = 1) => (v === null ? "N/A" : v.toFixed(d) + "%");
      out[x.strategy] = `回测（${preset}，截至 ${mt.endDate}）：${mt.tradeCount} 笔，胜率 ${f(mt.winRatePct)}，年化 ${f(mt.annualizedReturnPct)}，最大回撤 ${f(mt.maxDrawdownPct)}${mt.status !== "OK" ? "（样本不足）" : ""}`;
    }
    return out;
  } catch { return {}; }
}

export async function getTomorrowPicks(opts: { preset?: TrendPresetId; maxPerStrategy?: number; nextTradeDate?: string } = {}): Promise<TomorrowPicksResult> {
  const preset = opts.preset ?? "optimized";
  if (opts.nextTradeDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.nextTradeDate)) throw new Error("nextTradeDate must be YYYY-MM-DD");
  const [data, backtest, cal, basics] = await Promise.all([
    loadTrendData({ capFallback: true }), readBacktestLines(preset),
    db.$queryRaw<Array<{ d: string }>>`SELECT DISTINCT "tradeDate" AS d FROM "DailyBarAll" ORDER BY 1`,
    db.stockBasic.findMany({ select: { stockCode: true, industry: true } }),
  ]);
  const latestIndex = latestCompleteIndex(data);
  if (latestIndex < 1) throw new Error("没有足够的完整交易日日线，无法生成涨停事件候选");
  const currentDate = data.dates[latestIndex], previousDate = data.dates[latestIndex - 1];
  const [limitRows, temperatureRows] = await Promise.all([
    db.$queryRaw<LimitUpMetaRow[]>`SELECT "tradeDate", "stockCode", "stockName", "firstLimitTime", "openCount",
      "sealAmount", "floatMarketCap", "volumeRatio", "boardCount", "isPromotion", "isRebound", "themes", "industry"
      FROM "LimitUp" WHERE "tradeDate" IN (${currentDate}, ${previousDate})`,
    db.$queryRaw<SentimentTemperatureRow[]>`SELECT "tradeDate", "sentimentTemperature" FROM "SentimentDaily"
      WHERE "tradeDate" IN (${currentDate}, ${previousDate})`,
  ]);
  const industries = new Map(basics.map((b) => [b.stockCode, b.industry]));
  const eventCandidates = buildLimitUpEventCandidates(data, limitRows, temperatureRows, industries);
  const result = buildTomorrowPicks(data, { ...opts, preset, backtest, eventCandidates, calendar: cal.map((x) => String(x.d).slice(0, 10)), industries });
  // 事件候选继续遵守现有同题材/行业最多 2 只的限制；趋势 A/C/D 已占用的名额优先保留。
  const trendCodes = new Set(result.picks.map((pick) => pick.stockCode));
  // 已由趋势 A/C/D 入选的股票不重复生成事件卡片；保留原趋势卡片和趋势排名。
  result.eventCandidates = result.eventCandidates.filter((candidate) => !trendCodes.has(candidate.stockCode));
  const themeMembers = new Map<string, string[]>();
  for (const pick of result.picks) {
    if (pick.watchOnly || !pick.preferred) continue;
    const groups = pick.themes.length ? pick.themes : pick.industry ? [pick.industry] : [];
    for (const group of groups) {
      const members = themeMembers.get(group) ?? [];
      members.push(pick.stockName);
      themeMembers.set(group, members);
    }
  }
  for (const candidate of result.eventCandidates) {
    if (candidate.watchOnly) continue;
    const groups = candidate.themes.length ? candidate.themes : candidate.industry ? [candidate.industry] : [];
    const full = groups.find((group) => (themeMembers.get(group)?.length ?? 0) >= MAX_PICKS_PER_THEME);
    if (full) {
      candidate.watchOnly = true;
      candidate.reasons.push("同题材/行业「" + full + "」已达到 " + MAX_PICKS_PER_THEME + " 只上限，转为观察");
      continue;
    }
    for (const group of groups) {
      const members = themeMembers.get(group) ?? [];
      members.push(candidate.stockName);
      themeMembers.set(group, members);
    }
  }
  return result;
}
