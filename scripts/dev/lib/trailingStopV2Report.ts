/**
 * 移动止损第二轮：统计与 Markdown 报告（纯函数）。
 */
import {
  COST_PCT,
  LAST,
  THIN_N,
  holdOnly,
  runBaseline,
  runE,
  runO,
  runP,
  runRound1,
  type BaselineResult,
  type Category,
  type Sample,
  type StageTwoParams,
  type Trade,
} from "./trailingStopV2Core";
import { DEFAULT_TRAIL_PARAMS } from "./trailingStop";

// ───────────────────────── 预注册参数（先验默认，不从本批数据挑）─────────────────────────
export const DEFAULT_V2: StageTwoParams = {
  a: 1.0,
  trail: { ...DEFAULT_TRAIL_PARAMS },
  breakeven: true,
};
export const GRID_A = [0.5, 1.0, 1.5];
export const GRID_K = [1.0, 1.5, 2.0, 2.5, Infinity];
export const GRID_P_FRAC = [0.5, 0.7];
export const GRID_P_K = [1.0, 1.5, 2.0];
export const TRAIN_SHARE = 0.6;
const BOOT_REPS = 2000;

// ───────────────────────── 小工具 ─────────────────────────
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const quantile = (xs: number[], q: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "N/A");
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "N/A");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "N/A");
const sgn = (x: number) => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "N/A");
const kLabel = (k: number) => (Number.isFinite(k) ? `${k}` : "∞(纯延长)");
const pctOf = (x: number, n: number) => (n ? `${((x / n) * 100).toFixed(1)}%` : "—");
const thin = (n: number) => (n < THIN_N ? "（样本薄）" : "");

export function table(headers: string[], rows: string[][]): string {
  return [
    "| " + headers.join(" | ") + " |",
    "| " + headers.map(() => "---").join(" | ") + " |",
    ...rows.map((r) => "| " + r.join(" | ") + " |"),
  ].join("\n");
}

/** 按 T 日聚类的块 bootstrap：同一天的样本高度相关，不能当独立样本。 */
export function clusterBootstrapCI(deltas: number[], clusters: string[], reps = BOOT_REPS, seed = 20261203): [number, number] {
  if (!deltas.length) return [NaN, NaN];
  const byC = new Map<string, { s: number; n: number }>();
  deltas.forEach((d, i) => {
    const c = byC.get(clusters[i]) ?? { s: 0, n: 0 };
    c.s += d;
    c.n += 1;
    byC.set(clusters[i], c);
  });
  const groups = [...byC.values()];
  let x = seed >>> 0;
  const rnd = () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
  const means: number[] = [];
  for (let r = 0; r < reps; r++) {
    let s = 0;
    let n = 0;
    for (let g = 0; g < groups.length; g++) {
      const pick = groups[Math.floor(rnd() * groups.length)];
      s += pick.s;
      n += pick.n;
    }
    means.push(n ? s / n : 0);
  }
  return [quantile(means, 0.025), quantile(means, 0.975)];
}

// ───────────────────────── 汇总 ─────────────────────────
export interface Summary {
  n: number;
  avgNet: number;
  medianNet: number;
  winRate: number;
  avgHold: number;
  maxLoss: number;
  avgGiveback: number;
  categories: Record<Category, number>;
  activated: number;
  trailExit: number;
  floorExit: number;
}

export function summarize(trades: Trade[]): Summary {
  const categories: Record<Category, number> = { TARGET: 0, FIXED_SL: 0, TRAIL_SL: 0, TIME: 0 };
  for (const t of trades) categories[t.category]++;
  return {
    n: trades.length,
    avgNet: mean(trades.map((t) => t.netPct)),
    medianNet: median(trades.map((t) => t.netPct)),
    winRate: trades.length ? (trades.filter((t) => t.netPct > 0).length / trades.length) * 100 : 0,
    avgHold: mean(trades.map((t) => t.holdDays)),
    maxLoss: trades.length ? Math.min(...trades.map((t) => t.netPct)) : 0,
    avgGiveback: mean(trades.filter((t) => t.grossPct > 0).map((t) => t.givebackPctPoints)),
    categories,
    activated: trades.filter((t) => t.activated).length,
    trailExit: trades.filter((t) => t.trailExit).length,
    floorExit: trades.filter((t) => t.floorExit).length,
  };
}

