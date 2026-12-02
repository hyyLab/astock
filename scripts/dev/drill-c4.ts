// ============================================================
// C4 故障演练（离线，不连 PG、不改数据库、不跑真机）。
//
// 五种故障场景各写一个独立可重跑用例，全部驱动「真实的」C2a Worker /
// C2b 采集钩子+对账 / C3 读路径代码，只有 SQL 层换成 FakeStrategyDb。
//
//   bun scripts/dev/drill-c4.ts --list
//   bun scripts/dev/drill-c4.ts --drill 1     # 单场景可重复跑
//   bun scripts/dev/drill-c4.ts --all         # 默认，跑全部 5 项
//
// 目标：任何一种故障下 API 都不得重新陷入「每次全量现算挂死」。
// 每项输出机器可读的 DRILL_<n>_RESULT: PASS|FAIL，供 test-c4.ts 汇总。
// ============================================================

export {};

import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// 沙盒/CI 未装 @prisma/client 时拦掉模块初始化；真机有真实包同样无害。
const anyFn: unknown = () => ({});
const PrismaStub = new Proxy({} as Record<string, unknown>, { get: () => anyFn });
mock.module("@prisma/client", () => ({
  PrismaClient: class { constructor(_opts?: unknown) { void _opts; } },
  Prisma: PrismaStub,
}));

import {
  ALERT, PRUNE, RECONCILE, SQL, WORKER, READ_ERROR_KIND, STRATEGY_SOURCE,
} from "../../src/lib/services/strategyContract";
import {
  CURRENT_SNAPSHOT_SCHEMA_VERSION, CURRENT_STRATEGY_VERSION,
} from "../../src/lib/services/strategyVersion";
import { reconcileSlotKey } from "../../src/lib/time/bj";
import { READ_LATEST_TRADE_DATE } from "../../src/lib/services/strategyReadSql";
import type { SqlRunner } from "../../src/lib/services/strategySqlRunner";
import type {
  StrategyReadDeps, StrategyReadCachePort, StrategyReadResult, ReadLogLevel,
} from "../../src/lib/services/strategyRead";
import { FakeStrategyDb, type FakeJob, type FakeSnapshot } from "./fake-strategy-db";

// 动态 import：这些模块会（经 prismaSqlRunner）触达 db.ts，需等 mock 生效。
const { createStrategyPrecompute, hasRunReconcileSlot } = await import(
  "../../src/lib/services/strategyDataRevision"
);
const { runWorkerOnce } = await import("../../src/lib/services/strategyWorker");
const { readStrategy } = await import("../../src/lib/services/strategyRead");
const {
  __resetStrategyObservability, recordFallback, fallbackRate, observabilitySnapshot,
} = await import("../../src/lib/services/strategyObservability");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const T0 = 1_780_000_000_000;
const TD = "2026-12-03";
const REV = 6;

// ------------------------------------------------------------
// 通用小工具
// ------------------------------------------------------------

interface Check { ok: boolean; msg: string }
interface DrillResult {
  id: number;
  title: string;
  checks: Check[];
  evidence: string[];
  computeCalls: number;
}
interface LogLine { level: ReadLogLevel; msg: string; meta?: Record<string, unknown> }

function ck(list: Check[], ok: boolean, msg: string): void { list.push({ ok, msg }); }
function read(rel: string): string { return readFileSync(resolve(ROOT, rel), "utf8"); }

function makeCache(seed?: { fresh?: Record<string, unknown>; expired?: Record<string, unknown> }) {
  const fresh = new Map<string, unknown>(Object.entries(seed?.fresh ?? {}));
  const all = new Map<string, unknown>([
    ...Object.entries(seed?.fresh ?? {}), ...Object.entries(seed?.expired ?? {}),
  ]);
  const port: StrategyReadCachePort = {
    getFresh: <T>(k: string): T | null => (fresh.has(k) ? (fresh.get(k) as T) : null),
    getAny: <T>(k: string): T | null => (all.has(k) ? (all.get(k) as T) : null),
    set: (k: string, data: unknown): void => { fresh.set(k, data); all.set(k, data); },
  };
  return { port };
}

const SNAP = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "snapshot-rev6", bayes: { ok: true } };
const FRESH = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "fresh-computed", bayes: { ok: true } };
const OLD_CACHE = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "expired-cache", bayes: { ok: true } };
const NEW_STRUCT = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "NEW-STRUCTURE", bayes: { ok: true } };
const OLD_STRUCT = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "OLD-STRUCTURE", bayes: { ok: true } };

