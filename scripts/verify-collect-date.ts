// ============================================================
// 补采验收：验证指定交易日（默认 2026-12-03）收盘数据已入库且无重复。
//   bun run collect:verify -- 2026-12-03
//   bun run collect:verify                  # 默认 2026-12-03
//
// 只读数据库：不改 schema、不删数据、不写任何表。
// 判定逻辑抽成纯函数 evaluateCollectDate，供离线自测注入 fake 计数直接验收。
// ============================================================

// DB 只在真正执行查询时动态加载：顶层保持无 I/O，离线自测可直接 import 纯判定函数。
export interface DateCounts {
  date: string;
  dailyStockRows: number;
  /** 同一 (tradeDate, stockCode) 出现多次的组数；@@unique 约束下应为 0。 */
  duplicateKeys: number;
  limitUpRows: number;
  brokenRows: number;
  limitDownRows: number;
  boardHistoryRows: number;
  dailyConceptRows: number;
  sentimentRows: number;
  dailyMarketRows: number;
  /** DailyMarket 里库内最新交易日，用于确认缺口已补上。 */
  latestTradeDate: string | null;
}

export interface VerifyCheck { name: string; ok: boolean; detail: string }

/** 纯判定：主项是「该日有 DailyStock 行」+「无重复键」+「大盘/情绪行已写」+「最新交易日 ≥ 目标日」。 */
export function evaluateCollectDate(c: DateCounts): { ok: boolean; checks: VerifyCheck[] } {
  const checks: VerifyCheck[] = [
    {
      name: "DailyStock 该日有数据",
      ok: c.dailyStockRows > 0,
      detail: `tradeDate=${c.date} 共 ${c.dailyStockRows} 行`,
    },
    {
      name: "DailyStock 无重复 (tradeDate, stockCode)",
      ok: c.duplicateKeys === 0,
      detail: `重复键 ${c.duplicateKeys} 组`,
    },
    {
      name: "DailyMarket 该日已写入（缺口已补）",
      ok: c.dailyMarketRows > 0,
      detail: `${c.dailyMarketRows} 行`,
    },
    {
      name: "SentimentDaily 该日已写入",
      ok: c.sentimentRows > 0,
      detail: `${c.sentimentRows} 行`,
    },
    {
      name: "库内最新交易日不早于目标日",
      ok: c.latestTradeDate !== null && c.latestTradeDate >= c.date,
      detail: `latest=${c.latestTradeDate ?? "无"} / target=${c.date}`,
    },
    {
      name: "涨停明细已写入（信息项，空日不判失败）",
      ok: true,
      detail: `涨停 ${c.limitUpRows} / 炸板 ${c.brokenRows} / 跌停 ${c.limitDownRows} / 连板 ${c.boardHistoryRows} / 题材 ${c.dailyConceptRows}`,
    },
  ];
  return { ok: checks.every((x) => x.ok), checks };
}

/** 只读查询：拉该日 DailyStock 的键在内存里数重复，避免依赖数据库方言的 GROUP BY/HAVING。 */
export async function queryDateCounts(date: string, client?: any): Promise<DateCounts> {
  const c = client ?? (await import("@/lib/db")).db;
  const rows = await c.dailyStock.findMany({
    where: { tradeDate: date },
    select: { tradeDate: true, stockCode: true },
  });
  const keys = new Set<string>();
  let duplicateKeys = 0;
  for (const r of rows) {
    const k = `${r.tradeDate}:${r.stockCode}`;
    if (keys.has(k)) duplicateKeys++;
    else keys.add(k);
  }
  const where = { tradeDate: date };
  const [limitUpRows, brokenRows, limitDownRows, boardHistoryRows, dailyConceptRows, sentimentRows, dailyMarketRows] =
    await Promise.all([
      c.limitUp.count({ where }),
      c.brokenLimit.count({ where }),
      c.limitDown.count({ where }),
      c.boardHistory.count({ where }),
      c.dailyConcept.count({ where }),
      c.sentimentDaily.count({ where }),
      c.dailyMarket.count({ where }),
    ]);
  const latest = await c.dailyMarket.findFirst({
    orderBy: { tradeDate: "desc" },
    select: { tradeDate: true },
  });
  return {
    date, dailyStockRows: rows.length, duplicateKeys,
    limitUpRows, brokenRows, limitDownRows, boardHistoryRows, dailyConceptRows,
    sentimentRows, dailyMarketRows,
    latestTradeDate: latest?.tradeDate ?? null,
  };
}

async function main(argv: string[]): Promise<number> {
  const date = argv.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) ?? "2026-12-03";
  console.log(`=== 补采验收 · ${date} ===\n`);
  let counts: DateCounts;
  try {
    counts = await queryDateCounts(date);
  } catch (e) {
    console.error("[验收失败] 无法读取数据库（需真机 DATABASE_URL / Prisma Client）：", e instanceof Error ? e.message : e);
    return 1;
  }
  const { ok, checks } = evaluateCollectDate(counts);
  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}: ${c.name} — ${c.detail}`);
  console.log(`\n${checks.filter((c) => c.ok).length} PASS, ${checks.filter((c) => !c.ok).length} FAIL`);
  console.log(ok ? `COLLECT ${date} VERIFY OK` : `COLLECT ${date} VERIFY FAILED`);
  return ok ? 0 : 1;
}

// 入口判定不用 import.meta.main：真机 tsc 不依赖 bun-types 的 ImportMeta 扩展。
if ((process.argv[1] ?? "").replace(/\\/g, "/").endsWith("/verify-collect-date.ts")) {
  process.exit(await main(process.argv.slice(2)));
}
