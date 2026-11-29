// ============================================================
// 按精确 (tradeDate, stockCode) 对批量读取 DailyStock。
// 替代全表 findMany：调用方先算出真正需要的次日行情对（最多约涨停股数），
// 再用 VALUES JOIN 一次取回，避免把 114 万行拉进 Node 建 Map。
// ============================================================

import { Prisma } from "@prisma/client";
import { db as prisma } from "@/lib/db";

export interface DailyStockPair {
  date: string;
  code: string;
}

const CHUNK_SIZE = 4000; // 每块参数数 = CHUNK_SIZE * 2，远低于 PG 65535 上限

/**
 * selectSql 例：Prisma.sql`d.open, d.high, d.low, d.close`
 * 返回行含 tradeDate / stockCode 及 selectSql 指定列（别名同列名）。
 */
export async function loadDailyStockByPairs<R>(
  selectSql: Prisma.Sql,
  pairs: DailyStockPair[],
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < pairs.length; i += CHUNK_SIZE) {
    const chunk = pairs.slice(i, i + CHUNK_SIZE);
    if (chunk.length === 0) continue;
    const values = Prisma.join(
      chunk.map((p) => Prisma.sql`(${p.date}, ${p.code})`),
    );
    const rows = await prisma.$queryRaw<R[]>(Prisma.sql`
      SELECT d."tradeDate" AS "tradeDate", d."stockCode" AS "stockCode", ${selectSql}
      FROM "DailyStock" d
      JOIN (VALUES ${values}) AS v(date, code)
        ON d."tradeDate" = v.date AND d."stockCode" = v.code
    `);
    out.push(...rows);
  }
  return out;
}
