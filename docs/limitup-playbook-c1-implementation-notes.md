# V2.1 C1 implementation notes

## Scope

This commit adds pure C1 calculation primitives only:

- Seal quality: sealRatio + openCount + firstSealTime, with A/B/C/UNKNOWN grades.
- Direct sealRatio coverage and the >30% missing-rate proxy activation rule.
- Wilder ATR14 and sigma normalization.

No C2 buy zone, stop-loss, preview target, T+1 execution, T+2 exit branch, or C4 backtest logic is included.

## Data contract

- `sealAmount` and `floatMarketCap` use the same currency unit.
- `sealRatio = sealAmount / floatMarketCap` is stored and scored as a decimal fraction (3% = 0.03).
- The optional `sealToTurnoverRatio` proxy input is also a decimal fraction. The proxy is `sealToTurnoverRatio * amount / floatMarketCap`.
- Proxy scoring multiplies only the sealRatio factor score by 0.5. Its maximum total score is 5 and the provisional A threshold is 4.
- If sealRatio remains unavailable, or at least two of the three factors are missing, the result is UNKNOWN and SKIP.
- First-seal time boundaries: <=10:00 scores 2; >10:00 through 13:30 scores 1; >13:30 scores 0.

## ATR

Wilder ATR14 uses true range from chronological OHLC bars, seeds with the arithmetic mean of the first 14 true ranges, then applies `(previousATR * 13 + currentTR) / 14`. Sigma is clamped to [0.02, 0.08].

## Integration/data limitations found on the selected base

The selected base commit `c3c508f` does not contain `LimitUpEventCandidate` or `buildLimitUpEventCandidates`; those exist on the separate `feat/picks-limitup-dip` line. This C1 commit therefore does not import that branch's old event scoring or old playbook fields.

The current `LimitUp` Prisma model exposes `sealAmount`, `amount`, and `floatMarketCap`, but no explicit seal-to-turnover-ratio field. The pure proxy path is implemented and tested when that input is supplied; wiring a live proxy requires confirming/adding the source field and its units. Also, the schema comment calls `sealAmount` “封单资金” but does not establish that it is the required first-seal-time snapshot. That source-time semantics must be verified before claiming the live field fully satisfies V2.1.

The code computes the direct coverage rate on a supplied event batch; no database coverage figure is claimed in this commit because this environment has no project database access.
