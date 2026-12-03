// ============================================================
// /picks 协作式让出基准（离线，不连 DB、不连真实行情）。
//
// 合成全市场日线（默认 2700 股 × 300 日 ≈ 81 万根，内存粗估 ~1GB；
// 全市场 5400×300 ≈ 162 万根请在 ≥8GB 机器上跑），分别用
//   ① 同步 buildFeatures（旧行为：/picks 请求线程直接算）
//   ② 可让出版 buildFeaturesAsync（新行为：TrendCoop 分块让出）
// 生成特征，用 10ms 心跳计时器测「事件循环最大单次冻结」——
// 即同期其他请求（如 /api/review/latest）能感知到的最大调度延迟。
//
//   bun scripts/perf/bench-picks-coop.ts [stocks=2700] [days=300]
//
// 同时对两种版本的输出做 FNV 指纹一致性断言（含逐行顺序），
// 证明「只改执行位置，不改结果」。
// ============================================================

export {};

import { mock } from "bun:test";
import type { TrendBar } from "@/backtest/trendBacktest"; // 纯类型导入，运行时擦除

// 基准只跑纯计算：阻断 PrismaClient / 题材快照的真实加载（同 drill-c4.ts 手法）
mock.module("@/lib/db", () => ({ db: {}, prisma: {}, ensureSqlitePragmas: async () => {}, isSqliteDatasource: () => false }));
mock.module("@/lib/collector/themeUniverse", () => ({
  loadThemeSnapshots: async () => [],
  themeResolver: () => ({ themesByCode: () => null, snapshotFor: () => null }),
}));

const { buildFeatures, buildFeaturesAsync } = await import("@/backtest/trendBacktest");

const stocks = Math.max(100, Number(process.argv[2] ?? 2700) || 2700);
const days = Math.max(30, Number(process.argv[3] ?? 300) || 300);

// ---- 合成数据：逐股随机游走 OHLCV，TrendBar 字段与 DailyBarAll 衍生形态一致 ----
function synthBars(): TrendBar[] {
  const dates: string[] = [];
  const d = new Date(Date.UTC(2025, 0, 1));
  while (dates.length < days) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  const bars: TrendBar[] = [];
  for (let s = 0; s < stocks; s++) {
    const code = String(600000 + s);
    let close = 8 + (s % 30) + Math.random();
    for (let k = 0; k < days; k++) {
      close = Math.max(1, close * (1 + (Math.random() - 0.5) * 0.04));
      const open = close * (1 + (Math.random() - 0.5) * 0.02);
      const high = Math.max(open, close) * (1 + Math.random() * 0.02);
      const low = Math.min(open, close) * (1 - Math.random() * 0.02);
      bars.push({
        tradeDate: dates[k], stockCode: code, open, high, low, close,
        volume: 1e6 * (0.5 + Math.random()), amount: close * 1e6 * (0.5 + Math.random()),
        floatMarketCap: (s % 3 === 0) ? close * 3e8 : null, stockName: "股" + code,
        listingDate: null, status: "active", isSt: false, isSuspended: false,
        limitRate: 0.1, tradingAge: days + 50,
      });
    }
  }
  return bars;
}

/** 10ms 心跳：回调两次触发之间的墙钟间隔即事件循环调度延迟。 */
function makeHeartbeat() {
  const gaps: number[] = [];
  let last = performance.now();
  const hb = setInterval(() => { const n = performance.now(); gaps.push(n - last); last = n; }, 10);
  hb.unref?.();
  return {
    stop: () => clearInterval(hb),
    max: () => gaps.reduce((m, x) => Math.max(m, x), 0),
    avg: () => (gaps.length ? gaps.reduce((s, x) => s + x, 0) / gaps.length : 0),
  };
}

/** 让事件循环跑一拍，把逾期的心跳 tick 记录进账后再读取 max/avg。 */
const settle = () => new Promise<void>((r) => setTimeout(r, 50));

