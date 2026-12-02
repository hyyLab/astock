-- C1: strategy precompute tables (PG task table + single worker + full JSONB snapshot)
--
-- Snapshot 是「运行时缓存」，不是回测档案：只存成功结果，30 天窗口清理。
-- 生命周期 PENDING/RUNNING/DONE/FAILED/SUPERSEDED 唯一归属 StrategyBuildJob；
-- StrategySnapshot.status 恒为 READY，算失败不碰本表，旧 READY 天然不被污染。
--
-- 约束/索引名严格对齐 Prisma 默认命名，使 `prisma migrate diff` / `db push` 无 drift。
-- 幂等（IF NOT EXISTS），可安全重跑；不要用 `db:reset`（会清库）。
-- 执行：prisma migrate deploy（或 psql -f 本文件）。

CREATE TABLE IF NOT EXISTS "DataRevision" (
  "tradeDate"        TEXT           NOT NULL,
  "revision"         INTEGER        NOT NULL DEFAULT 0,
  "lastCollectLogId" INTEGER        NOT NULL DEFAULT 0,
  "dirty"            BOOLEAN        NOT NULL DEFAULT false,
  "dirtyReason"      TEXT,
  "updatedAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
  CONSTRAINT "DataRevision_pkey" PRIMARY KEY ("tradeDate")
);
CREATE INDEX IF NOT EXISTS "DataRevision_dirty_idx" ON "DataRevision" ("dirty");

CREATE TABLE IF NOT EXISTS "StrategyBuildJob" (
  "id"              SERIAL         NOT NULL,
  "tradeDate"       TEXT           NOT NULL,
  "strategyVersion" TEXT           NOT NULL,
  "dataRevision"    INTEGER        NOT NULL,
  "schemaVersion"   INTEGER        NOT NULL,
  "status"          TEXT           NOT NULL DEFAULT 'PENDING',
  "attempts"        INTEGER        NOT NULL DEFAULT 0,
  "priority"        INTEGER        NOT NULL DEFAULT 1,
  "leaseToken"      TEXT,
  "leaseExpiresAt"  TIMESTAMPTZ(3),
  "notBeforeAt"     TIMESTAMPTZ(3),
  "lastError"       TEXT,
  "reason"          TEXT,
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
  "updatedAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
  CONSTRAINT "StrategyBuildJob_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StrategyBuildJob_tradeDate_strategyVersion_dataRevision_schemaVersion_key"
  ON "StrategyBuildJob" ("tradeDate", "strategyVersion", "dataRevision", "schemaVersion");
CREATE INDEX IF NOT EXISTS "StrategyBuildJob_status_priority_notBeforeAt_createdAt_idx"
  ON "StrategyBuildJob" ("status", "priority", "notBeforeAt", "createdAt");
CREATE INDEX IF NOT EXISTS "StrategyBuildJob_leaseExpiresAt_idx"
  ON "StrategyBuildJob" ("leaseExpiresAt");
CREATE INDEX IF NOT EXISTS "StrategyBuildJob_tradeDate_status_idx"
  ON "StrategyBuildJob" ("tradeDate", "status");

CREATE TABLE IF NOT EXISTS "StrategySnapshot" (
  "id"                  SERIAL         NOT NULL,
  "tradeDate"           TEXT           NOT NULL,
  "strategyVersion"     TEXT           NOT NULL,
  "dataRevision"        INTEGER        NOT NULL,
  "schemaVersion"       INTEGER        NOT NULL,
  "status"              TEXT           NOT NULL DEFAULT 'READY',
  "payload"             JSONB          NOT NULL,
  "rowCountFingerprint" TEXT           NOT NULL,
  "buildMs"             INTEGER        NOT NULL,
  "payloadBytes"        INTEGER        NOT NULL,
  "builtAt"             TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
  CONSTRAINT "StrategySnapshot_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StrategySnapshot_tradeDate_strategyVersion_dataRevision_schemaVersion_key"
  ON "StrategySnapshot" ("tradeDate", "strategyVersion", "dataRevision", "schemaVersion");
CREATE INDEX IF NOT EXISTS "StrategySnapshot_tradeDate_status_builtAt_idx"
  ON "StrategySnapshot" ("tradeDate", "status", "builtAt");
CREATE INDEX IF NOT EXISTS "StrategySnapshot_builtAt_idx"
  ON "StrategySnapshot" ("builtAt");
