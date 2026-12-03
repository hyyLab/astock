// ============================================================
// 2026-12-03 评审修复的离线验收（不连 PG，只用 FakeStrategyDb / 纯函数）。
//   bun scripts/dev/test-review-fixes.ts
// 独立成文件：test-c2a/c2b/c2c/c3 的 PASS 条数被上游级联脚本写死，不能往里加断言。
// ============================================================
export {};

import { FakeStrategyDb } from "./fake-strategy-db";
import { runWorkerOnce, GATE_MAX_WAIT_MS } from "../../src/lib/services/strategyWorker";
import { readStrategy, type StrategyReadDeps } from "../../src/lib/services/strategyRead";
import { CURRENT_SNAPSHOT_SCHEMA_VERSION, CURRENT_STRATEGY_VERSION } from "../../src/lib/services/strategyVersion";
import { STRATEGY_SOURCE } from "../../src/lib/services/strategyContract";
import { isAtLimitPrice, limitPriceCents, limitPriceOf } from "../../src/lib/market/rules";

let pass = 0;
const failures: string[] = [];
function check(ok: boolean, label: string) {
  if (ok) { pass++; console.log(`PASS: ${label}`); } else { failures.push(label); console.log(`FAIL: ${label}`); }
}
function headline(n: number, t: string) { console.log(`\n=== ${n}. ${t} ===`); }
const T0 = Date.parse("2026-12-03T10:00:00Z");

headline(1, "涨跌停价：交易所四舍五入，整数分计算");
{
  // 与「分」的整数四舍五入逐一对照：1.00–50.00 元 × 10/20/5%（两个方向）
  let mismatch = 0;
  for (let c = 100; c <= 5000; c++) {
    for (const r of [0.1, 0.2, 0.05]) {
      for (const dir of [1, -1] as const) {
        const expect = Math.floor((c * (100 + dir * Math.round(r * 100)) + 50) / 100);
        if (limitPriceCents(c / 100, r, dir) !== expect) mismatch++;
      }
    }
  }
  check(mismatch === 0, `1.00–50.00 元 × 3 档 × 涨跌两向全部与整数分口径一致（不一致 ${mismatch}）`);
  check(limitPriceOf(1.15, 0.1, 1) === 1.27 && limitPriceOf(4.3, 0.05, 1) === 4.52,
    "浮点 round2 会算错的 1.15×1.1、4.30×1.05 现在分别为 1.27 / 4.52");
  check(!isAtLimitPrice(3.29, 3, 0.1, 1, "adjusted") && isAtLimitPrice(3.3, 3, 0.1, 1, "adjusted"),
    "前复权口径：3.00→3.29 不算涨停，3.30 算");
  check(isAtLimitPrice(54.99, 50, 0.1, 1, "adjusted") && !isAtLimitPrice(54.99, 50, 0.1, 1, "exact"),
    "前复权口径容忍 1 分取整误差；不复权口径必须精确到分");
}

function workerDeps(db: FakeStrategyDb, opts: { latest?: string | null; builds?: string[] } = {}) {
  const builds = opts.builds ?? [];
  return {
    runner: db.makeRunner(),
    build: async (td: string) => { builds.push(td); return { marker: `built-${td}` }; },
    log: () => undefined,
    now: () => db.now,
    renewMs: 60_000,
    latestTradeDate: opts.latest === undefined ? undefined : async () => opts.latest ?? null,
  };
}

