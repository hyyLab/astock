import assert from "node:assert/strict";
import {
  calculateWilderAtr14,
  deriveSigma,
  scoreFirstSealTime,
  scoreOpenCount,
  scoreSealQualityBatch,
  scoreSealRatio,
  type SealQualityInput,
} from "../src/backtest/limitUpPlaybookC1";

assert.equal(scoreSealRatio(0.03), 2);
assert.equal(scoreSealRatio(0.01), 1);
assert.equal(scoreSealRatio(0.0099), 0);
assert.equal(scoreOpenCount(0), 2);
assert.equal(scoreOpenCount(1), 1);
assert.equal(scoreOpenCount(2), 0);
assert.equal(scoreFirstSealTime("10:00:00"), 2);
assert.equal(scoreFirstSealTime("10:01"), 1);
assert.equal(scoreFirstSealTime("13:30"), 1);
assert.equal(scoreFirstSealTime("13:31"), 0);
assert.equal(scoreFirstSealTime(null), null);

const directRows: SealQualityInput[] = [{
  stockCode: "600001", sealAmount: 3_000_000, floatMarketCap: 100_000_000,
  openCount: 0, firstSealTime: "09:45:00", amount: 20_000_000,
}];
const direct = scoreSealQualityBatch(directRows);
assert.equal(direct.results[0].sealRatio, 0.03);
assert.equal(direct.results[0].score, 6);
assert.equal(direct.results[0].grade, "A");
assert.equal(direct.results[0].sealRatioSource, "direct");
assert.equal(direct.coverage.directCoverageRate, 1);
assert.equal(direct.coverage.proxyActivated, false);

const proxyRows: SealQualityInput[] = Array.from({ length: 10 }, (_, index) => ({
  stockCode: `60000${index}`, sealAmount: index === 0 ? 3_000_000 : null,
  floatMarketCap: 100_000_000, openCount: 0, firstSealTime: "09:50",
  amount: 20_000_000, sealToTurnoverRatio: 0.15,
}));
const proxy = scoreSealQualityBatch(proxyRows);
assert.equal(proxy.coverage.directMissingRate, 0.9);
assert.equal(proxy.coverage.proxyActivated, true);
assert.equal(proxy.results[1].sealRatio, 0.03);
assert.equal(proxy.results[1].sealRatioSource, "proxy");
assert.equal(proxy.results[1].sealRatioScore, 1);
assert.equal(proxy.results[1].maxScore, 5);
assert.equal(proxy.results[1].grade, "A");

const missingRows: SealQualityInput[] = [{
  stockCode: "600099", sealAmount: null, floatMarketCap: 100_000_000,
  openCount: null, firstSealTime: null, amount: 10_000_000,
}];
const missing = scoreSealQualityBatch(missingRows);
assert.equal(missing.results[0].grade, "UNKNOWN");
assert.equal(missing.results[0].skip, true);
assert.equal(missing.coverage.unresolved, 1);

const bars = Array.from({ length: 15 }, () => ({ high: 10.2, low: 9.8, close: 10 }));
const atr = calculateWilderAtr14(bars);
assert.ok(atr !== null && Math.abs(atr - 0.4) < 1e-10);
assert.equal(deriveSigma(0.4, 10), 0.04);
assert.equal(deriveSigma(0.1, 10), 0.02);
assert.equal(deriveSigma(1, 10), 0.08);
assert.equal(calculateWilderAtr14(bars.slice(0, 14)), null);

console.log("C1 synthetic checks passed: seal score, proxy coverage, UNKNOWN, Wilder ATR14, sigma clamp.");


const unavailableProxyRows: SealQualityInput[] = Array.from({ length: 4 }, (_, index) => ({
  stockCode: `60010${index}`, sealAmount: null, floatMarketCap: 100_000_000,
  openCount: 0, firstSealTime: "09:50", amount: 20_000_000,
}));
const unavailableProxy = scoreSealQualityBatch(unavailableProxyRows);
assert.equal(unavailableProxy.coverage.proxyActivated, true);
assert.equal(unavailableProxy.coverage.proxyEligible, 0);
assert.equal(unavailableProxy.coverage.proxyUsed, 0);
assert.equal(unavailableProxy.coverage.unresolved, 4);
assert.ok(unavailableProxy.results.every((row) => row.grade === "UNKNOWN" && row.skip));
