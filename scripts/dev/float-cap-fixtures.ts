// Write Eastmoney-shaped fixture files for backfill-float-cap --fixtures <dir>, built from the synthetic market
// (same seed as seed-synthetic-db.ts). Files: equity-<code>.json, kline-<code>.json, clist-<page>.json.
// Stock #5 gets a share change halfway through, to exercise the as-of lookup.
import { mkdirSync, writeFileSync } from "node:fs";
import { generateSyntheticBars } from "../lib/syntheticTrendData";

const argv = process.argv.slice(2), arg = (k: string, d: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const dir = arg("--out", "data/dev-fixtures/float-cap");
const { calendar, bars, shares } = generateSyntheticBars({ stocks: Number(arg("--stocks", "300")), days: Number(arg("--days", "700")), seed: 21 });
mkdirSync(dir, { recursive: true });
const byCode = new Map<string, typeof bars>();
for (const b of bars) { const a = byCode.get(b.stockCode) ?? []; a.push(b); byCode.set(b.stockCode, a); }
const codes = [...byCode.keys()], mid = calendar[Math.floor(calendar.length / 2)];
codes.forEach((code, i) => {
  const sh = shares.get(code)!;
  const recs = [{ SECUCODE: code + ".SH", END_DATE: "2010-01-01 00:00:00", LISTED_A_SHARES: i === 5 ? sh / 2 : sh, FREE_SHARES: sh, UNLIMITED_SHARES: sh }];
  if (i === 5) recs.push({ SECUCODE: code + ".SH", END_DATE: mid + " 00:00:00", LISTED_A_SHARES: sh, FREE_SHARES: sh, UNLIMITED_SHARES: sh });
  writeFileSync(`${dir}/equity-${code}.json`, JSON.stringify({ success: true, result: { pages: 1, count: recs.length, data: recs } }));
  const kl = byCode.get(code)!.map((b) => [b.tradeDate, b.open, b.close, b.high, b.low, Math.round(b.volume), Math.round(b.amount ?? 0), "0", "0", "0", (b.volume * 100 / sh * 100).toFixed(2)].join(","));
  writeFileSync(`${dir}/kline-${code}.json`, JSON.stringify({ data: { code, market: 1, klines: kl } }));
});
const last = calendar[calendar.length - 1];
const diff = codes.map((code, i) => { const a = byCode.get(code)!, b = a[a.length - 1], p = a[a.length - 2]; return { f12: code, f14: i === 0 ? "机器人科技" : "S" + code, f2: b.close, f21: shares.get(code)! * b.close, f17: b.open, f15: b.high, f16: b.low, f18: p.close, f5: Math.round(b.volume), f6: Math.round(b.amount ?? 0), f8: 1.2, f100: i < 40 ? "通用设备" : i < 80 ? "电池" : "-" }; });
for (let p = 0; p * 500 < diff.length; p++) writeFileSync(`${dir}/clist-${p + 1}.json`, JSON.stringify({ data: { total: diff.length, diff: diff.slice(p * 500, p * 500 + 500) } }));
console.log(`fixtures for ${codes.length} stocks (last day ${last}) → ${dir}`);