export interface PairedStats {
  n: number;
  meanDelta: number;
  ci: [number, number];
  better: number;
  worse: number;
  gainSum: number;
  lossSum: number;
  /** 第一轮口径：回吐改善（A 回吐 − 新回吐，取正）合计与笔数。 */
  givebackSaved: number;
  givebackSavedN: number;
}

export function paired(a: Trade[], b: Trade[], clusters: string[], withCI = true): PairedStats {
  const d = b.map((t, i) => t.netPct - a[i].netPct);
  const gbSaved = b.map((t, i) => Math.max(0, a[i].givebackPctPoints - t.givebackPctPoints));
  return {
    n: d.length,
    meanDelta: mean(d),
    ci: withCI ? clusterBootstrapCI(d, clusters) : [NaN, NaN],
    better: d.filter((x) => x > 1e-9).length,
    worse: d.filter((x) => x < -1e-9).length,
    gainSum: sum(d.filter((x) => x > 0)),
    lossSum: -sum(d.filter((x) => x < 0)),
    givebackSaved: sum(gbSaved),
    givebackSavedN: gbSaved.filter((x) => x > 1e-9).length,
  };
}

// ───────────────────────── 主分析 ─────────────────────────
export interface AnalyzeMeta {
  branchLabel: string;
  dataEnd: string;
  firstT: string;
  lastT: string;
  entryAtr: "T1" | "T";
  funnel: Array<[string, number]>;
  skipped: Record<string, number>;
}

export interface CoreNumbers {
  n: number;
  e: { activated: number; trailExit: number; meanDelta: number; ci: [number, number] };
  o: { activated: number; trailExit: number; meanDelta: number; ci: [number, number] };
  v2: { activated: number; trailExit: number; trailShare: number; meanDelta: number; ci: [number, number] };
  firstBoard: { n: number; meanDelta: number; gainSum: number; lossSum: number; worse: number };
  round1PureTrailC: number;
  round1StructC: number;
  /** 激活子集：吊灯相对「纯延长」的均值差与尾部（P5）。 */
  trailVsHold: { n: number; meanDelta: number; p5V2: number; p5Hold: number; p5A: number };
}

