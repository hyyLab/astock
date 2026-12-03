// 一次性回填 StockBasic.nameAbbr（拼音首字母），并抽样自检
// 运行：bun scripts/backfill-abbr.ts
//
// C2c 条款 24：本脚本【不】挂策略标脏钩子 —— nameAbbr 只是展示名拼音首字母，
// 不参与 buildStrategyResponse / strategySealStrength 的任何输入，标脏会制造
// 无意义的重算。若将来策略开始读取 nameAbbr，请在此补 flagStrategyDirtyForDates。
import { db } from "@/lib/db";
import { nameAbbrOf } from "@/lib/calc/pinyin";

async function main() {
  const rows = await db.stockBasic.findMany({
    where: { nameAbbr: null },
    select: { stockCode: true, stockName: true },
  });
  console.log(`待回填 ${rows.length} 只`);
  let ok = 0;
  for (const r of rows) {
    const abbr = nameAbbrOf(r.stockName);
    if (!abbr) continue;
    await db.stockBasic.update({ where: { stockCode: r.stockCode }, data: { nameAbbr: abbr } });
    ok++;
  }
  console.log(`回填完成 ${ok} 只`);

  // 抽样自检：用户样例 + 随机 5 只
  const samples = ["平潭发展", "合富中国", "鹭燕医药", "新华文轩", "宁德时代", "东方财富", "贵州茅台"];
  const check = await db.stockBasic.findMany({
    where: { stockName: { in: samples } },
    select: { stockCode: true, stockName: true, nameAbbr: true },
  });
  for (const c of check) console.log(`  ${c.stockName} → ${c.nameAbbr} (${c.stockCode})`);
  process.exit(0);
}
main();