/** FNV 指纹：逐日逐行按顺序累积全部关键特征字段，顺序或数值不同都会改变指纹。 */
function fingerprint(out: Map<string, { stockCode: string; open: number; high: number; low: number; close: number; volume: number; ma10: number; ma20: number; ma60: number; volumeRatio: number; rps60: number; return20: number; return60: number; atr20: number; closePos: number; isLimitUp: boolean }[]>): { hash: number; rows: number } {
  let h = 0, rows = 0;
  const mix = (x: number, v: number) => Math.imul(x ^ (Number.isFinite(v) ? (v === (v | 0) ? v : Math.round(v * 1e9)) : 0), 0x01000193) | 0;
  for (const [d, rs] of out) {
    let dh = 0x811c9dc5;
    for (let i = 0; i < d.length; i++) dh = Math.imul(dh ^ d.charCodeAt(i), 0x01000193) | 0;
    h = (h + dh) | 0;
    rows += rs.length;
    for (const r of rs) {
      let x = 0x811c9dc5;
      for (let i = 0; i < r.stockCode.length; i++) x = Math.imul(x ^ r.stockCode.charCodeAt(i), 0x01000193) | 0;
      for (const v of [r.open, r.high, r.low, r.close, r.volume, r.ma10, r.ma20, r.ma60, r.volumeRatio, r.rps60, r.return20, r.return60, r.atr20, r.closePos, r.isLimitUp ? 1 : 0]) x = mix(x, v);
      h = (h + x) | 0;
    }
  }
  return { hash: h, rows };
}

const bars = synthBars();
console.log(`合成数据：${stocks} 股 × ${days} 日 = ${bars.length.toLocaleString()} 根日线`);

// ① 同步 buildFeatures（旧行为）
let t0 = performance.now();
let hb = makeHeartbeat();
const out1 = buildFeatures(bars);
const syncMs = performance.now() - t0;
await settle();
const syncMax = hb.max(), syncAvg = hb.avg();
hb.stop();
const fp1 = fingerprint(out1);
console.log(`① 同步 buildFeatures：总耗时 ${syncMs.toFixed(0)}ms · 事件循环最大冻结 ${syncMax.toFixed(0)}ms · 平均间隔 ${syncAvg.toFixed(1)}ms · rows=${fp1.rows} · hash=${fp1.hash}`);

// ② 可让出 buildFeaturesAsync（新行为）
let yields = 0;
const coop = {
  yield: () => { yields++; return new Promise<void>((r) => setImmediate(r)); },
  progress: (stage: string, ratio: number) => { lastStage = stage; lastRatio = ratio; },
};
let lastStage = "", lastRatio = 0;
t0 = performance.now();
hb = makeHeartbeat();
const out2 = await buildFeaturesAsync(bars, coop);
const asyncMs = performance.now() - t0;
await settle();
const asyncMax = hb.max(), asyncAvg = hb.avg();
hb.stop();
const fp2 = fingerprint(out2);
console.log(`② 可让出 buildFeaturesAsync：总耗时 ${asyncMs.toFixed(0)}ms（让出 ${yields} 次，末段 ${lastStage} ${(lastRatio * 100).toFixed(0)}%）· 事件循环最大冻结 ${asyncMax.toFixed(0)}ms · 平均间隔 ${asyncAvg.toFixed(1)}ms · rows=${fp2.rows} · hash=${fp2.hash}`);

const identical = fp1.hash === fp2.hash && fp1.rows === fp2.rows;
console.log(identical ? "结果一致性：指纹一致（逐行顺序 + 全字段数值相同）" : "结果一致性：不一致！同步与异步输出有差异（必须排查）");
console.log(`结论：事件循环最大冻结 ${syncMax.toFixed(0)}ms → ${asyncMax.toFixed(0)}ms（${(syncMax / Math.max(1, asyncMax)).toFixed(0)}× 改善）；总耗时 ${syncMs.toFixed(0)} → ${asyncMs.toFixed(0)}ms（+${((asyncMs / syncMs - 1) * 100).toFixed(1)}% 分块让出开销）`);
if (!identical) process.exit(1);
