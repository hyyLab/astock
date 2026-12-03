// 历史流通市值回填 CLI（逻辑在 src/lib/collector/floatCap.ts，口径说明见文件头与 docs/float-cap-backfill.md）
//
//   bun scripts/backfill-float-cap.ts --mode report  [--start 2021-11-29] [--end 2026-11-27]
//   bun scripts/backfill-float-cap.ts --mode history [--start ..] [--end ..] [--codes 600519,000001] [--limit-stocks N]
//                                     [--concurrency 1] [--gap-ms 350] [--overwrite] [--dry-run] [--retry-failed] [--recheck]
//   bun scripts/backfill-float-cap.ts --mode failures                 # 按原因汇总进度文件里的失败
//
// 限流处理：单请求指数退避（2/4/8/16s）；连续失败时所有并发一起冷却（10s→20s→…≤5min）并自动降到 1 个并发；
// 连续失败 20 只就保存进度并退出（提示稍后 --retry-failed）。
// --recheck：把「已完成」但该区间市值覆盖率 <90% 的股票重新排队（修复旧版把限流当成无数据而标记完成的问题）。
//   bun scripts/backfill-float-cap.ts --mode daily   [--days 15] [--today YYYY-MM-DD] [--dry-run]
//   bun scripts/backfill-float-cap.ts --mode purge   --start .. --end ..
//
// history 默认区间：DailyBarAll 最早 ~ 最新日期；按股票断点续跑，进度在 data/cap-backfill/progress-<start>_<end>.json。
// --fixtures <dir>：从本地 JSON 读接口响应（测试用，文件名见 scripts/dev/float-cap-fixtures.ts）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { db } from "../src/lib/db";
import { backfillStockHistory, capCoverageByMonth, defaultHttp, fillRecentDays, purgeCapRows, ThrottleError, type HttpJson } from "../src/lib/collector/floatCap";
// C2c 条款 24：floatMarketCap 参与 buildStrategyResponse 输入（sealStrength），写完后标脏。
// 钩子失败只记 ERROR，不改变本脚本 exitCode；由 C2b 对账两路收敛。
import {
  flagStrategyDirtyForDates, flagStrategyDirtyForRange,
} from "../src/lib/services/strategyFixHook";

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k: string) => argv.includes(k);
const mode = arg("--mode", "report")!;
const gap = Math.max(150, Number(arg("--gap-ms", "350")) || 350);

