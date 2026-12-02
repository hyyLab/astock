// 修正历史 CAP_BACKFILL 行：把价格/量字段改为 DailyBarAll 的前复权口径，不动 floatMarketCap。
import { Prisma } from "@prisma/client";
import { db } from "../src/lib/db";
import { rowFromBar, type RawBar } from "../src/lib/collector/floatCap";

const start = "2021-11-29", end = "2026-11-27";
const chunkSize = 1000;

type FixRow = { date: string; code: string; open: number; high: number; low: number; close: number; prev: number; chg: number; vol: number; amount: number | null; vr: number | null; lu: boolean; ld: boolean; br: boolean };

async function main() {
  const codes = (await db.$queryRaw<Array<{ c: string }>>`
    SELECT DISTINCT d."stockCode" AS c FROM "DailyStock" d JOIN "DailyBarAll" b ON b."tradeDate"=d."tradeDate" AND b."stockCode"=d."stockCode"
    WHERE d."rowOrigin"='CAP_BACKFILL' AND (d.open<>b.open OR d.high<>b.high OR d.low<>b.low OR d.close<>b.close OR d.volume<>b.volume OR d.amount<>b.amount) ORDER BY 1`).map((x) => x.c);
  console.log(`[fix] mismatched codes=${codes.length}`);
  const names = new Map((await db.stockBasic.findMany({ select: { stockCode: true, stockName: true } })).map((x) => [x.stockCode, x.stockName]));
  const fetchFrom = new Date(Date.parse(start + "T00:00:00Z") - 45 * 86400000).toISOString().slice(0, 10);
  const fixes: FixRow[] = [];
  for (const [ci, code] of codes.entries()) {
    const bars = (await db.$queryRaw<Array<{ tradeDate: string; open: number; high: number; low: number; close: number; volume: number; amount: number }>>`
      SELECT "tradeDate",open,high,low,close,volume,amount FROM "DailyBarAll" WHERE "stockCode"=${code} AND "tradeDate">=${fetchFrom} AND "tradeDate"<=${end} ORDER BY "tradeDate"`)
      .map((b): RawBar => ({ date: String(b.tradeDate).slice(0, 10), open: +b.open, high: +b.high, low: +b.low, close: +b.close, volume: +b.volume, amount: +b.amount, turnoverRate: null }));
    const idx = new Map(bars.map((b, i) => [b.date, i]));
    const rows = await db.dailyStock.findMany({ where: { stockCode: code, tradeDate: { gte: start, lte: end }, rowOrigin: "CAP_BACKFILL" }, select: { tradeDate: true, floatMarketCap: true } });
    for (const r of rows) {
      const i = idx.get(r.tradeDate);
      if (i === undefined || !r.floatMarketCap) continue;
      const p = bars[i - 1];
      if (!p) continue;
      const built = rowFromBar(code, names.get(code) ?? code, bars, i, r.floatMarketCap, "cap-backfill-v2", "GOOD");
      if (!built) continue;
      fixes.push({ date: r.tradeDate, code, open: built.open ?? bars[i].open, high: built.high ?? bars[i].high, low: built.low ?? bars[i].low, close: built.close ?? bars[i].close, prev: built.prevClose ?? p.close, chg: built.changePct ?? 0, vol: built.volume ?? bars[i].volume, amount: built.amount ?? null, vr: built.volumeRatio ?? null, lu: built.isLimitUp ?? false, ld: built.isLimitDown ?? false, br: built.isBroken ?? false });
    }
    if ((ci + 1) % 20 === 0) console.log(`[fix] scanned ${ci + 1}/${codes.length} fixes=${fixes.length}`);
  }
  console.log(`[fix] total rows to fix=${fixes.length}`);
  let done = 0;
  for (let i = 0; i < fixes.length; i += chunkSize) {
    const chunk = fixes.slice(i, i + chunkSize);
    const values = Prisma.join(chunk.map((r) => Prisma.sql`(${r.date},${r.code},${r.open},${r.high},${r.low},${r.close},${r.prev},${r.chg},${r.vol},${r.amount},${r.vr},${r.lu},${r.ld},${r.br})`));
    done += await db.$executeRaw(Prisma.sql`
      UPDATE "DailyStock" AS d SET open=v.open, high=v.high, low=v.low, close=v.close,
        "prevClose"=v.prev, "changePct"=v.chg, volume=v.vol, amount=v.amount, "turnoverRate"=NULL,
        "volumeRatio"=v.vr, "isLimitUp"=v.lu, "isLimitDown"=v.ld, "isBroken"=v.br
      FROM (VALUES ${values}) AS v(td,code,open,high,low,close,prev,chg,vol,amount,vr,lu,ld,br)
      WHERE d."tradeDate"=v.td AND d."stockCode"=v.code AND d."rowOrigin"='CAP_BACKFILL'`);
    if ((i / chunkSize + 1) % 20 === 0) console.log(`[fix] updated ${done}/${fixes.length}`);
  }
  const left = (await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM "DailyStock" d JOIN "DailyBarAll" b ON b."tradeDate"=d."tradeDate" AND b."stockCode"=d."stockCode"
    WHERE d."rowOrigin"='CAP_BACKFILL' AND (d.open<>b.open OR d.high<>b.high OR d.low<>b.low OR d.close<>b.close OR d.volume<>b.volume OR d.amount<>b.amount)`)[0].n;
  console.log(`[fix] done updated=${done} remaining mismatch=${left}`);
}
main().then(() => process.exit(0)).catch((e) => { console.error("[fix]", e); process.exit(1); });
