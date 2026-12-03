/**
 * 移动止损第二轮离线单测（合成数据，不连数据库）。
 *
 *   bun scripts/dev/test-trailing-stop-v2.ts
 */
import { limitPriceOf, round2 } from "../../src/lib/market/rules";
import { runTrail, nextSellableOpen, type TrailBar, type TrailParams } from "./lib/trailingStop";
import {
  buildSamples,
  runBaseline,
  runE,
  runO,
  runP,
  holdOnly,
  type DailyRow,
  type LimitRow,
} from "./lib/trailingStopV2Core";
import { DEFAULT_V2, analyze, clusterBootstrapCI } from "./lib/trailingStopV2Report";

let failed = 0;
let passed = 0;
function check(ok: boolean, msg: string) {
  if (ok) passed++;
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const close = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

// ───────────── 1. 引擎单测 ─────────────
const P0: TrailParams = { k: 1.5, bufferSigmaMult: 0, bufferMin: 0.005, bufferMax: 0.015 };
function bar(date: string, o: number, h: number, l: number, c: number, pc: number, atr = 1): TrailBar {
  return { date, open: o, high: h, low: l, close: c, prevClose: pc, limitRate: 0.1, atr };
}
{
  // 激活日收盘 20，hwm 21 → stop = max(18, 21−1.5) = 19.5；次日跳空开 19 → 开盘卖
  const bars = [bar("d0", 19, 21, 18.8, 20, 19), bar("d1", 19, 19.5, 18.5, 19.2, 20)];
  const ex = runTrail({ bars, activationIdx: 0, lastIdx: 1, floor: 18, hwm0: 21, params: P0 });
  check(ex.exitIdx === 1 && close(ex.exitPrice, 19) && ex.reason === "TRAIL_SL", "跳空穿越止损按开盘价成交");
}
{
  // 收盘破位 → 次日开盘
  const bars = [
    bar("d0", 20, 21, 19.8, 20.5, 20), bar("d1", 20.6, 22, 20.4, 20.0, 20.5), bar("d2", 19.9, 20.2, 19.5, 19.8, 20),
  ];
  const ex = runTrail({ bars, activationIdx: 0, lastIdx: 2, floor: 18, hwm0: 21, params: P0 });
  // d1：hwm 22 → stop 20.5；close 20.0 < 20.5 → d2 开盘 19.9
  check(ex.exitIdx === 2 && close(ex.exitPrice, 19.9) && ex.triggerIdx === 1, "收盘破位次日开盘成交");
  check(close(ex.stopAtTrigger ?? 0, 20.5), "触发时止损 = hwm − k×ATR");
}
{
  // 只上移：hwm 不变、ATR 变大时止损不下移
  const bars = [bar("d0", 20, 22, 19.8, 21.5, 20, 1), bar("d1", 21.5, 21.8, 21, 21.2, 21.5, 2), bar("d2", 21.2, 21.4, 21, 21.1, 21.2, 2)];
  const ex = runTrail({ bars, activationIdx: 0, lastIdx: 2, floor: 18, hwm0: 22, params: P0 });
  check(close(ex.stopPath[0] ?? 0, 20.5) && close(ex.stopPath[1] ?? 0, 20.5), "止损线只上移不下移");
  check(ex.reason === "TIME" && ex.exitIdx === 2, "未触发 → 末日收盘时间平仓");
}
{
  // 一字跌停卖不出，顺延到首个非一字日开盘
  const pc = 20;
  const dn = limitPriceOf(pc, 0.1, -1);
  const dn2 = limitPriceOf(dn, 0.1, -1);
  const bars = [
    bar("d0", 20, 21, 19.8, 20, 19.5), bar("d1", dn, dn, dn, dn, pc), bar("d2", dn2, dn2, dn2, dn2, dn),
    bar("d3", 15.5, 16, 15, 15.8, dn2),
  ];
  const ex = runTrail({ bars, activationIdx: 0, lastIdx: 3, floor: 19, hwm0: 21, params: P0 });
  check(ex.exitIdx === 3 && close(ex.exitPrice, 15.5), "一字跌停排队顺延到首个非一字日开盘");
  const sell = nextSellableOpen(bars, 1, 2);
  check(sell.queued && sell.idx === 2 && close(sell.price, dn2), "窗口内全是一字跌停 → 末日收盘代理");
}
{
  // k=∞：只有 floor
  const bars = [bar("d0", 20, 21, 19.8, 20.5, 20), bar("d1", 20.5, 23, 20, 20.2, 20.5), bar("d2", 20.1, 20.3, 19.5, 19.9, 20.2)];
  const ex = runTrail({ bars, activationIdx: 0, lastIdx: 2, floor: 19, hwm0: 21, params: { ...P0, k: Infinity } });
  check(ex.reason === "TIME" && close(ex.exitPrice, 19.9), "k=∞ 只有保本下限，未破下限持有到末日");
}
{
  // buffer：收盘略低于止损但在 buffer 内不触发
  const p: TrailParams = { k: 1.5, bufferSigmaMult: 0.3, bufferMin: 0.005, bufferMax: 0.015 };
  const bars = [bar("d0", 20, 21, 19.8, 20.5, 20, 1), bar("d1", 20.5, 21, 19.6, 19.45, 20.5, 1), bar("d2", 19.5, 20, 19.4, 19.8, 19.45, 1)];
  // stop = 21 − 1.5 = 19.5；d1 close 19.45，buffer = clamp(0.3×σ, …)×close，σ=1/19.45≈5.1% → 1.5%×19.45≈0.29 → 不触发
  const ex = runTrail({ bars, activationIdx: 0, lastIdx: 2, floor: 18, hwm0: 21, params: p });
  check(ex.reason === "TIME", "σ 缩放 buffer 内的小幅破位不触发");
}

// ───────────── 2. 合成市场 + 全流程 ─────────────
function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}
const R = rng(42);
const dates: string[] = [];
{
  const d = new Date(Date.UTC(2025, 10, 3));
  while (dates.length < 260) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
}
const limitRows: LimitRow[] = [];
const barRows: DailyRow[] = [];
const N_STOCKS = 420;
for (let s = 0; s < N_STOCKS; s++) {
  const code = `60${String(1000 + s).padStart(4, "0")}`;
  const name = `合成${s}`;
  const tIdx = 40 + Math.floor(R() * 180);
  const vol = 0.02 + R() * 0.04;
  let pc = 8 + R() * 30;
  const scenario = R();
  for (let i = 0; i <= Math.min(dates.length - 1, tIdx + 6); i++) {
    let o: number, h: number, l: number, c: number;
    if (i === tIdx) {
      c = limitPriceOf(pc, 0.1, 1);
      o = round2(pc * (1 + 0.01 + R() * 0.03));
      l = round2(Math.min(o, pc * (1 + R() * 0.02)));
      h = c;
    } else if (i === tIdx + 1) {
      const sigma = Math.max(0.02, Math.min(0.08, vol * 1.3));
      o = round2(pc * (1 - (0.2 + R() * 0.5) * sigma));
      const up = scenario < 0.25;
      c = up ? limitPriceOf(pc, 0.1, 1) : round2(o * (1 + (R() - 0.45) * 2 * vol));
      h = round2(Math.max(o, c) * (1 + R() * vol * 0.5));
      l = round2(Math.min(o, c) * (1 - R() * vol * 0.5));
      if (up) h = c;
    } else if (i > tIdx + 1 && scenario < 0.08 && i <= tIdx + 3) {
      o = h = l = c = limitPriceOf(pc, 0.1, 1); // 一字涨停延长
    } else if (i === tIdx + 2 && scenario > 0.97) {
      o = h = l = c = limitPriceOf(pc, 0.1, -1); // 一字跌停
    } else {
      const drift = i > tIdx ? (scenario < 0.5 ? 0.015 : -0.01) : 0;
      o = round2(pc * (1 + (R() - 0.5) * vol));
      c = round2(o * (1 + drift + (R() - 0.5) * 2 * vol));
      h = round2(Math.max(o, c) * (1 + R() * vol * 0.6));
      l = round2(Math.min(o, c) * (1 - R() * vol * 0.6));
      const up = limitPriceOf(pc, 0.1, 1);
      const dn = limitPriceOf(pc, 0.1, -1);
      [o, h, l, c] = [o, h, l, c].map((x) => Math.min(up, Math.max(dn, x)));
    }
    barRows.push({ tradeDate: dates[i], stockCode: code, open: o, high: h, low: l, close: c, prevClose: round2(pc) });
    if (i === tIdx) {
      limitRows.push({
        tradeDate: dates[i], stockCode: code, stockName: name, limitPrice: c, closePrice: c,
        changePct: (c / pc - 1) * 100, firstLimitTime: "10:05", openCount: 1, sealAmount: null,
        amount: 1e8, floatMarketCap: 5e9, boardCount: 1 + Math.floor(R() * 3),
      });
    }
    pc = c;
  }
}
const built = buildSamples(dates, dates[35], dates[dates.length - 7], limitRows, barRows, "T1");
console.log(`合成：涨停 ${limitRows.length} 条 → 样本 ${built.samples.length} 笔；剔除 ${JSON.stringify(built.skipped)}`);
check(built.samples.length >= 60, `合成样本足够跑全流程（${built.samples.length}）`);

