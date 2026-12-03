/**
 * 一次性修复 SentimentDaily.upCount/downCount 历史断点。
 *
 *   bun scripts/backfill-sentiment-updown.ts --dry-run
 *   bun scripts/backfill-sentiment-updown.ts --start=2025-12-30 --end=2026-12-02
 *
 * 只 UPDATE "upCount"/"downCount" 两列；不改温度、阶段、schema 或任何其他列。
 * 涨跌家数来自 DailyBarAll 全市场日线：close > prevClose 为涨。
 */
import { PrismaClient } from "@prisma/client";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { calcSentiment } from "../src/lib/calc/sentiment";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opt = Object.fromEntries(process.argv.slice(2).map((v) => {
  const p = v.replace(/^--/, "").split("=");
  return [p[0], p.slice(1).join("=") || "true"];
}));
const dry = ["true", "1", "yes"].includes(String(opt["dry-run"] ?? "false").toLowerCase());
const start = String(opt.start || "2025-12-30");
const end = String(opt.end || "2026-12-02");
const lookbackStart = new Date(Date.parse(start) - 40 * 86400000).toISOString().slice(0, 10);

type SdRow = {
  tradeDate: string;
  limitUpCount: number;
  limitDownCount: number;
  brokenLimitCount: number;
  highestBoard: number;
  yesterdayLimitAvg: number | null;
  sentimentTemperature: number;
  sentimentStage: string;
  upCount: number | null;
  downCount: number | null;
};
type UpDownRow = { d: string; up: number; down: number; flat: number };

const f2 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "N/A" : x.toFixed(2));
const table = (headers: string[], rows: string[][]) => [
  "| " + headers.join(" | ") + " |",
  "| " + headers.map(() => "---").join(" | ") + " |",
  ...rows.map((r) => "| " + r.join(" | ") + " |"),
].join("\n");

