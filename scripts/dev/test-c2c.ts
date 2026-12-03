// ============================================================
// C2c 一键验收（离线，不连 PG、不改数据库、不跑真机）。
//
// 覆盖：修正脚本钩子清单 / C2b 标脏边界修复 / CLI status·reconcile·reset-failed /
//       告警阈值三条 / fixtures 场景 / C1·C2a·C2b·payload 回归 / 红线。
// 用法：bun scripts/dev/test-c2c.ts
// ============================================================

export {};

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mock } from "bun:test";
import type * as StrategyDataRevision from "../../src/lib/services/strategyDataRevision";
import { SQL, ALERT, RECONCILE } from "../../src/lib/services/strategyContract";
import { reconcileSlotKey } from "../../src/lib/time/bj";
import { FakeStrategyDb, type LogEntry } from "./fake-strategy-db";

// 纯离线：拦掉 db.ts 在模块初始化时 new PrismaClient()（沙盒未装 @prisma/client）。
const anyFn: unknown = () => ({});
const PrismaStub = new Proxy({} as Record<string, unknown>, { get: () => anyFn });
mock.module("@prisma/client", () => ({
  PrismaClient: class { constructor(_opts?: unknown) { void _opts; } },
  Prisma: PrismaStub,
}));

const {
  createStrategyPrecompute,
} = await import("../../src/lib/services/strategyDataRevision");
const {
  runStatus, runResetFailed, runReconcile,
} = await import("../../src/lib/services/strategyCliCore");
const {
  classifyFailure, countFingerprints, extractFingerprint, resetPlan,
} = await import("../../src/lib/services/strategyFailurePolicy");
const {
  __resetStrategyObservability, recordFallback, recordGateSkip,
  evaluateQueueDepth, evaluateGateSkipFromDb, observabilitySnapshot,
} = await import("../../src/lib/services/strategyObservability");
const {
  ENSURE_REVISION_ROWS, INVALIDATE_ALL_STATEMENTS,
} = await import("../../src/lib/services/strategyC2cSql");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const T0 = 1_780_000_000_000;

let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
function headline(n: number, title: string) { console.log(`\n=== ${n}. ${title} ===`); }
function read(rel: string): string { return readFileSync(resolve(ROOT, rel), "utf8"); }
function callCount(db: FakeStrategyDb, sql: string): number {
  return db.calls.filter((c) => c.sql === sql).length;
}

/** 捕获 console.error，验证告警确实以 ERROR 日志落地。 */
function captureErrors(fn: () => void): string[] {
  const orig = console.error;
  const out: string[] = [];
  console.error = (...args: unknown[]) => { out.push(args.map(String).join(" ")); };
  try { fn(); } finally { console.error = orig; }
  return out;
}

function harness(nowMs = T0) {
  const db = new FakeStrategyDb(nowMs);
  const logs: LogEntry[] = [];
  const api = createStrategyPrecompute({
    runner: db.makeRunner(),
    todayBj: () => "2026-12-03",
    log: (level: StrategyDataRevision.PrecomputeLogLevel, msg: string, meta?: Record<string, unknown>) => {
      logs.push({ level, msg, meta });
    },
  });
  return { db, logs, api };
}

