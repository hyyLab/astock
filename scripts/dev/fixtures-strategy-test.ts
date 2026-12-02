// ============================================================
// C2a 真机 PG 验收 fixtures（裁决 20；主控在自己机器上跑，元宝不动数据库）。
//
// 只读写 C1 新增的 3 张表（DataRevision / StrategyBuildJob / StrategySnapshot），
// 绝不 INSERT/DELETE 业务行情表；gate-fail 用未来日期 2099-01-01 天然缺行，
// 不删除任何真实数据。所有 fixture 行用 reason LIKE 'C2A_FIXTURE%' 标记，
// --cleanup 精确删除这些行。
//
//   bun scripts/dev/fixtures-strategy-test.ts --help
//   bun scripts/dev/fixtures-strategy-test.ts --check      # 只查三表是否存在 / 连接
//   bun scripts/dev/fixtures-strategy-test.ts --setup     # 构造场景
//   bun scripts/dev/fixtures-strategy-test.ts --verify    # 打印 fixture 行状态
//   bun scripts/dev/fixtures-strategy-test.ts --concurrent  # 真 PG 双 Worker 并发领取
//   bun scripts/dev/fixtures-strategy-test.ts --cleanup   # 还原
//
// 若三表不存在（存量库未做 Prisma baseline、migrate deploy 报 P3005），
// 本脚本只打印提示并退出 2：baseline 初始化由主控负责，本脚本不 reset / 不建表。
// ============================================================

export {};

const argv = process.argv.slice(2);
const ROOT_HINT = "F:\\astock-src";
const FIXTURE_REASON = "C2A_FIXTURE";
const FIXTURE_SV = "c2a-fixture";
const GATE_FAIL_DATE = "2099-01-01";

function help(): void {
  console.log(`用法（在 ${ROOT_HINT} 下，需 DATABASE_URL 且 C1 三表已落库）：
  bun scripts/dev/fixtures-strategy-test.ts --check       只查连接 + 三表是否存在
  bun scripts/dev/fixtures-strategy-test.ts --setup       构造 4 类场景（只写 3 张新表）
  bun scripts/dev/fixtures-strategy-test.ts --verify      打印 fixture 行状态
  bun scripts/dev/fixtures-strategy-test.ts --concurrent  真 PG 双 Worker 并发领取
  bun scripts/dev/fixtures-strategy-test.ts --cleanup     删除全部 fixture 行
  bun scripts/dev/fixtures-strategy-test.ts --help        本帮助
`);
}

if (argv.includes("--help") || argv.length === 0) { help(); process.exit(0); }

if (!process.env.DATABASE_URL) {
  console.error("[fixtures] 未设置 DATABASE_URL；本脚本需要真机 PG。");
  console.error("[fixtures] 离线等价验收请跑：bun run strategies:test-c2a");
  process.exit(2);
}

type RawClient = {
  $queryRawUnsafe<T = unknown>(q: string, ...v: unknown[]): Promise<T>;
  $executeRawUnsafe(q: string, ...v: unknown[]): Promise<number>;
};

async function client(): Promise<RawClient> {
  const { db } = await import("../../src/lib/db");
  return db as unknown as RawClient;
}

async function assertTables(c: RawClient): Promise<void> {
  const rows = await c.$queryRawUnsafe<Array<{ n: string }>>(`
SELECT count(*)::text AS n FROM pg_tables WHERE schemaname='public'
  AND tablename IN ('DataRevision','StrategyBuildJob','StrategySnapshot')`);
  const n = Number(rows[0]?.n ?? 0);
  if (n !== 3) {
    console.error(`[fixtures] C1 三表未全部落库（找到 ${n}/3）。`);
    console.error("[fixtures] 存量库若未做 Prisma baseline，migrate deploy 会报 P3005；");
    console.error("[fixtures] baseline 初始化由主控负责，本脚本不 reset / 不 baseline / 不建表。");
    process.exit(2);
  }
}

async function latestTradeDate(c: RawClient): Promise<string> {
  const rows = await c.$queryRawUnsafe<Array<{ d: string | null }>>(
    `SELECT MAX("tradeDate")::text AS d FROM "DailyMarket"`,
  );
  if (!rows[0]?.d) throw new Error("DailyMarket 无数据，无法构造可发布场景");
  return rows[0].d;
}

