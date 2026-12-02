# V2.1 C2 implementation notes
C2 implements T-day low-buy zone, stop, previewTarget, T-day SKIP, T+1 opening fill/second SKIP and one-word-board exclusion. C3 four-branch TP2/SL_T2 is not implemented.
- Reuse C1 ATR14(T) and sigma=clamp(ATR14(T)/close_T,0.02,0.08).
- A/B/C alpha=.10/.15/.20; beta=.60/.80/1.00.
- BU=round2(close_T×(1−alpha×sigma)); BL=round2(max(close_T×(1−beta×sigma),close_T×.93,low_T×1.005)).
- previewEntry=round2((BL+BU)/2); previewTarget=previewEntry+[A:1.4..2.4,B:1.0..1.7,C:.65..1.1]×ATR14(T), display-only.
- S=max(entry×(1−1.5sigma),low_T×.99); C only S_C=min(S+.3sigma×entry,entry×(1−.5sigma)).
- T-day SKIP: BU<BL, width/close_T<.30sigma, or BL−S(BL)<.5ATR14(T); one-word board excluded when open_T and low_T both within .001 of round2(previousClose×(1+L)).
- T+1 fill only in closed [BL,BU], entry=open_1; second SKIP when entry−S(entry)<.5ATR14(T).
- Stop validated at full precision and rounded to cents for display. No TP2/execTarget/sigma1/C3 branch generation.
- Live API only builds T-day preview; evaluateC2Open is a pure T+1 execution/backtest hook and does not fabricate future bars.

The `summarizeC2SkipRates` helper reports T-day plan SKIP rate and T+1 in-zone second-SKIP rate separately. T+1 denominator excludes `NO_FILL`; the caller supplies actual in-zone open evaluations. No historical event-playbook backtest has been run as part of this commit.