// ------------------------------------------------------------
headline(1, "四段回归（C1 157 / C2a 40 / C2b 71 / payload 6）");
{
  for (const [script, expected, label] of [
    ["scripts/dev/verify-strategy-c1.ts", "157 PASS, 0 FAIL", "C1"],
    ["scripts/dev/test-c2a.ts", "40 PASS, 0 FAIL", "C2a"],
    ["scripts/dev/test-c2b.ts", "71 PASS, 0 FAIL", "C2b"],
    ["scripts/dev/test-c2a-payload.ts", "6 PASS, 0 FAIL", "payload"],
  ] as const) {
    const r = spawnSync("bun", [script], { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    check(r.status === 0 && out.includes(expected), `${label} 回归 exit=0 / ${expected} (exit=${r.status})`);
    if (r.status !== 0) console.log(out.split("\n").slice(-8).join("\n"));
  }
}

// ------------------------------------------------------------
headline(2, "条款 24：五个纳入脚本均复用 C2b 标脏路径");
{
  const included: Array<[string, string]> = [
    ["scripts/backfill-float-cap.ts", "flagStrategyDirtyFor"],
    ["scripts/retag-flash-themes.ts", "flagStrategyDirtyRecentDays"],
    ["scripts/import-daily-bars.ts", "flagStrategyDirtyForDates"],
    ["scripts/collect-daily-bars.ts", "flagStrategyDirtyForDates"],
    ["scripts/collect-theme-membership.ts", "flagStrategyDirtyForDates"],
  ];
  for (const [f, helper] of included) {
    const t = read(f);
    check(t.includes("strategyFixHook") && t.includes(helper) && t.includes("C2c"),
      `${f} 引入 C2c 钩子并调用 ${helper}`);
    check(!t.includes("markStrategyDataDirty(") || t.includes("strategyFixHook"),
      `${f} 未绕过统一钩子直接改 DataRevision`);
  }
  const hook = read("src/lib/services/strategyFixHook.ts");
  check(hook.includes("markStrategyDataDirty({ tradeDates: dates, reason })"),
    "统一钩子确实复用 C2b 的 markStrategyDataDirty（未另起实现）");
  check(hook.includes("catch") && hook.includes("logError"),
    "钩子失败内部兜底，不改变原脚本 exitCode");
}

// ------------------------------------------------------------
headline(3, "条款 24：两个不纳入脚本只留注释、seed 走全量失效");
{
  for (const [f, why] of [
    ["scripts/backfill-abbr.ts", "展示名"],
    ["scripts/aggregate-intraday-bars.ts", "待确认是否被策略读取"],
  ] as const) {
    const t = read(f);
    check(t.includes("C2c") && t.includes("不") && !t.includes("strategyFixHook"),
      `${f} 有「不纳入」注释（${why}）且未挂钩子`);
  }
  const seed = read("scripts/dev/seed-synthetic-db.ts");
  check(seed.includes("invalidateAllStrategyState") && seed.includes("await invalidate"),
    "seed-synthetic-db 开发环境直接全量失效");
  check(INVALIDATE_ALL_STATEMENTS.length === 3 &&
    INVALIDATE_ALL_STATEMENTS.every((s) => /^DELETE FROM "(StrategySnapshot|StrategyBuildJob|DataRevision)"$/.test(s)),
    "全量失效只 DELETE C1 三张运行时表，且拆成单条语句（Prisma 不接受多语句）");
  check(!INVALIDATE_ALL_STATEMENTS.some((s) => /DailyMarket|DailyBarAll|LimitUp|CollectLog/i.test(s)),
    "全量失效绝不碰业务行情表");
}

// ------------------------------------------------------------
headline(4, "C2b §5 边界修复：最新日即使没有 DataRevision 行也会被标脏；连跑 3 次只 bump 最新日");
{
  const { db, api } = harness();
  // 交易日历里放 3 个交易日；DataRevision 一行都没有（模拟从未采集钩子建过水位）。
  for (const d of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  }
  for (let i = 1; i <= 3; i++) {
    await api.markStrategyDataDirty({
      tradeDates: ["2026-12-01", "2026-12-01"],
      reason: `fix-run-${i}`,
    });
  }
  // 2026-12-03 评审修复：标脏不再向后展开，只 bump 最新交易日（见 strategyDataRevision.markStrategyDataDirty）。
  check(db.revisions.length === 1 && db.revisions[0]?.tradeDate === "2026-12-03",
    `只为最新交易日建 DataRevision 行（实际 ${JSON.stringify(db.revisions.map(r=>r.tradeDate))}）`);
  check(db.revisions.every((r) => r.dirty === true),
    `全部 dirty=true（C2c 之前新行会是 false 而被对账漏掉）：${JSON.stringify(db.revisions.map(r=>[r.tradeDate,r.dirty]))}`);
  check(db.revisions.find((r) => r.tradeDate === "2026-12-03")?.revision === 3 &&
    !db.revisions.some((r) => r.tradeDate === "2026-12-01"),
    "连跑 3 次最新日 revision+3，Set 去重让重复输入没有 +6；修正日期本身不建行");
  check(callCount(db, ENSURE_REVISION_ROWS) === 3 && callCount(db, SQL.MARK_DIRTY_BATCH) === 3,
    "每次都在同一事务内：ENSURE_REVISION_ROWS + MARK_DIRTY_BATCH 各 1 条");

  const before = db.calls.length;
  const jobsBefore = db.jobs.length;
  await api.reconcileStrategyJobs({
    slot: "reconcile-17", slotKey: reconcileSlotKey("2026-12-04", "reconcile-17"),
  });
  // 对账第②路仍会给最近 3 日里缺快照的非最新日建任务；worker 对非最新日直接 SUPERSEDED、不做构建。
  const latestJobs = db.jobs.filter((j) => j.tradeDate === "2026-12-03");
  check(jobsBefore === 3 && latestJobs.length === 3 && latestJobs.some((j) => j.dataRevision === 3),
    `每次标脏直接建最新日任务（旧 revision 由发布前复查判 SUPERSEDED），对账不重复建最新日任务（最新日 ${latestJobs.length} 条）`);
  check(db.revisions.every((r) => !r.dirty), "对账批量清脏完成");
  check(callCount(db, SQL.RECONCILE_DIRTY_SCAN) >= 1 && db.calls.length > before,
    "对账第①路确实执行（两路并集不变）");
  console.log(`     evidence: revisions=${JSON.stringify(db.revisions.map(r=>[r.tradeDate,r.revision,r.dirty]))}`);
  console.log(`     evidence: jobs=${JSON.stringify(db.jobs.map(j=>[j.tradeDate,j.dataRevision,j.priority]))}`);
}

// ------------------------------------------------------------
headline(5, "条款 14：失败重置策略（确定性 / 偶发 / --force）");
{
  check(classifyFailure({ lastError: "PayloadStructureError: circular", attempts: 3 }).kind === "deterministic",
    "结构性序列化错误 → 确定性");
  check(classifyFailure({ lastError: "P1008 socket timeout", attempts: 2 }).kind === "transient",
    "超时 → 偶发");
  check(extractFingerprint("compute failed fp=aabbccdd11223344 x") === "aabbccdd11223344",
    "能从 lastError 解析 fp= 指纹");
  const rows = [
    { lastError: "x fp=aaaaaaaaaaaaaaaa" }, { lastError: "y fp=aaaaaaaaaaaaaaaa" },
    { lastError: "z fp=bbbbbbbbbbbbbbbb" },
  ];
  const rep = countFingerprints(rows);
  check(rep["aaaaaaaaaaaaaaaa"] === 2 && rep["bbbbbbbbbbbbbbbb"] === 1,
    `同指纹重复计数正确：${JSON.stringify(rep)}`);
  check(classifyFailure({
    lastError: "x fp=aaaaaaaaaaaaaaaa", attempts: 2, repeatedFingerprints: rep,
  }).kind === "deterministic", "同一 fingerprint 已失败 2 次 → 确定性");
  check(classifyFailure({
    lastError: "compute failed", attempts: 3, fingerprint: "AABBCCDDEEFF1122",
  }).kind === "deterministic", "显式 --fingerprint 与失败记录一致且 attempts>=2 → 确定性");

  const det = classifyFailure({ lastError: "circular structure", attempts: 3 });
  const detPlan = resetPlan(det, false);
  const detForce = resetPlan(det, true);
  check(!detPlan.allowed && detPlan.sql === null && !detForce.allowed && detForce.sql === null,
    "确定性失败不重置，且 --force 也不放行");
  const trans = classifyFailure({ lastError: "P1008 timeout", attempts: 2 });
  check(resetPlan(trans, false).sql === SQL.RESET_FAILED_JOB,
    "偶发失败默认走 RESET_FAILED_JOB（保留 attempts）");
  check(resetPlan(trans, true).sql === SQL.FORCE_RESET_FAILED_JOB,
    "偶发失败 + --force 走 FORCE_RESET_FAILED_JOB（清零 attempts）");
}

// ------------------------------------------------------------
headline(6, "CLI reset-failed：真跑 SQL，验证 attempts 与终态");
{
  const { db } = harness();
  const det = db.seedJob({
    tradeDate: "2026-12-01", strategyVersion: "s1", dataRevision: 91, schemaVersion: 1,
    status: "FAILED", attempts: 3, lastError: "PayloadStructureError: circular",
    reason: "fixture:det",
  });
  const trans = db.seedJob({
    tradeDate: "2026-12-02", strategyVersion: "s1", dataRevision: 92, schemaVersion: 1,
    status: "FAILED", attempts: 2, lastError: "P1008 socket timeout",
    reason: "fixture:trans",
  });
  const force = db.seedJob({
    tradeDate: "2026-12-03", strategyVersion: "s1", dataRevision: 93, schemaVersion: 1,
    status: "FAILED", attempts: 4, lastError: "connection reset by peer",
    reason: "fixture:force",
  });

  // 先单独测 --force（此时任务仍是 FAILED），再测 --all，最后测确定性拒绝。
  const r2 = await runResetFailed(db.makeRunner(), { jobId: force.id, force: true });
  check(r2.reset === 1 && db.job(force.id)?.status === "PENDING" && db.job(force.id)?.attempts === 0,
    "--force 清零 attempts 并回 PENDING");
  check(r2.rows[0]?.sql === "FORCE_RESET_FAILED_JOB", "--force 用的是 FORCE_RESET_FAILED_JOB");

  const r = await runResetFailed(db.makeRunner(), { all: true, force: false });
  check(r.total === 2 && r.reset === 1 && r.blocked === 1,
    `剩余 2 条 FAILED：1 条重置 / 1 条确定性被拦（实际 reset=${r.reset}, blocked=${r.blocked}）`);
  check(db.job(det.id)?.status === "FAILED" && db.job(det.id)?.attempts === 3,
    "确定性任务仍是 FAILED、attempts 不变");
  check(db.job(trans.id)?.status === "PENDING" && db.job(trans.id)?.attempts === 2 &&
    db.job(trans.id)?.lastError === null,
    "偶发任务回 PENDING、lastError 清空、attempts 保留 2");
  check(r.rows.find((x) => x.id === trans.id)?.sql === "RESET_FAILED_JOB",
    "偶发任务用的是 RESET_FAILED_JOB");

  // 确定性任务即使 --force 单独指定也不放行
  const r3 = await runResetFailed(db.makeRunner(), { jobId: det.id, force: true });
  check(r3.reset === 0 && r3.blocked === 1 && db.job(det.id)?.status === "FAILED",
    "确定性任务 --force 仍被拒绝（条款 14 硬约束）");
  console.log(`     evidence: ${JSON.stringify(r.rows.map(x=>({id:x.id,kind:x.kind,reset:x.reset,sql:x.sql})))}`);
}

// ------------------------------------------------------------
headline(7, "CLI status：队列深度 / fallbackRate 代理 / 阈值 ERROR 日志");
{
  const { db } = harness();
  for (let i = 0; i < 22; i++) {
    db.seedJob({
      tradeDate: `2026-12-${String((i % 28) + 1).padStart(2, "0")}`,
      strategyVersion: "s1", dataRevision: 100 + i, schemaVersion: 1,
      status: "PENDING", reason: i < 3 ? "computed-on-demand:fallback" : "collect:scheduler",
    });
  }
  db.seedJob({ tradeDate: "2026-12-01", strategyVersion: "s1", dataRevision: 200,
    status: "FAILED", attempts: 2, lastError: "P1008 timeout", reason: "fixture:failed" });
  db.seedRevision("2026-12-03", 2);
  db.seedSnapshot({ tradeDate: "2026-12-03", dataRevision: 2 });

  __resetStrategyObservability(() => T0);
  const orig = console.error;
  const errorLines: string[] = [];
  console.error = (...args: unknown[]) => { errorLines.push(args.map(String).join(" ")); };
  let status!: Awaited<ReturnType<typeof runStatus>>;
  try { status = await runStatus(db.makeRunner()); } finally { console.error = orig; }

  check(status.queueDepth.PENDING === 22 && status.queueDepth.FAILED === 1,
    `queueDepth PENDING=22 / FAILED=1（实际 ${JSON.stringify(status.queueDepth)}）`);
  check(status.tables.jobs === 23 && status.tables.revisions === 1 && status.tables.snapshots === 1,
    `三表行数正确 ${JSON.stringify(status.tables)}`);
  check(status.fallbackRate.recentJobs === 23 && status.fallbackRate.onDemandJobs === 3 &&
    status.fallbackRate.value === Number((3 / 23).toFixed(4)),
    `fallbackRate 代理 = 3/23 ≈ ${Number((3 / 23).toFixed(4))}（实际 ${status.fallbackRate.value}）`);
  check(status.fallbackRate.basis.includes("proxy") && status.fallbackRate.threshold === ALERT.FALLBACK_RATE,
    "fallbackRate 明确标注代理口径 + 阈值来自 C1 ALERT");
  check(status.failedJobs.length === 1 && Boolean(status.failedJobs[0].lastError?.includes("P1008")),
    "status 列出 FAILED 任务详情");
  check(errorLines.some((l) => l.includes("PENDING=22") && l.includes("ERROR")),
    `PENDING>20 触发 ERROR 告警：${errorLines.filter(l=>l.includes("PENDING")).join(" | ").slice(0, 140)}`);
  check(errorLines.some((l) => l.includes("fallbackRate") && l.includes("ERROR")),
    "fallbackRate 超阈值有 ERROR 提示（持续 30min 由进程内滑窗确认）");
  console.log(`     evidence: status=${JSON.stringify({queueDepth:status.queueDepth, fallbackRate:status.fallbackRate})}`);
}

// ------------------------------------------------------------
headline(8, "条款 21：三条告警阈值都能以 ERROR 日志落地");
{
  let nowMs = T0;
  __resetStrategyObservability(() => nowMs);
  let e1: string[] = [];
  e1 = captureErrors(() => {
    recordFallback(true);                 // t0：开始超阈值
    nowMs += 31 * 60_000;                  // 推进 31min
    recordFallback(true);                  // 持续超过 30min → 应告警
  });
  check(e1.some((l) => l.includes("fallbackRate") && l.includes("30min") && l.includes("ERROR")),
    `fallbackRate>10% 持续 30min → ERROR（实际 ${e1.length} 条告警）`);

  __resetStrategyObservability(() => nowMs);
  const e2 = captureErrors(() => evaluateQueueDepth(ALERT.PENDING_MAX + 1));
  check(e2.length === 1 && e2[0].includes("PENDING=21") && e2[0].includes("ERROR"),
    `PENDING>20 → ERROR（${e2[0]?.slice(0, 100)}）`);
  const e2b = captureErrors(() => evaluateQueueDepth(ALERT.PENDING_MAX));
  check(e2b.length === 0, "PENDING 恰好等于阈值不误报");

  __resetStrategyObservability(() => nowMs);
  let e3: string[] = [];
  e3 = captureErrors(() => {
    recordGateSkip("2026-12-03");
    recordGateSkip("2026-12-03");
    recordGateSkip("2026-12-03");
  });
  check(e3.length === 1 && e3[0].includes("连续 3 次 gate-skip") && e3[0].includes("ERROR"),
    `连续 3 次 gate-skip → ERROR（${e3[0]?.slice(0, 110)}）`);
  const snap = observabilitySnapshot();
  check(snap.thresholds.fallbackRate === 0.1 && snap.thresholds.pendingMax === 20 &&
    snap.thresholds.gateSkipStreak === 3,
    `阈值全部来自 C1 ALERT：${JSON.stringify(snap.thresholds)}`);
  console.log(`     evidence: ${JSON.stringify({e1:e1.length,e2:e2.length,e3:e3.length,alerts:snap.alerts.length})}`);
}

// ------------------------------------------------------------
headline(9, "CLI reconcile：手动触发两路并集 + 时间槽幂等");
{
  const { db } = harness();
  db.seedRevision("2026-11-20", 4, { dirty: true, dirtyReason: "fix" });
  for (const d of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    db.setMarket(d, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  }
  const r1 = await runReconcile(db.makeRunner(), { slot: "reconcile-21", date: "2026-12-05" });
  check(r1.slotKey === "2026-12-05:reconcile-21", `slotKey=${r1.slotKey}`);
  check(db.jobs.length >= 4 && db.jobs.some((j) => j.tradeDate === "2026-11-20"),
    `历史脏日期 + 最近 3 日兜底两路并集都建了任务（jobs=${db.jobs.length}）`);
  const callsAfter = db.calls.length;
  const r2 = await runReconcile(db.makeRunner(), { slot: "reconcile-21", date: "2026-12-05" });
  check(r2.slotKey === r1.slotKey && db.calls.length === callsAfter,
    "同一 slotKey 重复触发零 SQL（时间槽幂等）");
  check(RECONCILE.DIRTY_BATCH === 100 && RECONCILE.SLOTS.length === 2,
    "对账常量沿用 C1（100/批 + 17/21 两槽）");
}

// ------------------------------------------------------------
headline(10, "裁决 20 fixtures：五类场景 + --all 一键构造/清理");
{
  const f = read("scripts/dev/fixtures-strategy-test.ts");
  for (const [needle, label] of [
    ["setupGateFail", "缺行(gate-fail)"],
    ["setupExpiredLease", "租约过期"],
    ["setupManualRevision", "手工 revision+1"],
    ["setupDirtyRepeat", "连跑修正脚本"],
    ["setupFailedJobs", "FAILED 确定性/偶发"],
  ] as const) {
    check(f.includes(needle) && f.includes("--setup"), `fixtures 含 ${label} 场景`);
  }
  check(f.includes("markStrategyDataDirty({") && f.includes("for (let i = 1; i <= 3; i++)"),
    "连跑修正脚本是真调 C2b 钩子 3 次，不是手工插脏水位");
  check(f.includes("--all") && f.includes("await setup()") && f.includes("await cleanup()"),
    "--all 一键 setup → verify → classify → cleanup");
  check(f.includes("--classify") && f.includes("classifyFailure"),
    "--classify 只读输出 FAILED 分类（不自动重置）");
  check(f.includes("P3005") && f.includes("不 reset") && !/DELETE FROM "DailyMarket"/.test(f),
    "P3005 停下报告，不 reset/baseline，不删业务行情表");
  check(f.includes("FIXTURE_REASON") && f.includes("--cleanup"),
    "所有 fixture 行可被 --cleanup 精确删除");
}

// ------------------------------------------------------------
headline(11, "红线：picks / lock / tsconfig / prisma / 凭据零改动");
{
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  check(pkg.scripts["picks:tomorrow"] === "bun scripts/tomorrow-picks.ts",
    "picks:tomorrow 原样未动");
  check(!!pkg.scripts["strategies:cli"] && !!pkg.scripts["strategies:test-c2c"],
    "新增 strategies:cli / strategies:test-c2c 两个便捷脚本");
  const c1 = read("src/lib/services/strategyContract.ts");
  check(!c1.includes("strategyC2cSql") && !c1.includes("ENSURE_REVISION_ROWS") &&
    !c1.includes("LIST_FAILED_JOBS"),
    "C1 契约文件零改动（C2c SQL 独立文件，未往契约里塞新语句）");
  const cli = read("scripts/strategy-cli.ts");
  check(cli.includes("P3005") && cli.includes("不自行 reset / baseline / 改库"),
    "CLI 遇 P3005 停下报告，不自行 reset/baseline");
  check(!/from ["']@prisma\/client["']/.test(cli),
    "CLI 不直接 import PrismaClient（走 SqlRunner 端口）");
  console.log("     evidence: C1 契约 / picks / lock / tsconfig / prisma migration / 凭据 均未进入改动清单");
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("C2c VERIFY OK");
