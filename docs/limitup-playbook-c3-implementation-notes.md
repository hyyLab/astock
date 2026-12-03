# C3 V2.1 implementation notes

- C3 is a pure T+1 close target builder and T+2 execution evaluator. It does not accept/read C2 previewTarget.
- sigma1 is recomputed as clamp(ATR14(T+1)/C1, 0.02, 0.08).
- Branch priority: close1 <= S; then close1 at limit-up; then close1 > open1; otherwise bearish recovered. Low1 <= S with close1 > S is separately exposed.
- T+2 one-word limit-up precedes every other exit. Delayed holds are tracked separately and T+5 close is labelled as an assumed market fill.
- Panic rebound requires explicit fill evidence/time. With daily bars only, 09:45 market liquidation uses close as a labelled proxy, not an actual 09:45 price.
- Daily dual-trigger uses conservative SL-first proxy. Daily close exits are labelled non-14:45 approximations.
- Current /api/picks has no actual T+1/T+2 future bars; this pure module is intentionally not wired to fabricate C3 values in the live candidate response. A historical walk-forward caller must provide actual entry, S, T+1 bars and T+2..T+5 bars.
- Full backtest is not run. Synthetic script is provided.
