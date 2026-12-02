/**
 * V2.1 C1: limit-up seal quality and volatility normalization.
 *
 * All ratios in this module are decimal fractions (3% = 0.03).
 * This module is intentionally pure: data acquisition and UI integration remain
 * in the caller so the scoring rules can be tested without a database.
 */

export type SealQualityGrade = "A" | "B" | "C" | "UNKNOWN";
export type SealRatioSource = "direct" | "proxy" | "missing";

export interface SealQualityInput {
  stockCode: string;
  /** Seal amount observed at the agreed first-seal snapshot, in currency units. */
  sealAmount: number | null;
  /** Float market capitalization, in the same currency units as sealAmount. */
  floatMarketCap: number | null;
  openCount: number | null;
  /** First seal time, HH:MM or HH:MM:SS. */
  firstSealTime: string | null;
  /** Daily traded amount, in currency units; used only by the proxy. */
  amount: number | null;
  /** Seal-to-turnover ratio as a decimal fraction, e.g. 0.08 for 8%. */
  sealToTurnoverRatio?: number | null;
}

export interface SealQualityResult {
  stockCode: string;
  sealRatio: number | null;
  sealRatioSource: SealRatioSource;
  sealRatioScore: number | null;
  openCountScore: number | null;
  firstSealTimeScore: number | null;
  score: number | null;
  maxScore: 6 | 5 | null;
  grade: SealQualityGrade;
  skip: boolean;
  missingFactorCount: number;
}

export interface SealRatioCoverage {
  total: number;
  directAvailable: number;
  directMissing: number;
  directCoverageRate: number;
  directMissingRate: number;
  proxyEligible: number;
  proxyUsed: number;
  unresolved: number;
  proxyActivated: boolean;
}

/** Returns the 0/1/2 score for a decimal sealRatio. */
export function scoreSealRatio(sealRatio: number): number {
  if (!Number.isFinite(sealRatio) || sealRatio < 0) return 0;
  return sealRatio >= 0.03 ? 2 : sealRatio >= 0.01 ? 1 : 0;
}

export function scoreOpenCount(openCount: number | null): number | null {
  if (openCount === null || !Number.isFinite(openCount) || openCount < 0) return null;
  return openCount === 0 ? 2 : openCount === 1 ? 1 : 0;
}

export function scoreFirstSealTime(raw: string | null): number | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const minutes = hour * 60 + minute;
  if (minutes <= 10 * 60) return 2;
  if (minutes <= 13 * 60 + 30) return 1;
  return 0;
}

function validPositive(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

function directSealRatio(row: SealQualityInput): number | null {
  return validPositive(row.sealAmount) && validPositive(row.floatMarketCap)
    ? row.sealAmount / row.floatMarketCap
    : null;
}

function proxySealRatio(row: SealQualityInput): number | null {
  const ratio = row.sealToTurnoverRatio;
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio) || ratio < 0 ||
      !validPositive(row.amount) || !validPositive(row.floatMarketCap)) return null;
  const proxy = ratio * row.amount / row.floatMarketCap;
  return Number.isFinite(proxy) && proxy >= 0 ? proxy : null;
}

/**
 * Scores a batch so the >30% missing-rate proxy rule is applied consistently
 * to the entire batch, rather than changing behavior row-by-row.
 */
export function scoreSealQualityBatch(rows: SealQualityInput[]): {
  results: SealQualityResult[];
  coverage: SealRatioCoverage;
} {
  const directRatios = rows.map(directSealRatio);
  const directAvailable = directRatios.filter((x) => x !== null).length;
  const directMissing = rows.length - directAvailable;
  const directMissingRate = rows.length ? directMissing / rows.length : 0;
  const proxyActivated = rows.length > 0 && directMissingRate > 0.30;
  let proxyUsed = 0;
  let unresolved = 0;

  const results = rows.map((row, index): SealQualityResult => {
    let sealRatio = directRatios[index];
    let sealRatioSource: SealRatioSource = sealRatio === null ? "missing" : "direct";
    if (sealRatio === null && proxyActivated) {
      const proxy = proxySealRatio(row);
      if (proxy !== null) {
        sealRatio = proxy;
        sealRatioSource = "proxy";
        proxyUsed++;
      }
    }
    if (sealRatio === null) unresolved++;

    const sealRatioScore = sealRatio === null ? null : scoreSealRatio(sealRatio) *
      (sealRatioSource === "proxy" ? 0.5 : 1);
    const openCountScore = scoreOpenCount(row.openCount);
    const firstSealTimeScore = scoreFirstSealTime(row.firstSealTime);
    const missingFactorCount = Number(sealRatioScore === null) +
      Number(openCountScore === null) + Number(firstSealTimeScore === null);
    const unknown = sealRatioScore === null || missingFactorCount >= 2;
    const score = unknown ? null : (sealRatioScore ?? 0) +
      (openCountScore ?? 0) + (firstSealTimeScore ?? 0);
    const maxScore = sealRatioSource === "proxy" ? 5 : 6;
    let grade: SealQualityGrade = "UNKNOWN";
    if (!unknown && score !== null) {
      if (sealRatioSource === "proxy") {
        grade = score >= 4 ? "A" : score >= 3 ? "B" : "C";
      } else {
        grade = score >= 5 ? "A" : score >= 3 ? "B" : "C";
      }
    }
    return {
      stockCode: row.stockCode, sealRatio, sealRatioSource, sealRatioScore,
      openCountScore, firstSealTimeScore, score, maxScore: unknown ? null : maxScore,
      grade, skip: unknown, missingFactorCount,
    };
  });

  return {
    results,
    coverage: {
      total: rows.length,
      directAvailable,
      directMissing,
      directCoverageRate: rows.length ? directAvailable / rows.length : 0,
      directMissingRate,
      proxyEligible: rows.filter((row, i) => directRatios[i] === null && proxySealRatio(row) !== null).length,
      proxyUsed,
      unresolved,
      proxyActivated,
    },
  };
}

export interface OhlcBar {
  high: number;
  low: number;
  close: number;
}

/**
 * Wilder ATR14 over chronological bars. Needs at least 15 bars because the
 * first true range requires the prior close; returns null for invalid data.
 */
export function calculateWilderAtr14(bars: OhlcBar[]): number | null {
  if (bars.length < 15) return null;
  const trueRanges: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const current = bars[i];
    const previous = bars[i - 1];
    if (![current.high, current.low, current.close, previous.close].every(Number.isFinite) ||
        current.high < current.low || current.close <= 0 || previous.close <= 0) return null;
    trueRanges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    ));
  }
  if (trueRanges.length < 14) return null;
  let atr = trueRanges.slice(0, 14).reduce((sum, value) => sum + value, 0) / 14;
  for (let i = 14; i < trueRanges.length; i++) {
    atr = (atr * 13 + trueRanges[i]) / 14;
  }
  return Number.isFinite(atr) ? atr : null;
}

/** V2.1 volatility normalization: clamp(ATR14 / close_T, 0.02, 0.08). */
export function deriveSigma(atr14: number | null, close: number): number | null {
  if (atr14 === null || !Number.isFinite(atr14) || atr14 <= 0 ||
      !Number.isFinite(close) || close <= 0) return null;
  return Math.max(0.02, Math.min(0.08, atr14 / close));
}
