/**
 * 移动止损第二轮统计（只读数据库，不改策略代码）。
 *
 *   bun scripts/dev/trailing-stop-v2.ts [--from=2025-12-30] [--to=2026-11-25] [--entry-atr=T1|T] [--out=docs/trailing-stop-v2-report.md]
 *
 * 默认参数复现第一轮样本（analysis/trailing-stop-precheck@61002e6：2516 笔）。
 * 输出：docs/trailing-stop-v2-report.md；控制台打印核心数字。
 * 数据库只读：仅 SELECT；不碰 prisma/schema/migration/.env。
 */
import { PrismaClient } from "@prisma/client";
import { execSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FORWARD_DAYS,
  HIST_LOOKBACK,
  buildSamples,
  type DailyRow,
  type EntryAtrMode,
  type LimitRow,
} from "./lib/trailingStopV2Core";
import { analyze } from "./lib/trailingStopV2Report";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

async function main() {
  const firstT = arg("from", "2025-12-30");
  const toArg = arg("to", "2026-11-25");
  const entryAtr = arg("entry-atr", "T1") as EntryAtrMode;
  if (entryAtr !== "T1" && entryAtr !== "T") throw new Error("--entry-atr 只能是 T1 或 T");
  const outPath = resolve(ROOT, arg("out", "docs/trailing-stop-v2-report.md"));

  const prisma = new PrismaClient();
  try {
    const dateRows = await prisma.$queryRawUnsafe<Array<{ d: string }>>(
      `SELECT DISTINCT "tradeDate" AS d FROM "DailyStock" WHERE "tradeDate" >= $1 ORDER BY 1`,
      "2025-11-01",
    );
    const dates = dateRows.map((r) => String(r.d).slice(0, 10));
    const firstIdx = dates.findIndex((d) => d >= firstT);
    if (firstIdx < HIST_LOOKBACK || dates.length < HIST_LOOKBACK + FORWARD_DAYS + 1) {
      throw new Error("交易日历或历史窗口不足");
    }
    const maxT = dates[dates.length - 1 - FORWARD_DAYS];
    const lastT = toArg === "auto" || toArg > maxT ? maxT : toArg;
    const histStart = dates[firstIdx - HIST_LOOKBACK];

    const limitRows = await prisma.$queryRawUnsafe<LimitRow[]>(
      `SELECT "tradeDate","stockCode","stockName","limitPrice","closePrice","changePct",
        "firstLimitTime","openCount","sealAmount","amount","floatMarketCap","boardCount"
       FROM "LimitUp" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2 ORDER BY "tradeDate","stockCode"`,
      dates[firstIdx],
      lastT,
    );
    const codes = [...new Set(limitRows.map((r) => r.stockCode))];
    const barRows = await prisma.$queryRawUnsafe<DailyRow[]>(
      `SELECT "tradeDate","stockCode","open","high","low","close","prevClose"
       FROM "DailyStock" WHERE "stockCode" = ANY($1::text[]) AND "tradeDate" >= $2 AND "tradeDate" <= $3
       ORDER BY "stockCode","tradeDate"`,
      codes,
      histStart,
      dates[dates.length - 1],
    );

    const built = buildSamples(dates, dates[firstIdx], lastT, limitRows, barRows, entryAtr);
    if (!built.samples.length) {
      console.log(JSON.stringify({ funnel: built.funnel, skipped: built.skipped }));
      throw new Error("样本为 0：检查 LimitUp / DailyStock 是否覆盖 --from ~ --to");
    }
    let branch = "analysis/trailing-stop-v2";
    try {
      branch = `${execSync("git branch --show-current", { cwd: ROOT }).toString().trim()}@${execSync("git rev-parse --short HEAD", { cwd: ROOT }).toString().trim()}`;
    } catch { /* 非 git 环境 */ }
    const { report, core } = analyze(built.samples, {
      branchLabel: branch,
      dataEnd: dates[dates.length - 1],
      firstT: dates[firstIdx],
      lastT,
      entryAtr,
      funnel: built.funnel,
      skipped: built.skipped,
    });
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, report, "utf8");

    const pp = (x: number) => (x >= 0 ? "+" : "") + x.toFixed(3);
    console.log(`samples=${core.n}`);
    console.log(`V2 activated=${core.v2.activated} trailExit=${core.v2.trailExit} (${(core.v2.trailShare * 100).toFixed(1)}% of all) delta=${pp(core.v2.meanDelta)}pp CI=[${core.v2.ci.map((x) => x.toFixed(3)).join(", ")}]`);
    console.log(`  E activated=${core.e.activated} trailExit=${core.e.trailExit} delta=${pp(core.e.meanDelta)}  O activated=${core.o.activated} trailExit=${core.o.trailExit} delta=${pp(core.o.meanDelta)}`);
    console.log(`trail vs hold-to-T+5 (activated n=${core.trailVsHold.n}): delta=${pp(core.trailVsHold.meanDelta)} P5 A/hold/V2=${[core.trailVsHold.p5A, core.trailVsHold.p5Hold, core.trailVsHold.p5V2].map((x) => x.toFixed(2)).join("/")}`);
    console.log(`first-board n=${core.firstBoard.n} delta=${pp(core.firstBoard.meanDelta)} gain=${core.firstBoard.gainSum.toFixed(1)} loss=${core.firstBoard.lossSum.toFixed(1)} worse=${core.firstBoard.worse}`);
    console.log(`round1 C: structure-only=${pp(core.round1StructC)} pure-trail=${pp(core.round1PureTrailC)}`);
    console.log(`report=${outPath}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("[trailing-stop-v2] FAILED", error);
  process.exitCode = 1;
});