/** 场景①：缺行（未来日期天然无行情，不删任何真实数据，硬门禁应 gate-fail）。 */
async function setupGateFail(c: RawClient): Promise<void> {
  await c.$executeRawUnsafe(`
INSERT INTO "DataRevision" ("tradeDate","revision","updatedAt")
VALUES ($1, 1, NOW())
ON CONFLICT ("tradeDate") DO NOTHING`, GATE_FAIL_DATE);
  await c.$executeRawUnsafe(`
INSERT INTO "StrategyBuildJob"
 ("tradeDate","strategyVersion","dataRevision","schemaVersion","status","priority","reason","createdAt","updatedAt")
VALUES ($1,$2,1,1,'PENDING',2,$3,NOW(),NOW())
ON CONFLICT ("tradeDate","strategyVersion","dataRevision","schemaVersion") DO NOTHING`,
    GATE_FAIL_DATE, FIXTURE_SV, `${FIXTURE_REASON}:gate-fail`);
}

/** 场景②：租约过期的 RUNNING（用真实最新交易日，保证硬门禁通过）。 */
async function setupExpiredLease(c: RawClient, td: string): Promise<void> {
  await c.$executeRawUnsafe(`
INSERT INTO "DataRevision" ("tradeDate","revision","updatedAt")
VALUES ($1, 1, NOW())
ON CONFLICT ("tradeDate") DO UPDATE SET "revision" = "DataRevision"."revision"`,
    td);
  await c.$executeRawUnsafe(`
INSERT INTO "StrategyBuildJob"
 ("tradeDate","strategyVersion","dataRevision","schemaVersion","status","attempts","priority",
  "leaseToken","leaseExpiresAt","reason","createdAt","updatedAt")
VALUES ($1,$2,1,1,'RUNNING',1,0,'c2a-expired-token',NOW() - INTERVAL '11 minutes',$3,NOW(),NOW())
ON CONFLICT ("tradeDate","strategyVersion","dataRevision","schemaVersion") DO NOTHING`,
    td, FIXTURE_SV, `${FIXTURE_REASON}:expired-lease`);
}

/** 场景③：手工 revision+1（DataRevision=2，job=1 → 发布应判 SUPERSEDED）。 */
async function setupManualRevision(c: RawClient, td: string): Promise<void> {
  await c.$executeRawUnsafe(`
INSERT INTO "DataRevision" ("tradeDate","revision","updatedAt")
VALUES ($1, 2, NOW())
ON CONFLICT ("tradeDate") DO UPDATE SET "revision" = 2`, td);
  await c.$executeRawUnsafe(`
INSERT INTO "StrategyBuildJob"
 ("tradeDate","strategyVersion","dataRevision","schemaVersion","status","priority","reason","createdAt","updatedAt")
VALUES ($1,$2,1,1,'PENDING',0,$3,NOW(),NOW())
ON CONFLICT ("tradeDate","strategyVersion","dataRevision","schemaVersion") DO NOTHING`,
    td, `${FIXTURE_SV}-rev`, `${FIXTURE_REASON}:manual-revision`);
}

/** 场景④：连跑修正脚本（只准备脏水位，C2b 对账才建任务；本段不验证合并）。 */
async function setupDirtyRepeat(c: RawClient): Promise<void> {
  for (let i = 1; i <= 3; i++) {
    const d = `2098-12-0${i}`;
    await c.$executeRawUnsafe(`
INSERT INTO "DataRevision" ("tradeDate","revision","dirty","dirtyReason","updatedAt")
VALUES ($1, $2, true, $3, NOW())
ON CONFLICT ("tradeDate") DO UPDATE
SET "revision" = "DataRevision"."revision" + 1, dirty = true, "dirtyReason" = EXCLUDED."dirtyReason"`,
      d, i, `${FIXTURE_REASON}:dirty-repeat-${i}`);
  }
}

async function setup(): Promise<void> {
  const c = await client();
  await assertTables(c);
  const td = await latestTradeDate(c);
  await setupGateFail(c);
  await setupExpiredLease(c, td);
  await setupManualRevision(c, td);
  await setupDirtyRepeat(c);
  console.log(JSON.stringify({ ok: true, latestTradeDate: td, gateFailDate: GATE_FAIL_DATE,
    scenarios: ["gate-fail(缺行)", "expired-lease(租约过期)", "manual-revision(手工+1)", "dirty-repeat(连跑修正)"],
    note: "只写了 C1 三表；dirty-repeat 的任务合并由 C2b 验证" }, null, 2));
}

