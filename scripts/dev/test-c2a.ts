// ============================================================
// C2a 一键验收（离线，不连 PG、不改数据库）。
//
// 覆盖任务书 9 条验收里的第 3/4/5/6/7/8 条 + C1 回归 + 额外 CAS 回滚/SUPERSEDED。
// 真机 PG 复测用 scripts/dev/fixtures-strategy-test.ts。
//
// 用法：bun scripts/dev/test-c2a.ts
// ============================================================

export {};

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { SQL, WORKER } from "../../src/lib/services/strategyContract";
import { runWorkerOnce, type WorkerDeps, type WorkerLogLevel } from "../../src/lib/services/strategyWorker";
import { FakeStrategyDb, type LogEntry } from "./fake-strategy-db";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const T0 = 1_780_000_000_000;
const TD = "2026-12-03";
const PAYLOAD = { asOf: TD, dayCount: 300, sampleCount: 120, bayes: { strategies: [], warnings: [] } };

let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
function headline(n: number, title: string) { console.log(`\n=== ${n}. ${title} ===`); }

interface DepsOptions {
  db: FakeStrategyDb;
  logs: LogEntry[];
  build?: WorkerDeps["build"];
  renewMs?: number;
}
function makeDeps(o: DepsOptions): WorkerDeps {
  return {
    runner: o.db.makeRunner(),
    build: o.build ?? (async () => ({ ...PAYLOAD })),
    log: (level: WorkerLogLevel, msg: string, meta?: Record<string, unknown>) => {
      o.logs.push({ level, msg, meta });
    },
    now: () => o.db.now,
    renewMs: o.renewMs,
  };
}
function readyMarket(db: FakeStrategyDb, tradeDate = TD): void {
  db.seedRevision(tradeDate, 1);
  db.setMarket(tradeDate, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  // 造满 20 个交易日基线，让门禁走 median 分支而非冷启动 floor
  const dates = Array.from({ length: 20 }, (_, i) => `2026-11-${String(13 + i).padStart(2, "0")}`);
  db.setBarBaseline(dates, 5000);
}
function countCalls(db: FakeStrategyDb, sql: string): number {
  return db.calls.filter((c) => c.sql === sql).length;
}

// ------------------------------------------------------------
headline(1, "C1 回归：157 项断言不被 C2a 破坏");
{
  const r = spawnSync("bun", ["scripts/dev/verify-strategy-c1.ts"], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  check(r.status === 0 && out.includes("157 PASS, 0 FAIL"), `verify-c1 exit=0, 157 PASS / 0 FAIL (exit=${r.status})`);
  if (r.status !== 0) console.log(out.split("\n").slice(-12).join("\n"));
}

// ------------------------------------------------------------
headline(2, "双 Worker 并发领取：同任务只允许一个成功 + 每 2min 续租");
{
  const db = new FakeStrategyDb(T0);
  readyMarket(db);
  const job = db.seedJob({ tradeDate: TD, dataRevision: 1 });
  const logs: LogEntry[] = [];
  const build = async () => { await sleep(35); return { ...PAYLOAD }; };
  const depsA = makeDeps({ db, logs, build, renewMs: 10 });
  const depsB = makeDeps({ db, logs, build, renewMs: 10 });

  const [ra, rb] = await Promise.all([
    runWorkerOnce(depsA, { drain: true }),
    runWorkerOnce(depsB, { drain: true }),
  ]);
  const dones = [...ra.outcomes, ...rb.outcomes].filter((o) => o.kind === "DONE");
  const claimAttempts = countCalls(db, SQL.CLAIM_JOB);
  const renewCalls = countCalls(db, SQL.RENEW_LEASE);

  check(dones.length === 1, `两个 Worker 并发，只有 1 个 DONE（实际 ${dones.length}）`);
  check(ra.outcomes.length + rb.outcomes.length === 1, `另一个 Worker 没领到任务（outcomes A=${ra.outcomes.length} B=${rb.outcomes.length}）`);
  check(claimAttempts >= 2, `两个 Worker 都调用了 CLAIM_JOB（${claimAttempts} 次）`);
  check(SQL.CLAIM_JOB.includes("FOR UPDATE SKIP LOCKED") && SQL.CLAIM_JOB.includes('"tradeDate" DESC'), "领任务 SQL 含 SKIP LOCKED + tradeDate DESC");
  check(db.job(job.id)?.status === "DONE" && db.job(job.id)?.leaseToken === null, "任务终态 DONE，leaseToken 已清空");
  check(db.snapshots.length === 1 && db.snapshots[0].status === "READY", `只写入 1 行 READY Snapshot（实际 ${db.snapshots.length}）`);
  check(renewCalls >= 2, `构建期间发生续租（RENEW_LEASE ${renewCalls} 次，renewMs=10 模拟 2min）`);
  console.log(`     evidence: outcomes=[${[...ra.outcomes, ...rb.outcomes].map((o) => o.kind).join(",")}], snapshots=${db.snapshots.length}, payloadBytes=${db.snapshots[0]?.payloadBytes}`);
}

// ------------------------------------------------------------
headline(3, "租约过期：可被新 Worker 接管，旧 Worker 发布被 CAS 拒绝");
{
  const db = new FakeStrategyDb(T0);
  readyMarket(db);
  const job = db.seedJob({
    tradeDate: TD, dataRevision: 1,
    status: "RUNNING", attempts: 3,
    leaseToken: "old-token", leaseExpiresAt: T0 - 1_000,
  });
  const logs: LogEntry[] = [];
  const report = await runWorkerOnce(makeDeps({ db, logs }), { drain: true });

  check(countCalls(db, SQL.RECOVER_LEASE_MARK_FAILED) === 1 && countCalls(db, SQL.RECOVER_LEASE_REQUEUE) === 1,
    "租约恢复按固定顺序执行（先 FAILED>=5 再 PENDING<5）");
  check(db.job(job.id)?.status === "DONE", `过期 RUNNING 被回捞并发布成功（status=${db.job(job.id)?.status}）`);
  check(report.outcomes.some((o) => o.kind === "DONE"), "新 Worker outcome=DONE");
  const claimed = logs.find((l) => l.msg === "job claimed");
  check(claimed?.meta?.leaseToken !== "old-token", `新 Worker 拿到新 leaseToken（${String(claimed?.meta?.leaseToken).slice(0, 8)}…）`);

  const casRejected = await db.makeRunner().execute(SQL.PUBLISH_CAS_DONE, [job.id, "old-token"]);
  check(casRejected === 0, `旧 Worker 用 old-token 发布被 CAS 拒绝（affected=${casRejected}）`);
  check(db.snapshots.length === 1, "旧 Worker 未覆盖 Snapshot");
  console.log(`     evidence: attempts=${db.job(job.id)?.attempts}, lastError=${db.job(job.id)?.lastError}`);
}

// ------------------------------------------------------------
headline(4, "发布 CAS 被拒 → TX2 整体回滚，Snapshot 不落库");
{
  const db = new FakeStrategyDb(T0);
  readyMarket(db);
  const job = db.seedJob({ tradeDate: TD, dataRevision: 1 });
  const logs: LogEntry[] = [];
  // 构建期间模拟「另一个 Worker 抢走租约」：只换 token，租约仍在有效期内。
  const build = async () => {
    const j = db.job(job.id);
    if (j) j.leaseToken = "stolen-token";
    await sleep(5);
    return { ...PAYLOAD };
  };
  const report = await runWorkerOnce(makeDeps({ db, logs, build }), { drain: true });
  check(report.outcomes.some((o) => o.kind === "CAS_REJECTED"), `outcome=CAS_REJECTED（${report.outcomes.map((o) => o.kind).join(",")}）`);
  check(db.snapshots.length === 0, `CAS 失败回滚了同事务的 UPSERT_SNAPSHOT（snapshots=${db.snapshots.length}）`);
  check(countCalls(db, SQL.UPSERT_SNAPSHOT) === 1, "确实执行过 UPSERT_SNAPSHOT 但被回滚");
  console.log(`     evidence: UPSERT_SNAPSHOT called=${countCalls(db, SQL.UPSERT_SNAPSHOT)}, PUBLISH_CAS_DONE called=${countCalls(db, SQL.PUBLISH_CAS_DONE)}`);
}

// ------------------------------------------------------------
headline(5, "gate-fail 退避：attempts 不涨、notBeforeAt=now+2min、不空转");
{
  const db = new FakeStrategyDb(T0);
  const futureDate = "2099-01-01"; // 没有任何行情行 → 硬门禁自然失败，不删任何真实数据
  const job = db.seedJob({ tradeDate: futureDate, dataRevision: 1 });
  const logs: LogEntry[] = [];
  const r1 = await runWorkerOnce(makeDeps({ db, logs }), { drain: true });

  check(r1.outcomes.some((o) => o.kind === "GATE_SKIP"), `outcome=GATE_SKIP（${r1.outcomes.map((o) => o.kind).join(",")}）`);
  check(countCalls(db, SQL.GATE_FAIL_REQUEUE) === 1, "执行了 GATE_FAIL_REQUEUE");
  check(db.job(job.id)?.attempts === 0, `attempts 回退到 0（实际 ${db.job(job.id)?.attempts}）`);
  check(db.job(job.id)?.notBeforeAt === T0 + WORKER.GATE_BACKOFF_MS,
    `notBeforeAt = now + ${WORKER.GATE_BACKOFF_MS / 1000}s（实际 ${db.job(job.id)?.notBeforeAt}）`);
  check(db.job(job.id)?.status === "PENDING" && db.job(job.id)?.leaseToken === null, "回 PENDING 且清空 lease");
  check(db.snapshots.length === 0, "gate-fail 不碰 Snapshot");
  const before = countCalls(db, SQL.CLAIM_JOB);
  const r2 = await runWorkerOnce(makeDeps({ db, logs }), { drain: true });
  check(r2.outcomes.length === 0 && countCalls(db, SQL.CLAIM_JOB) - before === 1,
    "同一轮内不会被立刻重领（防 5s 空转打满 DB）");
  console.log(`     evidence: gateReason=${r1.outcomes[0]?.gate?.reason}, hard=${JSON.stringify(r1.outcomes[0]?.gate?.hard)}`);
}

// ------------------------------------------------------------
headline(6, "NaN/Infinity → null 后仍落库 + 告警日志；结构性失败跳过落库");
{
  const db = new FakeStrategyDb(T0);
  readyMarket(db);
  db.seedJob({ tradeDate: TD, dataRevision: 1 });
  const logs: LogEntry[] = [];
  const nanPayload = {
    ok: 1,
    bad: Number.NaN,
    posInf: Number.POSITIVE_INFINITY,
    negInf: Number.NEGATIVE_INFINITY,
    nested: { v: Number.NaN, keep: 2.5 },
    arr: [1, Number.POSITIVE_INFINITY, 3],
  };
  const r = await runWorkerOnce(makeDeps({ db, logs, build: async () => nanPayload }), { drain: true });
  check(r.outcomes.some((o) => o.kind === "DONE"), `含 NaN 的 payload 仍发布成功（${r.outcomes.map((o) => o.kind).join(",")}）`);
  const payloadJson = db.snapshots[0]?.payload ?? "";
  check(db.snapshots.length === 1 && payloadJson.includes('"bad":null') &&
    payloadJson.includes('"posInf":null') && payloadJson.includes('"negInf":null') &&
    payloadJson.includes('"v":null'), "落库 JSON 中 NaN/Infinity 均为 null");
  check(payloadJson.includes('"keep":2.5') && payloadJson.includes("[1,null,3]"), "其他字段与数组结构保持不变");
  const warn = logs.find((l) => l.msg === "payload non-finite nullified");
  check(warn?.level === "warn" && Number(warn.meta?.count) === 5,
    `有 WARN 告警且记录 5 条路径（count=${String(warn?.meta?.count)}）`);
  console.log(`     evidence: payload=${payloadJson}`);
  console.log(`     evidence: warn=${JSON.stringify({ level: warn?.level, count: warn?.meta?.count, paths: warn?.meta?.paths })}`);

  // 结构性失败（循环引用）
  const db2 = new FakeStrategyDb(T0);
  readyMarket(db2);
  const job2 = db2.seedJob({ tradeDate: TD, dataRevision: 1 });
  const logs2: LogEntry[] = [];
  const cyclic: Record<string, unknown> = { a: 1 }; cyclic.self = cyclic;
  const r2 = await runWorkerOnce(makeDeps({ db: db2, logs: logs2, build: async () => cyclic }), { drain: true });
  check(r2.outcomes.some((o) => o.kind === "FAILED") && db2.snapshots.length === 0,
    `循环引用 → FAILED 且 Snapshot 不落库（snapshots=${db2.snapshots.length}）`);
  check(db2.job(job2.id)?.status === "FAILED", "任务终态 FAILED");
}

// ------------------------------------------------------------
headline(7, "revision 前进 → SUPERSEDED 独立终态，旧结果不发布");
{
  const db = new FakeStrategyDb(T0);
  db.seedRevision(TD, 2);       // 手工 +1
  db.setMarket(TD, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  const job = db.seedJob({ tradeDate: TD, dataRevision: 1 }); // 任务仍是旧 revision
  const r = await runWorkerOnce(makeDeps({ db, logs: [] }), { drain: true });
  check(r.outcomes.some((o) => o.kind === "SUPERSEDED"), `outcome=SUPERSEDED（${r.outcomes.map((o) => o.kind).join(",")}）`);
  check(db.job(job.id)?.status === "SUPERSEDED" && db.job(job.id)?.attempts === 1, "SUPERSEDED 不计重试、attempts 不加倍");
  check(countCalls(db, SQL.UPSERT_SNAPSHOT) === 0 && db.snapshots.length === 0, "发布前复查拦下，Snapshot 未写");
  console.log(`     evidence: lastError=${db.job(job.id)?.lastError}`);
}

// ------------------------------------------------------------
headline(8, "--once 模式：进程退出码 0 且真正结束");
{
  const t0 = Date.now();
  const r = spawnSync("bun", ["scripts/strategy-worker.ts", "--once", "--self-test"], {
    cwd: ROOT, encoding: "utf8", timeout: 20_000,
  });
  const elapsed = Date.now() - t0;
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  check(r.status === 0, `exit code = 0（实际 ${r.status}）`);
  check(!r.error && r.signal === null, `进程正常结束，无 timeout/kill（signal=${String(r.signal)}）`);
  check(out.includes("--once finished") && out.includes('"processed":1'), "输出含 --once finished 且处理了 1 个任务");
  check(elapsed < 15_000, `在 ${elapsed}ms 内结束（无挂起）`);
  console.log("     evidence: " + out.trim().split("\n").slice(-4).join(" | "));
}

// ------------------------------------------------------------
headline(9, "payload 抽离一致性：文本逐字 + 运行时逐字段空 diff");
{
  const r = spawnSync("bun", ["scripts/dev/test-c2a-payload.ts"], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  check(r.status === 0, `payload 一致性脚本 exit=0（实际 ${r.status}）`);
  check(out.includes("(空 diff"), "运行时 deep diff 为空");
  check(out.includes("逐字符一致"), "抽离段落逐字符一致");
  const diffLine = out.split("\n").find((l) => l.includes("空 diff"));
  console.log("     evidence: " + (diffLine ?? out.split("\n").slice(-4).join(" | ")));
  if (r.status !== 0) console.log(out.split("\n").slice(-20).join("\n"));
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("C2a VERIFY OK");
