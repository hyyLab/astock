// 将深市主板流通市值 CSV 灌入 DailyStock.floatMarketCap。
// 用法：bun scripts/load-sz-float-cap-csv.ts --file <csv> [--prefix 00] [--dry-run]
// 规则：已有行只补 floatMarketCap（空或 <=0），不改价格字段；缺行用 DailyBarAll 的前复权价整行新增。
// 校验：先逐日对比库内已有市值，偏差 >5% 直接中止，不写库。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Prisma } from "@prisma/client";
import { db } from "../src/lib/db";
import { CAP_HISTORY_VERSION, capCoverageByMonth, rowFromBar, writeCaps, type DailyStockInsert, type RawBar } from "../src/lib/collector/floatCap";

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k: string) => argv.includes(k);
const file = arg("--file");
if (!file) throw new Error("missing --file <csv>");
const start = arg("--start", "2021-11-29")!;
const end = arg("--end", "2026-11-27")!;
const prefix = arg("--prefix", "00")!;
const chunkSize = Number(arg("--chunk-size", "100")) || 100;
const dryRun = flag("--dry-run");

type CsvRow = { code: string; date: string; cap: number; mark: string };

function readCsv(path: string): Map<string, CsvRow[]> {
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/);
  if (!lines[0]?.startsWith("stockCode,tradeDate,floatMarketCap,mark")) throw new Error("unexpected CSV header: " + lines[0]);
  const byCode = new Map<string, CsvRow[]>();
  const seen = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const x = line.split(",");
    if (x.length < 4) throw new Error(`bad CSV line ${i + 1}: ${line.slice(0, 80)}`);
    const code = x[0], date = x[1], cap = Number(x[2]), mark = x[3];
    if (!/^\d{6}$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(cap) || cap <= 0) throw new Error(`bad CSV values line ${i + 1}: ${line.slice(0, 80)}`);
    if (!code.startsWith(prefix)) continue;
    const key = date + "|" + code;
    if (seen.has(key)) throw new Error(`duplicate CSV row: ${key}`);
    seen.add(key);
    const a = byCode.get(code) ?? [];
    a.push({ code, date, cap, mark });
    byCode.set(code, a);
  }
  for (const a of byCode.values()) a.sort((p, q) => p.date.localeCompare(q.date));
  return byCode;
}

const chunks = <T>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

