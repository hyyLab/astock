-- Perf: composite (stockCode, tradeDate) indexes for per-stock history reads
--   (stock detail page: WHERE "stockCode" = ? ORDER BY "tradeDate"; volume-hold fallback DISTINCT ON).
-- The existing single-column stockCode indexes force a sort on those reads; the existing
-- (tradeDate, stockCode) unique indexes already serve date filters and are left untouched.
-- Index only: no table, column or data change. Idempotent (IF NOT EXISTS).
-- Index names follow Prisma's default naming so `prisma db push` / `migrate diff` see no drift.
-- Each CREATE INDEX briefly blocks writes on its table; run outside the 15:35 / 17:35 collection window.
CREATE INDEX IF NOT EXISTS "DailyStock_stockCode_tradeDate_idx" ON "DailyStock" ("stockCode", "tradeDate");
CREATE INDEX IF NOT EXISTS "LimitUp_stockCode_tradeDate_idx" ON "LimitUp" ("stockCode", "tradeDate");
CREATE INDEX IF NOT EXISTS "BoardHistory_stockCode_tradeDate_idx" ON "BoardHistory" ("stockCode", "tradeDate");
