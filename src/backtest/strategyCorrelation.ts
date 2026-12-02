// ============================================================
// 打板 vs 趋势：收益相关性与回撤重合度（互补性验收项）
//
// 输入均为「按交易日的日收益」（小数，0.01 = 1%）。
// - 趋势战法：回测净值曲线 dailyReturn（空仓日为 0，本身就是组合收益）。
// - 打板分桶：按 T+1 日期聚合的等权收盘溢价；没有信号的交易日视为空仓 = 0。
// 两种相关系数都给出：
//   pearsonAll    — 以趋势日历为全集，打板空仓日补 0（组合层面的真实相关）
//   pearsonActive — 只取两边当天都有持仓/信号的日子（条件相关，排除"都空仓"造成的虚高/虚低）
// 回撤重合度：各自复利净值的回撤深度 ≤ -ddThreshold 记为「处于回撤」，
//   overlapJaccard = 同时处于回撤的天数 / 任一处于回撤的天数；越低越互补。
// ============================================================

export interface DailyPoint { tradeDate: string; ret: number }
export interface CorrelationRow {
  a: string; b: string; days: number; activeDays: number;
  pearsonAll: number | null; pearsonActive: number | null; spearmanAll: number | null;
  ddThreshold: number; aDrawdownDays: number; bDrawdownDays: number; bothDrawdownDays: number; overlapJaccard: number | null;
  /** a 的最差 10% 交易日里，b 同日平均收益（小数）；负值越大说明尾部同跌 */
  bOnAWorstDecileAvg: number | null;
  verdict: string;
}

function pearson(x: number[], y: number[]): number | null {
  const n = x.length; if (n < 10) return null;
  const mx = x.reduce((s, v) => s + v, 0) / n, my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}
function ranks(x: number[]) {
  const idx = x.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]); const r = new Array<number>(x.length);
  for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; }
  return r;
}
function drawdownFlags(rets: number[], threshold: number) {
  let e = 1, peak = 1; return rets.map((r) => { e *= 1 + r; peak = Math.max(peak, e); return e / peak - 1 <= -threshold; });
}

export function correlateSeries(aName: string, a: DailyPoint[], bName: string, b: DailyPoint[], calendar: string[], ddThreshold = 0.05): CorrelationRow {
  const am = new Map(a.map((p) => [p.tradeDate, p.ret])), bm = new Map(b.map((p) => [p.tradeDate, p.ret]));
  const ax = calendar.map((d) => am.get(d) ?? 0), bx = calendar.map((d) => bm.get(d) ?? 0);
  const act = calendar.map((d, i) => ({ d, i })).filter(({ d }) => (am.get(d) ?? 0) !== 0 && bm.has(d));
  const af = drawdownFlags(ax, ddThreshold), bf = drawdownFlags(bx, ddThreshold);
  const both = af.filter((f, i) => f && bf[i]).length, either = af.filter((f, i) => f || bf[i]).length;
  const order = ax.map((v, i) => [v, i] as const).filter(([v]) => v !== 0).sort((p, q) => p[0] - q[0]);
  const worst = order.slice(0, Math.max(1, Math.floor(order.length / 10))).map(([, i]) => bx[i]);
  const pAll = pearson(ax, bx), pAct = pearson(act.map(({ i }) => ax[i]), act.map(({ i }) => bx[i]));
  const jac = either ? both / either : null;
  const verdict = pAll === null ? "样本不足（重叠交易日 < 10），不下结论"
    : Math.abs(pAll) < 0.2 && (jac === null || jac < 0.3) ? "低相关且回撤少重合：互补性成立（描述性）"
    : pAll >= 0.5 || (jac !== null && jac >= 0.5) ? "高相关或回撤高度重合：叠加难以分散风险"
    : "中等相关：有一定分散效果";
  return {
    a: aName, b: bName, days: calendar.length, activeDays: act.length,
    pearsonAll: pAll, pearsonActive: pAct, spearmanAll: calendar.length >= 10 ? pearson(ranks(ax), ranks(bx)) : null,
    ddThreshold, aDrawdownDays: af.filter(Boolean).length, bDrawdownDays: bf.filter(Boolean).length, bothDrawdownDays: both, overlapJaccard: jac,
    bOnAWorstDecileAvg: worst.length ? worst.reduce((s, v) => s + v, 0) / worst.length : null,
    verdict,
  };
}