async function main() {
  const t0 = Date.now();
  const byCode = readCsv(file!);
  const codes = [...byCode.keys()].sort();
  const totalRows = [...byCode.values()].reduce((s, a) => s + a.length, 0);
  console.log(`[load] file=${file} stocks=${codes.length} rows=${totalRows} prefix=${prefix}`);

  const names = new Map((await db.stockBasic.findMany({ select: { stockCode: true, stockName: true } })).map((x) => [x.stockCode, x.stockName]));
  const existing = new Map<string, number | null>();
  for (const [ci, group] of chunks(codes, chunkSize).entries()) {
    const rows = await db.dailyStock.findMany({
      where: { stockCode: { in: group }, tradeDate: { gte: start, lte: end } },
      select: { tradeDate: true, stockCode: true, floatMarketCap: true },
    });
    for (const r of rows) existing.set(r.tradeDate + "|" + r.stockCode, r.floatMarketCap);
    if ((ci + 1) % 10 === 0) console.log(`[load] existing scan ${ci + 1}/${Math.ceil(codes.length / chunkSize)}`);
  }

  // 落库前自检：全量对照库内已有市值，任一偏差 >5% 就中止。
  let checks = 0, checkBad = 0, maxDev = 0, badSample = "";
  for (const code of codes) {
    for (const r of byCode.get(code)!) {
      const old = existing.get(r.date + "|" + code);
      if (old === undefined || old === null || old <= 0) continue;
      checks++;
      const dev = Math.abs(r.cap / old - 1);
      if (dev > maxDev) maxDev = dev;
      if (dev > 0.05) { checkBad++; if (!badSample) badSample = `${code} ${r.date} csv=${r.cap} db=${old}`; }
    }
  }
  console.log(`[check] samples=${checks} bad=${checkBad} maxDev=${(maxDev * 100).toFixed(3)}%${badSample ? " first=" + badSample : ""}`);
  if (checkBad) throw new Error(`口径校验不通过：${checkBad}/${checks} 个样本偏差 >5%，未写库`);
  if (dryRun) { console.log("[dry-run] 校验通过，未写库"); return; }

  const fetchFrom = new Date(Date.parse(start + "T00:00:00Z") - 45 * 86400000).toISOString().slice(0, 10);
  const stats = { inserted: 0, updated: 0, skipped: 0, noBar: 0, groups: 0 };
  const allGroups = chunks(codes, chunkSize);
  for (const [ci, group] of allGroups.entries()) {
    const placeholders = Prisma.join(group.map((c) => Prisma.sql`${c}`), ",");
    const barRows = await db.$queryRaw<Array<{ tradeDate: string; stockCode: string; open: number; high: number; low: number; close: number; volume: number; amount: number }>>`
      SELECT "tradeDate","stockCode",open,high,low,close,volume,amount FROM "DailyBarAll"
      WHERE "stockCode" IN (${placeholders}) AND "tradeDate" >= ${fetchFrom} AND "tradeDate" <= ${end}
      ORDER BY "stockCode","tradeDate"`;
    const barsByCode = new Map<string, RawBar[]>();
    for (const b of barRows) {
      const a = barsByCode.get(b.stockCode) ?? [];
      a.push({ date: String(b.tradeDate).slice(0, 10), open: +b.open, high: +b.high, low: +b.low, close: +b.close, volume: +b.volume, amount: +b.amount, turnoverRate: null });
      barsByCode.set(b.stockCode, a);
    }
    const inserts: DailyStockInsert[] = [], updates: Array<{ date: string; code: string; cap: number }> = [];
    for (const code of group) {
      const bars = barsByCode.get(code) ?? [];
      const idx = new Map(bars.map((b, i) => [b.date, i]));
      const name = names.get(code) ?? code;
      for (const r of byCode.get(code)!) {
        const key = r.date + "|" + code;
        if (existing.has(key)) {
          const old = existing.get(key);
          if (old === undefined || old === null || old <= 0) updates.push({ date: r.date, code, cap: r.cap });
          else stats.skipped++;
          continue;
        }
        const i = idx.get(r.date);
        if (i === undefined) { stats.noBar++; continue; }
        const row = rowFromBar(code, name, bars, i, r.cap, CAP_HISTORY_VERSION, "GOOD");
        if (row) inserts.push(row); else stats.noBar++;
      }
    }
    const w = await writeCaps(inserts, updates, false);
    stats.inserted += w.inserted; stats.updated += w.updated; stats.groups++;
    if ((ci + 1) % 10 === 0 || ci + 1 === allGroups.length) console.log(`[load] group ${ci + 1}/${allGroups.length} inserted=${stats.inserted} updated=${stats.updated} skipped=${stats.skipped} noBar=${stats.noBar} elapsed=${Math.round((Date.now() - t0) / 60000)}min`);
  }

  const coverage = await capCoverageByMonth(start, end, prefix);
  const caps = coverage.reduce((s, r) => s + r.caps, 0), bars = coverage.reduce((s, r) => s + r.bars, 0);
  const lines = [
    "# 深市主板流通市值 CSV 灌库报告", "",
    `文件：${file}`, `范围：${prefix} 开头，${start} ~ ${end}`,
    `CSV：股票 ${codes.length} 只，行 ${totalRows}`,
    `落库前校验：${checks} 个样本，偏差 >5% 的 ${checkBad} 个，最大偏差 ${(maxDev * 100).toFixed(3)}%`,
    `写入：新增行 ${stats.inserted}，补市值已有行 ${stats.updated}，已有市值跳过 ${stats.skipped}，无日线跳过 ${stats.noBar}`,
    `覆盖率（${prefix} 开头）之后：${caps}/${bars}（${bars ? (caps / bars * 100).toFixed(2) : "0"}%）`,
    `耗时：${Math.round((Date.now() - t0) / 60000)} 分钟`,
    "",
  ];
  mkdirSync("data/cap-backfill", { recursive: true });
  writeFileSync("data/cap-backfill/load-sz-report.md", lines.join("\n"));
  console.log(lines.slice(2, 8).join("\n") + "\n→ data/cap-backfill/load-sz-report.md");
}

main().then(() => process.exit(0)).catch((e) => { console.error("[load-sz]", e); process.exit(1); });
