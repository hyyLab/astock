// ============================================================
// C2b 一键验收（离线，不连 PG、不改数据库、不跑真机）。
//
// 覆盖最终裁决条款 1/2/5/13/16/17/18，以及 C1 / C2a 回归与 C2c 边界。
// 用法：bun scripts/dev/test-c2b.ts
// ============================================================

export {};

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mock } from "bun:test";
import type * as StrategyDataRevision from "../../src/lib/services/strategyDataRevision";
import { RECONCILE, SQL } from "../../src/lib/services/strategyContract";
import { reconcileSlotKey } from "../../src/lib/time/bj";
import { FakeStrategyDb, type LogEntry } from "./fake-strategy-db";

// 本脚本纯离线（注入 FakeRunner），但 strategyDataRevision → strategySqlRunner → db.ts
// 会在模块初始化时 new PrismaClient()。沙盒未装 @prisma/client，用空壳拦掉；
// 真机有真实包时 mock 同样无害（getStrategyPrecompute 不会被测试调用）。
const anyFn: unknown = () => ({});
const PrismaStub = new Proxy({} as Record<string, unknown>, { get: () => anyFn });
mock.module("@prisma/client", () => ({
  PrismaClient: class { constructor(_opts?: unknown) { void _opts; } },
  Prisma: PrismaStub,
}));
const { createStrategyPrecompute, hasRunReconcileSlot } = await import(
  "../../src/lib/services/strategyDataRevision"
);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const T0 = 1_780_000_000_000;
const TODAY = "2026-12-03";
const LATEST = "2026-12-03";
const WINDOW = [
  "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28",
  "2026-12-01", "2026-12-02", "2026-12-03",
];

let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
function headline(n: number, title: string) { console.log(`\n=== ${n}. ${title} ===`); }

interface Harness {
  db: FakeStrategyDb;
  logs: LogEntry[];
  api: ReturnType<typeof StrategyDataRevision.createStrategyPrecompute>;
}
function harness(opts: { nowMs?: number; dirtyLookahead?: number } = {}): Harness {
  const db = new FakeStrategyDb(opts.nowMs ?? T0);
  const logs: LogEntry[] = [];
  const api = createStrategyPrecompute({
    runner: db.makeRunner(),
    todayBj: () => TODAY,
    dirtyLookahead: opts.dirtyLookahead,
    log: (level: StrategyDataRevision.PrecomputeLogLevel, msg: string, meta?: Record<string, unknown>) => {
      logs.push({ level, msg, meta });
    },
  });
  return { db, logs, api };
}
function callCount(db: FakeStrategyDb, sql: string): number {
  return db.calls.filter((c) => c.sql === sql).length;
}
function read(rel: string): string { return readFileSync(resolve(ROOT, rel), "utf8"); }

/**
 * C2b 交付基线（7ba7d86）。第 13 组断言的是「C2b 当时没有挂修正脚本钩子」，
 * C2c 起这些脚本按裁决条款 24 逐个挂钩，故这里必须读基线而非当前工作区，
 * 否则 C2b 回归会在 C2c 之后永远失败。C2c 的挂载由 test-c2c.ts 负责验证。
 */
