// ============================================================
// C1 契约层：状态机 / 常量 / 事务边界 / SQL 片段，一次定死，C2/C3 直接引用。
//
// 本文件「不」import PrismaClient delegate，也不执行任何查询 —— 所有 Prisma
// 调用推迟到 C2a（Worker）/ C3（API）。因此即使尚未 prisma generate，也能通过
// 类型检查；SQL 文本以 $1..$n 占位，供 db.$executeRawUnsafe / $queryRawUnsafe 使用。
//
// 事务边界（C2a 必须遵守）：
//   TX1 领任务：SELECT ... FOR UPDATE SKIP LOCKED + UPDATE 置 RUNNING，同一事务。
//   事务外：数据就绪门禁（只读）→ buildStrategyResponse（重计算，不持锁）。
//   TX2 发布：revision 复查 → Snapshot upsert → Job CAS 置 DONE，同一事务；
//            CAS 影响行数必须 === 1，否则整个事务回滚（防旧盖新 / 双 Worker）。
//   事务外：prune（失败只告警）。
//   租约恢复：两条 UPDATE 顺序固定 —— 先 FAILED(attempts>=5)，再 PENDING。
// ============================================================

import type { ReconcileSlot } from "@/lib/time/bj";

/** 生命周期唯一归属 StrategyBuildJob。SUPERSEDED 是独立终态，不计 attempts、不重跑。 */
export const JOB_STATUS = {
  PENDING: "PENDING",
  RUNNING: "RUNNING",
  DONE: "DONE",
  FAILED: "FAILED",
  SUPERSEDED: "SUPERSEDED",
} as const;
export type JobStatus = (typeof JOB_STATUS)[keyof typeof JOB_STATUS];

/** Snapshot 只存成功结果：去掉 BUILDING/FAILED 态，status 恒为 READY。算失败不碰本表。 */
export const SNAPSHOT_STATUS = { READY: "READY" } as const;

export const PRIORITY = {
  LATEST: 0,      // P0 最新交易日
  RECENT_FIX: 1,  // P1 近 20 日修正
  HISTORY: 2,     // P2 历史回填限速
} as const;

export const WORKER = {
  LEASE_MS: 10 * 60_000,
  RENEW_MS: 2 * 60_000,
  GATE_BACKOFF_MS: 2 * 60_000,
  MAX_ATTEMPTS: 5,
  POLL_IDLE_MS: 5_000,
} as const;

/**
 * 数据就绪门禁（C2a 真机校准）：
 *  硬门禁 = 「数据批次完成」信号，不是「行数 > 0」。零行是合法结果，不判未就绪。
 *    · DataRevision.lastCollectLogId 已消化本批次（采集事务提交后才可见）
 *    · DailyMarket 当日有行（采集事务内写入，缺行说明批次未完成）
 *    · SentimentDaily 当日有行（同上）
 *  辅助告警 = 行数异常，只打点不阻止：
 *    · DailyBarAll 当日行数 < 近 20 交易日中位数 × 0.6
 *    · 冷启动不足 20 日时用保底最小值 STRATEGY_MIN_BAR_ROWS（默认 1000）
 *  LimitUp / BrokenLimit / BoardHistory 当日零行合法（例如无涨停的极端日），不阻止。
 *
 * 禁止用全局 MAX(CollectLog.id) 判历史日期脏：回填/跨日采集会抬高全局 MAX。
 */
export const DATA_GATE = {
  HARD_BATCH_TABLES: ["DailyMarket", "SentimentDaily"] as const,
  SOFT_ROW_TABLES: ["DailyBarAll"] as const,
  LOOKBACK_DAYS: 20,
  RATIO: 0.6,
  MIN_BAR_ROWS_FLOOR: 1000,
  MIN_BAR_ROWS_ENV: "STRATEGY_MIN_BAR_ROWS",
  /** 修正 T 日向后传染的交易日数（覆盖 ROLLING_DAYS=60、T+5 horizons、T+1 晋级/情绪相邻日）。 */
  DIRTY_FORWARD_TRADING_DAYS: 60,
  DIRTY_LOOKAHEAD_ENV: "STRATEGY_DIRTY_FORWARD_DAYS",
} as const;

