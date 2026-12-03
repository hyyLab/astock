// ============================================================
// C2c 专用 SQL 常量。
//
// 刻意不放进 strategyContract.ts（C1 契约已定死、真机已复核，本段不改它）；
// 这里全部是 C2c 运维/钩子需要的只读查询与幂等语句，沿用 C1 的三表结构。
// 所有语句带 IF NOT EXISTS / ON CONFLICT / 只读写 C1 三表，绝不碰业务行情表。
// ============================================================

/** 确保一批交易日都有 DataRevision 行（幂等）。见 C2b 文档 §5 边界 1。 */
export const ENSURE_REVISION_ROWS = `
INSERT INTO "DataRevision" ("tradeDate", "revision", "updatedAt")
SELECT d, 0, NOW() FROM unnest($1::text[]) AS u(d)
ON CONFLICT ("tradeDate") DO NOTHING`;

/** CLI status / reset-failed：列出 FAILED 任务详情。 */
export const LIST_FAILED_JOBS = `
SELECT id, "tradeDate", "strategyVersion", "dataRevision", "schemaVersion",
       status, attempts, "lastError", "updatedAt", reason
FROM "StrategyBuildJob"
WHERE status = 'FAILED'
ORDER BY "updatedAt" DESC
LIMIT $1`;

/** CLI status：连续 gate-skip 的 PENDING 任务（GATE_FAIL_REQUEUE 会写 lastError）。 */
export const LIST_GATE_SKIP_PENDING = `
SELECT id, "tradeDate", attempts, "lastError", "notBeforeAt", "updatedAt"
FROM "StrategyBuildJob"
WHERE status = 'PENDING' AND "lastError" LIKE 'gate-skip:%'
ORDER BY "updatedAt" DESC
LIMIT $1`;

/** CLI status：最近窗口内按 reason 统计（fallbackRate 的代理口径，见文档）。 */
export const COUNT_RECENT_JOBS_BY_REASON = `
SELECT reason, COUNT(*)::int AS n
FROM "StrategyBuildJob"
WHERE "createdAt" > NOW() - ($1 * INTERVAL '1 minute')
GROUP BY reason`;

/** 修正脚本钩子：取交易日历（用于「最近 N 个交易日」与全量失效）。 */
export const LIST_TRADE_DATES = `
SELECT "tradeDate" FROM "DailyMarket"
ORDER BY "tradeDate" DESC
LIMIT $1`;

/** 区间型修正脚本（history / purge）用：只取真实交易日，不按自然日枚举。 */
export const LIST_TRADE_DATES_IN_RANGE = `
SELECT "tradeDate" FROM "DailyMarket"
WHERE "tradeDate" BETWEEN $1 AND $2
ORDER BY "tradeDate"`;

/**
 * dev seed 全量失效：只清 C1 三张运行时表，不碰任何业务行情表。
 * DataRevision 一并清掉后，下一次采集钩子会按 revision=1 重新起水位。
 * 拆成单条语句是刻意的：Prisma $executeRawUnsafe 不接受分号拼接的多语句。
 */
export const INVALIDATE_ALL_STATEMENTS = [
  `DELETE FROM "StrategySnapshot"`,
  `DELETE FROM "StrategyBuildJob"`,
  `DELETE FROM "DataRevision"`,
] as const;

/** CLI status：三表行数，便于确认基线是否落库。 */
export const TABLE_ROW_COUNTS = `
SELECT
  (SELECT COUNT(*)::int FROM "DataRevision") AS "revisions",
  (SELECT COUNT(*)::int FROM "StrategyBuildJob") AS "jobs",
  (SELECT COUNT(*)::int FROM "StrategySnapshot") AS "snapshots"`;
