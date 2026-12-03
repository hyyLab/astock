/**
 * V2.1 C2：T 日盘后低吸区间 / 止损 / 预览目标，T+1 开盘成交判定。
 *
 * 口径（与 docs/limitup-playbook-c2-implementation-notes.md 一致）：
 *   σ = clamp(ATR14(T)/close_T, 0.02, 0.08)，ATR14(T) 与 σ 都取 T 日值。
 *   α(A/B/C) = .10/.15/.20；β(A/B/C) = .60/.80/1.00
 *   BU = round2(close_T × (1 − α·σ))
 *   BL = round2(max(close_T × (1 − β·σ), close_T × 0.93, low_T × 1.005))
 *   S(entry) = max(entry × (1 − 1.5σ), low_T × 0.99)；C 级 S_C = min(S + 0.3σ·entry, entry × (1 − 0.5σ))
 *   T 日 SKIP：BU < BL；(BU − BL)/close_T < 0.30σ；BL − S(BL) < 0.5·ATR14(T)；一字涨停。
 *   T+1：开盘价落在闭区间 [BL, BU] 才成交，entry = open_1；entry − S(entry) < 0.5·ATR14 → 二次 SKIP。
 *
 * 注意：S 里的 low 是 **T 日（涨停日）最低价**，不是 T+1 的最低价。
 * 因此 lowT / σ / ATR14 在 buildC2Plan 时写进计划，evaluateC2Open 只需要 T+1 开盘价，
 * 调用方不再有机会把 T+1 的价格误传成 low_T。
 */
import type { SealQualityGrade } from "./limitUpPlaybookC1";
import { isAtLimitPrice, type LimitMatchMode } from "@/lib/market/rules";

export type C2Status = "READY" | "SKIP";
export type C2OpenStatus = "BUY" | "SKIP" | "NO_FILL";

export interface C2PlanInput {
  closeT: number;
  lowT: number;
  openT: number;
  previousClose: number;
  limitRate: number;
  sigma: number | null;
  atr14: number | null;
  grade: SealQualityGrade;
  /** 一字板判定口径：前复权序列用 "adjusted"，不复权价用 "exact"（默认）。 */
  priceMode?: LimitMatchMode;
}

export interface C2Plan {
  status: C2Status;
  grade: SealQualityGrade;
  alpha: number | null;
  beta: number | null;
  BL: number | null;
  BU: number | null;
  previewEntry: number | null;
  previewStop: number | null;
  previewTarget: { lower: number; upper: number } | null;
  skipReasons: string[];
  oneWordBoard: boolean;
  /** T 日最低价 / σ(T) / ATR14(T)：T+1 判定与止损都用这三个 T 日值。 */
  lowT: number | null;
  sigmaT: number | null;
  atr14T: number | null;
}

export interface C2OpenEvaluation {
  status: C2OpenStatus;
  entry: number | null;
  stop: number | null;
  reason: string | null;
}

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const isGrade = (g: SealQualityGrade): g is "A" | "B" | "C" => g === "A" || g === "B" || g === "C";
const finitePositive = (v: number | null | undefined): v is number =>
  v !== null && v !== undefined && Number.isFinite(v) && v > 0;

const ALPHA = { A: 0.1, B: 0.15, C: 0.2 } as const;
const BETA = { A: 0.6, B: 0.8, C: 1.0 } as const;
const TARGET_ATR_MULT = { A: [1.4, 2.4], B: [1.0, 1.7], C: [0.65, 1.1] } as const;

/** 一字涨停：开盘价与最低价都在理论涨停价上。 */
export function isOneWordLimitUp(
  openT: number, lowT: number, previousClose: number, limitRate: number,
  priceMode: LimitMatchMode = "exact",
): boolean {
  return isAtLimitPrice(openT, previousClose, limitRate, 1, priceMode) &&
    isAtLimitPrice(lowT, previousClose, limitRate, 1, priceMode);
}

/** 止损原始值（不取整）；输入无效或等级不是 A/B/C 时返回 null。 */
export function calculateC2StopRaw(
  entry: number, lowT: number, sigma: number, grade: SealQualityGrade,
): number | null {
  if (!finitePositive(entry) || !finitePositive(lowT) || !finitePositive(sigma) || !isGrade(grade)) return null;
  const base = Math.max(entry * (1 - 1.5 * sigma), lowT * 0.99);
  if (grade !== "C") return base;
  return Math.min(base + 0.3 * sigma * entry, entry * (1 - 0.5 * sigma));
}

export function calculateC2Stop(entry: number, lowT: number, sigma: number, grade: SealQualityGrade) {
  const raw = calculateC2StopRaw(entry, lowT, sigma, grade);
  return raw === null ? null : round2(raw);
}

function skipPlan(input: C2PlanInput, oneWordBoard: boolean, reason: string): C2Plan {
  return {
    status: "SKIP", grade: input.grade, alpha: null, beta: null, BL: null, BU: null,
    previewEntry: null, previewStop: null, previewTarget: null, skipReasons: [reason], oneWordBoard,
    lowT: finitePositive(input.lowT) ? input.lowT : null,
    sigmaT: finitePositive(input.sigma) ? input.sigma : null,
    atr14T: finitePositive(input.atr14) ? input.atr14 : null,
  };
}