/** 对账两条并集：①全表 dirty=true（分批 100/轮）②最近 3 交易日兜底漏钩子。 */
export const RECONCILE = {
  DIRTY_BATCH: 100,
  LOOKBACK_TRADING_DAYS: 3,
  SLOTS: ["reconcile-17", "reconcile-21"] as const,
} as const;

/** Snapshot 是运行时缓存，不是回测档案：分组各留最近 3 个 revision + 30 天窗口清理。 */
export const PRUNE = {
  KEEP_REVISIONS: 3,
  DAYS: 30,
} as const;

export const ALERT = {
  FALLBACK_RATE: 0.1,
  FALLBACK_WINDOW_MIN: 30,
  PENDING_MAX: 20,
  GATE_SKIP_STREAK: 3,
} as const;

/** 响应来源标注；stale 结果「禁止」写入目标 key 的内存缓存（见 SQL.READ_STALE 注释）。 */
export const STRATEGY_SOURCE = {
  PRECOMPUTED: "precomputed",
  STALE: "stale",
  COMPUTED_ON_DEMAND: "computed-on-demand",
} as const;
export type StrategySource = (typeof STRATEGY_SOURCE)[keyof typeof STRATEGY_SOURCE];

/**
 * API 读异常分类（C3）：
 *  PG_UNAVAILABLE → 503 或旧内存缓存，严禁无条件回退全量现算（DB 挂时现算会继续打 DB，
 *                   回到 40s 挂死老路）；只有 SNAPSHOT_MISS 才允许 stale → 受控现算。
 */
export const READ_ERROR_KIND = {
  PG_UNAVAILABLE: "PG_UNAVAILABLE",
  SNAPSHOT_MISS: "SNAPSHOT_MISS",
  UNKNOWN: "UNKNOWN",
} as const;
export type ReadErrorKind = (typeof READ_ERROR_KIND)[keyof typeof READ_ERROR_KIND];

// ------------------------------------------------------------
// 跨段函数签名（C2b / C2c 实现，形状在此定死，避免返工）
// ------------------------------------------------------------

/**
 * 采集钩子入参：collectLogId 必须是「本批次」CollectLog.id，不是全局 MAX(id)；
 * affectedTradeDates 由采集流程返回（回填/跨日采集不得据此 bump 历史日）。
 * 钩子在采集事务提交后「同步」执行（一条轻量 upsert），after() 不作唯一保障。
 */
export interface CollectHookInput {
  collectLogId: number;
  latestDate: string;
  affectedTradeDates: string[];
  reason: string;
}

export interface DirtyMarkInput {
  tradeDates: string[];
  reason: string;
}

export interface ReconcileInput {
  slot: ReconcileSlot;
  /** 幂等键由 reconcileSlotKey(bjDateStr(), slot) 生成。 */
  slotKey: string;
}

export interface StrategyPrecomputeContract {
  submitStrategyBuildJobForCollect(input: CollectHookInput): Promise<void>;
  /** 事务内批量：日期先 Set 去重 + 向后展开，再一次 UPDATE，禁止逐条循环。 */
  markStrategyDataDirty(input: DirtyMarkInput): Promise<void>;
  reconcileStrategyJobs(input: ReconcileInput): Promise<void>;
}

// ------------------------------------------------------------
// SQL 片段
// ------------------------------------------------------------

