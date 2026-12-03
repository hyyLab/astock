import {createReadStream,existsSync} from "node:fs";
import {createInterface} from "node:readline";
import {resolve} from "node:path";
import {db} from "../src/lib/db";
// C2c 鏉℃ 24锛欴ailyBarAll 鍙備笌 strategySealStrength 鐨?T+1..T+5 鍓嶇灮 鈫?绾冲叆鏍囪剰銆?
import {flagStrategyDirtyForDates} from "../src/lib/services/strategyFixHook";
function cells(line:string){const a:string[]=[];let s="",q=false;for(let i=0;i<line.length;i++){const c=line[i];if(c==='"'&&q&&line[i+1]==='"'){s+='"';i++;}else if(c==='"')q=!q;else if(c===","&&!q){a.push(s);s="";}else s+=c;}a.push(s);return a;}
type Row={tradeDate:string;stockCode:string;open:number;high:number;low:number;close:number;volume:number;amount:number};
function parse(line:string,lineNo:number,ix:(k:string)=>number):Row{const x=cells(line),r:any={};for(const k of ["tradeDate","stockCode","open","high","low","close","volume","amount"])r[k]=x[ix(k)];if(!/^\d{4}-\d{2}-\d{2}$/.test(r.tradeDate)||!/^\d{6}$/.test(r.stockCode))throw Error("bad key at line "+lineNo);for(const k of ["open","high","low","close","volume","amount"]){r[k]=Number(r[k]);if(!Number.isFinite(r[k]))throw Error("bad "+k+" at line "+lineNo);}if(r.open<=0||r.close<=0||r.high<Math.max(r.open,r.close,r.low)||r.low>Math.min(r.open,r.close,r.high)||r.volume<0||r.amount<0)throw Error("invalid OHLCV at line "+lineNo);return r;}
async function insertBatch(rows:Row[]){const params:any[]=[];const values=rows.map((r,i)=>{const base=i*8;params.push(r.tradeDate,r.stockCode,r.open,r.high,r.low,r.close,r.volume,r.amount);return "("+Array.from({length:8},(_,j)=>"$"+(base+j+1)).join(",")+")";}).join(",");
const sql='INSERT INTO "DailyBarAll" ("tradeDate","stockCode","open","high","low","close","volume","amount") VALUES '+values+' ON CONFLICT ("tradeDate","stockCode") DO UPDATE SET "open"=EXCLUDED."open","high"=EXCLUDED."high","low"=EXCLUDED."low","close"=EXCLUDED."close","volume"=EXCLUDED."volume","amount"=EXCLUDED."amount"';
await db.$executeRawUnsafe(sql,...params);}
async function main(){const arg=(k:string,d:string)=>{const i=process.argv.indexOf(k);return i<0?d:process.argv[i+1];},file=resolve(arg("--file","data/daily-bars/daily-bars.csv")),batch=Math.max(1,Math.min(5000,Number(arg("--batch-size","500"))||500));if(!existsSync(file))throw Error("CSV not found: "+file);
let header:string[]|null=null,ix=(k:string)=>header?.indexOf(k)??-1,rows:Row[]=[],lineNo=0,total=0;const touched=new Set<string>();
await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "DailyBarAll" ("tradeDate" TEXT NOT NULL,"stockCode" TEXT NOT NULL,"open" DOUBLE PRECISION NOT NULL,"high" DOUBLE PRECISION NOT NULL,"low" DOUBLE PRECISION NOT NULL,"close" DOUBLE PRECISION NOT NULL,"volume" DOUBLE PRECISION NOT NULL,"amount" DOUBLE PRECISION NOT NULL,"createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),CONSTRAINT "DailyBarAll_pkey" PRIMARY KEY ("tradeDate","stockCode"))');
const rl=createInterface({input:createReadStream(file),crlfDelay:Infinity});for await(const line of rl){lineNo++;if(lineNo===1){header=cells(line);if(["tradeDate","stockCode","open","high","low","close","volume","amount"].some(k=>ix(k)<0))throw Error("invalid CSV header");continue;}if(!line)continue;const r=parse(line,lineNo,ix);rows.push(r);touched.add(r.tradeDate);if(rows.length>=batch){await insertBatch(rows);total+=rows.length;rows=[];console.log("imported "+total);}}
if(rows.length){await insertBatch(rows);total+=rows.length;}if(total===0)throw Error("CSV contains no data rows");
const result=await db.$queryRawUnsafe('SELECT COUNT(*)::bigint AS n FROM "DailyBarAll"') as Array<{n:bigint}>;console.log("processed="+total+" tableRows="+String(result[0]?.n??0));
await flagStrategyDirtyForDates([...touched],"import-daily-bars");}
main().catch(e=>{console.error("[import-daily-bars]",e);process.exitCode=1;}).finally(()=>db.$disconnect());

