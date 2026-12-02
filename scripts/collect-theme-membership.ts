// 全市场题材成分快照采集（B_LIMITUP_MIDCAP 所需的非涨停股题材归属）。逻辑见 src/lib/collector/themeUniverse.ts，说明见 docs/theme-universe.md。
//
//   bun scripts/collect-theme-membership.ts                     # 每日：补行业 + 成分有变化才写当日快照（收盘采集后跑）
//   bun scripts/collect-theme-membership.ts --backfill-since 2021-11-29   # 另写一份「近似历史」快照，供历史窗口回测
//   选项：--date YYYY-MM-DD（快照生效日，默认 DailyMarket 最新日）  --overwrite-industry  --dry-run  --fixtures <dir>
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { db } from "../src/lib/db";
import { defaultHttp, fetchMarketSnapshot, type HttpJson } from "../src/lib/collector/floatCap";
import { buildMembership, loadThemeSnapshots, sameMembership, writeSnapshot } from "../src/lib/collector/themeUniverse";
// C2c 条款 24：题材成分快照参与 B_LIMITUP_MIDCAP 的题材归属输入 → 纳入标脏。
// 只在「真的写了 DB 快照」时标脏；--dry-run 与无变化的运行不标脏。
import { flagStrategyDirtyForDates } from "../src/lib/services/strategyFixHook";

const touchedDates = new Set<string>();

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k: string) => argv.includes(k);
const fixtures = arg("--fixtures");
const http: HttpJson = fixtures
  ? async (url) => { const p = `${fixtures}/clist-${new URL(url).searchParams.get("pn")}.json`; if (!existsSync(p)) throw new Error("fixture missing: " + p); return JSON.parse(readFileSync(p, "utf8")); }
  : defaultHttp(300);

async function main() {
  const dryRun = flag("--dry-run");
  const latest = (await db.dailyMarket.findFirst({ orderBy: { tradeDate: "desc" }, select: { tradeDate: true } }))?.tradeDate;
  const date = arg("--date", latest);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("no --date and DailyMarket is empty");

  // 1) 全市场快照：行业 f100 + 名称
  const snap = await fetchMarketSnapshot(http);
  if (snap.length < 100) throw new Error(`snapshot too small (${snap.length} rows); refusing to write`);
  const snapBy = new Map(snap.map((s) => [s.code, s]));

  // 2) 补 StockBasic.industry（默认只补空值；--overwrite-industry 覆盖不同的值）
  const basics = await db.stockBasic.findMany({ select: { stockCode: true, stockName: true, industry: true, status: true } });
  const fills = basics.filter((b) => { const s = snapBy.get(b.stockCode); return s?.industry && (b.industry === null || (flag("--overwrite-industry") && b.industry !== s.industry)); });
  if (!dryRun) for (let i = 0; i < fills.length; i += 500) await db.$transaction(fills.slice(i, i + 500).map((b) => db.stockBasic.update({ where: { stockCode: b.stockCode }, data: { industry: snapBy.get(b.stockCode)!.industry } })));

  // 3) 套主线规则得到全市场成分（名称以 StockBasic 为准，与 LimitUp.themes 同口径；行业缺失时用快照）
  const stocks = basics.filter((b) => b.status === "active").map((b) => ({ code: b.stockCode, name: b.stockName, industry: (flag("--overwrite-industry") ? null : b.industry) ?? snapBy.get(b.stockCode)?.industry ?? b.industry }));
  const membership = buildMembership(stocks);
  const covered = new Set([...membership.values()].flat());

  // 4) 有变化才写（相对生效日 ≤ date 的最近快照）
  const snapshots = await loadThemeSnapshots(date);
  const prev = snapshots[snapshots.length - 1];
  const changed = !prev || !sameMembership(prev.membership, membership);
  if (changed && !dryRun) { await writeSnapshot(date, membership, false); touchedDates.add(date); }

  // 5) 可选：近似历史快照（用今天的名称/行业/规则代表 since 之后的历史，dataQuality=APPROX）
  const since = arg("--backfill-since");
  let backfilled = false;
  if (since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || since >= date) throw new Error("--backfill-since must be YYYY-MM-DD before --date");
    const earliest = (await loadThemeSnapshots(since))[0];
    if (!earliest && !dryRun) { await writeSnapshot(since, membership, true); touchedDates.add(since); backfilled = true; }
  }

  const lines = [
    "# 题材成分快照", "", `快照生效日：${date}${changed ? (dryRun ? "（有变化，dry-run 未写入）" : "（已写入）") : "（与上一快照 " + prev?.date + " 相同，未写入）"}`,
    `全市场快照：${snap.length} 只；补行业：${fills.length} 只${dryRun ? "（dry-run 未写入）" : ""}`,
    `题材数：${membership.size}；有题材归属的股票：${covered.size} / ${stocks.length}`,
    since ? `近似历史快照 ${since}：${backfilled ? "已写入（APPROX）" : "已存在更早快照或 dry-run，未写入"}` : "",
    "", "| 题材 | 成分股数 |", "|---|---:|", ...[...membership].sort((a, b) => b[1].length - a[1].length).map(([t, c]) => `| ${t} | ${c.length} |`), "",
  ].filter((x) => x !== null);
  mkdirSync("data/theme-universe", { recursive: true });
  writeFileSync(`data/theme-universe/${date}.md`, lines.join("\n"));
  console.log(lines.slice(2, 6).join("\n") + `\n→ data/theme-universe/${date}.md`);
}
main()
  .then(async () => {
    if (touchedDates.size) await flagStrategyDirtyForDates([...touchedDates], "collect-theme-membership");
    process.exit(0);
  })
  .catch((e) => { console.error("[collect-theme-membership]", e); process.exit(1); });