export const SQL = {
  /** TX1：领任务。ORDER BY 含 tradeDate DESC（积压时优先最新）；FOR UPDATE SKIP LOCKED。 */
  CLAIM_JOB: `
SELECT * FROM "StrategyBuildJob"
WHERE status = 'PENDING'
  AND ("notBeforeAt" IS NULL OR "notBeforeAt" <= NOW())
ORDER BY "priority" ASC, "tradeDate" DESC, "createdAt" ASC
LIMIT 1
FOR UPDATE SKIP LOCKED`,

  /** TX1 内：置 RUNNING + fencing token + 租约。返回影响行数必须为 1。 */
  MARK_RUNNING: `
UPDATE "StrategyBuildJob"
SET status = 'RUNNING', attempts = attempts + 1,
    "leaseToken" = $2, "leaseExpiresAt" = NOW() + INTERVAL '10 minutes',
    "lastError" = NULL, "updatedAt" = NOW()
WHERE id = $1 AND status = 'PENDING'`,

  /** 每 2min 续租；影响行数 0 表示已失去租约，Worker 必须立即放弃该任务。 */
  RENEW_LEASE: `
UPDATE "StrategyBuildJob"
SET "leaseExpiresAt" = NOW() + INTERVAL '10 minutes', "updatedAt" = NOW()
WHERE id = $1 AND status = 'RUNNING' AND "leaseToken" = $2
  AND "leaseExpiresAt" > NOW()`,

  /** 租约恢复顺序①：超 MAX_ATTEMPTS 先置 FAILED，避免被②回捞。 */
  RECOVER_LEASE_MARK_FAILED: `
UPDATE "StrategyBuildJob"
SET status = 'FAILED', "lastError" = 'lease-expired (attempts exhausted)',
    "leaseToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = NOW()
WHERE status = 'RUNNING' AND "leaseExpiresAt" <= NOW() AND attempts >= $1`,

  /** 租约恢复顺序②：其余回 PENDING（attempts 保留，供确定性失败判定）。 */
  RECOVER_LEASE_REQUEUE: `
UPDATE "StrategyBuildJob"
SET status = 'PENDING', "lastError" = 'lease-expired',
    "leaseToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = NOW()
WHERE status = 'RUNNING' AND "leaseExpiresAt" <= NOW() AND attempts < $1`,

  /** 门禁未就绪：attempts 回退 1 + 2min 冷却，防 5s 空转打满 DB。 */
  GATE_FAIL_REQUEUE: `
UPDATE "StrategyBuildJob"
SET status = 'PENDING', attempts = GREATEST(attempts - 1, 0),
    "leaseToken" = NULL, "leaseExpiresAt" = NULL,
    "notBeforeAt" = NOW() + INTERVAL '2 minutes',
    "lastError" = $2, "updatedAt" = NOW()
WHERE id = $1 AND status = 'RUNNING' AND "leaseToken" = $3`,

  /** 对账 upsert：DO NOTHING 保证任务合并，且「不覆盖 notBeforeAt / attempts / lease」。 */
  UPSERT_JOB: `
INSERT INTO "StrategyBuildJob"
  ("tradeDate", "strategyVersion", "dataRevision", "schemaVersion",
   "status", "priority", "reason", "createdAt", "updatedAt")
VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, NOW(), NOW())
ON CONFLICT ("tradeDate", "strategyVersion", "dataRevision", "schemaVersion")
DO NOTHING`,

  /** 失败重试（偶发）：保留 attempts，不清零。 */
  RESET_FAILED_JOB: `
UPDATE "StrategyBuildJob"
SET status = 'PENDING', "lastError" = NULL, "notBeforeAt" = NULL, "updatedAt" = NOW()
WHERE id = $1 AND status = 'FAILED'`,

  /** --force：清零 attempts（确定性失败不允许走这条，见 C2c 的 fingerprint 判定）。 */
  FORCE_RESET_FAILED_JOB: `
UPDATE "StrategyBuildJob"
SET status = 'PENDING', attempts = 0, "lastError" = NULL,
    "notBeforeAt" = NULL, "updatedAt" = NOW()
WHERE id = $1 AND status = 'FAILED'`,

  /** TX2 发布前复查：revision 已前进则「不发布」，Job 置 SUPERSEDED 独立终态。 */
  REVISION_CHECK: `SELECT "revision" FROM "DataRevision" WHERE "tradeDate" = $1`,

  /** TX2：全量一行 JSONB upsert。只写 READY；算失败不调用本语句。 */
  UPSERT_SNAPSHOT: `
INSERT INTO "StrategySnapshot"
  ("tradeDate", "strategyVersion", "dataRevision", "schemaVersion", "status",
   "payload", "rowCountFingerprint", "buildMs", "payloadBytes", "builtAt")
VALUES ($1, $2, $3, $4, 'READY', $5::jsonb, $6, $7, $8, NOW())
ON CONFLICT ("tradeDate", "strategyVersion", "dataRevision", "schemaVersion")
DO UPDATE SET payload = EXCLUDED.payload, status = 'READY',
  "rowCountFingerprint" = EXCLUDED."rowCountFingerprint",
  "buildMs" = EXCLUDED."buildMs", "payloadBytes" = EXCLUDED."payloadBytes",
  "builtAt" = NOW()`,

  /** TX2 收尾 CAS：status=RUNNING + leaseToken 匹配 + 租约未过期；影响行数必须 === 1。 */
  PUBLISH_CAS_DONE: `
UPDATE "StrategyBuildJob"
SET status = 'DONE', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
    "lastError" = NULL, "updatedAt" = NOW()
WHERE id = $1 AND status = 'RUNNING' AND "leaseToken" = $2
  AND "leaseExpiresAt" > NOW()`,

  /** TX2 复查 revision 前进：独立终态 SUPERSEDED，不计 attempts、不重跑。 */
  PUBLISH_CAS_SUPERSEDED: `
UPDATE "StrategyBuildJob"
SET status = 'SUPERSEDED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
    "lastError" = $3, "updatedAt" = NOW()
WHERE id = $1 AND status = 'RUNNING' AND "leaseToken" = $2
  AND "leaseExpiresAt" > NOW()`,

  /** 计算确定性失败：Snapshot 绝不 UPDATE/DELETE，旧 READY 原样保留。 */
  MARK_JOB_FAILED: `
UPDATE "StrategyBuildJob"
SET status = 'FAILED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
    "lastError" = $2, "updatedAt" = NOW()
WHERE id = $1 AND status = 'RUNNING' AND "leaseToken" = $3`,

  /** 保留策略：按 (tradeDate, strategyVersion, schemaVersion) 分组各留 3 个 revision。 */
  PRUNE_SNAPSHOTS: `
DELETE FROM "StrategySnapshot" s
USING (
  SELECT id, DENSE_RANK() OVER (
    PARTITION BY "tradeDate", "strategyVersion", "schemaVersion"
    ORDER BY "dataRevision" DESC
  ) AS rk
  FROM "StrategySnapshot"
) ranked
WHERE s.id = ranked.id
  AND (ranked.rk > $1 OR s."builtAt" < NOW() - ($2 * INTERVAL '1 day'))`,

  /** 三级读取①：当前四元组 READY。 */
  READ_CURRENT: `
SELECT "payload", "buildMs", "payloadBytes", "builtAt", "dataRevision", "strategyVersion", "schemaVersion"
FROM "StrategySnapshot"
WHERE "tradeDate" = $1 AND "strategyVersion" = $2
  AND "dataRevision" = $3 AND "schemaVersion" = $4 AND status = 'READY'
LIMIT 1`,

  /**
   * 三级读取②：旧版本降级。schemaVersion 必须硬性 = CURRENT，结构不兼容绝不吐给前端。
   * C3 注意：此结果「禁止」写入目标 key 的内存缓存，防 revision=5 的 stale 污染 revision=6。
   */
  READ_STALE: `
SELECT "payload", "buildMs", "payloadBytes", "builtAt", "dataRevision", "strategyVersion", "schemaVersion"
FROM "StrategySnapshot"
WHERE "tradeDate" = $1 AND "schemaVersion" = $4 AND status = 'READY'
  AND ("strategyVersion" <> $2 OR "dataRevision" <> $3)
ORDER BY ("strategyVersion" = $2) DESC, "dataRevision" DESC, "builtAt" DESC
LIMIT 1`,

  QUEUE_DEPTH: `SELECT status, COUNT(*)::int AS n FROM "StrategyBuildJob" GROUP BY status`,

  // ---- C2b 对账 cron（两路并集，缺一不可）----

  /** 第①路：全表扫 dirty=true，分批 100/轮；T-4 以前的历史脏日期靠它收敛。 */
  RECONCILE_DIRTY_SCAN: `
SELECT "tradeDate", "revision", "dirtyReason"
FROM "DataRevision"
WHERE dirty = true
ORDER BY "tradeDate" DESC
LIMIT $1`,

  /** dirty 批量清脏（与建 Job 同事务；只清本轮已处理的日期）。 */
  RECONCILE_CLEAR_DIRTY: `
UPDATE "DataRevision"
SET dirty = false, "dirtyReason" = NULL, "updatedAt" = NOW()
WHERE "tradeDate" = ANY($1::text[])`,

  /**
   * 第②路：最近 N 交易日兜底漏钩子。
   * 禁止全局 MAX(CollectLog.id) 判历史脏：改用「有 DailyMarket 行但无当前版本 READY」。
   */
  RECONCILE_GAP_SCAN: `
SELECT d."tradeDate", COALESCE(r."revision", 0) AS "revision"
FROM (
  SELECT "tradeDate" FROM "DailyMarket"
  ORDER BY "tradeDate" DESC LIMIT $1
) d
LEFT JOIN "DataRevision" r ON r."tradeDate" = d."tradeDate"
WHERE NOT EXISTS (
  SELECT 1 FROM "StrategySnapshot" s
  WHERE s."tradeDate" = d."tradeDate"
    AND s."strategyVersion" = $2 AND s."schemaVersion" = $3
    AND s."dataRevision" = COALESCE(r."revision", 0)
    AND s.status = 'READY'
)
ORDER BY d."tradeDate" DESC`,

  /** latestDate 的采集批次校验：只认本批次 id，绝不拿全局 MAX 外推历史日。 */
  COLLECT_LOG_BATCH_CHECK: `
SELECT id, "tradeDates", status FROM "CollectLog" WHERE id = $1`,

  /** 采集钩子 DataRevision upsert（revision+1 + 记录本批次 id + 自动清脏）。 */
  /**
   * 采集钩子 DataRevision upsert。
   * WHERE 子句保证「同一批次重复提交不重复 bump」（scheduler 与 admin 可能都触发）；
   * 只有 lastCollectLogId 落后于本批次时才 +1。历史日不调用本语句。
   */
  COLLECT_BUMP_REVISION: `
INSERT INTO "DataRevision" ("tradeDate", "revision", "lastCollectLogId", "updatedAt")
VALUES ($1, 1, $2, NOW())
ON CONFLICT ("tradeDate") DO UPDATE
SET "revision" = "DataRevision"."revision" + 1,
    "lastCollectLogId" = EXCLUDED."lastCollectLogId",
    dirty = false, "dirtyReason" = NULL, "updatedAt" = NOW()
WHERE "DataRevision"."lastCollectLogId" < EXCLUDED."lastCollectLogId"`,

  // ---- C2c 修正脚本钩子 ----

  /** 向后传染展开：按交易日历取 T 之后的 N 个交易日（先 Set 去重由调用方做）。 */
  FORWARD_TRADING_DATES: `
SELECT "tradeDate" FROM "DailyMarket"
WHERE "tradeDate" > $1
ORDER BY "tradeDate" ASC
LIMIT $2`,

  /** 事务内批量 revision+1 + 标脏，禁止逐条循环。 */
  MARK_DIRTY_BATCH: `
INSERT INTO "DataRevision" ("tradeDate", "revision", "updatedAt")
SELECT d, 0, NOW() FROM unnest($1::text[]) AS u(d)
ON CONFLICT ("tradeDate") DO UPDATE
SET "revision" = "DataRevision"."revision" + 1,
    dirty = true, "dirtyReason" = $2, "updatedAt" = NOW()`,

  // ---- 门禁硬/软检查（C2a）----

  /** 硬门禁：本批次是否已落定（两张批次表当日有行即视为完成；零行合法仅指 LimitUp 类）。 */
  GATE_BATCH_READY: `
SELECT
  (SELECT COUNT(*)::int FROM "DailyMarket" WHERE "tradeDate" = $1) AS "dailyMarketRows",
  (SELECT COUNT(*)::int FROM "SentimentDaily" WHERE "tradeDate" = $1) AS "sentimentRows"`,

  /** 软告警：近 20 交易日行数中位数（不足 20 日时由调用方用保底最小值）。 */
  GATE_BAR_ROW_BASELINE: `
SELECT "tradeDate", COUNT(*)::int AS n FROM "DailyBarAll"
WHERE "tradeDate" <= $1
GROUP BY "tradeDate"
ORDER BY "tradeDate" DESC
LIMIT $2`,

  GATE_BAR_ROWS_TODAY: `SELECT COUNT(*)::int AS n FROM "DailyBarAll" WHERE "tradeDate" = $1`,
} as const;
