CREATE TABLE IF NOT EXISTS "DailyBarAll" (
  "tradeDate" TEXT NOT NULL,
  "stockCode" TEXT NOT NULL,
  "open" DOUBLE PRECISION NOT NULL,
  "high" DOUBLE PRECISION NOT NULL,
  "low" DOUBLE PRECISION NOT NULL,
  "close" DOUBLE PRECISION NOT NULL,
  "volume" DOUBLE PRECISION NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "DailyBarAll_pkey" PRIMARY KEY ("tradeDate","stockCode")
);
CREATE INDEX IF NOT EXISTS "DailyBarAll_stockCode_tradeDate_idx"
  ON "DailyBarAll" ("stockCode","tradeDate");