export function analyze(samples: Sample[], meta: AnalyzeMeta): { report: string; core: CoreNumbers } {
  const n = samples.length;
  const clusters = samples.map((s) => s.tDate);
  const base: BaselineResult[] = samples.map(runBaseline);
  const A = base.map((b) => b.trade);
  const unresolved = base.filter((b) => b.unresolved).length;
  const kinds = { T2_CLOSE: 0, ONE_WORD_HOLD: 0, T2_TARGET: 0, OTHER: 0 };
  for (const b of base) kinds[b.kind]++;

  const tDates = [...new Set(clusters)].sort();
  const cut = tDates[Math.max(0, Math.floor(tDates.length * TRAIN_SHARE) - 1)] ?? "";
  const isTrain = samples.map((s) => s.tDate <= cut);
  const idxTrain = samples.map((_, i) => i).filter((i) => isTrain[i]);
  const idxValid = samples.map((_, i) => i).filter((i) => !isTrain[i]);
  const sub = (xs: Trade[], ids: number[]) => ids.map((i) => xs[i]);
  const meanDeltaOn = (xs: Trade[], ids: number[]) => mean(ids.map((i) => xs[i].netPct - A[i].netPct));

  const runAll = (fn: (s: Sample, b: BaselineResult) => Trade) => samples.map((s, i) => fn(s, base[i]));
  const withK = (p: StageTwoParams, k: number, a = p.a): StageTwoParams =>
    (Number.isFinite(k) ? { ...p, a, trail: { ...p.trail, k } } : { ...holdOnly(p), a });

  // 默认方案
  const E = runAll((s, b) => runE(s, b, DEFAULT_V2));
  const O = runAll((s, b) => runO(s, b, DEFAULT_V2));
  const V2 = samples.map((_, i) => (E[i].activated ? E[i] : O[i]));
  const EH = runAll((s, b) => runE(s, b, holdOnly(DEFAULT_V2)));
  const OH = runAll((s, b) => runO(s, b, holdOnly(DEFAULT_V2)));
  const V2H = samples.map((_, i) => (EH[i].activated ? EH[i] : OH[i]));
  const P = runAll((s, b) => runP(s, b, DEFAULT_V2, 0.5));
  const V2P = samples.map((_, i) => (V2[i].activated ? V2[i] : P[i]));

  // 第一轮复刻
  const R1B = samples.map((s) => runRound1(s, "B"));
  const R1B0 = samples.map((s) => runRound1(s, "B0"));
  const R1C = samples.map((s) => runRound1(s, "C"));
  const R1C0 = samples.map((s) => runRound1(s, "C0"));

  const named: Array<[string, Trade[]]> = [
    ["A 基线（V2.1 现状）", A],
    ["E 默认：T+2 延长段移动止损", E],
    ["O 默认：一字延长段移动止损", O],
    ["**V2 = E + O（推荐）**", V2],
    ["P：execTarget 卖 50% + 余仓移动止损", P],
    ["V2 + P", V2P],
    ["第一轮 B 复刻（2.5×ATR）", R1B],
    ["第一轮 C 复刻（1.8/1.3/1.0×ATR）", R1C],
  ];
  const sums = named.map(([label, xs]) => [label, summarize(xs)] as const);

  const censusRows = sums.map(([label, s]) => [
    label, `${s.n}`,
    `${s.categories.TARGET} (${pctOf(s.categories.TARGET, s.n)})`,
    `${s.categories.FIXED_SL} (${pctOf(s.categories.FIXED_SL, s.n)})`,
    `${s.categories.TRAIL_SL} (${pctOf(s.categories.TRAIL_SL, s.n)})`,
    `${s.categories.TIME} (${pctOf(s.categories.TIME, s.n)})`,
    `${s.activated} (${pctOf(s.activated, s.n)})`,
    s.activated ? `${s.trailExit}（其中保本 ${s.floorExit}）/ ${s.activated} = ${pctOf(s.trailExit, s.activated)}` : "—",
  ]);

  const metricRows = sums.map(([label, s]) => [
    label, f2(s.avgNet), f2(s.medianNet), f1(s.winRate), f2(s.avgHold), f2(s.maxLoss), f2(s.avgGiveback),
  ]);

  const pairedRows: string[][] = [];
  const pairedByName = new Map<string, PairedStats>();
  for (const [label, xs] of named.slice(1)) {
    const ps = paired(A, xs, clusters);
    pairedByName.set(label, ps);
    pairedRows.push([
      label, sgn(ps.meanDelta), `[${f3(ps.ci[0])}, ${f3(ps.ci[1])}]`,
      `${ps.better} / ${ps.worse}`, f1(ps.gainSum), f1(ps.lossSum),
      `${f1(ps.givebackSaved)}（${ps.givebackSavedN} 笔）`,
    ]);
  }

  // 第一轮归因：同一套结构改动，开/关吊灯
  const r1 = (xs: Trade[]) => paired(A, xs, clusters, false).meanDelta;
  const r1Rows = [
    ["第一轮 B（结构改动 + 2.5×ATR 吊灯）", sgn(r1(R1B)), `${summarize(R1B).categories.TRAIL_SL}`],
    ["第一轮 B0（同样结构改动，不启用吊灯）", sgn(r1(R1B0)), "0"],
    ["第一轮 C（结构改动 + 分段吊灯）", sgn(r1(R1C)), `${summarize(R1C).categories.TRAIL_SL}`],
    ["第一轮 C0（同样结构改动，不启用吊灯）", sgn(r1(R1C0)), "0"],
  ];
  const pureTrailC = r1(R1C) - r1(R1C0);
  const pureTrailB = r1(R1B) - r1(R1B0);
  const r1FixedA = summarize(A).categories.FIXED_SL;
  const r1FixedC0 = summarize(R1C0).categories.FIXED_SL;

  // E 网格
  const gridRows: string[][] = [];
  type GridCell = { a: number; k: number; train: number; valid: number; all: number; act: number; actTrain: number };
  const cells: GridCell[] = [];
  for (const a of GRID_A) {
    const H = runAll((s, b) => runE(s, b, { ...holdOnly(DEFAULT_V2), a }));
    for (const k of GRID_K) {
      const p = withK(DEFAULT_V2, k, a);
      const X = runAll((s, b) => runE(s, b, p));
      const act = X.map((t, i) => (t.activated ? i : -1)).filter((i) => i >= 0);
      const trailN = act.filter((i) => X[i].trailExit).length;
      const vsHold = act.map((i) => X[i].netPct - H[i].netPct);
      const kill = vsHold.filter((d) => d < -1e-9);
      const save = vsHold.filter((d) => d > 1e-9);
      const cell: GridCell = {
        a, k, all: meanDeltaOn(X, samples.map((_, i) => i)),
        train: meanDeltaOn(X, idxTrain), valid: meanDeltaOn(X, idxValid),
        act: act.length, actTrain: act.filter((i) => isTrain[i]).length,
      };
      cells.push(cell);
      gridRows.push([
        `${a}`, kLabel(k), `${act.length}${thin(act.length)}`, pctOf(act.length, n),
        Number.isFinite(k) ? `${trailN} (${pctOf(trailN, act.length)})` : "—",
        sgn(cell.all), sgn(mean(act.map((i) => X[i].netPct - A[i].netPct))),
        Number.isFinite(k) ? `${kill.length} / ${f1(-sum(kill))}` : "—",
        Number.isFinite(k) ? `${save.length} / ${f1(sum(save))}` : "—",
        sgn(cell.train), sgn(cell.valid),
      ]);
    }
  }
  const finiteCells = cells.filter((c) => Number.isFinite(c.k) && c.actTrain >= THIN_N);
  const best = finiteCells.length ? finiteCells.reduce((x, y) => (y.train > x.train ? y : x)) : null;
  const defCell = cells.find((c) => c.a === DEFAULT_V2.a && c.k === DEFAULT_V2.trail.k);

  // O 网格
  const OHall = OH;
  const oRows: string[][] = GRID_K.map((k) => {
    const X = runAll((s, b) => runO(s, b, withK(DEFAULT_V2, k)));
    const act = X.map((t, i) => (t.activated ? i : -1)).filter((i) => i >= 0);
    const vsHold = act.map((i) => X[i].netPct - OHall[i].netPct);
    return [
      kLabel(k), `${act.length}${thin(act.length)}`,
      Number.isFinite(k) ? `${act.filter((i) => X[i].trailExit).length}` : "—",
      sgn(meanDeltaOn(X, samples.map((_, i) => i))), sgn(mean(act.map((i) => X[i].netPct - A[i].netPct))),
      Number.isFinite(k) ? sgn(mean(vsHold)) : "—",
      sgn(meanDeltaOn(X, idxTrain)), sgn(meanDeltaOn(X, idxValid)),
    ];
  });

  // P 网格
  const pRows: string[][] = [];
  for (const fr of GRID_P_FRAC) {
    for (const k of GRID_P_K) {
      const X = runAll((s, b) => runP(s, b, withK(DEFAULT_V2, k), fr));
      const act = X.map((t, i) => (t.partial ? i : -1)).filter((i) => i >= 0);
      pRows.push([
        `${fr}`, `${k}`, `${act.length}${thin(act.length)}`,
        sgn(meanDeltaOn(X, samples.map((_, i) => i))), sgn(mean(act.map((i) => X[i].netPct - A[i].netPct))),
        `${act.filter((i) => X[i].netPct < A[i].netPct - 1e-9).length}`,
        sgn(meanDeltaOn(X, idxTrain)), sgn(meanDeltaOn(X, idxValid)),
      ]);
    }
  }

  // 消融（默认 V2 上）
  const ablate = (label: string, p: StageTwoParams): string[] => {
    const e = runAll((s, b) => runE(s, b, p));
    const o = runAll((s, b) => runO(s, b, p));
    const v = samples.map((_, i) => (e[i].activated ? e[i] : o[i]));
    const ps = paired(A, v, clusters, false);
    const sm = summarize(v);
    return [label, sgn(ps.meanDelta), `${sm.trailExit} / ${sm.activated}`, `${sm.floorExit}`, `${ps.worse}`, f1(ps.lossSum)];
  };
  const ablRows = [
    ablate("默认（buffer=clamp(0.3σ,0.5%,1.5%)，保本下限开）", DEFAULT_V2),
    ablate("去掉 buffer", { ...DEFAULT_V2, trail: { ...DEFAULT_V2.trail, bufferSigmaMult: 0 } }),
    ablate("关闭保本下限（floor = 原 T+2 止损）", { ...DEFAULT_V2, breakeven: false }),
    ablate("去掉 buffer + 关闭保本", { ...DEFAULT_V2, breakeven: false, trail: { ...DEFAULT_V2.trail, bufferSigmaMult: 0 } }),
    ablate("纯延长持有（无吊灯，只有保本下限）", holdOnly(DEFAULT_V2)),
  ];

  // 正常波动：激活后每条路径「从持仓最高价到收盘」的最大回撤（ATR 倍数）
  const pullbackRows: string[][] = [];
  const pullbackOf = (s: Sample, from: number): number => {
    let hwm = Math.max(...s.forward.slice(0, from + 1).map((b) => b.high));
    let worst = 0;
    for (let i = from + 1; i <= LAST; i++) {
      const b = s.forward[i];
      hwm = Math.max(hwm, b.high);
      if (b.atr > 0) worst = Math.max(worst, (hwm - b.close) / b.atr);
    }
    return worst;
  };
  const addPull = (label: string, ids: number[], from: (i: number) => number) => {
    const cont: number[] = [];
    const fail: number[] = [];
    for (const i of ids) {
      const s = samples[i];
      const f = from(i);
      const u = pullbackOf(s, f);
      (s.forward[LAST].close >= s.forward[f].close ? cont : fail).push(u);
    }
    for (const [g, xs] of [["延续（T+5 收盘 ≥ 激活日收盘）", cont], ["失败（T+5 收盘 < 激活日收盘）", fail]] as const) {
      pullbackRows.push([label, g, `${xs.length}${thin(xs.length)}`, f2(quantile(xs, 0.5)), f2(quantile(xs, 0.75)), f2(quantile(xs, 0.9))]);
    }
  };
  for (const a of [0.5, 1.0]) {
    const X = runAll((s, b) => runE(s, b, { ...holdOnly(DEFAULT_V2), a }));
    addPull(`E 激活 a=${a}`, X.map((t, i) => (t.activated ? i : -1)).filter((i) => i >= 0), () => 1);
  }
  addPull("O 一字延长", base.map((b, i) => (b.kind === "ONE_WORD_HOLD" ? i : -1)).filter((i) => i >= 0), (i) => base[i].trade.exitIdx - 1);

  // 分层（默认 V2）
  const sigmaBucket = (s: Sample) => (s.sigma1 < 0.035 ? "σ 低 <3.5%" : s.sigma1 < 0.055 ? "σ 中 3.5–5.5%" : "σ 高 ≥5.5%");
  const boardBucket = (s: Sample) => (s.boardCount <= 1 ? "首板" : s.boardCount === 2 ? "2 板" : "3 板+");
  const strata: Array<[string, number[]]> = [];
  const groupBy = (key: (s: Sample) => string, order: string[]) => {
    const g = new Map<string, number[]>();
    samples.forEach((s, i) => {
      const k = key(s);
      g.set(k, [...(g.get(k) ?? []), i]);
    });
    for (const k of order) if (g.has(k)) strata.push([k, g.get(k)!]);
  };
  groupBy(boardBucket, ["首板", "2 板", "3 板+"]);
  groupBy(sigmaBucket, ["σ 低 <3.5%", "σ 中 3.5–5.5%", "σ 高 ≥5.5%"]);
  strata.push(["C1 真实可评级子集", samples.map((s, i) => (s.c1Available ? i : -1)).filter((i) => i >= 0)]);
  strata.push([`前 60% 交易日（≤${cut}）`, idxTrain]);
  strata.push([`后 40% 交易日（>${cut}）`, idxValid]);
  const strataRows = strata.map(([label, ids]) => {
    const ps = paired(sub(A, ids), sub(V2, ids), ids.map((i) => clusters[i]), false);
    const act = ids.filter((i) => V2[i].activated).length;
    return [
      `${label}（n=${ids.length}）${thin(ids.length)}`, `${act}${thin(act)}`,
      f2(mean(ids.map((i) => A[i].netPct))), f2(mean(ids.map((i) => V2[i].netPct))), sgn(ps.meanDelta),
      `${ps.better} / ${ps.worse}`, f1(ps.gainSum), f1(ps.lossSum),
    ];
  });

  // 核心数字
  const sV2 = summarize(V2);
  const sE = summarize(E);
  const sO = summarize(O);
  const pE = pairedByName.get("E 默认：T+2 延长段移动止损")!;
  const pO = pairedByName.get("O 默认：一字延长段移动止损")!;
  const pV2 = pairedByName.get("**V2 = E + O（推荐）**")!;
  const fbIds = samples.map((s, i) => (s.boardCount <= 1 ? i : -1)).filter((i) => i >= 0);
  const fb = paired(sub(A, fbIds), sub(V2, fbIds), fbIds.map((i) => clusters[i]), false);
  const actIds = samples.map((_, i) => (V2[i].activated ? i : -1)).filter((i) => i >= 0);
  const tvh = {
    n: actIds.length,
    meanDelta: mean(actIds.map((i) => V2[i].netPct - V2H[i].netPct)),
    p5V2: quantile(actIds.map((i) => V2[i].netPct), 0.05),
    p5Hold: quantile(actIds.map((i) => V2H[i].netPct), 0.05),
    p5A: quantile(actIds.map((i) => A[i].netPct), 0.05),
  };
  const core: CoreNumbers = {
    n,
    e: { activated: sE.activated, trailExit: sE.trailExit, meanDelta: pE.meanDelta, ci: pE.ci },
    o: { activated: sO.activated, trailExit: sO.trailExit, meanDelta: pO.meanDelta, ci: pO.ci },
    v2: { activated: sV2.activated, trailExit: sV2.trailExit, trailShare: n ? sV2.trailExit / n : 0, meanDelta: pV2.meanDelta, ci: pV2.ci },
    firstBoard: { n: fbIds.length, meanDelta: fb.meanDelta, gainSum: fb.gainSum, lossSum: fb.lossSum, worse: fb.worse },
    round1PureTrailC: pureTrailC,
    round1StructC: r1(R1C0),
    trailVsHold: tvh,
  };

  // 判定（预注册规则，见设计文档 §5）
  const vIdx = idxValid;
  const v2Valid = meanDeltaOn(V2, vIdx);
  const rules = [
    [`① 全样本 Δ > 0`, pV2.meanDelta > 0],
    [`② 后 40% 验证段 Δ > 0`, v2Valid > 0],
    [`③ 首板误伤合计 ≤ 首板改善合计`, fb.lossSum <= fb.gainSum],
    [`④ 95% 置信区间下限 > −0.05pp`, pV2.ci[0] > -0.05],
  ] as const;
  const pass = rules.every(([, ok]) => ok);

  const skipText = Object.entries(meta.skipped).map(([k, v]) => `${k} ${v}`).join(" / ");
  const report = [
    "# 移动止损第二轮统计报告（涨停低吸 V2.1）",
    "",
    `> 分支：${meta.branchLabel} ｜ 运行：\`bun scripts/dev/trailing-stop-v2.ts\` ｜ 数据截止：${meta.dataEnd} ｜ T 日区间：${meta.firstT} ~ ${meta.lastT}`,
    `> 开仓校验 ATR 口径：${meta.entryAtr === "T1" ? "T+1（复现第一轮 2516 笔，含事后信息，见设计文档 §6）" : "T 日（无前视）"}。设计说明见 docs/trailing-stop-v2-design.md。`,
    "> 只读统计：仅 SELECT；未改 src/ 策略代码，未碰 prisma/schema/migration/.env。",
    "",
    "## 0. 核心数字",
    "",
    `- 配对样本 ${n} 笔（第一轮 2516 笔；不一致时先看 §1 漏斗）。`,
    `- 第二段激活（V2）：${sV2.activated} 笔（${pctOf(sV2.activated, n)}）；其中 E（T+2 延长）${sE.activated}、O（一字延长）${sO.activated}。`,
    `- 移动止损触发（含保本下限）：${sV2.trailExit} 笔，占全样本 ${pctOf(sV2.trailExit, n)}，占激活 ${pctOf(sV2.trailExit, sV2.activated)}；保本下限触发 ${sV2.floorExit} 笔。`,
    `- V2 − A 平均净收益：${sgn(pV2.meanDelta)}pp/笔，95% CI [${f3(pV2.ci[0])}, ${f3(pV2.ci[1])}]（按 T 日聚类 bootstrap）；改善/恶化 ${pV2.better}/${pV2.worse} 笔。`,
    `- 拆分：激活的 ${tvh.n} 笔里，吊灯相对「纯延长到 T+5（只有保本下限）」Δ ${sgn(tvh.meanDelta)}pp/笔；最差 5% 分位 A ${f2(tvh.p5A)}% / 纯延长 ${f2(tvh.p5Hold)}% / V2 ${f2(tvh.p5V2)}%。V2−A 的其余部分来自「多拿几天」。`,
    `- 首板（n=${fbIds.length}）：Δ ${sgn(fb.meanDelta)}pp/笔；改善合计 ${f1(fb.gainSum)}pp vs 误伤（提前卖出/多回吐）合计 ${f1(fb.lossSum)}pp，恶化 ${fb.worse} 笔。`,
    `- 第一轮归因：C 相对 A 的 ${sgn(r1(R1C))}pp 中，同样结构改动但不开吊灯（C0）就有 ${sgn(r1(R1C0))}pp，吊灯本身只贡献 ${sgn(pureTrailC)}pp（B：${sgn(pureTrailB)}pp）。`,
    `- 预注册上线判定：${pass ? "**全部通过**" : "**未全部通过**"}（${rules.map(([t, ok]) => `${t} ${ok ? "✓" : "✗"}`).join("；")}）。`,
    "",
    "## 1. 样本漏斗",
    "",
    table(["步骤", "笔数"], meta.funnel.map(([k, v]) => [k, String(v)])),
    "",
    `剔除明细：${skipText}。A 中无成交价而用收盘代理 ${unresolved} 笔。`,
    `A 的路径构成：T+2 时间收盘 ${kinds.T2_CLOSE} / 一字延长 ${kinds.ONE_WORD_HOLD} / T+2 达到 execTarget ${kinds.T2_TARGET} / 其他（止损、保本、恐慌等）${kinds.OTHER}。`,
    "只有前三类路径会被第二段接管，其余路径所有方案逐笔与 A 完全相同。",
    "",
    "## 2. 触发率普查（离场原因）",
    "",
    table(["规则", "样本", "execTarget", "固定止损", "移动止损（含保本下限）", "时间平仓", "进入第二段", "第二段内止损触发 / 激活"], censusRows),
    "",
    "P / V2+P 的「移动止损」「时间平仓」指余仓去向；首仓已在 execTarget 成交。",
    "",
    "## 3. 逐笔平行模拟（同一 entry，A 为基准）",
    "",
    table(["规则", "平均净收益%", "中位数%", "胜率%", "平均持有交易日", "最大单笔亏损%", "盈利单平均 MFE 回吐(pp)"], metricRows),
    "",
    table(["对比 A", "Δ均值(pp/笔)", "95% CI", "改善/恶化笔数", "改善合计(pp)", "恶化合计(pp)", "回吐改善合计（第一轮口径）"], pairedRows),
    "",
    "「改善合计 / 恶化合计」= 逐笔 Δ 的正部 / 负部之和，是判断「提前卖出损失 vs 回吐改善」的主口径；第一轮「回吐改善」口径保留在最后一列以便对照（MFE 窗口随持有期变长，跨方案不完全可比）。",
    "",
    "## 4. 第一轮结果归因",
    "",
    table(["规则", "相对 A Δ(pp/笔)", "移动止损触发笔数"], r1Rows),
    "",
    `- 第一轮 B/C 相对 A 同时改了三件事：T+2 止损从 C3 的 SL_T2 放宽到 S（固定止损从 ${r1FixedA} 笔降到 ${r1FixedC0} 笔）；T+2 收盘在 entry 上方就持有到 T+5；T+1 收盘破 S 的样本不再按恐慌分支处理（只有 T+2 开盘 ≤ S 才卖，否则继续持有）。`,
    `- 不开吊灯的 C0 已经拿到 ${sgn(r1(R1C0))}pp，吊灯本身的增量只有 ${sgn(pureTrailC)}pp。第一轮的改善主要来自结构改动，不是移动止损。`,
    "",
    "## 5. 平衡点：激活门槛 a × 吊灯距离 k（E，buffer 与保本下限按默认）",
    "",
    table(["a(ATR)", "k(ATR)", "激活笔数", "激活占比", "止损触发（占激活）", "Δ全样本(pp/笔)", "Δ每激活笔(pp)", "误杀：比纯延长少赚 笔/合计pp", "保护：比纯延长多赚 笔/合计pp", "前60% Δ", "后40% Δ"], gridRows),
    "",
    `- 「纯延长」= 同样激活、同样保本下限、不设吊灯，持有到 T+5 收盘；吊灯相对它的「误杀」就是被正常波动扫出去的代价，「保护」是锁住的利润。`,
    `- 默认 a=${DEFAULT_V2.a}、k=${DEFAULT_V2.trail.k}：前 60% Δ ${defCell ? sgn(defCell.train) : "N/A"}，后 40% Δ ${defCell ? sgn(defCell.valid) : "N/A"}。`,
    best
      ? `- 只用前 60% 挑最优（激活 ≥${THIN_N}）：a=${best.a}、k=${best.k}，前 60% Δ ${sgn(best.train)}，后 40% Δ ${sgn(best.valid)}。后 40% 不优于默认则不建议改参数。`
      : `- 前 60% 激活 <${THIN_N} 笔，不做挑参。`,
    "",
    "### 正常波动：激活后路径从持仓最高价到收盘的最大回撤（ATR 倍数，不含 buffer）",
    "",
    table(["场景", "分组", "笔数", "P50", "P75", "P90"], pullbackRows),
    "",
    "读法：k 应高于「延续」组的 P75~P90（否则延续路径会被扫出去），同时低于「失败」组的中位数（否则保护不到）。两组分布重叠越多，吊灯的价值越小。",
    "",
    "## 6. 一字延长段（O）k 敏感性",
    "",
    table(["k(ATR)", "接管笔数", "止损触发", "Δ全样本(pp/笔)", "Δ每接管笔(pp)", "相对纯延长 Δ(pp/笔)", "前60% Δ", "后40% Δ"], oRows),
    "",
    "## 7. 分歧验证：execTarget 部分止盈（P，gemini 方案）",
    "",
    table(["首仓卖出比例", "余仓 k(ATR)", "接管笔数", "Δ全样本(pp/笔)", "Δ每接管笔(pp)", "恶化笔数", "前60% Δ", "后40% Δ"], pRows),
    "",
    "P 改的是 execTarget 的执行（主退出），不在 V2 默认范围内；Δ每接管笔 > 0 且两段都为正，才说明 execTarget 普遍卖早了，值得单独立项。",
    "",
    "## 8. 消融（V2 默认）",
    "",
    table(["变体", "Δ全样本(pp/笔)", "止损触发 / 激活", "保本下限触发", "恶化笔数", "恶化合计(pp)"], ablRows),
    "",
    "## 9. 分层（V2 默认 vs A）",
    "",
    table(["分层", "激活笔数", "A 净收益%", "V2 净收益%", "Δ(pp/笔)", "改善/恶化", "改善合计(pp)", "误伤合计(pp)"], strataRows),
    "",
    `样本 <${THIN_N} 的格子标「样本薄」，不写结论。`,
    "",
    "## 10. 复现",
    "",
    "```bash",
    "bun scripts/dev/trailing-stop-v2.ts                 # 默认：T 日 2025-12-30 ~ 2026-11-25，T+1 ATR 口径（与第一轮可比）",
    "bun scripts/dev/trailing-stop-v2.ts --entry-atr=T   # 无前视的 T 日 ATR 口径（样本会变）",
    "bun scripts/dev/test-trailing-stop-v2.ts            # 离线单测（合成数据，不连库）",
    "```",
    "",
    `> 费用：双边 ${COST_PCT}pp。止损/破位一律次日开盘成交（跳空计入），止盈按 C3 原代理价；一字跌停顺延到非一字日开盘。`,
    "",
  ].join("\n");

  return { report, core };
}
