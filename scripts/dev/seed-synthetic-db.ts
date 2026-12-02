// Seed a THROWAWAY database with a synthetic market shaped like production:
//   DailyBarAll ~N days for all stocks; DailyMarket/SentimentDaily only for the last 300 days;
//   DailyStock caps only for the last 300 days (older rows exist for a few "pool" stocks with NULL caps, like history-v2).
// Refuses to run unless the database name contains "test".
// Usage: DATABASE_URL=postgresql://.../astock_test bun scripts/dev/seed-synthetic-db.ts [--stocks 300] [--days 700]
import { Prisma } from "@prisma/client";
import { db } from "../../src/lib/db";
import { generateSyntheticBars } from "../lib/syntheticTrendData";
// C2c 条款 24：dev 合成库整个重建，不做逐日标脏，直接全量失效策略预计算状态
// （只清 C1 三张运行时表，不动业务行情表；三表不存在时只告警不建表）。
import { invalidateAllStrategyState } from "../../src/lib/services/strategyFixHook";

const argv = process.argv.slice(2), arg = (k: string, d: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
if (!/test/i.test(new URL(process.env.DATABASE_URL ?? "postgresql://x/x").pathname)) throw new Error("refusing: DATABASE_URL database name must contain 'test'");
const { calendar, bars, shares } = generateSyntheticBars({ stocks: Number(arg("--stocks", "300")), days: Number(arg("--days", "700")), seed: 21 });
const recent = new Set(calendar.slice(-300));
const codes = [...shares.keys()], pool = new Set(codes.slice(0, 20));
const themedNames: Record<number, string> = { 0: "机器人科技", 1: "华为概念股", 2: "固态电池" };

await db.$transaction([
  db.$executeRawUnsafe('DELETE FROM "DailyBarAll"'), db.dailyStock.deleteMany({}), db.dailyMarket.deleteMany({}), db.sentimentDaily.deleteMany({}),
  db.stockBasic.deleteMany({}), db.limitUp.deleteMany({}), db.boardHistory.deleteMany({}), db.dailyConcept.deleteMany({}), db.collectLog.deleteMany({}),
]);
await db.stockBasic.createMany({ data: codes.map((c, i) => ({ stockCode: c, stockName: themedNames[i] ?? "S" + c, market: "SH", industry: i < 10 ? "通用设备" : null, listingDate: "2010-01-01", status: "active" })) });
for (let i = 0; i < bars.length; i += 5000) {
  const values = bars.slice(i, i + 5000).map((b) => Prisma.sql`(${b.tradeDate},${b.stockCode},${b.open},${b.high},${b.low},${b.close},${b.volume},${b.amount ?? 0})`);
  await db.$executeRaw(Prisma.sql`INSERT INTO "DailyBarAll" ("tradeDate","stockCode","open","high","low","close","volume","amount") VALUES ${Prisma.join(values)}`);
}
const stages = ["冰点", "修复", "升温", "高潮", "极强"];
await db.dailyMarket.createMany({ data: calendar.slice(-300).map((d) => ({ tradeDate: d, limitUpCount: 40, limitDownCount: 5, brokenCount: 10 })) });
await db.sentimentDaily.createMany({ data: calendar.slice(-300).map((d, i) => ({ tradeDate: d, limitUpCount: 40, limitDownCount: 5, brokenLimitCount: 10, sealRate: 0.8, brokenRate: 0.2, highestBoard: 4, sentimentTemperature: 50, sentimentStage: stages[i % 5] })) });
const ds: Prisma.DailyStockCreateManyInput[] = [];
const prev = new Map<string, number>();
for (const b of bars) {
  const pc = prev.get(b.stockCode) ?? b.close; prev.set(b.stockCode, b.close);
  const isRecent = recent.has(b.tradeDate);
  if (!isRecent && !pool.has(b.stockCode)) continue;
  ds.push({ tradeDate: b.tradeDate, stockCode: b.stockCode, open: b.open, high: b.high, low: b.low, close: b.close, prevClose: pc, changePct: Math.round((b.close / pc - 1) * 1e4) / 100, volume: b.volume, amount: b.amount ?? 0,
    floatMarketCap: isRecent ? shares.get(b.stockCode)! * b.close : null, rowOrigin: isRecent ? "LIVE" : "BACKFILL", fieldVersion: isRecent ? "cap-backfill-v1" : "history-v2" });
}
for (let i = 0; i < ds.length; i += 5000) await db.dailyStock.createMany({ data: ds.slice(i, i + 5000) });
await db.collectLog.create({ data: { tradeDates: calendar[calendar.length - 1], source: "synthetic", stockCount: codes.length, limitUpCount: 0, durationMs: 0, status: "success" } });
console.log(`seeded: ${codes.length} stocks, ${calendar.length} days (${calendar[0]}~${calendar[calendar.length - 1]}), DailyBarAll ${bars.length}, DailyStock ${ds.length}`);
await invalidateAllStrategyState("seed-synthetic-db");
process.exit(0);
