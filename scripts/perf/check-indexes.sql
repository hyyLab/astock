-- Run with: psql "$DATABASE_URL" -f scripts/perf/check-indexes.sql
-- 1) Which indexes exist on the hot tables (expect the (tradeDate, stockCode) unique/PK on all five,
--    and after the 202612020001 migration also *_stockCode_tradeDate_idx on DailyStock/LimitUp/BoardHistory).
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE tablename IN ('DailyStock', 'DailyBarAll', 'LimitUp', 'BoardHistory', 'DailyConcept', 'CollectLog')
ORDER BY tablename, indexname;

-- 2) Table sizes / row estimates
SELECT relname AS table, n_live_tup AS rows_est, pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
WHERE relname IN ('DailyStock', 'DailyBarAll', 'LimitUp', 'BoardHistory', 'DailyConcept')
ORDER BY pg_total_relation_size(relid) DESC;

-- 3) Plans for the hot reads (look for Index Scan vs Seq Scan + Sort, and the actual time)
EXPLAIN (ANALYZE, BUFFERS) SELECT "tradeDate", close FROM "DailyStock" WHERE "stockCode" = '600519' ORDER BY "tradeDate";
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "LimitUp" WHERE "stockCode" = '600519' ORDER BY "tradeDate" DESC LIMIT 60;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "BoardHistory" WHERE "stockCode" = '600519' ORDER BY "tradeDate" DESC LIMIT 60;
EXPLAIN (ANALYZE, BUFFERS) SELECT "tradeDate" FROM "BoardHistory" ORDER BY "tradeDate" DESC LIMIT 1;
EXPLAIN (ANALYZE, BUFFERS) SELECT MAX("tradeDate") FROM "DailyBarAll";
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "DailyStock" WHERE "tradeDate" = (SELECT MAX("tradeDate") FROM "DailyStock");