function fixtureHttp(dir: string): HttpJson {
  // 测试用：FIXTURE_THROTTLE_AFTER=N 时，第 N 个请求之后的日 K 一律返回限流形态 {rc:102,data:null}
  const throttleAfter = Number(process.env.FIXTURE_THROTTLE_AFTER ?? Infinity);
  let calls = 0;
  return async (url) => {
    calls++;
    if (calls > throttleAfter && url.includes("kline")) return { rc: 102, data: null };
    const u = new URL(url);
    let file: string;
    if (u.hostname.startsWith("datacenter")) file = "equity-" + (/SECUCODE="(\d{6})/.exec(u.searchParams.get("filter") ?? "")?.[1] ?? "x") + ".json";
    else if (u.pathname.includes("kline")) file = "kline-" + (u.searchParams.get("secid") ?? "").split(".")[1] + ".json";
    else file = "clist-" + u.searchParams.get("pn") + ".json";
    const p = dir + "/" + file;
    if (!existsSync(p)) throw new Error("fixture missing: " + p);
    return JSON.parse(readFileSync(p, "utf8"));
  };
}
const http: HttpJson = arg("--fixtures") ? fixtureHttp(arg("--fixtures")!) : defaultHttp(gap);

async function range() {
  const r = await db.$queryRaw<Array<{ lo: string | null; hi: string | null }>>`SELECT MIN("tradeDate") AS lo, MAX("tradeDate") AS hi FROM "DailyBarAll"`;
  const start = arg("--start", r[0]?.lo ?? undefined), end = arg("--end", r[0]?.hi ?? undefined);
  if (!start || !end || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) throw new Error("invalid --start/--end (and DailyBarAll is empty)");
  return { start, end };
}

async function report(start: string, end: string, save = true) {
  const rows = await capCoverageByMonth(start, end);
  const lines = ["# 流通市值覆盖率（按月）", "", `区间 ${start} ~ ${end}；覆盖率 = DailyBarAll 的 (日期, 股票) 中 DailyStock.floatMarketCap > 0 的占比。趋势回测启动门槛为全窗口 90%。`, "",
    "| 月份 | 日线条数 | 有市值 | 覆盖率 |", "|---|---:|---:|---:|", ...rows.map((r) => `| ${r.month} | ${r.bars} | ${r.caps} | ${(r.coverage * 100).toFixed(1)}% |`), ""];
  console.log(lines.slice(4).join("\n"));
  if (save) { mkdirSync("data/cap-backfill", { recursive: true }); writeFileSync("data/cap-backfill/coverage.md", lines.join("\n")); console.log("→ data/cap-backfill/coverage.md"); }
  return rows;
}

async function history() {
  const { start, end } = await range();
  mkdirSync("data/cap-backfill", { recursive: true });
  const progressFile = `data/cap-backfill/progress-${start}_${end}.json`;
  type Progress = { start: string; end: string; done: string[]; failed: Record<string, string>; stats: { bars: number; inserted: number; updated: number; noEquity: string[]; beforeFirstRecord: number; checks: number; checkBad: number; checkRatios: number[] } };
  let p: Progress = existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, "utf8")) : { start, end, done: [], failed: {}, stats: { bars: 0, inserted: 0, updated: 0, noEquity: [], beforeFirstRecord: 0, checks: 0, checkBad: 0, checkRatios: [] } };
  const save = () => { writeFileSync(progressFile + ".tmp", JSON.stringify(p)); renameSync(progressFile + ".tmp", progressFile); };

  const codesArg = arg("--codes");
  let universe = codesArg ? codesArg.split(",").map((x) => x.trim()).filter(Boolean)
    : (await db.$queryRaw<Array<{ c: string }>>`SELECT DISTINCT "stockCode" AS c FROM "DailyBarAll" WHERE "tradeDate" >= ${start} AND "tradeDate" <= ${end} ORDER BY 1`).map((x) => x.c);
  const limit = Number(arg("--limit-stocks", "0")) || 0;
  if (limit > 0) universe = universe.slice(0, limit);
  const names = new Map((await db.stockBasic.findMany({ select: { stockCode: true, stockName: true } })).map((x) => [x.stockCode, x.stockName]));
  const done = new Set(p.done);
  if (flag("--recheck") && done.size) {
    // 旧版会把被限流时的 data:null 当成「没有日线」并标记完成；按库内实际覆盖率把这类股票重新排队
    const cov = await db.$queryRaw<Array<{ c: string; bars: bigint; caps: bigint }>>`
      SELECT b."stockCode" AS c, count(*) AS bars, count(d."floatMarketCap") AS caps FROM "DailyBarAll" b
      LEFT JOIN "DailyStock" d ON d."tradeDate" = b."tradeDate" AND d."stockCode" = b."stockCode" AND d."floatMarketCap" > 0
      WHERE b."tradeDate" >= ${start} AND b."tradeDate" <= ${end} GROUP BY 1`;
    const noEq = new Set(p.stats.noEquity);
    const requeue = cov.filter((x) => done.has(x.c) && !noEq.has(x.c) && Number(x.caps) < Number(x.bars) * 0.9).map((x) => x.c);
    for (const c of requeue) done.delete(c);
    p.done = [...done];
    console.log(`[recheck] 已完成但覆盖率 <90% 的股票重新排队：${requeue.length} 只${requeue.length ? "（" + requeue.slice(0, 10).join(",") + (requeue.length > 10 ? "…" : "") + "）" : ""}`);
  }
  const todo = universe.filter((c) => !done.has(c) && (flag("--retry-failed") || !(c in p.failed)));
  console.log(`[history] ${start}~${end} universe=${universe.length} done=${done.size} failed=${Object.keys(p.failed).length} todo=${todo.length}${flag("--dry-run") ? " (dry-run)" : ""}`);
  await report(start, end, false).then((rows) => console.log(`before: ${rows.reduce((s, r) => s + r.caps, 0)}/${rows.reduce((s, r) => s + r.bars, 0)} caps`));

  const conc = Math.max(1, Math.min(4, Number(arg("--concurrency", "1")) || 1));
  let next = 0, n = 0, runOk = 0, runFail = 0, consecutive = 0, cooldownUntil = 0, singleWorker = false, aborted = false;
  const t0 = Date.now();
  const MAX_CONSECUTIVE = 20, COOLDOWN_MS = Number(process.env.FLOATCAP_COOLDOWN_MS ?? 10_000);
  async function worker(id: number) {
    while (next < todo.length && !aborted) {
      if (singleWorker && id > 0) return; // 被限流后只留一个并发
      const wait = cooldownUntil - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (aborted) return;
      const code = todo[next++];
      try {
        const r = await backfillStockHistory(code, names.get(code) ?? code, start, end, http, { overwrite: flag("--overwrite"), dryRun: flag("--dry-run") });
        p.stats.bars += r.bars; p.stats.inserted += r.inserted; p.stats.updated += r.updated; p.stats.beforeFirstRecord += r.beforeFirstRecord;
        if (r.noEquity) p.stats.noEquity.push(code);
        for (const x of r.checkRatios) { p.stats.checks++; if (Math.abs(x - 1) > 0.05) p.stats.checkBad++; }
        if (r.checkRatios.length) p.stats.checkRatios.push(r.checkRatios[r.checkRatios.length - 1]);
        if (!flag("--dry-run")) { p.done.push(code); delete p.failed[code]; }
        runOk++; consecutive = 0;
      } catch (e) {
        const msg = String(e instanceof Error ? e.message : e).slice(0, 200);
        p.failed[code] = msg; runFail++; consecutive++;
        const throttled = e instanceof ThrottleError;
        if (throttled && !singleWorker && conc > 1) { singleWorker = true; console.warn("[throttle] 疑似被限流，降为 1 个并发"); }
        const pause = Math.min(300_000, COOLDOWN_MS * 2 ** Math.min(5, consecutive - 1));
        cooldownUntil = Math.max(cooldownUntil, Date.now() + pause);
        if (runFail <= 10 || runFail % 10 === 0) console.warn(`[failed] ${code} ${msg}  → 冷却 ${Math.round(pause / 1000)}s（连续失败 ${consecutive}）`);
        if (consecutive >= MAX_CONSECUTIVE) {
          aborted = true;
          console.error(`[abort] 连续 ${consecutive} 只失败，已保存进度并停止。多半是被东方财富限流：休息 30–60 分钟后运行 --retry-failed（可加 --gap-ms 800）。`);
        }
      }
      n++;
      if (n % 20 === 0 || next >= todo.length) {
        save();
        const eta = ((Date.now() - t0) / n) * (todo.length - n) / 60000;
        console.log(`[${n}/${todo.length}] 本次成功 ${runOk} 失败 ${runFail} · 累计 inserted=${p.stats.inserted} updated=${p.stats.updated} 待重试=${Object.keys(p.failed).length} eta≈${eta.toFixed(0)}min`);
      }
    }
  }
  await Promise.all(Array.from({ length: conc }, (_, i) => worker(i)));
  save();
  const rows = await report(start, end);
  const ratios = [...p.stats.checkRatios].sort((a, b) => a - b), med = ratios.length ? ratios[Math.floor(ratios.length / 2)] : NaN;
  const summary = [
    "# 流通市值历史回填报告", "", `区间：${start} ~ ${end}`,
    `本次：处理 ${n} 只，成功 ${runOk}，失败 ${runFail}${aborted ? "（连续失败触发熔断，提前停止）" : ""}`,
    `累计（进度文件）：股票池 ${universe.length}，完成 ${p.done.length}，待重试 ${Object.keys(p.failed).length}（重跑加 --retry-failed）`,
    `处理日线：${p.stats.bars}，新增行：${p.stats.inserted}，补市值的已有行：${p.stats.updated}`,
    `无股本变动记录（跳过）：${p.stats.noEquity.length}${p.stats.noEquity.length ? "（" + p.stats.noEquity.slice(0, 20).join(",") + (p.stats.noEquity.length > 20 ? "…" : "") + "）" : ""}`,
    `早于第一条股本记录、按第一条估算的日线：${p.stats.beforeFirstRecord}（dataQuality=ESTIMATED）`,
    `口径校验（同日与库内已有市值对比）：${p.stats.checks} 个样本，偏差 >5% 的 ${p.stats.checkBad} 个（${p.stats.checks ? (p.stats.checkBad / p.stats.checks * 100).toFixed(2) : "0"}%）；每股最后一个对照点的比值中位数 ${Number.isFinite(med) ? med.toFixed(4) : "N/A"}`,
    "", `覆盖率之后：${rows.reduce((s, r) => s + r.caps, 0)}/${rows.reduce((s, r) => s + r.bars, 0)}（逐月见 data/cap-backfill/coverage.md）`,
    "", "失败样例：", ...Object.entries(p.failed).slice(0, 20).map(([c, e]) => `- ${c}: ${e}`), "",
  ];
  writeFileSync("data/cap-backfill/report.md", summary.join("\n"));
  console.log(summary.slice(2, 10).join("\n") + "\n→ data/cap-backfill/report.md");
  if (aborted) process.exitCode = 2;
}