export function buildC2Plan(input: C2PlanInput): C2Plan {
  const { closeT, lowT, openT, previousClose, limitRate, sigma, atr14, grade } = input;
  const oneWordBoard = isOneWordLimitUp(openT, lowT, previousClose, limitRate, input.priceMode);
  if (!finitePositive(closeT) || !finitePositive(lowT) || !finitePositive(sigma) ||
      !finitePositive(atr14) || !isGrade(grade)) {
    return skipPlan(input, oneWordBoard, "C1 等级或 ATR14/σ 缺失");
  }

  const alpha = ALPHA[grade];
  const beta = BETA[grade];
  const BU = round2(closeT * (1 - alpha * sigma));
  const BL = round2(Math.max(closeT * (1 - beta * sigma), closeT * 0.93, lowT * 1.005));
  const previewEntry = round2((BL + BU) / 2);
  const previewStopRaw = calculateC2StopRaw(previewEntry, lowT, sigma, grade);
  const [lowerMult, upperMult] = TARGET_ATR_MULT[grade];
  const previewTarget = {
    lower: round2(previewEntry + lowerMult * atr14),
    upper: round2(previewEntry + upperMult * atr14),
  };

  const skipReasons: string[] = [];
  if (oneWordBoard) skipReasons.push("一字涨停");
  if (BU < BL) skipReasons.push("BU < BL");
  if ((BU - BL) / closeT < 0.3 * sigma) skipReasons.push("区间宽度 < 0.30×σ×close_T");
  const stopAtBL = calculateC2StopRaw(BL, lowT, sigma, grade);
  if (stopAtBL === null || !(BL > stopAtBL) || BL - stopAtBL < 0.5 * atr14) {
    skipReasons.push("BL − S(BL) < 0.5×ATR14");
  }

  return {
    status: skipReasons.length ? "SKIP" : "READY",
    grade, alpha, beta, BL, BU, previewEntry,
    previewStop: previewStopRaw === null ? null : round2(previewStopRaw),
    previewTarget, skipReasons, oneWordBoard,
    lowT, sigmaT: sigma, atr14T: atr14,
  };
}

/**
 * T+1 开盘判定。σ / ATR14 默认用计划里的 T 日值；回测若要试 T+1 口径可通过 overrides 传入。
 * low_T 只从计划取，不接受调用方传入。
 */
export function evaluateC2Open(
  plan: C2Plan, open1: number,
  overrides: { sigma?: number | null; atr14?: number | null } = {},
): C2OpenEvaluation {
  if (plan.status !== "READY" || plan.BL === null || plan.BU === null) {
    return { status: "SKIP", entry: null, stop: null, reason: "T日盘后SKIP" };
  }
  if (!Number.isFinite(open1) || open1 <= 0) {
    return { status: "SKIP", entry: null, stop: null, reason: "T+1开盘价无效" };
  }
  if (open1 < plan.BL || open1 > plan.BU) {
    return { status: "NO_FILL", entry: null, stop: null, reason: "开盘价不在[BL,BU]" };
  }
  const sigma = overrides.sigma !== undefined ? overrides.sigma : plan.sigmaT;
  const atr14 = overrides.atr14 !== undefined ? overrides.atr14 : plan.atr14T;
  if (!finitePositive(sigma) || !finitePositive(atr14) || !finitePositive(plan.lowT)) {
    return { status: "SKIP", entry: null, stop: null, reason: "计划缺少 low_T / ATR14 / σ" };
  }
  const stop = calculateC2StopRaw(open1, plan.lowT, sigma, plan.grade);
  if (stop === null || !(open1 > stop) || open1 - stop < 0.5 * atr14) {
    return {
      status: "SKIP", entry: round2(open1), stop: stop === null ? null : round2(stop),
      reason: "entry−S(entry)<0.5×ATR14",
    };
  }
  return { status: "BUY", entry: round2(open1), stop: round2(stop), reason: null };
}

export interface C2SkipRateReport {
  tDayCandidates: number;
  tDaySkipped: number;
  tDaySkipRate: number;
  tPlus1InZoneChecks: number;
  tPlus1Skipped: number;
  tPlus1SkipRate: number;
}

/** Aggregate the two filters separately. Pass only actual T+1 in-zone open evaluations. */
export function summarizeC2SkipRates(plans: C2Plan[], openChecks: C2OpenEvaluation[]): C2SkipRateReport {
  const tDaySkipped = plans.filter((plan) => plan.status === "SKIP").length;
  const tPlus1Checks = openChecks.filter((check) => check.status !== "NO_FILL");
  const tPlus1Skipped = tPlus1Checks.filter((check) => check.status === "SKIP").length;
  return {
    tDayCandidates: plans.length,
    tDaySkipped,
    tDaySkipRate: plans.length ? tDaySkipped / plans.length : 0,
    tPlus1InZoneChecks: tPlus1Checks.length,
    tPlus1Skipped,
    tPlus1SkipRate: tPlus1Checks.length ? tPlus1Skipped / tPlus1Checks.length : 0,
  };
}