headline(2, "worker：非最新交易日的任务直接 SUPERSEDED，不做全量构建");
{
  const db = new FakeStrategyDb(T0);
  for (const d of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
    db.seedRevision(d, 1);
    db.seedJob({ tradeDate: d, dataRevision: 1 });
  }
  const builds: string[] = [];
  const r = await runWorkerOnce(workerDeps(db, { latest: "2026-12-03", builds }), { drain: true });
  const kinds = Object.fromEntries(r.outcomes.map((o) => [o.tradeDate, o.kind]));
  check(builds.length === 1 && builds[0] === "2026-12-03", `只构建了最新日（builds=${builds.join(",")}）`);
  check(kinds["2026-12-01"] === "SUPERSEDED" && kinds["2026-12-02"] === "SUPERSEDED" && kinds["2026-12-03"] === "DONE",
    `历史日 SUPERSEDED、最新日 DONE（${JSON.stringify(kinds)}）`);
  check(db.snapshots.length === 1 && db.snapshots[0].tradeDate === "2026-12-03",
    "只写入最新日 1 份快照，没有把最新结果挂到旧日期名下");
  check(db.jobs.filter((j) => j.status === "SUPERSEDED").every((j) => String(j.lastError).includes("not latest")),
    "SUPERSEDED 原因写明「不是最新交易日」");

  const db2 = new FakeStrategyDb(T0);
  db2.setMarket("2026-12-02", { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db2.seedRevision("2026-12-02", 1);
  db2.seedJob({ tradeDate: "2026-12-02", dataRevision: 1 });
  const builds2: string[] = [];
  await runWorkerOnce(workerDeps(db2, { builds: builds2 }), { drain: true });
  check(builds2.length === 1, "未注入 latestTradeDate 时保持旧行为（离线测试 / 旧部署兼容）");
}

headline(3, "worker：门禁不就绪超过 24h → FAILED，不再无限重排");
{
  const db = new FakeStrategyDb(T0);
  db.setMarket("2026-12-03", { dailyMarket: 1, sentiment: 0, bars: 5000 }); // SentimentDaily 缺行
  db.seedRevision("2026-12-03", 1);
  const job = db.seedJob({ tradeDate: "2026-12-03", dataRevision: 1 });
  const r1 = await runWorkerOnce(workerDeps(db, { latest: "2026-12-03" }));
  check(r1.outcomes[0]?.kind === "GATE_SKIP" && db.job(job.id)?.status === "PENDING", "刚建的任务门禁不就绪：照旧冷却重排");
  db.advance(GATE_MAX_WAIT_MS + 60_000);
  const r2 = await runWorkerOnce(workerDeps(db, { latest: "2026-12-03" }));
  check(r2.outcomes[0]?.kind === "FAILED" && db.job(job.id)?.status === "FAILED" &&
    String(db.job(job.id)?.lastError).startsWith("gate-timeout"),
    `超过 24h 判 FAILED（实际 ${r2.outcomes[0]?.kind} / ${db.job(job.id)?.lastError}）`);
}

function readDeps(db: FakeStrategyDb, computeCalls: string[], sets: string[]): StrategyReadDeps {
  return {
    runner: db.makeRunner(),
    cache: { getFresh: () => null, getAny: () => null, set: (k: string) => { sets.push(k); } },
    compute: async (k: string) => { computeCalls.push(k); return { marker: "fresh" }; },
    recordFallback: () => undefined,
    log: () => undefined,
  };
}

headline(4, "读路径：新交易日没有任何快照时返回前一交易日 stale，不进现算");
{
  const db = new FakeStrategyDb(T0);
  db.setMarket("2026-12-02", { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db.setMarket("2026-12-03", { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db.seedRevision("2026-12-03", 1);
  db.seedSnapshot({ tradeDate: "2026-12-02", strategyVersion: CURRENT_STRATEGY_VERSION, dataRevision: 4,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY", payload: JSON.stringify({ marker: "prev-day" }) });
  db.seedSnapshot({ tradeDate: "2026-12-01", strategyVersion: CURRENT_STRATEGY_VERSION, dataRevision: 9,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY", payload: JSON.stringify({ marker: "older" }) });
  const computeCalls: string[] = [], sets: string[] = [];
  const r = await readStrategy(readDeps(db, computeCalls, sets));
  check(r.kind === "stale" && (r.payload as Record<string, unknown>)?.marker === "prev-day",
    `返回最近一个更早交易日的快照（实际 ${r.kind} / ${(r.payload as Record<string, unknown>)?.marker}）`);
  check(computeCalls.length === 0 && sets.length === 0, "不现算，也不写目标 key 缓存");
  check(r.meta?.source === STRATEGY_SOURCE.STALE && r.meta?.stale === true &&
    r.meta?.asOf === "2026-12-03" && r.meta?.staleFromTradeDate === "2026-12-02",
    `meta 标注 stale，asOf=目标日、staleFromTradeDate=快照日（${JSON.stringify(r.meta)}）`);

  const db2 = new FakeStrategyDb(T0);
  db2.setMarket("2026-12-03", { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db2.seedSnapshot({ tradeDate: "2026-12-02", strategyVersion: "s0", dataRevision: 1, schemaVersion: 0,
    status: "READY", payload: JSON.stringify({ marker: "old-schema" }) });
  const c2: string[] = [];
  const r2 = await readStrategy(readDeps(db2, c2, []));
  check(r2.kind === "computed" && c2.length === 1, "更早日期只有不兼容 schema 时仍走受控现算（条款 9 不放松）");
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("REVIEW FIXES VERIFY OK");