async function failures() {
  const { start, end } = await range();
  const f = `data/cap-backfill/progress-${start}_${end}.json`;
  if (!existsSync(f)) { console.log("no progress file: " + f); return; }
  const p = JSON.parse(readFileSync(f, "utf8")) as { failed: Record<string, string>; done: string[] };
  const groups = new Map<string, string[]>();
  for (const [code, msg] of Object.entries(p.failed)) { const k = msg.replace(/\b\d{6}\b/g, "<code>").replace(/\d+(\.\d+)?/g, "<n>"); const a = groups.get(k) ?? []; a.push(code); groups.set(k, a); }
  console.log(`完成 ${p.done.length}，待重试 ${Object.keys(p.failed).length}，失败原因：`);
  for (const [k, codes] of [...groups].sort((a, b) => b[1].length - a[1].length)) console.log(`  ${String(codes.length).padStart(5)} × ${k}   例：${codes.slice(0, 5).join(",")}`);
}

// C2c：本次运行真正改写的交易日（daily 用接口返回的 dates，history/purge 用真实交易日历区间）。
// report / failures 是只读，不标脏；--dry-run 也不标脏。
const touchedDates = new Set<string>();
let touchedRange: [string, string] | null = null;

async function main() {
  if (mode === "report") { const { start, end } = await range(); await report(start, end); }
  else if (mode === "history") {
    const { start, end } = await range();
    await history();
    touchedRange = [start, end];
  }
  else if (mode === "failures") await failures();
  else if (mode === "daily") {
    const dryRun = flag("--dry-run");
    const r = await fillRecentDays(http, { days: Number(arg("--days", "15")) || 15, today: arg("--today"), dryRun });
    console.log(`[daily] dates ${r.dates[0] ?? "-"} ~ ${r.dates[r.dates.length - 1] ?? "-"}${r.snapshotDate ? "（" + r.snapshotDate + " 用快照）" : ""} inserted=${r.inserted} updated=${r.updated} noShares=${r.skippedNoShares}`);
    if (!dryRun) for (const d of r.dates) touchedDates.add(d);
  } else if (mode === "purge") {
    const start = arg("--start"), end = arg("--end");
    if (!start || !end) throw new Error("purge needs explicit --start and --end");
    console.log(`[purge] deleted ${await purgeCapRows(start, end)} CAP_BACKFILL rows in ${start}~${end}`);
    touchedRange = [start, end];
  } else throw new Error("unknown --mode " + mode);
}
main()
  .then(async () => {
    if (touchedRange) await flagStrategyDirtyForRange(touchedRange[0], touchedRange[1], "backfill-float-cap");
    else if (touchedDates.size) await flagStrategyDirtyForDates([...touchedDates], "backfill-float-cap");
    process.exit(process.exitCode ?? 0);
  })
  .catch((e) => { console.error("[backfill-float-cap]", e); process.exit(1); });