const prisma = new PrismaClient();
try {
  const rows = await prisma.$queryRawUnsafe<SdRow[]>(
    `SELECT "tradeDate","limitUpCount","limitDownCount","brokenLimitCount","highestBoard",
      "yesterdayLimitAvg","sentimentTemperature","sentimentStage","upCount","downCount"
     FROM "SentimentDaily" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2 ORDER BY "tradeDate"`,
    start, end,
  );
  if (!rows.length) throw new Error(`SentimentDaily 在 ${start}..${end} 没有数据`);
  const upDownRows = await prisma.$queryRawUnsafe<UpDownRow[]>(
    `WITH ordered AS (
       SELECT "tradeDate", "close", lag("close") OVER (PARTITION BY "stockCode" ORDER BY "tradeDate") AS prev
       FROM "DailyBarAll" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2
     )
     SELECT "tradeDate" AS d,
       count(*) FILTER (WHERE "close" > prev)::int AS up,
       count(*) FILTER (WHERE "close" < prev)::int AS down,
       count(*) FILTER (WHERE "close" = prev)::int AS flat
     FROM ordered WHERE prev IS NOT NULL GROUP BY 1`,
    lookbackStart, end,
  );
  const upDown = new Map(upDownRows.map((r) => [String(r.d).slice(0, 10), r]));
  const missing = rows.filter((r) => r.upCount === null || r.downCount === null);
  const targets = missing.filter((r) => upDown.has(String(r.tradeDate).slice(0, 10)));
  const computed = rows.map((r) => {
    const d = String(r.tradeDate).slice(0, 10);
    const ud = upDown.get(d);
    if (!ud) return null;
    const fresh = calcSentiment({
      limitUpCount: r.limitUpCount,
      limitDownCount: r.limitDownCount,
      brokenCount: r.brokenLimitCount,
      highestBoard: r.highestBoard,
      yesterdayLimitAvg: r.yesterdayLimitAvg,
      upCount: ud.up,
      downCount: ud.down,
    });
    return {
      date: d,
      oldUp: r.upCount,
      oldDown: r.downCount,
      up: ud.up,
      down: ud.down,
      oldTemp: r.sentimentTemperature,
      oldStage: r.sentimentStage,
      freshTemp: fresh.temperature,
      freshStage: fresh.stage,
      delta: fresh.temperature - r.sentimentTemperature,
      wasMissing: r.upCount === null || r.downCount === null,
    };
  }).filter((x): x is NonNullable<typeof x> => x !== null);

  let updated = 0;
  if (targets.length && !dry) {
    await prisma.$transaction(async (tx) => {
      for (const r of targets) {
        const d = String(r.tradeDate).slice(0, 10);
        const ud = upDown.get(d)!;
        await tx.$executeRawUnsafe(
          `UPDATE "SentimentDaily" SET "upCount" = $1, "downCount" = $2 WHERE "tradeDate" = $3`,
          ud.up, ud.down, d,
        );
        updated++;
      }
    }, { timeout: 120000 });
  }

  const remaining = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*)::int AS n FROM "SentimentDaily"
     WHERE "tradeDate" >= $1 AND "tradeDate" <= $2 AND ("upCount" IS NULL OR "downCount" IS NULL)`,
    start, end,
  );
  const remainingN = Number(remaining[0]?.n ?? 0);

  const byAbs = [...computed].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const idx = new Set<number>([0, computed.length - 1]);
  for (const q of [0.2, 0.4, 0.6, 0.8]) idx.add(Math.floor(q * (computed.length - 1)));
  for (const r of byAbs.slice(0, 6)) idx.add(computed.indexOf(r));
  const representative = [...idx].filter((i) => i >= 0).sort((a, b) => a - b).map((i) => computed[i]).slice(0, 10);

  // 独立抽验：按 10 个代表日重新用 DailyBarAll 计算，与库内（或 dry-run 预览值）逐项比对。
  const checks: string[][] = [];
  for (const r of representative) {
    const one = await prisma.$queryRawUnsafe<UpDownRow[]>(
      `WITH ordered AS (
         SELECT "tradeDate", "close", lag("close") OVER (PARTITION BY "stockCode" ORDER BY "tradeDate") AS prev
         FROM "DailyBarAll" WHERE "tradeDate" >= $2 AND "tradeDate" <= $1
       )
       SELECT $1 AS d,
         count(*) FILTER (WHERE "close" > prev)::int AS up,
         count(*) FILTER (WHERE "close" < prev)::int AS down,
         count(*) FILTER (WHERE "close" = prev)::int AS flat
       FROM ordered WHERE "tradeDate" = $1 AND prev IS NOT NULL`,
      r.date, lookbackStart,
    );
    const dbRow = await prisma.$queryRawUnsafe<Array<{ up: number | null; down: number | null }>>(
      `SELECT "upCount" AS up, "downCount" AS down FROM "SentimentDaily" WHERE "tradeDate" = $1`, r.date);
    const stored = dbRow[0];
    const manual = one[0];
    const ok = !!manual && !!stored && stored.up === manual.up && stored.down === manual.down;
    checks.push([r.date, `${stored?.up ?? "null"} / ${stored?.down ?? "null"}`, `${manual?.up ?? "N/A"} / ${manual?.down ?? "N/A"}`, ok ? "PASS" : "FAIL"]);
  }

  const diffs = computed.map((r) => r.delta);
  const stageChanged = computed.filter((r) => r.freshStage !== r.oldStage).length;
  const report = [
    "# 情绪温度 v2 · 涨跌家数回填与前后对比",
    "",
    `> 分支：feat/sentiment-v2 ｜ 基线：main 4b6bf6f ｜ 脚本：\`bun scripts/backfill-sentiment-updown.ts\` ｜ 模式：${dry ? "dry-run（未写库）" : "正式回填"}`,
    "> 只 UPDATE SentimentDaily 的 upCount/downCount 两列；温度/阶段列保持原值，报告中「新温度」为按新家数在内存中重算的对比值。",
    "",
    "## 1. 回填覆盖",
    "",
    table(["项目", "数值"], [
      ["区间", `${start} ~ ${end}`],
      ["区间内 SentimentDaily 天数", String(rows.length)],
      ["回填前涨跌家数缺失天数", String(missing.length)],
      ["DailyBarAll 可补齐天数", String(targets.length)],
      ["实际 UPDATE 天数", String(updated)],
      ["回填后仍缺失天数", String(remainingN)],
    ]),
    "",
    "## 2. 前后对比（10 个代表日）",
    "",
    table(["日期", "原涨跌家数", "重算涨跌家数", "旧温度/阶段", "新温度/阶段", "温差"],
      representative.map((r) => [r.date, `${r.oldUp ?? "null"} / ${r.oldDown ?? "null"}`, `${r.up} / ${r.down}`,
        `${f2(r.oldTemp)} / ${r.oldStage}`, `${f2(r.freshTemp)} / ${r.freshStage}`, f2(r.delta)])),
    "",
    `- 全区间新温度 − 旧温度：平均 ${f2(diffs.reduce((a, b) => a + b, 0) / diffs.length)} 个百分点；平均绝对差 ${f2(diffs.reduce((a, b) => a + Math.abs(b), 0) / diffs.length)}；最大绝对差 ${f2(Math.max(...diffs.map(Math.abs)))}；阶段改变 ${stageChanged} 天。`,
    "",
    "## 3. 抽验：库内值与 DailyBarAll 独立手算一致",
    "",
    table(["日期", "库内 up/down", "DailyBarAll 手算 up/down", "结果"], checks),
    "",
    "## 4. 口径与红线",
    "",
    "- 涨跌：DailyBarAll 全市场日线，按股票代码分区取前一交易日 close，close > prevClose 计为上涨；平盘不计入涨或跌。",
    "- 新温度：沿用 src/lib/calc/sentiment.ts 的 calcSentiment，除 upCount/downCount 外字段全部取原行；不覆盖库内 sentimentTemperature/sentimentStage。",
    "- 脚本只执行 SELECT 与对两列的 UPDATE；未改 prisma/schema/migration/.env，未改 C2/C3 判定逻辑。",
    "",
    "```bash",
    "bun scripts/backfill-sentiment-updown.ts --dry-run",
    "bun scripts/backfill-sentiment-updown.ts",
    "bunx tsc --noEmit",
    "```",
    "",
  ].join("\n");
  const outPath = resolve(ROOT, "docs/sentiment-v2-backfill-report.md");
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, report, "utf8");
  console.log(`rows=${rows.length} missing=${missing.length} fillable=${targets.length} updated=${updated} remaining=${remainingN}`);
  console.log(`meanDelta=${f2(diffs.reduce((a, b) => a + b, 0) / diffs.length)} stageChanged=${stageChanged} checks=${checks.filter((c) => c[3] === "PASS").length}/${checks.length}`);
  console.log(`report=${outPath}`);
} finally {
  await prisma.$disconnect();
}
