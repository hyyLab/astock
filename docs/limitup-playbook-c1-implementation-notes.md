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


## Live pipeline integration (C1)

The `/api/picks` pipeline now builds a separate two-session event-candidate set from `DailyBarAll`, `LimitUp`, and `BrokenLimit`. It reads sealed-event metadata from `LimitUp` and touched-but-unsealed metadata from `BrokenLimit`; trend A/C/D selection and ranking remain unchanged. The legacy event 100-point score, sentiment adjustments, and legacy execution-tier/playbook fields are not imported. Candidate C1 fields are calculated only through `scoreSealQualityBatch`.

The coverage object is calculated across the full event-candidate batch before the 20-card display cap. It includes candidate count, direct sealRatio coverage/missing rate, proxy activation/eligibility/use, unresolved count, and ATR14/σ availability. The Picks page displays the C1 grade, factor scores, σ, and coverage summary.

### Data semantics and proxy limitation

- Direct ratio is computed as `LimitUp.sealAmount / floatMarketCap`; the schema comments describe both as yuan, but do not prove the sampling timestamp.
- `sealAmount` is documented only as “封单资金（元）”. Its equivalence to the required first-seal-after snapshot remains an explicit assumption for controller review.
- `BrokenLimit` has no `sealAmount` field and therefore contributes to the direct missing rate.
- Neither `LimitUp` nor `BrokenLimit` currently stores `sealToTurnoverRatio`. If direct missing rate exceeds 30%, the C1 module activates the proxy path, but proxy eligible/used remain zero until a verified source is supplied. No proxy is fabricated from unrelated fields.
- No schema migration or collector change is included.

### Verification status

- The C1 synthetic assertions were executed with Node.js 22 against the C1 calculation module logic: direct scoring, proxy threshold/0.5 weight, UNKNOWN/SKIP, Wilder ATR14, and σ clamp all passed.
- The full repository test script and typecheck were not run in the project workspace.
- This environment has no connection to the project's PostgreSQL database. Consequently no real DB coverage numbers are claimed here; the live API and Picks UI expose those figures when run in the application environment. The main controller must review the runtime coverage and the `sealAmount` timing assumption before C1 acceptance.
- C2 remains out of scope until C1 review is approved.