function baseDb(): FakeStrategyDb {
  const db = new FakeStrategyDb(T0);
  db.setMarket(TD, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db.seedRevision(TD, REV);
  return db;
}

function workerDeps(db: FakeStrategyDb, opts: {
  build?: (tradeDate: string) => Promise<unknown>;
  shouldStop?: () => boolean;
} = {}) {
  return {
    runner: db.makeRunner(),
    build: opts.build ?? (async () => ({ ...SNAP })),
    log: () => undefined,
    now: () => db.now,
    renewMs: 60_000,
    shouldStop: opts.shouldStop,
  };
}

/** 包装 runner：让指定 SQL 抛错（模拟 PG 连接失败 / 表缺失）。 */
function failingRunner(base: SqlRunner, sql: string, err: unknown): SqlRunner {
  return {
    query: async <R>(q: string, p?: readonly unknown[]): Promise<R[]> => {
      if (q === sql) throw err;
      return base.query<R>(q, p);
    },
    execute: (q, p) => base.execute(q, p),
    transaction: (fn) => base.transaction(fn),
  };
}

/** 包装 runner：让指定 SQL 返回自定义行（模拟 schemaVersion 污染行）。 */
function injectingRunner(base: SqlRunner, sql: string, rows: unknown[]): SqlRunner {
  return {
    query: async <R>(q: string, p?: readonly unknown[]): Promise<R[]> => {
      if (q === sql) return rows as R[];
      return base.query<R>(q, p);
    },
    execute: (q, p) => base.execute(q, p),
    transaction: (fn) => base.transaction(fn),
  };
}

interface ReadHarness {
  result: StrategyReadResult;
  fallbacks: boolean[];
  logs: LogLine[];
  computeCalls: string[];
}

async function readHarness(opts: {
  db: FakeStrategyDb;
  runner?: SqlRunner;
  cache?: ReturnType<typeof makeCache>;
  compute?: (key: string) => Promise<unknown>;
}): Promise<ReadHarness> {
  const fallbacks: boolean[] = [];
  const logs: LogLine[] = [];
  const computeCalls: string[] = [];
  const deps: StrategyReadDeps = {
    runner: opts.runner ?? opts.db.makeRunner(),
    cache: (opts.cache ?? makeCache()).port,
    compute: opts.compute ?? (async (key: string) => {
      computeCalls.push(key);
      return { ...FRESH };
    }),
    recordFallback: (b: boolean) => { fallbacks.push(b); },
    log: (level: ReadLogLevel, msg: string, meta?: Record<string, unknown>) => {
      logs.push({ level, msg, meta });
    },
    state: { lastKey: null },
  };
  const result = await readStrategy(deps);
  return { result, fallbacks, logs, computeCalls };
}

function captureErrors(fn: () => void): string[] {
  const orig = console.error;
  const out: string[] = [];
  console.error = (...args: unknown[]) => { out.push(args.map(String).join(" ")); };
  try { fn(); } finally { console.error = orig; }
  return out;
}

// ------------------------------------------------------------
// 演练 1：Worker 崩溃（租约过期）
// ------------------------------------------------------------

async function drillWorkerCrash(): Promise<DrillResult> {
  const title = "Worker 崩溃 / 租约过期";
  const checks: Check[] = [];
  const evidence: string[] = [];
  let computeCalls = 0;

  // --- 1a：恢复顺序「先 FAILED(attempts>=5) 再 PENDING(<5)」---
  const dbA = new FakeStrategyDb(T0);
  const exhausted = dbA.seedJob({
    tradeDate: TD, dataRevision: REV, status: "RUNNING", attempts: WORKER.MAX_ATTEMPTS,
    leaseToken: "killed-exhausted", leaseExpiresAt: T0 - 1000, reason: "drill:crash-exhausted",
  });
  const retryable = dbA.seedJob({
    tradeDate: TD, dataRevision: REV, status: "RUNNING", attempts: 2,
    leaseToken: "killed-retryable", leaseExpiresAt: T0 - 1000, reason: "drill:crash-retryable",
  });
  // shouldStop 让本轮只做租约恢复、不领取任务，隔离验证恢复顺序。
  await runWorkerOnce(workerDeps(dbA, { shouldStop: () => true }));
  const recoverCalls = dbA.calls.filter((c) =>
    c.sql === SQL.RECOVER_LEASE_MARK_FAILED || c.sql === SQL.RECOVER_LEASE_REQUEUE);
  ck(checks, recoverCalls.length === 2 && recoverCalls[0].sql === SQL.RECOVER_LEASE_MARK_FAILED,
    `租约恢复顺序：${recoverCalls.map((c) => c.sql === SQL.RECOVER_LEASE_MARK_FAILED ? "FAILED" : "PENDING").join(" → ")}`);
  ck(checks, dbA.job(exhausted.id)?.status === "FAILED" &&
    dbA.job(exhausted.id)?.attempts === WORKER.MAX_ATTEMPTS,
    `attempts=${WORKER.MAX_ATTEMPTS} 的崩溃任务先置 FAILED（未被回捞）`);
  ck(checks, dbA.job(retryable.id)?.status === "PENDING" &&
    dbA.job(retryable.id)?.attempts === 2,
    `attempts=2 的崩溃任务回 PENDING，attempts 保留（任务不丢）`);
  ck(checks, dbA.job(exhausted.id)?.leaseToken === null && dbA.job(retryable.id)?.leaseToken === null &&
    dbA.job(retryable.id)?.leaseExpiresAt === null,
    "两条租约都被清空（fencing token 失效）");
  evidence.push(`1a recover=${recoverCalls.map((c) => c.sql === SQL.RECOVER_LEASE_MARK_FAILED ? "FAILED" : "PENDING").join("→")} ` +
    `exhausted=${dbA.job(exhausted.id)?.status} retryable=${dbA.job(retryable.id)?.status}`);

  // --- 1b：任务不丢不重跑（回捞任务只被领取一次）---
  dbA.setMarket(TD, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  dbA.seedRevision(TD, REV);
  const r1 = await runWorkerOnce(workerDeps(dbA, { build: async () => { computeCalls++; return { ...SNAP }; } }));
  ck(checks, r1.processed === 1 && r1.outcomes[0]?.kind === "DONE",
    `回捞任务只被领取 1 次并 DONE（实际 processed=${r1.processed}, kind=${r1.outcomes[0]?.kind}）`);
  ck(checks, dbA.job(retryable.id)?.status === "DONE" && dbA.job(retryable.id)?.attempts === 3,
    "attempts 2→3 且终态 DONE，不是重复跑出两个 DONE");
  const doneSnaps = dbA.snapshots.filter((s) =>
    s.tradeDate === TD && s.dataRevision === REV && s.schemaVersion === CURRENT_SNAPSHOT_SCHEMA_VERSION);
  ck(checks, doneSnaps.length === 1, `该四元组只落 1 份 Snapshot（实际 ${doneSnaps.length}）`);
  const r2 = await runWorkerOnce(workerDeps(dbA, { build: async () => { computeCalls++; return { ...SNAP }; } }));
  ck(checks, r2.processed === 0 && dbA.job(exhausted.id)?.status === "FAILED",
    "再跑一轮无可领任务，FAILED 任务不会被自动重跑");
  evidence.push(`1b processed=[${r1.processed},${r2.processed}], snapshots=${dbA.snapshots.length}, ` +
    `retryable=${dbA.job(retryable.id)?.status}/attempts=${dbA.job(retryable.id)?.attempts}`);

  // --- 1c：fencing CAS 防旧盖新（构建中被新 Worker 接管租约）---
  const dbB = baseDb();
  const victim = dbB.seedJob({ tradeDate: TD, dataRevision: REV, status: "PENDING" });
  // build 时把当前 RUNNING 任务的 leaseToken 改成「新 Worker」，模拟旧 Worker 被 fencing。
  const takeoverBuild = async () => {
    computeCalls++;
    const live = dbB.job(victim.id);
    if (live) live.leaseToken = "fenced-by-new-worker";
    return { ...OLD_STRUCT };
  };
  const rFence = await runWorkerOnce(workerDeps(dbB, { build: takeoverBuild }));
  ck(checks, rFence.outcomes[0]?.kind === "CAS_REJECTED",
    `租约被接管后旧 Worker 发布被 CAS 拒绝（实际 ${rFence.outcomes[0]?.kind}）`);
  ck(checks, dbB.snapshots.length === 0,
    `TX2 整体回滚：UPSERT_SNAPSHOT 也没留下（snapshots=${dbB.snapshots.length}）`);
  ck(checks, dbB.job(victim.id)?.status === "RUNNING" &&
    dbB.job(victim.id)?.leaseToken === "fenced-by-new-worker",
    "任务仍是 RUNNING 且带新 token（不丢，等租约过期回捞）");
  // 租约过期 → 恢复 → 重建，验证「不丢不重跑」闭环。
  dbB.advance(WORKER.LEASE_MS + 1000);
  const rRecover = await runWorkerOnce(workerDeps(dbB, {
    build: async () => { computeCalls++; return { ...NEW_STRUCT }; },
  }));
  ck(checks, rRecover.outcomes[0]?.kind === "DONE" && dbB.job(victim.id)?.status === "DONE",
    `租约过期回捞后重建成功（实际 ${rRecover.outcomes[0]?.kind}）`);
  ck(checks, dbB.snapshots.length === 1 &&
    dbB.snapshots[0].payload.includes("NEW-STRUCTURE") &&
    !dbB.snapshots[0].payload.includes("OLD-STRUCTURE"),
    "最终只有新结构 1 份，旧 Worker 的旧结构 payload 没盖进来");
  evidence.push(`1c fence=${rFence.outcomes[0]?.kind}→recover=${rRecover.outcomes[0]?.kind}, ` +
    `snapshots=${dbB.snapshots.length}, payload=${dbB.snapshots[0]?.payload.slice(0, 60)}`);

  // --- 1d：revision 前进 → SUPERSEDED（旧 revision 不盖新水位）---
  const dbC = baseDb();
  dbC.seedRevision(TD, REV + 1); // 数据在构建期间前进了
  dbC.seedSnapshot({
    tradeDate: TD, dataRevision: REV + 1, status: "READY",
    payload: JSON.stringify({ ...NEW_STRUCT, marker: "rev7-current" }),
  });
  dbC.seedJob({ tradeDate: TD, dataRevision: REV, status: "PENDING" });
  const rSup = await runWorkerOnce(workerDeps(dbC, {
    build: async () => { computeCalls++; return { ...OLD_STRUCT }; },
  }));
  ck(checks, rSup.outcomes[0]?.kind === "SUPERSEDED",
    `revision 6→7 后旧任务判 SUPERSEDED（实际 ${rSup.outcomes[0]?.kind}）`);
  ck(checks, dbC.snapshots.length === 1 && dbC.snapshots[0].dataRevision === REV + 1 &&
    dbC.snapshots[0].payload.includes("rev7-current"),
    "rev7 的 READY 原样保留，旧 Worker 没有写入 rev6 覆盖");
  evidence.push(`1d outcome=${rSup.outcomes[0]?.kind}, snapshots=${dbC.snapshots.map((s) => s.dataRevision).join(",")}`);

  return { id: 1, title, checks, evidence, computeCalls };
}

// ------------------------------------------------------------
// 演练 2：数据迟到（采集钩子漏触发）
// ------------------------------------------------------------

async function drillLateData(): Promise<DrillResult> {
  const title = "数据迟到 / 采集钩子漏触发";
  const checks: Check[] = [];
  const evidence: string[] = [];

  const db = new FakeStrategyDb(T0);
  const recents = ["2026-12-01", "2026-12-02", "2026-12-03"];
  for (const d of recents) db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  const oldDirty = "2026-11-20"; // T-13，超出「最近 3 日」兜底，靠 dirty 全表扫
  db.seedRevision(oldDirty, 4, { dirty: true, dirtyReason: "drill:late-backfill" });
  db.setMarket(oldDirty, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  ck(checks, db.jobs.length === 0, "钩子漏触发：队列初始为空（没有任何 Job）");

  const today = "2026-12-05";
  const slotKey17 = reconcileSlotKey(today, "reconcile-17");
  const slotKey21 = reconcileSlotKey(today, "reconcile-21");
  const api = createStrategyPrecompute({ runner: db.makeRunner(), todayBj: () => today, log: () => undefined });

  await api.reconcileStrategyJobs({ slot: "reconcile-17", slotKey: slotKey17 });
  const jobsAfter17 = db.jobs.length;
  const dirtyJob = db.jobs.find((j) => j.tradeDate === oldDirty);
  const gapJobs = db.jobs.filter((j) => recents.includes(j.tradeDate));
  ck(checks, jobsAfter17 === 4 && !!dirtyJob && gapJobs.length === 3,
    `对账两路并集：dirty(T-13) 1 条 + 最近 3 日兜底 3 条 = ${jobsAfter17} 条`);
  ck(checks, db.revisions.find((r) => r.tradeDate === oldDirty)?.dirty === false,
    "清脏与建 Job 同事务，dirty 已清（不会漏建任务）");
  ck(checks, gapJobs.every((j) => j.status === "PENDING" && j.notBeforeAt === null),
    "兜底任务都是 PENDING 且不设 notBeforeAt（条款 17 防永远轮不到）");
  ck(checks, db.calls.some((c) => c.sql === SQL.RECONCILE_DIRTY_SCAN) &&
    db.calls.some((c) => c.sql === SQL.RECONCILE_GAP_SCAN),
    "两路 SQL 都真实执行（不是只跑其中一路）");

  // 同一 slotKey 重复触发 → 幂等跳过，零新增 SQL / 零新增 Job。
  const callsBeforeDup = db.calls.length;
  await api.reconcileStrategyJobs({ slot: "reconcile-17", slotKey: slotKey17 });
  ck(checks, db.calls.length === callsBeforeDup && db.jobs.length === jobsAfter17,
    `reconcile-17 同槽重复：新增 SQL=${db.calls.length - callsBeforeDup}，Job 仍 ${db.jobs.length} 条`);
  ck(checks, hasRunReconcileSlot(slotKey17), "slotKey17 已登记为已执行");

  // 同日另一个槽位（21:00）是独立槽，可执行但 DO NOTHING 不重复建任务。
  await api.reconcileStrategyJobs({ slot: "reconcile-21", slotKey: slotKey21 });
  ck(checks, db.jobs.length === jobsAfter17 && hasRunReconcileSlot(slotKey21),
    `reconcile-21 独立执行但零重复 Job（仍 ${db.jobs.length} 条）`);
  const callsBeforeDup21 = db.calls.length;
  await api.reconcileStrategyJobs({ slot: "reconcile-21", slotKey: slotKey21 });
  ck(checks, db.calls.length === callsBeforeDup21, "reconcile-21 同槽重复也零 SQL");

  // 收敛：Worker 把 4 条任务全部做完，队列不再积压。
  let computeCalls = 0;
  const report = await runWorkerOnce(workerDeps(db, {
    build: async () => { computeCalls++; return { ...SNAP }; },
  }), { drain: true });
  ck(checks, report.processed === 4 && db.jobs.every((j) => j.status === "DONE"),
    `4 条迟到任务全部收敛为 DONE（processed=${report.processed}）`);
  ck(checks, db.snapshots.length === 4, `各落 1 份 Snapshot（共 ${db.snapshots.length}）`);
  evidence.push(`jobs=${jobsAfter17}(dirty1+gap3), slots=17/21 幂等, ` +
    `worker processed=${report.processed}, snapshots=${db.snapshots.length}`);
  evidence.push(`RECONCILE.DIRTY_BATCH=${RECONCILE.DIRTY_BATCH}, LOOKBACK=${RECONCILE.LOOKBACK_TRADING_DAYS}, SLOTS=${RECONCILE.SLOTS.join("/")}`);

  return { id: 2, title, checks, evidence, computeCalls };
}

// ------------------------------------------------------------
// 演练 3：历史回填抬高 CollectLog 全局 MAX
// ------------------------------------------------------------

async function drillHistoryBackfill(): Promise<DrillResult> {
  const title = "历史回填 / CollectLog 全局 MAX 抬高";
  const checks: Check[] = [];
  const evidence: string[] = [];

  const db = new FakeStrategyDb(T0);
  const history = ["2021-01-04", "2021-01-05", "2021-01-06", "2024-06-03"];
  for (const d of history) {
    db.seedRevision(d, 3, { lastCollectLogId: 90 });
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  }
  // 批量回填制造一个「全局 MAX(id)=100」且 tradeDates 覆盖大量历史日的批次；
  // 当前采集批次是 101，latestDate=2026-12-03。
  db.seedCollectLog(100, [...history, "2026-12-01", "2026-12-02", TD].join(","), "success");
  db.seedCollectLog(101, TD, "success");
  db.setMarket(TD, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  const before = history.map((d) => ({
    tradeDate: d, revision: db.revisions.find((r) => r.tradeDate === d)?.revision,
    lastCollectLogId: db.revisions.find((r) => r.tradeDate === d)?.lastCollectLogId,
  }));

  const api = createStrategyPrecompute({ runner: db.makeRunner(), todayBj: () => "2026-12-03", log: () => undefined });
  await api.submitStrategyBuildJobForCollect({
    collectLogId: 101, latestDate: TD,
    affectedTradeDates: [...history, TD], reason: "drill:collect-daily",
  });

  const bumps = db.calls.filter((c) => c.sql === SQL.COLLECT_BUMP_REVISION);
  ck(checks, bumps.length === 1 && String(bumps[0].params[0]) === TD &&
    Number(bumps[0].params[1]) === 101,
    `COLLECT_BUMP_REVISION 只执行 1 次、只针对 latestDate=${TD}（实际 ${bumps.length} 次：${bumps.map((b) => String(b.params[0])).join(",")}）`);
  ck(checks, history.every((d) => {
    const r = db.revisions.find((x) => x.tradeDate === d);
    return r?.revision === 3 && r?.lastCollectLogId === 90;
  }), "4 个历史日 revision / lastCollectLogId 全部原样（没被全局 MAX 无辜 bump）");
  ck(checks, !db.jobs.some((j) => history.includes(j.tradeDate)),
    "采集钩子没有为历史日建 Job（历史日交由对账第②路判定）");
  ck(checks, db.jobs.length === 1 && db.jobs[0].tradeDate === TD && db.jobs[0].status === "PENDING",
    `只为最新交易日建 1 条 P0 Job（实际 ${db.jobs.length} 条）`);

  // 同批次重复提交（scheduler + admin 可能都触发）不重复 bump。
  await api.submitStrategyBuildJobForCollect({
    collectLogId: 101, latestDate: TD, affectedTradeDates: [TD], reason: "drill:collect-daily",
  });
  const revAfterDup = db.revisions.find((r) => r.tradeDate === TD)?.revision;
  ck(checks, revAfterDup === 1 && db.jobs.length === 1,
    `同批次重复提交：revision 仍 ${revAfterDup}、Job 仍 1 条（DO NOTHING 合并）`);

  // affectedTradeDates 判定：latestDate 不在列表内 → HookSkipped，完全不 bump。
  const dbBad = new FakeStrategyDb(T0);
  dbBad.seedCollectLog(102, TD, "success");
  dbBad.setMarket(TD, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  const apiBad = createStrategyPrecompute({ runner: dbBad.makeRunner(), log: () => undefined });
  await apiBad.submitStrategyBuildJobForCollect({
    collectLogId: 102, latestDate: TD, affectedTradeDates: history, reason: "drill:bad-summary",
  });
  ck(checks, dbBad.calls.filter((c) => c.sql === SQL.COLLECT_BUMP_REVISION).length === 0 &&
    dbBad.jobs.length === 0,
    "latestDate 不在 affectedTradeDates 内 → 钩子跳过，零 bump 零 Job");

  // 源码级：钩子只用本批次 id，绝不查 MAX(id)。
  // 注意源码注释里写了「绝不查 MAX(id)」，必须先剥掉注释再查代码，否则误判。
  const src = read("src/lib/services/strategyDataRevision.ts");
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  ck(checks, !/MAX\s*\(\s*id\s*\)/i.test(codeOnly) && src.includes("COLLECT_LOG_BATCH_CHECK"),
    "源码确认：只按本批次 collectLogId 校验，代码里无全局 MAX(id) 查询");
  ck(checks, !db.calls.some((c) => /MAX\s*\(/i.test(c.sql)),
    "运行时确认：采集钩子发出的 SQL 里没有任何 MAX(...) 聚合");
  evidence.push(`before=${JSON.stringify(before)}`);
  evidence.push(`after=${JSON.stringify(history.map((d) => ({ d, rev: db.revisions.find((r) => r.tradeDate === d)?.revision, logId: db.revisions.find((r) => r.tradeDate === d)?.lastCollectLogId })))}`);
  evidence.push(`bumps=${JSON.stringify(bumps.map((b) => [String(b.params[0]), Number(b.params[1])]))}, jobs=${db.jobs.map((j) => j.tradeDate).join(",")}`);

  return { id: 3, title, checks, evidence, computeCalls: 0 };
}

// ------------------------------------------------------------
// 演练 4：策略升级（strategyVersion / schemaVersion）
// ------------------------------------------------------------

async function drillStrategyUpgrade(): Promise<DrillResult> {
  const title = "策略升级 / 版本不兼容";
  const checks: Check[] = [];
  const evidence: string[] = [];
  let computeCalls = 0;

  // --- 4a：旧结构行（schemaVersion=0）绝不吐前端 ---
  const dbA = baseDb();
  for (const rev of [1, 2, 3]) {
    dbA.seedSnapshot({
      tradeDate: TD, strategyVersion: "s0", dataRevision: rev, schemaVersion: 0,
      status: "READY", payload: JSON.stringify({ ...OLD_STRUCT, marker: `OLD-SCHEMA-rev${rev}` }),
    });
  }
  const hA = await readHarness({ db: dbA, compute: async (k) => { computeCalls++; return { ...FRESH }; } });
  ck(checks, hA.result.kind === "computed" && computeCalls === 1,
    `旧结构 READY 全部被过滤 → 受控现算 1 次（实际 ${hA.result.kind}）`);
  ck(checks, !JSON.stringify(hA.result.payload).includes("OLD-STRUCTURE"),
    "前端响应不含任何旧结构 payload（条款 9）");
  ck(checks, hA.result.meta?.schemaVersion === CURRENT_SNAPSHOT_SCHEMA_VERSION &&
    hA.result.meta?.source === STRATEGY_SOURCE.COMPUTED_ON_DEMAND,
    "meta 标注 source=computed-on-demand + schemaVersion=CURRENT");
  ck(checks, hA.fallbacks.length === 1 && hA.fallbacks[0] === true,
    "fallback 打点 recordFallback(true) 生效");
  ck(checks, SQL.READ_STALE.includes('"schemaVersion" = $4'),
    "C1 READ_STALE SQL 硬性过滤 schemaVersion=$4");

  // 即使 SQL 被绕过返回污染行，读路径二次校验也拒绝。
  const polluted = injectingRunner(dbA.makeRunner(), SQL.READ_STALE, [
    { payload: JSON.stringify({ ...OLD_STRUCT, marker: "INCOMPATIBLE-SCHEMA" }), schemaVersion: 0, dataRevision: 5 },
  ]);
  const hP = await readHarness({ db: dbA, runner: polluted, compute: async () => { computeCalls++; return { ...FRESH }; } });
  ck(checks, hP.result.kind === "computed" && !JSON.stringify(hP.result.payload).includes("INCOMPATIBLE-SCHEMA"),
    "注入 schemaVersion=0 的污染 stale 行 → 拒绝吐前端，落到受控现算");
  ck(checks, hP.logs.some((l) => l.level === "error" && l.msg.includes("schemaVersion≠CURRENT")),
    "拒绝动作有 ERROR 日志");
  ck(checks, SQL.READ_CURRENT.includes('"schemaVersion" = $4'),
    "READ_CURRENT 同样带 schemaVersion 硬过滤");

  // --- 4b：新结构由 Worker 重建；prune 各分组只留最近 3 个 revision ---
  const dbB = baseDb();
  dbB.seedRevision(TD, REV);
  // 当前版本分组：rev 1..5 旧 READY；升级任务是 rev6。
  for (let r = 1; r <= 5; r++) {
    dbB.seedSnapshot({
      tradeDate: TD, strategyVersion: CURRENT_STRATEGY_VERSION, dataRevision: r,
      schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY",
      payload: JSON.stringify({ ...SNAP, marker: `rev${r}` }),
    });
  }
  // 另一个策略版本分组：rev 1..4，验证 prune 按分组独立保留。
  for (let r = 1; r <= 4; r++) {
    dbB.seedSnapshot({
      tradeDate: TD, strategyVersion: "s0", dataRevision: r,
      schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY",
      payload: JSON.stringify({ ...SNAP, marker: `s0-rev${r}` }),
    });
  }
  dbB.seedJob({
    tradeDate: TD, strategyVersion: CURRENT_STRATEGY_VERSION, dataRevision: REV,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "PENDING",
  });
  const report = await runWorkerOnce(workerDeps(dbB, {
    build: async () => { computeCalls++; return { ...NEW_STRUCT }; },
  }));
  ck(checks, report.outcomes[0]?.kind === "DONE", `新结构由 Worker 重建成功（${report.outcomes[0]?.kind}）`);
  const currentGroup: FakeSnapshot[] = dbB.snapshots.filter((s) =>
    s.strategyVersion === CURRENT_STRATEGY_VERSION && s.schemaVersion === CURRENT_SNAPSHOT_SCHEMA_VERSION);
  const s0Group = dbB.snapshots.filter((s) => s.strategyVersion === "s0");
  ck(checks, currentGroup.length === PRUNE.KEEP_REVISIONS && s0Group.length === PRUNE.KEEP_REVISIONS,
    `prune 后每个 (date,sv,schema) 分组各留 ${PRUNE.KEEP_REVISIONS} 个 revision（实际 ${currentGroup.length}/${s0Group.length}）`);
  ck(checks, currentGroup.map((s) => s.dataRevision).sort((a, b) => b - a).join(",") === "6,5,4" &&
    s0Group.map((s) => s.dataRevision).sort((a, b) => b - a).join(",") === "4,3,2",
    `保留的是最新 3 个 revision（${currentGroup.map((s) => s.dataRevision).sort((a,b)=>b-a).join(",")} / ${s0Group.map((s) => s.dataRevision).sort((a,b)=>b-a).join(",")}）`);
  ck(checks, currentGroup.some((s) => s.dataRevision === REV && s.payload.includes("NEW-STRUCTURE")),
    "rev6 的新结构 Snapshot 已落库且标记 NEW-STRUCTURE");
  ck(checks, dbB.calls.some((c) => c.sql === SQL.PRUNE_SNAPSHOTS),
    "Worker 在 DONE 后确实执行了 PRUNE_SNAPSHOTS");

  // --- 4c：升级完成后读路径命中新结构 READY，不再现算 ---
  const computeBefore = computeCalls;
  const hC = await readHarness({ db: dbB, compute: async () => { computeCalls++; return { ...FRESH }; } });
  ck(checks, hC.result.kind === "precomputed" && computeCalls === computeBefore,
    `新 READY 命中 → 直接返回、零现算（实际 ${hC.result.kind}）`);
  ck(checks, (hC.result.payload as Record<string, unknown>)?.marker === "NEW-STRUCTURE" &&
    hC.result.meta?.dataRevision === REV,
    "返回 rev6 新结构，meta.dataRevision=6");
  ck(checks, hC.fallbacks.length === 1 && hC.fallbacks[0] === false,
    "命中打点 recordFallback(false)（不计入 fallbackRate）");
  evidence.push(`4a oldSchemaRows=3 → kind=${hA.result.kind}, polluted→${hP.result.kind}`);
  evidence.push(`4b snapshots=${dbB.snapshots.length}, currentGroup=[${currentGroup.map((s) => s.dataRevision).join(",")}], s0Group=[${s0Group.map((s) => s.dataRevision).join(",")}]`);
  evidence.push(`4c kind=${hC.result.kind}, dataRevision=${hC.result.meta?.dataRevision}, PRUNE.KEEP_REVISIONS=${PRUNE.KEEP_REVISIONS}`);

  return { id: 4, title, checks, evidence, computeCalls };
}

// ------------------------------------------------------------
// 演练 5：PG 暂时不可用
// ------------------------------------------------------------

async function drillPgOutage(): Promise<DrillResult> {
  const title = "PG 暂时不可用";
  const checks: Check[] = [];
  const evidence: string[] = [];
  let computeCalls = 0;

  // --- 5a：PG 异常 → 503，绝不回退全量现算 ---
  const dbA = baseDb();
  const pgErr = { code: "P1001", message: "Can't reach database server at localhost:5432" };
  const hA = await readHarness({
    db: dbA,
    runner: failingRunner(dbA.makeRunner(), SQL.READ_CURRENT, pgErr),
    compute: async () => { computeCalls++; return { ...FRESH }; },
  });
  ck(checks, hA.result.kind === "unavailable" && hA.result.status === 503 &&
    hA.result.errorKind === READ_ERROR_KIND.PG_UNAVAILABLE,
    `P1001 → 503 / PG_UNAVAILABLE（实际 ${hA.result.kind}/${hA.result.status}/${hA.result.errorKind}）`);
  ck(checks, hA.computeCalls.length === 0 && computeCalls === 0,
    `未触发任何受控现算（computeCalls=${hA.computeCalls.length}）`);
  ck(checks, hA.logs.some((l) => l.level === "error" && l.msg.includes("禁止回退全量现算")),
    "ERROR 日志明确「禁止回退全量现算」");

  // 有过期旧缓存 → 200 旧缓存，仍不现算
  const dbB = baseDb();
  const key = `strategies:${TD}:s1:${REV}:${CURRENT_SNAPSHOT_SCHEMA_VERSION}`;
  const hB = await readHarness({
    db: dbB,
    runner: failingRunner(dbB.makeRunner(), SQL.READ_CURRENT, pgErr),
    cache: makeCache({ expired: { [key]: OLD_CACHE } }),
    compute: async () => { computeCalls++; return { ...FRESH }; },
  });
  ck(checks, hB.result.kind === "stale-cache" && hB.result.status === 200 &&
    (hB.result.payload as Record<string, unknown>)?.marker === "expired-cache",
    `PG 异常 + 旧缓存 → 200 旧缓存（实际 ${hB.result.kind}/${hB.result.status}）`);
  ck(checks, hB.computeCalls.length === 0 && computeCalls === 0,
    "旧缓存路径同样零现算、零 DB 打点");
  ck(checks, hB.result.meta?.errorKind === READ_ERROR_KIND.PG_UNAVAILABLE &&
    hB.result.meta?.stale === true,
    "旧缓存响应标注 stale + PG_UNAVAILABLE（运维可区分）");

  // --- 5b：fallbackRate>10% 持续 30min 的 ERROR 告警打点 ---
  let clock = T0;
  __resetStrategyObservability(() => clock);
  const alerts = captureErrors(() => {
    for (let i = 0; i < 12; i++) recordFallback(true);   // t0：100% fallback，开始超阈值
    clock += 31 * 60_000;                                  // 推进 31min
    recordFallback(true);                                  // 持续超过 30min → 应告警
  });
  const snap = observabilitySnapshot();
  ck(checks, fallbackRate() > ALERT.FALLBACK_RATE,
    `fallbackRate=${fallbackRate().toFixed(2)} > 阈值 ${ALERT.FALLBACK_RATE}`);
  ck(checks, alerts.some((l) => l.includes("[strategy-alert] ERROR") && l.includes("fallbackRate") &&
    l.includes(`${ALERT.FALLBACK_WINDOW_MIN}min`)),
    `持续 ${ALERT.FALLBACK_WINDOW_MIN}min 后 ERROR 告警落地（实际 ${alerts.length} 条）`);
  ck(checks, snap.alerts.length >= 1 && snap.alerts[0].includes("fallbackRate"),
    `告警进入 observabilitySnapshot（alerts=${snap.alerts.length}）`);

  // 阈值以下不误报
  __resetStrategyObservability(() => clock);
  const noAlert = captureErrors(() => {
    recordFallback(true);
    for (let i = 0; i < 30; i++) recordFallback(false);
  });
  ck(checks, noAlert.length === 0 && fallbackRate() <= ALERT.FALLBACK_RATE,
    `fallbackRate=${fallbackRate().toFixed(3)} 低于阈值 → 零误报`);

  // --- 5c：源码级确认 API 读路径没有「无条件现算」入口 ---
  const route = read("src/app/api/strategies/route.ts");
  const readSrc = read("src/lib/services/strategyRead.ts");
  ck(checks, route.includes("readStrategy(deps)") && route.includes("PG unavailable → 503（不回退全量现算）"),
    "HTTP 层 unavailable 分支直接 503，不进 startBuild");
  ck(checks, readSrc.includes("return degrade(ctx, e, errorKind, key, state)") &&
    !readSrc.includes("catch (e) { await deps.compute"),
    "读核心把 PG 异常交给 degrade，不在 catch 里无脑现算");
  ck(checks, computeCalls === 0,
    `整个 PG 演练 compute 调用总数 = ${computeCalls}（API 没有重新陷入全量计算挂死）`);
  evidence.push(`5a status=${hA.result.status}/${hA.result.errorKind}, 5b status=${hB.result.status}/${hB.result.kind}`);
  evidence.push(`5b alerts=${alerts.length}, fallbackRate=${fallbackRate().toFixed(2)}, windowMin=${ALERT.FALLBACK_WINDOW_MIN}, threshold=${ALERT.FALLBACK_RATE}`);
  evidence.push(`5c totalComputeCalls=${computeCalls}`);

  return { id: 5, title, checks, evidence, computeCalls };
}

// ------------------------------------------------------------
// CLI
// ------------------------------------------------------------

const DRILLS: Record<number, () => Promise<DrillResult>> = {
  1: drillWorkerCrash,
  2: drillLateData,
  3: drillHistoryBackfill,
  4: drillStrategyUpgrade,
  5: drillPgOutage,
};
const TITLES: Record<number, string> = {
  1: "Worker 崩溃 / 租约过期", 2: "数据迟到 / 钩子漏触发",
  3: "历史回填 / CollectLog 全局 MAX", 4: "策略升级 / 版本不兼容", 5: "PG 暂时不可用",
};

function help(): void {
  console.log(`C4 故障演练（离线，不连 PG）
  bun scripts/dev/drill-c4.ts --list
  bun scripts/dev/drill-c4.ts --drill <1..5>   单场景重复跑
  bun scripts/dev/drill-c4.ts --all            全部 5 项（默认）
场景：
${Object.entries(TITLES).map(([k, v]) => `  ${k}. ${v}`).join("\n")}
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h") || argv.includes("--list")) { help(); return; }
  const only = argv.includes("--drill") ? Number(argv[argv.indexOf("--drill") + 1]) : 0;
  const ids = Number.isInteger(only) && only >= 1 && only <= 5 ? [only] : [1, 2, 3, 4, 5];

  const results: DrillResult[] = [];
  for (const id of ids) {
    const r = await DRILLS[id]();
    results.push(r);
    console.log(`\n=== 演练 ${id}. ${r.title} ===`);
    for (const c of r.checks) console.log(`${c.ok ? "PASS" : "FAIL"}: ${c.msg}`);
    for (const e of r.evidence) console.log(`     evidence: ${e}`);
    const failed = r.checks.filter((c) => !c.ok);
    const verdict = failed.length === 0 ? "PASS" : "FAIL";
    console.log(`DRILL_${id}_RESULT: ${verdict} (${r.checks.length - failed.length} PASS, ${failed.length} FAIL, computeCalls=${r.computeCalls})`);
    if (failed.length) console.error(`  失败项：\n - ${failed.map((f) => f.msg).join("\n - ")}`);
  }

  const total = results.reduce((n, r) => n + r.checks.length, 0);
  const bad = results.filter((r) => r.checks.some((c) => !c.ok));
  const totalCompute = results.reduce((n, r) => n + r.computeCalls, 0);
  console.log(`\nC4 DRILLS: ${results.length - bad.length}/${results.length} PASS, ${total} checks, totalComputeCalls=${totalCompute}`);
  if (results.length === 5 && bad.length === 0) {
    const pg = results.find((r) => r.id === 5);
    console.log(`C4 NO FULL-COMPUTE HANG: 5 类故障下受控现算合计 ${totalCompute} 次（有界、非每请求全量），PG 不可用=${pg?.computeCalls ?? "?"} 次`);
  }
  if (bad.length) process.exit(1);
  console.log("C4 DRILL VERIFY OK");
}

// 只有作为 CLI 直接运行时才执行（被 import 时不触发）。
if (process.argv[1] && /drill-c4\.ts$/.test(process.argv[1])) {
  await main();
}

export { DRILLS, TITLES };