async function verify(): Promise<void> {
  const c = await client();
  await assertTables(c);
  const jobs = await c.$queryRawUnsafe<unknown[]>(`
SELECT id,"tradeDate","strategyVersion","dataRevision","status",attempts,
       "leaseToken","leaseExpiresAt","notBeforeAt","lastError",reason
FROM "StrategyBuildJob" WHERE reason LIKE '${FIXTURE_REASON}%' ORDER BY id`);
  const revs = await c.$queryRawUnsafe<unknown[]>(`
SELECT "tradeDate",revision,dirty,"dirtyReason" FROM "DataRevision"
WHERE "tradeDate" >= '2098-12-01' OR "dirtyReason" LIKE '${FIXTURE_REASON}%'
ORDER BY "tradeDate"`);
  const snaps = await c.$queryRawUnsafe<unknown[]>(`
SELECT id,"tradeDate","strategyVersion","dataRevision",status,"payloadBytes","builtAt"
FROM "StrategySnapshot" WHERE "strategyVersion" LIKE '${FIXTURE_SV}%' ORDER BY id`);
  console.log(JSON.stringify({ jobs, revisions: revs, snapshots: snaps }, null, 2));
}

async function cleanup(): Promise<void> {
  const c = await client();
  await assertTables(c);
  const j = await c.$executeRawUnsafe(
    `DELETE FROM "StrategyBuildJob" WHERE reason LIKE '${FIXTURE_REASON}%'`);
  const s = await c.$executeRawUnsafe(
    `DELETE FROM "StrategySnapshot" WHERE "strategyVersion" LIKE '${FIXTURE_SV}%'`);
  const r = await c.$executeRawUnsafe(
    `DELETE FROM "DataRevision" WHERE "dirtyReason" LIKE '${FIXTURE_REASON}%' OR "tradeDate" >= '2098-12-01'`);
  console.log(JSON.stringify({ ok: true, deleted: { jobs: j, snapshots: s, revisions: r } }));
}

/** 真 PG 双 Worker：两个独立进程并发 --once，验证同任务只有一个 DONE。 */
async function concurrent(): Promise<void> {
  const { spawn } = await import("node:child_process");
  const c = await client();
  await assertTables(c);
  const td = await latestTradeDate(c);
  await c.$executeRawUnsafe(`
INSERT INTO "DataRevision" ("tradeDate","revision","updatedAt")
VALUES ($1, 77, NOW()) ON CONFLICT ("tradeDate") DO UPDATE SET "revision" = 77`, td);
  await c.$executeRawUnsafe(`
INSERT INTO "StrategyBuildJob"
 ("tradeDate","strategyVersion","dataRevision","schemaVersion","status","priority","reason","createdAt","updatedAt")
VALUES ($1,$2,77,1,'PENDING',0,$3,NOW(),NOW())
ON CONFLICT ("tradeDate","strategyVersion","dataRevision","schemaVersion") DO NOTHING`,
    td, `${FIXTURE_SV}-concurrent`, `${FIXTURE_REASON}:concurrent`);

  const run = () => new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn("bun", ["scripts/strategy-worker.ts", "--once"], { cwd: process.cwd() });
    let out = "";
    p.stdout.on("data", (d) => { out += String(d); });
    p.stderr.on("data", (d) => { out += String(d); });
    p.on("close", (code) => resolve({ code, out }));
  });
  const [a, b] = await Promise.all([run(), run()]);
  const rows = await c.$queryRawUnsafe<Array<{ status: string; n: string }>>(`
SELECT status, COUNT(*)::text AS n FROM "StrategyBuildJob"
WHERE reason = '${FIXTURE_REASON}:concurrent' GROUP BY status`);
  const snaps = await c.$queryRawUnsafe<Array<{ n: string }>>(`
SELECT COUNT(*)::text AS n FROM "StrategySnapshot" WHERE "strategyVersion" = '${FIXTURE_SV}-concurrent'`);
  console.log(JSON.stringify({ workerA: a.code, workerB: b.code, jobStatus: rows,
    snapshots: Number(snaps[0]?.n ?? 0), verdict: Number(snaps[0]?.n ?? 0) === 1 ? "PASS: 只有一个成功" : "CHECK" }, null, 2));
}

async function main(): Promise<void> {
  const c = await client();
  await assertTables(c);
  console.log(JSON.stringify({ ok: true, message: "DATABASE_URL 可用，C1 三表均已落库" }));
  await (c as unknown as { $disconnect(): Promise<void> }).$disconnect();
}

try {
  if (argv.includes("--check")) await main();
  else if (argv.includes("--setup")) await setup();
  else if (argv.includes("--verify")) await verify();
  else if (argv.includes("--cleanup")) await cleanup();
  else if (argv.includes("--concurrent")) await concurrent();
  else help();
} catch (e) {
  const msg = (e as Error).message;
  if (/P3005|does not exist|_prisma_migrations/i.test(msg)) {
    console.error(`[fixtures] 遇到 Prisma 基线/表缺失问题：${msg}`);
    console.error("[fixtures] 按派单要求停下报告主控，不自行 reset / baseline / 改库。");
  } else {
    console.error("[fixtures] 失败：", msg);
  }
  process.exit(2);
}
