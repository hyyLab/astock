/**
 * Aggregate IntradaySnap into CSV daily bars and a reproducible quality report.
 * Run locally: bun scripts/aggregate-intraday-bars.ts
 * Optional: --start YYYY-MM-DD --end YYYY-MM-DD --out-dir PATH --reference-file PATH
 *
 * C2c 条款 24：本脚本【暂不】挂策略标脏钩子 —— 它把 IntradaySnap 聚合成独立
 * CSV 报告，尚未确认 buildStrategyResponse 是否读取这些产物（待确认项）。
 * 确认被策略读取后再补 flagStrategyDirtyForDates，避免制造无意义重算。
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { db } from "../src/lib/db";

type Bar = {
  stockCode: string; stockName: string | null;
  open: number | null; high: number | null; low: number | null; close: number | null;
  volume: number | null; amount: number | null; floatMarketCap: number | null;
  firstPollTs: string; lastPollTs: string; snapCount: number;
};
const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const csv = (v: unknown) => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
function quantile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const a = [...values].sort((x,y)=>x-y), pos=(a.length-1)*p;
  const lo=Math.floor(pos), hi=Math.ceil(pos);
  return a[lo]+(a[hi]-a[lo])*(pos-lo);
}
const fmt = (n: number | null, d=2) => n === null || !Number.isFinite(n) ? "—" : n.toFixed(d);
function timeMinutes(value: string): number | null {
  const m=value.match(/^(\d{2}):(\d{2})/); if(!m) return null;
  return Number(m[1])*60+Number(m[2]);
}
function csvCells(line: string): string[] {
  const out:string[]=[]; let v="", quoted=false;
  for(let i=0;i<line.length;i++){
    const c=line[i];
    if(c==='"' && quoted && line[i+1]==='"'){v+='"';i++;}
    else if(c==='"') quoted=!quoted;
    else if(c==="," && !quoted){out.push(v);v="";}
    else v+=c;
  }
  out.push(v); return out;
}
function references(path?: string): Map<string,number> {
  const out=new Map<string,number>(); if(!path) return out;
  const lines=readFileSync(resolve(path),"utf8").split(/\r?\n/).filter(Boolean);
  if(!lines.length) return out;
  const h=csvCells(lines[0]).map(x=>x.trim());
  const d=h.indexOf("tradeDate"), c=h.indexOf("stockCode"), o=h.indexOf("actualOpen");
  if(d<0||c<0||o<0) throw new Error("reference CSV must have tradeDate,stockCode,actualOpen");
  for(const line of lines.slice(1)){
    const x=csvCells(line), n=Number(x[o]);
    if(x[d]&&x[c]&&Number.isFinite(n)&&n>0) out.set(x[d]+"|"+x[c],n);
  }
  return out;
}

async function main() {
  const start=arg("--start","2025-12-30")!, end=arg("--end","2026-11-27")!;
  const outDir=resolve(arg("--out-dir","data/trend-backtest/intraday-aggregate")!);
  const refFile=arg("--reference-file");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||start>end) {
    throw new Error("Invalid date range; use YYYY-MM-DD and start <= end");
  }
  mkdirSync(outDir,{recursive:true});
  const barsFile=join(outDir,"intraday-sampled-bar-proxy.csv");
  const coverageFile=join(outDir,"coverage-by-day.csv");
  const sampleFile=join(outDir,"open-price-check-20.csv");
  const reportFile=join(outDir,"validation-report.md");
  writeFileSync(barsFile,"tradeDate,stockCode,stockName,open,high,low,close,volume,amount,floatMarketCap,firstPollTs,lastPollTs,snapCount,openIsProxy,sessionEdgeCovered\n");
  writeFileSync(coverageFile,"tradeDate,snapshotRows,snapshotStocks,sampledProxyBars,activeBasicUniverse,missingActiveBasic,firstAtOrBefore0935,lastAtOrAfter1455,bothSessionEdges,firstPollP50Min,firstPollP90Min,lastPollP10Min,lastPollP50Min,snapCountMin,snapCountP50,snapCountP90,snapCountP95,snapCountMax\n");

  const dates=(await db.dailyMarket.findMany({
    where:{tradeDate:{gte:start,lte:end}},select:{tradeDate:true},orderBy:{tradeDate:"asc"},
  })).map(x=>x.tradeDate);
  if(!dates.length) throw new Error("No DailyMarket calendar rows in requested date range");
  const basics=await db.stockBasic.findMany({
    where:{status:"active",listingDate:{not:null}},select:{stockCode:true,listingDate:true},
  });

  const daily:Array<{date:string;rows:number;stocks:number;bars:number;active:number;missing:number;firstAtOpen:number;lastAtClose:number;bothEdges:number;firstP50:number|null;firstP90:number|null;lastP10:number|null;lastP50:number|null;min:number|null;p50:number|null;p90:number|null;p95:number|null;max:number|null}>=[];
  let totalSnapshots=0,totalBars=0;
  let sample:Array<{date:string;code:string;name:string|null;open:number;high:number;low:number;close:number;first:string;last:string;count:number}>=[];
  for(let i=0;i<dates.length;i++){
    const date=dates[i];
    // volume and amount are documented as cumulative intraday totals: use the final
    // snapshot, not SUM(), which would count the same turnover at every poll.
    const rows=await db.$queryRawUnsafe<Bar[]>(`
      SELECT "stockCode",MIN("stockName") AS "stockName",
        (ARRAY_AGG("price" ORDER BY "pollTs" ASC))[1]::double precision AS "open",
        MAX("price")::double precision AS "high",MIN("price")::double precision AS "low",
        (ARRAY_AGG("price" ORDER BY "pollTs" DESC))[1]::double precision AS "close",
        (ARRAY_AGG("volume" ORDER BY "pollTs" DESC))[1]::double precision AS "volume",
        (ARRAY_AGG("amount" ORDER BY "pollTs" DESC))[1]::double precision AS "amount",
        (ARRAY_AGG("floatMarketCap" ORDER BY "pollTs" DESC))[1]::double precision AS "floatMarketCap",
        MIN("pollTs") AS "firstPollTs",MAX("pollTs") AS "lastPollTs",COUNT(*)::int AS "snapCount"
      FROM "IntradaySnap" WHERE "tradeDate"=$1 GROUP BY "stockCode" ORDER BY "stockCode"
    `,date);
    const counts=rows.map(r=>Number(r.snapCount)).filter(Number.isFinite);
    const active=basics.filter(b=>Boolean(b.listingDate&&b.listingDate<=date)).length;
    const seen=new Set(rows.map(r=>r.stockCode));
    const sampled=rows.filter(r=>[r.open,r.high,r.low,r.close].every(v=>v!==null&&Number.isFinite(Number(v))&&Number(v)>0));
    const firstMinutes=rows.map(r=>timeMinutes(r.firstPollTs)).filter((v):v is number=>v!==null);
    const lastMinutes=rows.map(r=>timeMinutes(r.lastPollTs)).filter((v):v is number=>v!==null);
    const firstAtOpen=rows.filter(r=>r.firstPollTs<="09:35").length;
    const lastAtClose=rows.filter(r=>r.lastPollTs>="14:55").length;
    const bothEdges=rows.filter(r=>r.firstPollTs<="09:35"&&r.lastPollTs>="14:55").length;
    for(const r of sampled) appendFileSync(barsFile, [
      date,r.stockCode,r.stockName,r.open,r.high,r.low,r.close,r.volume,r.amount,
      r.floatMarketCap,r.firstPollTs,r.lastPollTs,r.snapCount,true,(r.firstPollTs<="09:35"&&r.lastPollTs>="14:55"),
    ].map(csv).join(",")+"\n");
    const s={date,rows:counts.reduce((a,b)=>a+b,0),stocks:rows.length,bars:sampled.length,
      active,missing:Math.max(0,active-seen.size),firstAtOpen,lastAtClose,bothEdges,
      firstP50:quantile(firstMinutes,.5),firstP90:quantile(firstMinutes,.9),lastP10:quantile(lastMinutes,.1),lastP50:quantile(lastMinutes,.5),
      min:quantile(counts,0),p50:quantile(counts,.5),
      p90:quantile(counts,.9),p95:quantile(counts,.95),max:quantile(counts,1)};
    daily.push(s);
    appendFileSync(coverageFile,[s.date,s.rows,s.stocks,s.bars,s.active,s.missing,s.firstAtOpen,s.lastAtClose,s.bothEdges,s.firstP50,s.firstP90,s.lastP10,s.lastP50,s.min,s.p50,s.p90,s.p95,s.max].map(csv).join(",")+"\n");
    totalSnapshots+=s.rows; totalBars+=s.bars;
    if(i===dates.length-1){
      const ordered=[...sampled].sort((a,b)=>a.stockCode.localeCompare(b.stockCode)), n=Math.min(20,ordered.length);
      for(let j=0;j<n;j++){
        const r=ordered[Math.floor(j*(ordered.length-1)/Math.max(1,n-1))];
        sample.push({date,code:r.stockCode,name:r.stockName,open:Number(r.open),high:Number(r.high),low:Number(r.low),close:Number(r.close),first:r.firstPollTs,last:r.lastPollTs,count:Number(r.snapCount)});
      }
    }
    console.log("["+(i+1)+"/"+dates.length+"] "+date+" snapshots="+s.rows+" stocks="+s.stocks+" bars="+s.bars+" missing-active-proxy="+s.missing);
  }

  writeFileSync(sampleFile,[
    "tradeDate,stockCode,stockName,proxyOpen,high,low,close,firstPollTs,lastPollTs,snapCount,sessionEdgeCovered,actualOpen,actualHigh,actualLow,actualClose",
    ...sample.map(r=>[r.date,r.code,r.name,r.open,r.high,r.low,r.close,r.first,r.last,r.count,(r.first<="09:35"&&r.last>="14:55"),"","","",""].map(csv).join(",")),
  ].join("\n")+"\n");
  const refs=references(refFile);
  const errors=sample.flatMap(r=>{const actual=refs.get(r.date+"|"+r.code);return actual?[(r.open/actual-1)*100]:[];});
  const abs=errors.map(Math.abs), signed=errors.length?errors.reduce((a,b)=>a+b,0)/errors.length:null;
  const meanAbs=abs.length?abs.reduce((a,b)=>a+b,0)/abs.length:null;
  const avgStocks=daily.reduce((a,s)=>a+s.stocks,0)/daily.length;
  const minStocks=Math.min(...daily.map(s=>s.stocks)),maxStocks=Math.max(...daily.map(s=>s.stocks));
  const missingTotal=daily.reduce((a,s)=>a+s.missing,0);
  const firstEdgeTotal=daily.reduce((a,s)=>a+s.firstAtOpen,0),lastEdgeTotal=daily.reduce((a,s)=>a+s.lastAtClose,0),bothEdgeTotal=daily.reduce((a,s)=>a+s.bothEdges,0);
  const p50=daily.map(s=>s.p50).filter((x):x is number=>x!==null);
  const p90=daily.map(s=>s.p90).filter((x):x is number=>x!==null);
  const report=[
    "# IntradaySnap -> sampled daily-bar proxy validation","",
    "- Range: "+start+" to "+end,
    "- Trading days: "+dates.length,
    "- Snapshot rows: "+totalSnapshots.toLocaleString("en-US"),
    "- Sampled proxy bars (not official OHLC): "+totalBars.toLocaleString("en-US"),
    "- Average snapshot stocks/day: "+fmt(avgStocks,1)+"; daily min/max: "+minStocks+"/"+maxStocks,
    "- Missing rows vs current active StockBasic proxy: "+missingTotal.toLocaleString("en-US")+" stock-days","",
    "## Aggregation rules","",
    "- open = earliest observed pollTs price (proxy only; not the exchange open; first poll may occur after the stock enters the event-filtered universe).",
    "- high/low = max/min of observed event-filtered samples; these are not guaranteed daily high/low.",
    "- close = latest observed pollTs price; it can differ from official close if the stock stops meeting the filter before close.",
    "- volume/amount = latest snapshot value. Prisma schema documents these as cumulative intraday totals; summing poll snapshots would double-count.",
    "- floatMarketCap = latest snapshot value.",
    "- No forward fill: a no-snapshot stock-day produces no bar.","",
    "## Coverage and snapshot-count distribution","",
    "| Metric | Value |","|---|---:|",
    "| Trading days | "+dates.length+" |","| Average stocks/day | "+fmt(avgStocks,1)+" |",
    "| Daily stocks min/max | "+minStocks+" / "+maxStocks+" |",
    "| Missing active-basic proxy stock-days | "+missingTotal.toLocaleString("en-US")+" |",
    "| First sample <=09:35 (stock-days) | "+firstEdgeTotal.toLocaleString("en-US")+" |",
    "| Last sample >=14:55 (stock-days) | "+lastEdgeTotal.toLocaleString("en-US")+" |",
    "| Both session edges observed (stock-days) | "+bothEdgeTotal.toLocaleString("en-US")+" |",
    "| Across-day range of per-stock count P50 | "+fmt(p50.length?Math.min(...p50):null)+" / "+fmt(p50.length?Math.max(...p50):null)+" |",
    "| Across-day range of per-stock count P90 | "+fmt(p90.length?Math.min(...p90):null)+" / "+fmt(p90.length?Math.max(...p90):null)+" |","",
    "Per-day row counts, first/last poll-time edge coverage, and per-stock snapshot-count min/P50/P90/P95/max are in coverage-by-day.csv.","",
    "## 20-stock Tencent/Eastmoney check","",
    "open-price-check-20.csv lists 20 deterministic stocks from the final trading day, sampled proxy OHLC and first/last poll times. Fill actualOpen/actualHigh/actualLow/actualClose from Tencent or Eastmoney. A single snapshot can produce identical proxy OHLC; these are not complete exchange OHLC bars.","",
    "## Earliest-snapshot open error","",
    refFile
      ? "Matched actualOpen n="+errors.length+"; signed mean="+fmt(signed,3)+"%; mean absolute="+fmt(meanAbs,3)+"%; absolute median="+fmt(quantile(abs,.5),3)+"%; P90="+fmt(quantile(abs,.9),3)+"%; P95="+fmt(quantile(abs,.95),3)+"%; max="+fmt(abs.length?Math.max(...abs):null,3)+"%."
      : "Not measured: no actual-open reference supplied. After manual verification, provide CSV columns tradeDate,stockCode,actualOpen and rerun with --reference-file. Do not assume proxyOpen is an acceptable execution price.","",
    "## Suspension and gaps","",
    "The collector filters each poll to stocks meeting abnormal-move/event criteria; it is not an unconditional all-stock feed. A stock may first appear after the open or disappear before the close. first/last edge counts are only timestamp coverage and do not prove continuous sampling or true daily high/low.","",
    "missingActiveBasic is only a proxy based on current StockBasic(status=active) and listingDate; it cannot distinguish suspension, delisting/status changes, universe mismatch or collection failure. Missing days are not forward-filled and must remain unavailable in downstream signals/execution.","",
    "## Scope and limitations","",
    "This hosted environment cannot connect to the user's local PostgreSQL, so this commit contains the aggregation/validation script but no claim that it has been run against the 220-day database. Run locally to generate the actual report. IntradaySnap alone cannot reconstruct true next-day open; if proxy-open error is material, use a separately verified official daily-bar open series for T+1 execution.","",
  ].join("\n");
  writeFileSync(reportFile,report,"utf8");
  console.log("Done. Output: "+outDir+"; bars="+totalBars+" snapshots="+totalSnapshots+" open-reference matches="+errors.length);
}
main().catch(e=>{console.error("[aggregate-intraday-bars]",e);process.exitCode=1;}).finally(async()=>{await db.$disconnect();});