let identical = 0;
let changed = 0;
let changedWhileNotActivated = 0;
let kinds = { T2_CLOSE: 0, ONE_WORD_HOLD: 0, T2_TARGET: 0, OTHER: 0 };
for (const s of built.samples) {
  const b = runBaseline(s);
  kinds[b.kind]++;
  const e = runE(s, b, DEFAULT_V2);
  const o = runO(s, b, DEFAULT_V2);
  const p = runP(s, b, DEFAULT_V2, 0.5);
  for (const t of [e, o]) {
    if (!t.activated) {
      if (t === b.trade) identical++;
      else changedWhileNotActivated++;
    } else changed++;
  }
  if (b.kind !== "T2_TARGET") check(p === b.trade, "P 只接管 T+2 止盈路径");
  if (e.activated) {
    check(b.kind === "T2_CLOSE", "E 只接管 T+2 时间收盘路径");
    check(s.forward[1].close - s.entry >= DEFAULT_V2.a * s.forward[1].atr - 1e-9, "E 激活满足收盘浮盈 ≥ a×ATR");
    check(e.netPct >= -100, "E 收益有效");
  }
  if (o.activated) check(b.kind === "ONE_WORD_HOLD", "O 只接管一字延长路径");
  // 纯延长：止损只有保本下限
  const h = runE(s, b, holdOnly(DEFAULT_V2));
  if (h.activated) check(!h.trailExit || h.floorExit, "纯延长对照只会被保本下限触发");
}
console.log(`路径：${JSON.stringify(kinds)}；未激活与 A 同一对象 ${identical}，激活 ${changed}`);
check(changedWhileNotActivated === 0, "未激活路径逐笔与 A 完全相同（零误伤）");
check(kinds.T2_CLOSE > 0 && kinds.ONE_WORD_HOLD > 0, "合成数据覆盖 T+2 收盘与一字延长路径");

const ci = clusterBootstrapCI([1, 1, 1, 1], ["a", "a", "b", "b"], 200);
check(close(ci[0], 1) && close(ci[1], 1), "常数序列 bootstrap 区间退化为点");

const { report, core } = analyze(built.samples, {
  branchLabel: "test", dataEnd: dates[dates.length - 1], firstT: dates[35], lastT: dates[dates.length - 7],
  entryAtr: "T1", funnel: built.funnel, skipped: built.skipped,
});
check(report.includes("## 0. 核心数字") && report.includes("## 9. 分层"), "报告生成完整");
check(!/NaN/.test(report.split("## 5.")[0]), "核心数字段无 NaN");
check(core.n === built.samples.length, "核心数字样本数一致");
console.log(`V2 激活 ${core.v2.activated}，触发 ${core.v2.trailExit}，Δ ${core.v2.meanDelta.toFixed(3)}pp；第一轮 C 结构 ${core.round1StructC.toFixed(3)} / 纯吊灯 ${core.round1PureTrailC.toFixed(3)}`);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