const C2B_BASELINE = "7ba7d86";
function readAtBaseline(rel: string): string {
  const r = spawnSync("git", ["show", `${C2B_BASELINE}:${rel}`], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git show ${C2B_BASELINE}:${rel} 失败：${r.stderr}`);
  return r.stdout;
}

// ------------------------------------------------------------
headline(1, "C1 / C2a 回归（157 + 40 项断言不破坏）");
{
  for (const [script, expected, label] of [
    ["scripts/dev/verify-strategy-c1.ts", "157 PASS, 0 FAIL", "C1"],
    ["scripts/dev/test-c2a.ts", "40 PASS, 0 FAIL", "C2a"],
  ] as const) {
    const r = spawnSync("bun", [script], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    check(r.status === 0 && out.includes(expected), `${label} 回归 exit=0 / ${expected} (exit=${r.status})`);
    if (r.status !== 0) console.log(out.split("\n").slice(-10).join("\n"));
  }
}

// ------------------------------------------------------------
headline(2, "条款 16 + 2：采集事务提交后同步轻量钩子，只认本批次、只 bump latestDate");
{
  const { db, logs, api } = harness();
  db.seedCollectLog(101, "2026-11-24~2026-12-03", "success");
  for (const d of WINDOW) db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });

  await api.submitCollectHookFromSummary({
    collectLogId: 101, latestDate: LATEST, affectedTradeDates: WINDOW,
  }, "test-collect");

  check(callCount(db, SQL.COLLECT_LOG_BATCH_CHECK) === 1 &&
    Number(db.calls.find((c) => c.sql === SQL.COLLECT_LOG_BATCH_CHECK)?.params[0]) === 101,
    "COLLECT_LOG_BATCH_CHECK 只查本批次 id=$1（101），不用全局 MAX");
  check(!db.calls.some((c) => c.sql.toUpperCase().includes("MAX(")),
    "采集钩子发出的所有 SQL 均不含 MAX(（条款 2）");
  check(callCount(db, SQL.COLLECT_BUMP_REVISION) === 1 &&
    String(db.calls.find((c) => c.sql === SQL.COLLECT_BUMP_REVISION)?.params[0]) === LATEST,
    `COLLECT_BUMP_REVISION 只对 latestDate=${LATEST} 调用 1 次`);
  check(db.revisions.length === 1 && db.revisions[0].tradeDate === LATEST,
    `DataRevision 只新增 latestDate 一行（实际 ${db.revisions.length} 行）`);
  check(db.revisions[0]?.revision === 1 && db.revisions[0]?.lastCollectLogId === 101,
    `revision=1 / lastCollectLogId=101（实际 ${JSON.stringify(db.revisions[0])}）`);
  check(db.jobs.length === 1 && db.jobs[0].status === "PENDING" &&
    db.jobs[0].tradeDate === LATEST && db.jobs[0].dataRevision === 1 &&
    db.jobs[0].schemaVersion === 1 && db.jobs[0].priority === 0,
    `建 1 条 PENDING Job 且四元组=(s1,rev1,schema1) / P0`);
  const hookLog = logs.find((l) => l.msg === "collect hook done");
  check(hookLog?.meta?.skippedHistoricalDates === WINDOW.length - 1,
    `历史 ${WINDOW.length - 1} 个交易日只审计、不 bump、不建 Job（meta=${String(hookLog?.meta?.skippedHistoricalDates)}）`);
  check(db.jobs.every((j) => j.tradeDate === LATEST), "没有任何历史日期的 Job（防回填风暴）");
  console.log(`     evidence: jobs=${db.jobs.length}, revisions=${JSON.stringify(db.revisions.map(r=>r.tradeDate))}`);
}

// ------------------------------------------------------------
headline(3, "条款 16：同批次重复提交幂等（scheduler + admin 双入口不重复 bump）");
{
  const { db, api } = harness();
  db.seedCollectLog(101, "2026-11-24~2026-12-03", "success");
  for (const d of WINDOW) db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  const input = { collectLogId: 101, latestDate: LATEST, affectedTradeDates: WINDOW };
  await api.submitCollectHookFromSummary(input, "scheduler");
  await api.submitCollectHookFromSummary(input, "admin-collect");
  check(db.revisions.length === 1 && db.revisions[0]?.revision === 1,
    `同批次两次提交 revision 仍为 1（实际 ${db.revisions[0]?.revision}）`);
  check(db.jobs.length === 1, `UPSERT_JOB DO NOTHING 合并，Job 仍 1 条（实际 ${db.jobs.length}）`);
  check(callCount(db, SQL.UPSERT_JOB) === 2 && db.jobs.length === 1,
    "两次都调用 upsert，但只有第一次真正插入");
}

// ------------------------------------------------------------
headline(4, "条款 2：批次校验失败只记日志、不 bump、靠对账补偿");
{
  for (const [id, tradeDates, status, label] of [
    [999, "2026-11-24~2026-12-03", "success", "不存在的批次 id"],
    [102, "2026-11-24~2026-12-03", "failed", "status=failed"],
    [103, "2026-01-01~2026-01-31", "success", "tradeDates 不含 latestDate"],
  ] as const) {
    const { db, logs, api } = harness();
    // 999 故意不 seed：模拟「本批次 CollectLog 不存在」
    if (id !== 999) db.seedCollectLog(id, tradeDates, status);
    await api.submitCollectHookFromSummary({
      collectLogId: id, latestDate: LATEST, affectedTradeDates: WINDOW,
    }, "bad-batch");
    check(db.revisions.length === 0 && db.jobs.length === 0 &&
      logs.some((l) => l.msg === "collect hook skipped (reconcile will compensate)"),
      `${label} → 零 DataRevision / 零 Job + warn 日志`);
  }
  check(read("src/lib/services/strategyDataRevision.ts").includes("绝不查 MAX(id)"),
    "源码注释明确禁止全局 MAX(id)");
}

// ------------------------------------------------------------
headline(5, "条款 2：跨日采集/回填抬高全局 MAX 时，历史日不被无辜重算");
{
  const { db, api } = harness();
  db.seedCollectLog(101, "2026-11-24~2026-12-03", "success");
  // 模拟另一个回填批次把全局 MAX(id) 抬到 500
  db.seedCollectLog(500, "2026-01-01~2026-01-31", "success");
  for (const d of WINDOW) db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  await api.submitCollectHookFromSummary({
    collectLogId: 101, latestDate: LATEST, affectedTradeDates: WINDOW,
  }, "cross-day");
  const checked = db.calls.filter((c) => c.sql === SQL.COLLECT_LOG_BATCH_CHECK).map((c) => Number(c.params[0]));
  check(checked.length === 1 && checked[0] === 101, `批次校验只认 101，没被 500 干扰（checked=${JSON.stringify(checked)}）`);
  check(db.revisions.length === 1 && db.revisions[0]?.tradeDate === LATEST,
    "历史日仍零 revision 行（全局 MAX 不外推）");
  check(!SQL.RECONCILE_GAP_SCAN.includes("MAX("), "对账兜底 SQL 不含 MAX(CollectLog.id)");
  check(SQL.RECONCILE_GAP_SCAN.includes('"DailyMarket"') && SQL.RECONCILE_GAP_SCAN.includes("NOT EXISTS"),
    "历史日改用「有 DailyMarket 行但无当前版本 READY」判定");
}

// ------------------------------------------------------------
headline(6, "条款 1：对账两路并集，全表 dirty 分批 100/轮消灭 T-4 死区");
{
  const { db, logs, api } = harness();
  // 刻意避开 WINDOW 与 GAP_SCAN 最近 3 日，确保本组只由第①路命中。
  const dirtyDates = ["2026-11-30", "2026-11-20", "2026-08-01"]; // 近 / T-10 / T-100
  for (const d of dirtyDates) db.seedRevision(d, 3, { dirty: true, dirtyReason: "fix" });
  // 最近 3 交易日均已有当前版本 READY，令第②路返回 0 行，本组专注验证第①路死区。
  for (const d of WINDOW) {
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
    db.seedRevision(d, 1);
    db.seedSnapshot({ tradeDate: d, strategyVersion: "s1", dataRevision: 1, schemaVersion: 1 });
  }
  const slotKey = reconcileSlotKey("2026-12-03", "reconcile-17");
  await api.reconcileStrategyJobs({ slot: "reconcile-17", slotKey });

  check(callCount(db, SQL.RECONCILE_DIRTY_SCAN) === 1,
    `一批不足 ${RECONCILE.DIRTY_BATCH} 行即结束循环（${callCount(db, SQL.RECONCILE_DIRTY_SCAN)} 次，无空转查询）`);
  const dirtyCall = db.calls.find((c) => c.sql === SQL.RECONCILE_DIRTY_SCAN);
  check(Number(dirtyCall?.params[0]) === RECONCILE.DIRTY_BATCH,
    `每批 LIMIT = ${RECONCILE.DIRTY_BATCH}（实际 ${String(dirtyCall?.params[0])}）`);
  check(db.revisions.filter((r) => r.dirty).length === 0,
    `3 个脏日期全部清脏（含 T-100 的 2026-08-01），剩余 dirty=${db.revisions.filter(r=>r.dirty).length}`);
  check(dirtyDates.every((d) => db.jobs.some((j) => j.tradeDate === d && j.dataRevision === 3)),
    "三个脏日期各按当前 revision 建了一条 Job");
  check(callCount(db, SQL.RECONCILE_CLEAR_DIRTY) === 1,
    "清脏是一条批量 UPDATE（与建 Job 同事务）");
  check(callCount(db, SQL.RECONCILE_GAP_SCAN) === 1 &&
    Number(db.calls.find((c) => c.sql === SQL.RECONCILE_GAP_SCAN)?.params[0]) === RECONCILE.LOOKBACK_TRADING_DAYS,
    "第②路最近 3 交易日兜底也在同一轮执行（两路并集）");
  check(logs.some((l) => l.msg === "reconcile done" &&
    Number(l.meta?.dirtyRows) === 3 && Number(l.meta?.gapRows) === 0),
    `reconcile done 打点 dirtyRows=3 / gapRows=0（第②路本组无缺口）`);
  console.log(`     evidence: jobs=${JSON.stringify(db.jobs.map(j=>({d:j.tradeDate,rev:j.dataRevision,p:j.priority,r:j.reason})))}`);
  console.log(`     evidence: log=${JSON.stringify(logs.find(l=>l.msg==="reconcile done")?.meta)}`);

  // 超过 100 行的场景：验证「分批 100/轮」确实循环，而不是只处理头 100 条就停。
  const big = harness();
  for (let i = 0; i < 250; i++) {
    const d = new Date(Date.parse("2026-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
    big.db.seedRevision(d, 1, { dirty: true, dirtyReason: "bulk-fix" });
  }
  await big.api.reconcileStrategyJobs({
    slot: "reconcile-17", slotKey: reconcileSlotKey("2026-12-07", "reconcile-17"),
  });
  check(callCount(big.db, SQL.RECONCILE_DIRTY_SCAN) === 3,
    `250 条 dirty 分 3 批扫完（100+100+50，实际 ${callCount(big.db, SQL.RECONCILE_DIRTY_SCAN)} 次）`);
  check(big.db.revisions.filter((r) => r.dirty).length === 0 && big.db.jobs.length === 250,
    `250 条全部清脏且各建 1 条 Job（dirty=${big.db.revisions.filter(r=>r.dirty).length}, jobs=${big.db.jobs.length}）`);
  console.log(`     evidence(bulk): ${JSON.stringify(big.logs.find(l=>l.msg==="reconcile done")?.meta)}`);
}

// ------------------------------------------------------------
headline(7, "条款 1：最近 3 交易日兜底漏钩子，两路同一日期只合并成一条 Job");
{
  const { db, api } = harness();
  const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"];
  for (const d of dates) {
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
    db.seedRevision(d, 2, { dirty: true, dirtyReason: "fix" }); // 同时被①路命中
  }
  // 最新一日已有当前版本 READY 快照 → ②路不应再建
  db.seedSnapshot({ tradeDate: "2026-12-03", strategyVersion: "s1", dataRevision: 2, schemaVersion: 1 });
  const slotKey = reconcileSlotKey("2026-12-04", "reconcile-17");
  await api.reconcileStrategyJobs({ slot: "reconcile-17", slotKey });

  const gapCall = db.calls.find((c) => c.sql === SQL.RECONCILE_GAP_SCAN);
  check(Number(gapCall?.params[0]) === 3, "GAP_SCAN LIMIT = 3 交易日");
  check(db.jobs.filter((j) => j.tradeDate === "2026-12-03").length === 1,
    "①路已建 2026-12-03 的 Job；②路因已有 READY 跳过，不重复建");
  check(db.jobs.length === 4, `四个日期各恰好 1 条 Job（实际 ${db.jobs.length}）`);
  check(db.jobs.every((j) => j.dataRevision === 2), "Job 的 dataRevision 取当前 DataRevision.revision");
  console.log(`     evidence: jobs=${JSON.stringify(db.jobs.map(j=>j.tradeDate))}`);
}

// ------------------------------------------------------------
headline(8, "条款 17：对账 upsert 不覆盖 notBeforeAt / attempts / reason");
{
  const { db, api } = harness();
  const future = T0 + 9_999_999;
  db.seedRevision("2026-12-03", 5, { dirty: true, dirtyReason: "fix" });
  db.seedJob({
    tradeDate: "2026-12-03", strategyVersion: "s1", dataRevision: 5, schemaVersion: 1,
    status: "PENDING", attempts: 3, priority: 2, notBeforeAt: future,
    reason: "original-from-gate-fail",
  });
  const before = db.jobs[0];
  await api.reconcileStrategyJobs({
    slot: "reconcile-17", slotKey: reconcileSlotKey("2026-12-05", "reconcile-17"),
  });
  const after = db.job(before.id);
  check(db.jobs.length === 1, "既有 Job 未被重建（DO NOTHING）");
  check(after?.notBeforeAt === future, `notBeforeAt 保持 ${future}（实际 ${after?.notBeforeAt}）`);
  check(after?.attempts === 3 && after?.reason === "original-from-gate-fail" && after?.priority === 2,
    "attempts / reason / priority 均未被对账覆盖");
  check(!SQL.UPSERT_JOB.includes("notBeforeAt"), "UPSERT_JOB 契约里根本不写 notBeforeAt 列");
  check(db.revisions[0]?.dirty === false, "清脏仍正常完成");
}

// ------------------------------------------------------------
headline(9, "条款 13：时间槽幂等（<date>:reconcile-17 / -21），不依赖精确分钟");
{
  const { db, logs, api } = harness();
  db.seedRevision("2026-12-03", 1, { dirty: true, dirtyReason: "fix" });
  const key17 = reconcileSlotKey("2026-12-06", "reconcile-17");
  const key21 = reconcileSlotKey("2026-12-06", "reconcile-21");
  check(key17 === "2026-12-06:reconcile-17" && key21 === "2026-12-06:reconcile-21",
    `slotKey 格式正确：${key17} / ${key21}`);

  await api.reconcileStrategyJobs({ slot: "reconcile-17", slotKey: key17 });
  const callsAfterFirst = db.calls.length;
  await api.reconcileStrategyJobs({ slot: "reconcile-17", slotKey: key17 });
  check(db.calls.length === callsAfterFirst,
    `同一 slotKey 第二次调用零 SQL（${db.calls.length - callsAfterFirst} 条新调用）`);
  check(logs.some((l) => l.msg === "reconcile slot duplicate (idempotent skip)"), "重复调用有幂等 skip 日志");
  check(hasRunReconcileSlot(key17), "hasRunReconcileSlot 可观测到已执行");

  await api.reconcileStrategyJobs({ slot: "reconcile-21", slotKey: key21 });
  check(db.calls.length > callsAfterFirst, "不同 slotKey（21 点）正常执行");
  check(RECONCILE.SLOTS.length === 2 && RECONCILE.SLOTS[0] === "reconcile-17" && RECONCILE.SLOTS[1] === "reconcile-21",
    "两个时间槽常量与裁决一致");
}

// ------------------------------------------------------------
headline(10, "条款 13：调度器按小时窗口触发，不依赖精确分钟");
{
  const sched = read("src/lib/scheduler.ts");
  check(/hour >= 17 && hour < 18/.test(sched) && /hour >= 21 && hour < 22/.test(sched),
    "tick 用 17 / 21 点小时窗口（进程晚启动也能补上）");
  check(sched.includes("reconcileSlotKey(bjDate, slot)"), "调度器用共享 reconcileSlotKey 生成幂等键");
  check(sched.includes("strategy: emptyState()") && sched.includes("state().strategy"),
    "state() 增加 strategy 段供 /api/admin/scheduler 查看");
  check(!/t === 17 \* 60\)/.test(sched) && !/t === 21 \* 60\)/.test(sched),
    "对账没有依赖精确 17:00 / 21:00 分钟判定（原有的 17:35 采集重试不受影响）");
}

// ------------------------------------------------------------
headline(11, "标脏：只 bump 最新交易日 + 直接建 P0 任务（快照为全历史统计，不再向后展开 60 日）");
{
  // 2026-12-03 评审修复：原条款 18 对每个修正日期向后展开 60 日逐日 bump、由对账逐日建 Job。
  // 但 worker 只按库内最新日构建、API 只读最新日、payload 是全历史统计：
  //   早于 60 个交易日的修正不会让最新快照失效；窗口内每个历史日期都会触发一次相同的全量构建。
  // 新语义：无论修正哪天，只让最新交易日 revision+1，并在同一事务直接建一条 P0 任务。
  // 断言条数保持 8 条（上游 test-c3/test-c4 固定校验 C2b = 71 PASS）。
  const { db, logs, api } = harness({ dirtyLookahead: 60 });
  const calendar: string[] = [];
  const base = Date.parse("2026-09-01T00:00:00Z");
  for (let i = 0; i < 100; i++) calendar.push(new Date(base + i * 86_400_000).toISOString().slice(0, 10));
  for (const d of calendar) {
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
    db.seedRevision(d, 1);
  }
  const latest = calendar[calendar.length - 1];
  const inputs = ["2026-09-10", "2026-09-10", "2026-09-12"]; // 含重复，且都早于最新日 60+ 个交易日
  await api.markStrategyDataDirty({ tradeDates: inputs, reason: "fix-script" });

  check(callCount(db, SQL.FORWARD_TRADING_DATES) === 0,
    `不再按交易日历向后展开（FORWARD_TRADING_DATES 调用 ${callCount(db, SQL.FORWARD_TRADING_DATES)} 次）`);
  check(callCount(db, SQL.MARK_DIRTY_BATCH) === 1,
    `事务内只有 1 条批量 UPDATE（实际 ${callCount(db, SQL.MARK_DIRTY_BATCH)}）`);
  const batch = db.calls.find((c) => c.sql === SQL.MARK_DIRTY_BATCH);
  const dates = (batch?.params[0] ?? []) as readonly string[];
  check(dates.length === 1 && dates[0] === latest,
    `批量参数只含最新交易日 ${latest}（实际 ${dates.join(",")}）`);
  check(db.revisions.find((r) => r.tradeDate === "2026-09-10")?.revision === 1 &&
    db.revisions.find((r) => r.tradeDate === "2026-09-12")?.revision === 1,
    "修正日期本身的 revision 不动（没有任何读路径按历史日期取快照）");
  check(db.revisions.find((r) => r.tradeDate === latest)?.revision === 2,
    "最新交易日 revision+1（重复输入、多个日期也只 +1）");
  check(db.revisions.filter((r) => r.dirty).length === 1,
    `只有最新交易日被标脏（dirty 行数=${db.revisions.filter(r=>r.dirty).length}）`);
  const job = db.jobs[0];
  check(db.jobs.length === 1 && job?.tradeDate === latest && job?.dataRevision === 2 && job?.priority === 0,
    `直接建 1 条最新日 P0 任务，不等 17/21 点对账（jobs=${db.jobs.length}）`);
  check(String(job?.reason ?? "").startsWith("dirty:fix-script"), `任务 reason 标明来源（${job?.reason}）`);
  console.log(`     evidence: dirtyBatch=${dates.join(",")}, jobs=${db.jobs.length}, log=${JSON.stringify(logs.find(l=>l.msg==="data marked dirty")?.meta)}`);
}

// ------------------------------------------------------------
headline(12, "条款 16 落地：三个采集入口同步 await（after() 不作唯一保障）");
{
  const collect = read("src/lib/collector/collect.ts");
  check(/collectLogId:\s*number/.test(collect) && /affectedTradeDates:\s*string\[\]/.test(collect),
    "CollectSummary 返回 { collectLogId, affectedTradeDates }");
  check(collect.includes("createdCollectLogId = Number(log.id)") && collect.includes("summary.collectLogId = createdCollectLogId"),
    "本批次 id 在同一采集事务内 create 后回填（事务回滚不外泄）");
  check(collect.indexOf("collectLog.create") < collect.indexOf("await db.$transaction") &&
    collect.indexOf("summary.collectLogId = createdCollectLogId") > collect.indexOf("await db.$transaction"),
    "钩子只能在事务提交后调用（id 在提交后才赋值）");

  for (const [file, reason] of [
    ["src/lib/scheduler.ts", "scheduler"],
    ["src/app/api/admin/collect/route.ts", "admin-collect"],
    ["scripts/collect-daily.ts", "collect-daily"],
  ] as const) {
    const t = read(file);
    check(t.includes("submitCollectHookFromSummary") && t.includes(`"${reason}"`),
      `${file} 同步调用采集钩子（reason=${reason}）`);
  }
  const admin = read("src/app/api/admin/collect/route.ts");
  check(admin.includes("await submitCollectHookFromSummary") &&
    !/import\s*\{[^}]*\bafter\b[^}]*\}\s*from\s*["']next\/server["']/.test(admin),
    "admin/collect 直接 await，且没有从 next/server 引入 after() 作唯一保障");
}

// ------------------------------------------------------------
headline(13, "C2c 边界：修正脚本在 C2b 基线里不挂钩（读 7ba7d86，不受 C2c 挂载影响）");
{
  const scripts = [
    "scripts/backfill-float-cap.ts", "scripts/retag-flash-themes.ts",
    "scripts/import-daily-bars.ts", "scripts/collect-daily-bars.ts",
    "scripts/collect-theme-membership.ts", "scripts/backfill-history.ts",
  ];
  for (const f of scripts) {
    const t = readAtBaseline(f);
    check(!t.includes("markStrategyDataDirty") && !t.includes("strategyDataRevision"),
      `${f} 在 C2b 基线里未挂钩子`);
  }
  const pre = readAtBaseline("src/lib/services/strategyDataRevision.ts");
  check(pre.includes("C2c 才把它挂到修正脚本") && pre.includes("未创建 Job"),
    "C2b 源码注释明确标脏只是函数实现，挂载属 C2c");
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("C2b VERIFY OK");
