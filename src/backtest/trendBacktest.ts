import { db } from "@/lib/db";
import { loadThemeSnapshots, themeResolver } from "@/lib/collector/themeUniverse";
import { limitPriceOf } from "@/lib/market/rules";

export type TrendStrategyId = "A_BREAKOUT_60" | "B_LIMITUP_MIDCAP" | "C_PULLBACK_MA10" | "D_SIZE_RPS_ROTATION";
type Params = Record<string, number>;
export interface TrendBar {
  tradeDate:string; stockCode:string; open:number; high:number; low:number; close:number; volume:number;
  amount:number|null; floatMarketCap:number|null; stockName:string; listingDate:string|null;
  status:string; isSt:boolean; isSuspended:boolean; limitRate:number; tradingAge:number;
  /** true when floatMarketCap was estimated (loadTrendData capFallback); never set in backtests. */
  capEstimated?:boolean;
}
export interface TrendFeature extends TrendBar {
  ma10:number; ma20:number; ma60:number; ma20Slope10:number; ma60Slope10:number;
  volumeRatio:number; rps60:number; return5:number; return20:number; return60:number;
  amplitude20:number; high20Close:number; high60:number; low20:number; drawdown20:number;
  /** 20-day average true range (price units); 0 when fewer than 20 bars. */
  atr20:number;
  /** Close location inside the day's range: 0=low, 1=high (0.5 for flat bars). */
  closePos:number;
  isOneWord:boolean; isLimitUp:boolean; isLimitDown:boolean;
}
export interface MarketDay { tradeDate:string; limitUpCount:number; brokenCount:number; highestBoard:number; breadthAboveMa20:number; sentimentStage:string|null; sentimentTemperature?:number|null }
export interface CoverageDay {
  tradeDate:string; activeStocks:number; barStocks:number; capStocks:number; themeStocks:number;
  stageAvailable:boolean; barCoverage:number; capCoverage:number; dataGap:boolean;
}
export interface TrendDataSet {
  barsByDate:Map<string,TrendFeature[]>; dates:string[]; marketByDate:Map<string,MarketDay>;
  themeByDate:Map<string,Map<string,number>>; stockThemes:Map<string,string[]>;
  coverage:CoverageDay[]; warmupDates:string[]; asOf:string; fieldVersions:string[];
  /** Full-market theme membership snapshots (scripts/collect-theme-membership.ts) over the window dates. */
  themeUniverse?:{days:number;approxDays:number;firstSnapshot:string|null;lastSnapshot:string|null};
}
export interface TrendTrade {
  strategy:TrendStrategyId; stockCode:string; stockName:string; signalDate:string; stage:string;
  entryDate:string; entryPrice:number; exitDate:string; exitPrice:number; weight:number;
  grossReturn:number; netReturn:number; holdingDays:number; exitReason:string; floatMarketCap:number|null;
}
type GroupMetric={group:string;trades:number;winRatePct:number|null;averageReturnPct:number|null;maxDrawdownPct:number|null;calmar:number|null;status:string};
export interface TrendMetrics {
  strategy:TrendStrategyId; startDate:string; endDate:string; tradingDays:number; validTradingDays:number; totalReturnPct:number;
  annualizedReturnPct:number|null; maxDrawdownPct:number|null; calmar:number|null; sharpe:number|null;
  winRatePct:number|null; profitLossRatio:number|null; turnoverPct:number; averageHoldingDays:number|null;
  tradeCount:number; exposurePct:number; status:string; marketCapGroups:GroupMetric[];
  stageGroups:Array<{stage:string;trades:number;winRatePct:number|null;averageReturnPct:number|null;annualizedReturnPct:number|null;maxDrawdownPct:number|null;status:string}>;
  exitReasonGroups:Array<{reason:string;trades:number;winRatePct:number;averageReturnPct:number}>;
}
export interface TrendConfig { initialCapital:number; feeRate:number; slippageRate:number; maxPositions:number; maxWeight:number; maxPortfolioWeight:number }
export interface TrendBacktestResult {
  strategy:TrendStrategyId; metrics:TrendMetrics; trades:TrendTrade[];
  equityCurve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>;
  sensitivity:Array<{parameter:string;base:number;minus20:TrendMetrics;plus20:TrendMetrics}>;
  frictionSensitivity:Array<{feeRate:number;slippageRate:number;metrics:TrendMetrics}>;
  coverage:CoverageDay[]; notes:string[]; asOf:string; fieldVersions:string[];
  /** Results split by market regime (牛/震荡/熊) of each day / each trade's signal day. */
  regimeGroups?:RegimeGroup[];
  regimeDefinition?:string;
}
export type MarketRegime="牛"|"震荡"|"熊";
export interface RegimeGroup{regime:MarketRegime;days:number;totalReturnPct:number;annualizedReturnPct:number|null;maxDrawdownPct:number|null;trades:number;winRatePct:number|null;averageReturnPct:number|null;status:string}
const REGIME_UP=.08,REGIME_DOWN=-.08;
/**
 * Market regime per day from the cross-sectional MEDIAN 60-day return of all stocks (equal-weight market proxy;
 * the DB has no index daily bars). >= +8% 牛, <= -8% 熊, otherwise 震荡. Uses only data up to that day.
 */
export function marketRegimeByDate(data:TrendDataSet):Map<string,MarketRegime>{
 const out=new Map<string,MarketRegime>();
 for(const d of data.dates){const xs=(data.barsByDate.get(d)||[]).filter(x=>x.tradingAge>=61&&x.return60!==0).map(x=>x.return60);const med=xs.length?quantile(xs,.5):NaN;
  out.set(d,!Number.isFinite(med)?"震荡":med>=REGIME_UP?"牛":med<=REGIME_DOWN?"熊":"震荡");}
 return out;
}
type Position={
  code:string;name:string;signalDate:string;stage:string;entryDate:string;entryPrice:number;signalClose:number;
  weight:number;cap:number|null;highClose:number;age:number;noNewHigh:number;belowMa20:number;
  pendingExit:string|null;
  /** ATR20 on the signal day; used by volatility-adaptive stops. */
  entryAtr:number;
};
export type StrategySignalContext={rows:TrendFeature[];hist:Map<string,TrendFeature[]>;market:MarketDay;data:TrendDataSet;dayIndex:number;activeStocks:number};
type StrategyExitContext={r:TrendFeature;prev:TrendFeature;pos:Position;lowBoardDays:number;p:Params};
export interface TrendStrategyDefinition {
  schedule:"daily"|"weekly";
  select:(context:StrategySignalContext,params:Params)=>TrendFeature[];
  exit:(context:StrategyExitContext)=>string|null;
  /** Optional T+1 open check (e.g. skip gap-ups). Returning false skips the entry. */
  entryFilter?:(context:{r:TrendFeature;prev:TrendFeature;p:Params})=>boolean;
}
const DEFAULT_CONFIG:TrendConfig={initialCapital:1_000_000,feeRate:.0015,slippageRate:0,maxPositions:5,maxWeight:.1,maxPortfolioWeight:.5};
/**
 * Baseline parameters (2026-11-29 candidate rules). These reproduce docs/baseline-backtest-results.md;
 * keys added since then (A.noNewHighDays / A.maxHoldingDays, A/C capMin / capMax in yuan) only lift former hard-coded
 * constants. capMin=0 means no floor (e.g. `--set capMin=0` / `--set capMin=30e8` on the CLI).
 */
export const trendStrategyDefaults:Record<TrendStrategyId,Params>={
  A_BREAKOUT_60:{breakoutMax:1.03,dayReturnMax:.095,vrMin:1.5,vrMax:4,noNewHighDays:5,maxHoldingDays:20,capMin:20e8,capMax:800e8},
  B_LIMITUP_MIDCAP:{limitUpsMin:30,brokenRateMax:.30,themeLimitUpsMin:3,return20Min:.10,return20Max:.45,vrMin:1.2,vrMax:3.5,highCloseRatio:.92},
  C_PULLBACK_MA10:{slopeMin:0,pullbackLow:.98,pullbackHigh:1.02,pullbackVolumeMax:.7,maxDrawdown:.07,maxHoldingDays:20,capMin:20e8,capMax:500e8},
  D_SIZE_RPS_ROTATION:{rpsMin:.8,tierGap:.03,maxDrawdown:.12,volumeMin:.8,volumeMax:2.5},
};
export type TrendPresetId="baseline"|"optimized";
/**
 * Optional parameter layers on top of the defaults. Every optional key is OFF when absent or 0.
 * "optimized" holds the code-review proposals (see docs/strategy-review.md). They are NOT validated
 * against the full database yet: run `bun run backtest:trend all --preset optimized`, compare with the
 * baseline and check the ±20% table before promoting any of them into trendStrategyDefaults.
 *  - useAbsVr/vrQuantile: volume ratio must sit in [vrMin,vrMax] AND above the stock's own rolling q80
 *  - rpsMin: relative-strength floor;  closePosMin: close in the upper part of the day's range
 *  - regimeBreadthMin: 5-day average share of stocks above MA20 (index-timing proxy; no index table in DB)
 *  - maxOpenGap: skip T+1 entry when the open gaps up more than this
 *  - atrStopMult/stopMin/stopMax: volatility-adaptive initial stop; trailAtrMult: chandelier trail
 *  - confirmVolMin/useBreakPrevHigh/useHoldMa60: stricter C confirmation; ddAtrMult/ddMax: adaptive 7–10% trail
 */
export const trendStrategyPresets:Record<TrendPresetId,Partial<Record<TrendStrategyId,Params>>>={
  baseline:{},
  optimized:{
    A_BREAKOUT_60:{useAbsVr:1,vrQuantile:.8,rpsMin:.8,closePosMin:.6,regimeBreadthMin:.45,maxOpenGap:.03,atrStopMult:1.5,stopMin:.03,stopMax:.07,trailAtrMult:3},
    // C: confirmVolMin / useBreakPrevHigh are available but left off — stacking them starves C of trades.
    // CANDIDATES pending the 5-year multi-window check (possible fit to the 2026 bear window):
    //   C.maxHoldingDays 20→30 and D.tierGap 3pp→2.5pp. Do not promote them on the 220-day result alone.
    C_PULLBACK_MA10:{rpsMin:.7,regimeBreadthMin:.45,maxOpenGap:.03,useHoldMa60:1,ddAtrMult:3,ddMax:.10,maxHoldingDays:30},
    D_SIZE_RPS_ROTATION:{tierGap:.025},
  },
};
export function resolveParams(strategy:TrendStrategyId,overrides:Partial<Params>={},preset:TrendPresetId="baseline"):Params{
  const out:Params={...trendStrategyDefaults[strategy],...(trendStrategyPresets[preset][strategy]??{})};
  for(const [k,v] of Object.entries(overrides))if(typeof v==="number")out[k]=v;
  return out;
}
/** On/off switches (use*) are not scaled in the ±20% sensitivity sweep. */
const isSwitchParam=(name:string)=>/^use[A-Z]/.test(name);
const pct=(a:number,b:number)=>b>0?a/b-1:0;
const avg=(a:number[])=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const quantile=(xs:number[],q:number)=>{const a=xs.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return NaN;const p=Math.max(0,Math.min(1,q))*(a.length-1),i=Math.floor(p);return a[i]+(a[Math.ceil(p)]-a[i])*(p-i);};
const key=(d:string,c:string)=>d+"|"+c;
const clamp=(x:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,x));
/** Number of elements <= x in an ascending array. */
function upperBound(a:number[],x:number){let lo=0,hi=a.length;while(lo<hi){const m=(lo+hi)>>1;if(a[m]<=x)lo=m+1;else hi=m;}return lo;}
function limitRate(code:string,name:string){const digits=code.replace(/\D/g,"");if(/^(688|689|300|301)/.test(digits))return .20;if(/^(4|8|92)/.test(digits))return .30;if(/ST/i.test(name))return .05;return .10;}
/**
 * Limit-up / limit-down close detection.
 * 1) Exact: the exchange limit price is prevClose×(1±rate) rounded to the cent; the close must sit within half a tick of it.
 * 2) Relative guard: DailyBarAll is forward-adjusted, and rounding the adjusted series can move a genuine limit close one
 *    tick away from the recomputed limit price. A move within max(0.1pp, half-tick/prevClose) of the nominal limit also counts.
 * Replaces the former absolute 0.01-yuan tolerance around the UNROUNDED price, which flagged e.g. 3.00→3.29 (+9.67%) as limit-up.
 */
function atLimit(close:number,prev:number,rate:number,dir:1|-1){
 if(!(prev>0)||!(close>0))return false;
 const px=limitPriceOf(prev,rate,dir);
 if(Math.abs(close-px)<.005+1e-9)return true;
 return dir*(close/prev-1)>=rate-Math.max(.001,.005/prev);
}
function validBar(b:TrendBar){return [b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.open>0&&b.high>0&&b.low>0&&b.close>0&&b.volume>0;}
function rollingBand(a:number[],lo:number,hi:number,fl:number,fh:number){const x=a.filter(Number.isFinite).slice(-60);return x.length>=20?[quantile(x,lo),quantile(x,hi)] as const:[fl,fh] as const;}
/**
 * 协作式让出钩子（仅 /picks 后台计算注入；回测与 CLI 不注入，保持原同步快速路径）。
 * yield 让出事件循环（setImmediate 级微让出），把长 CPU 计算切成小片，
 * 同进程的其他请求（/api/review/latest 等）在片间照常调度、不被冻结；
 * progress 上报粗粒度进度（stage 为人类可读阶段名，ratio∈[0,1]，仅供前端提示）。
 */
export interface TrendCoop{
 yield:()=>Promise<void>;
 progress?:(stage:string,ratio:number)=>void;
}
/** 相邻两次让出之间允许的最大 CPU 连续时长（毫秒）：单块 ≤~25ms，其他请求的排队延迟感知不到。 */
const FEATURE_YIELD_MS=25;

function groupBarsByStock(bars:TrendBar[]){const groups=new Map<string,TrendBar[]>();for(const b of bars){const a=groups.get(b.stockCode)||[];a.push(b);groups.set(b.stockCode,a);}return groups;}

function buildFeaturesStock(rows:TrendBar[],out:Map<string,TrendFeature[]>){
  rows.sort((a,b)=>a.tradeDate.localeCompare(b.tradeDate));
  for(let i=0;i<rows.length;i++){
    const b=rows[i];if(!validBar(b))continue;
    const w=(n:number)=>rows.slice(Math.max(0,i-n+1),i+1),s10=w(10),s20=w(20),s60=w(60);
    const ma=(n:number)=>avg(w(n).map(x=>x.close)),old20=rows.slice(Math.max(0,i-29),Math.max(0,i-9)),old60=rows.slice(Math.max(0,i-69),Math.max(0,i-9));
    const prev=rows[i-1]?.close??b.close, f:TrendFeature={...b,ma10:ma(10),ma20:ma(20),ma60:ma(60),
      ma20Slope10:old20.length===20?pct(ma(20),avg(old20.map(x=>x.close))):0,
      ma60Slope10:old60.length===60?pct(ma(60),avg(old60.map(x=>x.close))):0,
      volumeRatio:rows.slice(Math.max(0,i-20),i).length===20&&avg(rows.slice(i-20,i).map(x=>x.volume))>0?b.volume/avg(rows.slice(i-20,i).map(x=>x.volume)):0,rps60:0,
      return5:rows.slice(Math.max(0,i-5),i+1).length===6?pct(b.close,rows[i-5].close):0,return20:rows.slice(Math.max(0,i-20),i+1).length===21?pct(b.close,rows[i-20].close):0,
      return60:rows.slice(Math.max(0,i-60),i+1).length===61?pct(b.close,rows[i-60].close):0,
      amplitude20:s20.length===20?Math.max(...s20.map(x=>x.high))/Math.min(...s20.map(x=>x.low))-1:Infinity,
      high20Close:s20.length?Math.max(...s20.map(x=>x.close)):0,high60:s60.length===60?Math.max(...s60.map(x=>x.high)):0,
      low20:s20.length===20?Math.min(...s20.map(x=>x.low)):0,
      drawdown20:s20.length===20?1-Math.min(...s20.map(x=>x.close))/Math.max(...s20.map(x=>x.close)):Infinity,
      isOneWord:Math.abs(b.high-b.low)<1e-6,isLimitUp:atLimit(b.close,prev,b.limitRate,1),
      isLimitDown:atLimit(b.close,prev,b.limitRate,-1),
      atr20:s20.length===20?avg(s20.map((x,j)=>{const pc=rows[i-19+j-1]?.close??x.open;return Math.max(x.high-x.low,Math.abs(x.high-pc),Math.abs(x.low-pc));})):0,
      closePos:b.high>b.low?(b.close-b.low)/(b.high-b.low):.5};
    const a=out.get(b.tradeDate)||[];a.push(f);out.set(b.tradeDate,a);
  }
}

/** RPS60 = share of eligible stocks whose 60-day return <= this stock's. Sorted + upper-bound search
 *  gives the same inclusive count as the former O(n^2) double loop. */
function rpsRows(rows:TrendFeature[]){const all=rows.filter(x=>x.tradingAge>=61&&x.return60!==0).map(x=>x.return60).sort((a,b)=>a-b);for(const r of rows){r.rps60=all.length&&r.tradingAge>=61&&r.return60!==0?upperBound(all,r.return60)/all.length:0;}}

export function buildFeatures(bars:TrendBar[]){
  const groups=groupBarsByStock(bars);
  const out=new Map<string,TrendFeature[]>();
  for(const rows of groups.values())buildFeaturesStock(rows,out);
  for(const rows of out.values())rpsRows(rows);
  return out;
}

/**
 * buildFeatures 的可让出版：与同步版使用同一套 buildFeaturesStock / rpsRows，
 * 分组顺序、Map 插入顺序与数学完全一致，结果逐字段相同；区别仅在每 ~FEATURE_YIELD_MS
 * 让出一次事件循环并上报进度。/picks 后台作业用它避免长时间冻结同进程其他请求。
 */
export async function buildFeaturesAsync(bars:TrendBar[],coop?:TrendCoop){
  const groups=groupBarsByStock(bars);
  const out=new Map<string,TrendFeature[]>();
  const stocks=[...groups.values()];
  let chunkStart=Date.now();
  for(let k=0;k<stocks.length;k++){
    buildFeaturesStock(stocks[k],out);
    if(coop&&k<stocks.length-1&&Date.now()-chunkStart>=FEATURE_YIELD_MS){coop.progress?.("生成技术特征",(k+1)/stocks.length);await coop.yield();chunkStart=Date.now();}
  }
  const dates=[...out.keys()];
  chunkStart=Date.now();
  for(let k=0;k<dates.length;k++){
    rpsRows(out.get(dates[k])!);
    if(coop&&k<dates.length-1&&Date.now()-chunkStart>=FEATURE_YIELD_MS){coop.progress?.("计算 RPS60 排名",(k+1)/dates.length);await coop.yield();chunkStart=Date.now();}
  }
  return out;
}
export const baseEligible=(r:TrendFeature)=>r.status==="active"&&!r.isSt&&r.tradingAge>=120&&!r.isSuspended&&!r.isOneWord&&!r.isLimitUp&&!r.isLimitDown;
function buyableAtOpen(r:TrendFeature,prevClose:number){const upperLimit=prevClose*(1+r.limitRate);return !r.isSuspended&&r.open>0&&Math.abs(r.open-upperLimit)>.01;}
function sellableAtOpen(r:TrendFeature,prevClose:number){const lowerLimit=prevClose*(1-r.limitRate);return !r.isSuspended&&r.open>0&&Math.abs(r.open-lowerLimit)>.01;}

// ---------- shared helpers (formerly duplicated inline in each signal / runCore) ----------
export type Hist=Map<string,TrendFeature[]>;
/** Prior bars of a stock (oldest first, today excluded while signals run). */
export const histOf=(hist:Hist,code:string)=>hist.get(code)||[];
/** Previous bar: yesterday's row if present, else the stock's most recent historical bar. */
function lastBarOf(prev:Map<string,TrendFeature>,hist:Hist,code:string){const h=hist.get(code);return prev.get(code)||h?.[h.length-1];}
export function capGroupOf(cap:number|null){return cap===null?"UNKNOWN":cap<50e8?"<50亿":cap<100e8?"50-100亿":cap<300e8?"100-300亿":cap<500e8?"300-500亿":cap<800e8?"500-800亿":">800亿";}
const capIn=(r:TrendFeature,min:number,max:number)=>{const cap=r.floatMarketCap??NaN;return Number.isFinite(cap)&&cap>=min&&cap<=max;};
/** Optional numeric parameter; absent means 0 (= filter off). */
const opt=(p:Params,k:string)=>p[k]??0;
const on=(p:Params,k:string)=>opt(p,k)>=.5;
/** Average market breadth (share of stocks closing above MA20) over the last n signal days, inclusive. */
export function breadthAvg(data:TrendDataSet,dayIndex:number,n=5){const xs:number[]=[];for(let i=Math.max(0,dayIndex-n+1);i<=dayIndex;i++){const m=data.marketByDate.get(data.dates[i]);if(m)xs.push(m.breadthAboveMa20);}return xs.length?avg(xs):NaN;}
/** Market-regime gate. The DB has no index daily bars, so breadth stands in for "index > MA". */
const regimeOk=(c:StrategySignalContext,p:Params)=>!(opt(p,"regimeBreadthMin")>0)||breadthAvg(c.data,c.dayIndex)>=p.regimeBreadthMin;
/** Rolling quantile of a stock's own prior volume ratios; zeros (missing history) are dropped. */
function ownVrQuantile(prior:TrendFeature[],q:number){const xs=prior.map(x=>x.volumeRatio).filter(x=>Number.isFinite(x)&&x>0).slice(-60);return xs.length>=20?quantile(xs,q):NaN;}
const gapFilter=({r,prev,p}:{r:TrendFeature;prev:TrendFeature;p:Params})=>!(opt(p,"maxOpenGap")>0)||r.open/prev.close-1<=p.maxOpenGap;
/** Rebuild the rolling per-stock history (<=120 bars) exactly as runCore sees it before processing data.dates[index]. */
export function buildHistUntil(data:TrendDataSet,index:number):Hist{
 const hist:Hist=new Map();
 for(const d of data.warmupDates)histPushDay(hist,data,d);
 for(let i=0;i<index;i++)histPushDay(hist,data,data.dates[i]);
 return hist;
}
function histPushDay(hist:Hist,data:TrendDataSet,d:string){for(const r of data.barsByDate.get(d)||[]){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}}
/**
 * buildHistUntil 的可让出版：逐日 push 顺序与结果和同步版完全一致，仅每 ~FEATURE_YIELD_MS
 * 让出一次事件循环。/picks 后台作业用它把最长可达秒级的全市场历史重建切成小块。
 */
export async function buildHistUntilAsync(data:TrendDataSet,index:number,coop?:TrendCoop):Promise<Hist>{
 const hist:Hist=new Map();
 let lastYield=Date.now();
 for(const d of data.warmupDates){
  histPushDay(hist,data,d);
  if(coop&&Date.now()-lastYield>=FEATURE_YIELD_MS){await coop.yield();lastYield=Date.now();}
 }
 for(let i=0;i<index;i++){
  histPushDay(hist,data,data.dates[i]);
  if(coop&&Date.now()-lastYield>=FEATURE_YIELD_MS){coop.progress?.("重建历史窗口",(i+1)/Math.max(1,index));await coop.yield();lastYield=Date.now();}
 }
 return hist;
}

// ---------- A: 60-day breakout ----------
function signalA(c:StrategySignalContext,p:Params){
 if(!regimeOk(c,p))return[];
 return c.rows.filter(r=>{
  const prior=histOf(c.hist,r.stockCode).slice(-60);
  if(!baseEligible(r)||prior.length!==60)return false;
  const hi=Math.max(...prior.map(x=>x.high));
  let volOk:boolean;
  if(on(p,"useAbsVr")){
   // Absolute band from the rule book plus "unusual for this stock" floor. The legacy band below used the
   // stock's own [q60,q95] and silently ignored vrMin/vrMax (see flat vrMin/vrMax rows in the baseline sensitivity table).
   const floor=ownVrQuantile(prior,p.vrQuantile||.8);
   volOk=r.volumeRatio>=p.vrMin&&r.volumeRatio<=p.vrMax&&(!Number.isFinite(floor)||r.volumeRatio>=floor);
  }else{const [lo,up]=rollingBand(prior.map(x=>x.volumeRatio),.6,.95,p.vrMin,p.vrMax);volOk=r.volumeRatio>=lo&&r.volumeRatio<=up;}
  return r.close/hi>1&&r.close/hi<=p.breakoutMax&&pct(r.close,prior[prior.length-1].close)<p.dayReturnMax
   &&volOk&&r.ma20>r.ma60&&r.close>r.ma20&&capIn(r,p.capMin??20e8,p.capMax??800e8)
   &&r.rps60>=opt(p,"rpsMin")&&r.closePos>=opt(p,"closePosMin");
 }).sort((a,b)=>b.rps60-a.rps60);
}
function exitA({r,pos,p}:StrategyExitContext){
 const atrStop=opt(p,"atrStopMult")>0&&pos.entryAtr>0;
 const factor=atrStop?1-clamp(p.atrStopMult*pos.entryAtr/pos.signalClose,p.stopMin||.03,p.stopMax||.08):opt(p,"stopPct")>0?1-p.stopPct:.95;
 if(r.close<r.ma20)return"收盘跌破MA20";
 if(r.close<pos.signalClose*factor)return atrStop?"跌破突破日收盘ATR止损":"跌破突破日收盘"+(+((1-factor)*100).toFixed(1))+"%";
 if(opt(p,"trailAtrMult")>0&&r.atr20>0&&pos.highClose>pos.entryPrice&&r.close<pos.highClose-p.trailAtrMult*r.atr20)return"吊灯止损(最高收盘-ATR)";
 if(pos.age>=p.noNewHighDays&&pos.noNewHigh>=p.noNewHighDays)return p.noNewHighDays+"日未创新高";
 if(pos.age>=p.maxHoldingDays)return"持有满"+p.maxHoldingDays+"日";
 return null;
}

// ---------- B: limit-up mid-cap (not runnable, kept as-is) ----------
function signalB(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,m:MarketDay,data:TrendDataSet,di:number,p:Params){
 const pd=data.dates[di-1],pm=pd?data.marketByDate.get(pd):undefined;
 if(m.highestBoard<4||m.highestBoard<(pm?.highestBoard??0)||m.limitUpCount<p.limitUpsMin||m.brokenCount/Math.max(1,m.limitUpCount+m.brokenCount)>=p.brokenRateMax)return[];
 const themes=data.themeByDate.get(m.tradeDate)||new Map<string,number>();
 const qualified=[...themes].filter(([t,n])=>n>=p.themeLimitUpsMin&&!!pd&&(data.themeByDate.get(pd)?.get(t)??0)>=p.themeLimitUpsMin);
 if(!qualified.length)return[];
 const score=(r:TrendFeature)=>{const own=data.stockThemes.get(key(m.tradeDate,r.stockCode))||[],direct=qualified.filter(([t])=>own.includes(t)).reduce((v,[,n])=>Math.max(v,n),0);return direct*r.rps60;};
 return rows.filter(r=>{const h=histOf(hist,r.stockCode),cap=r.floatMarketCap??NaN,[lo,hi]=rollingBand(h.map(x=>x.volumeRatio),.6,.95,p.vrMin,p.vrMax);
 return baseEligible(r)&&h.length>=60&&score(r)>0&&Number.isFinite(cap)&&cap>=50e8&&cap<=500e8&&r.close>r.ma20&&r.ma20>r.ma60&&r.ma20Slope10>0
 &&r.return20>=p.return20Min&&r.return20<=p.return20Max&&r.volumeRatio>=lo&&r.volumeRatio<=hi&&r.close>=r.high20Close*p.highCloseRatio
 &&![...h.slice(-5),r].some((x,i,a)=>i>0&&pct(x.close,a[i-1].close)<-.07);}).sort((a,b)=>score(b)-score(a)).slice(0,3);
}

// ---------- C: MA20 pullback ----------
function signalC(c:StrategySignalContext,p:Params){
 if(!regimeOk(c,p))return[];
 return c.rows.filter(r=>{
  const h=histOf(c.hist,r.stockCode);
  if(!baseEligible(r)||h.length<60)return false;
  const window=h.slice(-8),last=h[h.length-1];
  const pull=window.some((x,i)=>i>=2&&i<=7&&x.low>=x.ma20*p.pullbackLow&&x.low<=x.ma20*p.pullbackHigh&&x.volumeRatio<=p.pullbackVolumeMax
   &&(!on(p,"useHoldMa60")||x.close>=x.ma60)&&window.slice(i).every((day,j,arr)=>j===0||pct(day.close,arr[j-1].close)>-.07));
  return capIn(r,p.capMin??20e8,p.capMax??500e8)&&r.close>r.ma60&&r.ma20>r.ma60&&r.ma20Slope10>p.slopeMin
   &&pull&&r.close>r.open&&r.close>r.ma10&&r.close>r.ma20
   &&r.rps60>=opt(p,"rpsMin")&&r.volumeRatio>=opt(p,"confirmVolMin")&&(!on(p,"useBreakPrevHigh")||r.close>last.high);
 }).sort((a,b)=>b.rps60-a.rps60).slice(0,3);
}
function exitC({r,pos,p}:StrategyExitContext){
 if(pos.belowMa20>=2)return"连续两日跌破MA20";
 const adaptive=opt(p,"ddAtrMult")>0&&r.atr20>0,dd=adaptive?clamp(p.ddAtrMult*r.atr20/pos.highClose,p.maxDrawdown,p.ddMax||.10):p.maxDrawdown;
 if(r.close<=pos.highClose*(1-dd))return adaptive?"最高收盘回撤(ATR自适应)":"最高收盘回撤"+(+(dd*100).toFixed(1))+"%";
 if(pos.age>=p.maxHoldingDays)return"持有满"+p.maxHoldingDays+"日";
 return null;
}

// ---------- D: size-tier rotation ----------
function signalD(c:StrategySignalContext,p:Params){
 const rows=c.rows;
 if(!regimeOk(c,p))return[];
 const caps=rows.map(x=>x.floatMarketCap).filter((x):x is number=>x!==null&&Number.isFinite(x)&&x>0);
 if(!rows.length||caps.length/Math.max(1,c.activeStocks)<.5)return[];
 const q30=quantile(caps,.3),q80=quantile(caps,.8);
 const tier=(r:TrendFeature)=>r.floatMarketCap===null?null:r.floatMarketCap<=q30?"SMALL":r.floatMarketCap>=q80?"LARGE":"MID";
 const scores=["LARGE","MID","SMALL"].map(name=>{const a=rows.filter(r=>baseEligible(r)&&tier(r)===name&&r.return20!==0);return{name,a,ret:avg(a.map(x=>x.return20))};}).filter(x=>x.a.length).sort((a,b)=>b.ret-a.ret);
 if(scores.length<2||scores[0].ret<=0||scores[0].ret-scores[1].ret<p.tierGap)return[];
 return scores[0].a.filter(r=>{const h=histOf(c.hist,r.stockCode),vol=avg(h.slice(-19).map(x=>x.volumeRatio).concat([r.volumeRatio]));
 return r.rps60>=p.rpsMin&&r.close>r.ma20&&r.ma20>r.ma60&&r.drawdown20<=p.maxDrawdown&&vol>=p.volumeMin&&vol<=p.volumeMax;
 }).sort((a,b)=>b.rps60-a.rps60).slice(0,5);
}

export const trendStrategyDefinitions:Record<TrendStrategyId,TrendStrategyDefinition>={
 A_BREAKOUT_60:{schedule:"daily",select:signalA,exit:exitA,entryFilter:gapFilter},
 B_LIMITUP_MIDCAP:{schedule:"daily",select:(c,p)=>signalB(c.rows,c.hist,c.market,c.data,c.dayIndex,p),exit:({r,prev,pos,lowBoardDays})=>r.close<r.ma10?"收盘跌破MA10":pct(r.close,prev.close)<-.07&&r.volumeRatio>2?"单日跌幅超7%且VR>2":lowBoardDays>=2?"市场连板高度连续两日降至2及以下":r.close<=pos.highClose*.92?"最高收盘回撤8%":pos.age>=10?"持有满10日":null},
 C_PULLBACK_MA10:{schedule:"daily",select:signalC,exit:exitC,entryFilter:gapFilter},
 D_SIZE_RPS_ROTATION:{schedule:"weekly",select:signalD,exit:({r})=>r.close<r.ma20?"日频硬止损跌破MA20":null},
};
function ddOf(rs:number[]){let e=1,peak=1,dd=0;for(const r of rs){e*=1+r;peak=Math.max(peak,e);dd=Math.min(dd,e/peak-1);}return dd*100;}
function metrics(strategy:TrendStrategyId,trades:TrendTrade[],curve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>,dates:string[],validTradingDays:number,exposure:number,stageReturns:Map<string,number[]>,capReturns:Map<string,number[]>):TrendMetrics{
 let peak=1,dd=0;for(const x of curve){peak=Math.max(peak,x.equity);dd=Math.min(dd,x.equity/peak-1);}
 const total=curve.length?curve[curve.length-1].equity-1:0,rets=curve.map(x=>x.dailyReturn),mean=avg(rets),variance=avg(rets.map(x=>(x-mean)**2));
 const wins=trades.filter(x=>x.netReturn>0),loss=trades.filter(x=>x.netReturn<=0),enough=validTradingDays>=60&&trades.length>=20;
 const annual=enough&&total>-1?(1+total)**(252/dates.length)*100-100:null;
 const bands:[string,number,number][]=[["<50亿",0,50e8],["50-100亿",50e8,100e8],["100-300亿",100e8,300e8],["300-500亿",300e8,500e8],["500-800亿",500e8,800e8],[">800亿",800e8,Infinity]];
 const capGroups:GroupMetric[]=bands.map(([group,min,max])=>groupMetric(group,trades.filter(t=>t.floatMarketCap!==null&&t.floatMarketCap>=min&&t.floatMarketCap<max),capReturns.get(group)||[],dates.length,validTradingDays));
 capGroups.push(groupMetric("UNKNOWN",trades.filter(t=>t.floatMarketCap===null),capReturns.get("UNKNOWN")||[],dates.length,validTradingDays));
 const stages=["冰点","修复","升温","高潮","极强","UNLABELED"];
 const stageGroups=stages.map(stage=>{const a=trades.filter(t=>t.stage===stage),daily=stageReturns.get(stage)||[],ok=a.length>=20&&validTradingDays>=60,total=daily.reduce((v,r)=>v*(1+r),1)-1,ann=ok&&total>-1?((1+total)**(252/dates.length)-1)*100:null,stageDd=ok?ddOf(daily):null;return{stage,trades:a.length,winRatePct:a.length?a.filter(t=>t.netReturn>0).length/a.length*100:null,averageReturnPct:a.length?avg(a.map(t=>t.netReturn))*100:null,annualizedReturnPct:ann,maxDrawdownPct:stageDd,status:ok?"OK":"样本不足"};});
 const reasons=new Map<string,TrendTrade[]>();for(const t of trades){const a=reasons.get(t.exitReason)||[];a.push(t);reasons.set(t.exitReason,a);}
 return{strategy,startDate:dates[0]||"",endDate:dates[dates.length-1]||"",tradingDays:dates.length,validTradingDays,totalReturnPct:total*100,annualizedReturnPct:annual,
 maxDrawdownPct:enough?dd*100:null,calmar:enough&&dd<0&&annual!==null?annual/Math.abs(dd*100):null,sharpe:enough&&variance>0?mean/Math.sqrt(variance)*Math.sqrt(252):null,
 winRatePct:trades.length?wins.length/trades.length*100:null,profitLossRatio:wins.length&&loss.length?avg(wins.map(t=>t.netReturn))/Math.abs(avg(loss.map(t=>t.netReturn))):null,
 turnoverPct:dates.length?trades.reduce((s,t)=>s+t.weight*2,0)/dates.length*100:0,averageHoldingDays:trades.length?avg(trades.map(t=>t.holdingDays)):null,
 tradeCount:trades.length,exposurePct:exposure*100,status:enough?"OK":"INSUFFICIENT_DATA",marketCapGroups:capGroups,stageGroups,
 exitReasonGroups:[...reasons].map(([reason,a])=>({reason,trades:a.length,winRatePct:a.filter(t=>t.netReturn>0).length/a.length*100,averageReturnPct:avg(a.map(t=>t.netReturn))*100}))};
}
function groupMetric(group:string,a:TrendTrade[],daily:number[],days:number,validDays:number):GroupMetric{const ok=a.length>=20&&validDays>=60,dd=ok?ddOf(daily):null,total=daily.reduce((v,r)=>v*(1+r),1)-1,ann=ok&&total>-1?((1+total)**(252/days)-1)*100:null;return{group,trades:a.length,winRatePct:a.length?a.filter(t=>t.netReturn>0).length/a.length*100:null,averageReturnPct:a.length?avg(a.map(t=>t.netReturn))*100:null,maxDrawdownPct:dd,calmar:dd!==null&&dd<0&&ann!==null?ann/Math.abs(dd):null,status:ok?"OK":"样本不足"};}
export function weekKey(date:string){const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+4-(d.getUTCDay()||7));const y=new Date(Date.UTC(d.getUTCFullYear(),0,1));return String(d.getUTCFullYear())+"-"+String(Math.ceil((((d.getTime()-y.getTime())/86400000)+1)/7));}
function runCore(data:TrendDataSet,strategy:TrendStrategyId,p:Params,cfg:TrendConfig){
 const definition=trendStrategyDefinitions[strategy];
 const positions=new Map<string,Position>(),trades:TrendTrade[]=[],curve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>=[];
 const stageKeys=["冰点","修复","升温","高潮","极强","UNLABELED"],capKeys=["<50亿","50-100亿","100-300亿","300-500亿","500-800亿",">800亿","UNKNOWN"];
 const stageReturns=new Map<string,number[]>(stageKeys.map(k=>[k,[]] as [string,number[]])),capReturns=new Map<string,number[]>(capKeys.map(k=>[k,[]] as [string,number[]]));
 const stageWeights=new Map<string,number[]>(stageKeys.map(k=>[k,[]] as [string,number[]])),capWeights=new Map<string,number[]>(capKeys.map(k=>[k,[]] as [string,number[]]));
 const hist=new Map<string,TrendFeature[]>(),pending=new Set<string>();let equity=1,exposure=0,validTradingDays=0,lastWeek="",seenFourBoard=false,lowBoardDays=0;
 for(const d of data.warmupDates){for(const r of data.barsByDate.get(d)||[]){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}}
 for(let i=0;i<data.dates.length;i++){
  const date=data.dates[i],rows=data.barsByDate.get(date)||[],by=new Map(rows.map(x=>[x.stockCode,x])),prevDate=data.dates[i-1],prevRows=prevDate?data.barsByDate.get(prevDate)||[]:[],prev=new Map(prevRows.map(x=>[x.stockCode,x]));
  const cov=data.coverage.find(x=>x.tradeDate===date),m=data.marketByDate.get(date)!;let pnl=0;const byStage=new Map<string,number>(),byCap=new Map<string,number>(),byStageWeight=new Map<string,number>(),byCapWeight=new Map<string,number>();
  const addPnl=(pos:Position,value:number)=>{pnl+=value;byStage.set(pos.stage,(byStage.get(pos.stage)||0)+value);byStageWeight.set(pos.stage,(byStageWeight.get(pos.stage)||0)+pos.weight);const c=capGroupOf(pos.cap);byCap.set(c,(byCap.get(c)||0)+value);byCapWeight.set(c,(byCapWeight.get(c)||0)+pos.weight);};
  if(cov?.dataGap){pending.clear();if(positions.size)exposure++;for(const [code,pos] of positions){const r=by.get(code),pr=lastBarOf(prev,hist,code);pos.age++;if(r){if(pr)addPnl(pos,pos.weight*pct(r.close,pr.close));else addPnl(pos,0);pos.noNewHigh=r.close>pos.highClose?0:pos.noNewHigh+1;pos.highClose=Math.max(pos.highClose,r.close);pos.belowMa20=r.close<r.ma20?pos.belowMa20+1:0;}}for(const k of stageKeys){const w=byStageWeight.get(k)||0;stageReturns.get(k)!.push(w?(byStage.get(k)||0)/w:0);stageWeights.get(k)!.push(w);}for(const k of capKeys){const w=byCapWeight.get(k)||0;capReturns.get(k)!.push(w?(byCap.get(k)||0)/w:0);capWeights.get(k)!.push(w);}equity*=1+pnl;curve.push({tradeDate:date,equity,dailyReturn:pnl,validTradingDay:false});for(const r of rows){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}continue;}
  validTradingDays++;
  for(const [code,pos] of [...positions]){
   const r=by.get(code),pr=lastBarOf(prev,hist,code);
   if(!r){if(pos.entryDate!==date)pos.age++;continue;}
   if(!pr)continue;
   if(pos.pendingExit&&sellableAtOpen(r,pr.close)){
    const exit=r.open*(1-cfg.slippageRate),gross=pct(exit,pos.entryPrice);
    trades.push({strategy,stockCode:code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:date,exitPrice:exit,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason:pos.pendingExit,floatMarketCap:pos.cap});
    addPnl(pos,pos.weight*(pct(exit,pr.close)-cfg.feeRate/2));positions.delete(code);
   }else if(pos.pendingExit){addPnl(pos,pos.weight*pct(r.close,pr.close));}
   else addPnl(pos,pos.weight*pct(r.close,pr.close));
  }
  for(const code of [...pending]){pending.delete(code);if(positions.size>=cfg.maxPositions)continue;const r=by.get(code),pr=lastBarOf(prev,hist,code);if(!r||!pr||positions.has(code)||!buyableAtOpen(r,pr.close))continue;
   if(definition.entryFilter&&!definition.entryFilter({r,prev:pr,p}))continue;
   const weight=Math.min(cfg.maxWeight,cfg.maxPortfolioWeight/cfg.maxPositions),entry=r.open*(1+cfg.slippageRate),signalDate=prevDate||date,stageCandidate=data.marketByDate.get(signalDate)?.sentimentStage,stage=stageKeys.includes(stageCandidate||"")?stageCandidate!:"UNLABELED";
   positions.set(code,{code,name:r.stockName,signalDate,stage,entryDate:date,entryPrice:entry,signalClose:pr.close,weight,cap:r.floatMarketCap,highClose:r.close,age:1,noNewHigh:0,belowMa20:0,pendingExit:null,entryAtr:pr.atr20});
   addPnl(positions.get(code)!,weight*(pct(r.close,entry)-cfg.feeRate/2));
  }
  for(const [code,pos] of positions){const r=by.get(code),pr=lastBarOf(prev,hist,code);if(!r||!pr||pos.entryDate===date)continue;pos.age++;pos.noNewHigh=r.close>pos.highClose?0:pos.noNewHigh+1;pos.highClose=Math.max(pos.highClose,r.close);pos.belowMa20=r.close<r.ma20?pos.belowMa20+1:0;}
  if(m.highestBoard>=4)seenFourBoard=true;if(seenFourBoard&&m.highestBoard<=2)lowBoardDays++;else lowBoardDays=0;
  for(const [code,pos] of positions){const r=by.get(code),pr=lastBarOf(prev,hist,code);if(!r||!pr||pos.pendingExit)continue;const why=definition.exit({r,prev:pr,pos,lowBoardDays,p});if(why){pos.pendingExit=why;}}
  const next=data.dates[i+1];
  if(next){
   const context:StrategySignalContext={rows,hist,market:m,data,dayIndex:i,activeStocks:cov?.activeStocks??rows.length};
   if(definition.schedule==="weekly"){const wk=weekKey(date);if(wk!==weekKey(next)&&wk!==lastWeek){const picks=definition.select(context,p),want=new Set(picks.map(x=>x.stockCode));for(const [code,pos] of positions)if(!want.has(code)&&pos.age>=5){pos.pendingExit="周频风格轮动调仓";}for(const r of picks)if(!positions.has(r.stockCode))pending.add(r.stockCode);lastWeek=wk;}}
   else{const picks=definition.select(context,p);for(const r of picks){if(positions.size+pending.size>=cfg.maxPositions)break;if(!positions.has(r.stockCode))pending.add(r.stockCode);}}
  }
  if(positions.size)exposure++;equity*=1+pnl;curve.push({tradeDate:date,equity,dailyReturn:pnl,validTradingDay:true});for(const k of stageKeys){const w=byStageWeight.get(k)||0;stageReturns.get(k)!.push(w?(byStage.get(k)||0)/w:0);stageWeights.get(k)!.push(w);}for(const k of capKeys){const w=byCapWeight.get(k)||0;capReturns.get(k)!.push(w?(byCap.get(k)||0)/w:0);capWeights.get(k)!.push(w);}
  for(const r of rows){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}
 }
 const last=data.dates[data.dates.length-1],end=data.barsByDate.get(last)||[],lastIndex=curve.length-1;
 for(const pos of positions.values()){const r=end.find(x=>x.stockCode===pos.code)||hist.get(pos.code)?.[hist.get(pos.code)!.length-1];if(!r)continue;const gross=pct(r.close,pos.entryPrice),exitReason=r.tradeDate===last?"样本期末按收盘估值":"样本期末最近可用收盘估值";trades.push({strategy,stockCode:pos.code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:last,exitPrice:r.close,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason,floatMarketCap:pos.cap});
  if(lastIndex>=0){const feeImpact=pos.weight*cfg.feeRate/2,previousEquity=lastIndex>0?curve[lastIndex-1].equity:1;curve[lastIndex].equity*=1-feeImpact;curve[lastIndex].dailyReturn=curve[lastIndex].equity/previousEquity-1;const stageWeight=stageWeights.get(pos.stage)?.[lastIndex]||0;if(stageWeight>0)stageReturns.get(pos.stage)![lastIndex]-=feeImpact/stageWeight;const capKey=capGroupOf(pos.cap),capWeight=capWeights.get(capKey)?.[lastIndex]||0;if(capWeight>0)capReturns.get(capKey)![lastIndex]-=feeImpact/capWeight;}
 }
 return{trades,curve,validTradingDays,exposure:data.dates.length?exposure/data.dates.length:0,stageReturns,capReturns};
}
/**
 * capFallback (tomorrow picks only, never the backtest): when DailyStock has no cap for a bar, estimate it
 * from the stock's last known cap scaled by close price (float shares rarely move), within 60 bars.
 */
export interface LoadTrendOptions{
 /** Estimate missing float caps by price-scaling the nearest known cap (forward <=60 bars, backward <=250 bars); flagged capEstimated. */
 capFallback?:boolean;
 /** Max bars a cap may be back-filled before the first known cap (default 250). Historical windows need more. */
 capBackfillMaxBars?:number;
 /** Run the standard 220+80-day window ending on this date (YYYY-MM-DD) instead of the latest data. Enables multi-regime validation. */
 endDate?:string;
 /** 协作式让出钩子：注入后 loadTrendData 的重 CPU 循环（整理日线/生成特征/题材合并/覆盖度）分块让出事件循环，
  *  供 /picks 后台作业使用；不注入时与旧同步路径完全一致。 */
 coop?:TrendCoop;
}
export async function loadTrendData(opts:LoadTrendOptions={}):Promise<TrendDataSet>{
 // Read 420 calendar days to calculate the 120-day listing-age gate; OHLCV/features use only the last 300 days of the window.
 // Default: latest DailyMarket calendar (unchanged). With endDate: DailyBarAll is the calendar source (it holds ~5 years,
 // DailyMarket may not), and DailyMarket/Sentiment rows are optional per day.
 const endDate=opts.endDate;
 const coop=opts.coop;
 let coopYieldAt=Date.now();
 const markets=endDate
  ?await db.dailyMarket.findMany({where:{tradeDate:{lte:endDate}},select:{tradeDate:true,limitUpCount:true,brokenCount:true},orderBy:{tradeDate:"desc"},take:420})
  :await db.dailyMarket.findMany({select:{tradeDate:true,limitUpCount:true,brokenCount:true},orderBy:{tradeDate:"desc"},take:420});
 const barCalendar=endDate?(await db.$queryRawUnsafe<Array<{d:string}>>('SELECT DISTINCT "tradeDate" AS d FROM "DailyBarAll" WHERE "tradeDate" <= $1 ORDER BY 1 DESC LIMIT 420',endDate)).map(x=>String(x.d).slice(0,10)):null;
 const allCalendar=(barCalendar??markets.map(x=>x.tradeDate)).sort(),cal=allCalendar.slice(-300),fromDate=cal[0]??"9999-12-31",toDate=endDate??"9999-12-31";
 // DailyBarAll schema is OHLCV + amount only; floatMarketCap comes solely from DailyStock.
 const [bars,basics,dailyStocks,sentiments,limitUps,concepts]=await Promise.all([
  db.$queryRawUnsafe<Array<{tradeDate:string;stockCode:string;open:number;high:number;low:number;close:number;volume:number;amount:number}>>(
   'SELECT "tradeDate","stockCode","open","high","low","close","volume","amount" FROM "DailyBarAll" WHERE "tradeDate" >= $1 AND "tradeDate" <= $2 ORDER BY "tradeDate","stockCode"',fromDate,toDate),
  db.stockBasic.findMany({select:{stockCode:true,stockName:true,listingDate:true,status:true}}),
  db.dailyStock.findMany({where:{tradeDate:{gte:fromDate,lte:toDate}},select:{tradeDate:true,stockCode:true,floatMarketCap:true,fieldVersion:true}}),
  db.sentimentDaily.findMany({where:{tradeDate:{gte:fromDate,lte:toDate}},select:{tradeDate:true,highestBoard:true,sentimentStage:true,sentimentTemperature:true}}),
  db.limitUp.findMany({where:{tradeDate:{gte:fromDate,lte:toDate}},select:{tradeDate:true,stockCode:true,boardCount:true,themes:true}}),
  db.dailyConcept.findMany({where:{kind:"theme",tradeDate:{gte:fromDate,lte:toDate}},select:{tradeDate:true,conceptName:true,limitUpCount:true,members:true}}),
 ]);
 const basic=new Map(basics.map(x=>[x.stockCode,x])),caps=new Map(dailyStocks.map(x=>[key(x.tradeDate,x.stockCode),x.floatMarketCap]));
 const stockThemes=new Map<string,string[]>();for(const x of limitUps){let ts:string[]=[];try{const parsed=x.themes?JSON.parse(x.themes):[];ts=Array.isArray(parsed)?parsed.filter((t):t is string=>typeof t==="string"):[];}catch{}if(ts.length)stockThemes.set(key(x.tradeDate,x.stockCode),ts);}
 const calendarIndex=new Map(allCalendar.map((d,i)=>[d,i]));
 const listingIndex=new Map(basics.map(b=>[b.stockCode,b.listingDate?allCalendar.findIndex(d=>d>=b.listingDate!):-1]));
 const lastCap=new Map<string,{cap:number;close:number;n:number}>();
 const age=new Map<string,number>();
 const raw:TrendBar[]=[];
 for(let bi=0;bi<bars.length;bi++){
  const x=bars[bi];const d=String(x.tradeDate).slice(0,10),b=basic.get(x.stockCode),fallback=(age.get(x.stockCode)||0)+1;age.set(x.stockCode,fallback);const start=listingIndex.get(x.stockCode)??-1,n=start>=0?(calendarIndex.get(d)??-1)-start+1:fallback;const name=b?.stockName||x.stockCode;
  let cap=caps.get(key(d,x.stockCode))??null,capEstimated=false;
  if(opts.capFallback){const lc=lastCap.get(x.stockCode);if(cap!==null&&Number(cap)>0)lastCap.set(x.stockCode,{cap:Number(cap),close:Number(x.close),n:0});else if(lc&&lc.n<60&&lc.close>0){lc.n++;cap=lc.cap*Number(x.close)/lc.close;capEstimated=true;}}
  raw.push({capEstimated,tradeDate:d,stockCode:x.stockCode,open:Number(x.open),high:Number(x.high),low:Number(x.low),close:Number(x.close),volume:Number(x.volume),amount:Number(x.amount),floatMarketCap:cap===null?null:Number(cap),stockName:name,listingDate:b?.listingDate??null,status:b?.status??"unknown",isSt:/ST|退市|摘牌/i.test(name),isSuspended:!Number.isFinite(Number(x.volume))||Number(x.volume)<=0,limitRate:limitRate(x.stockCode,name),tradingAge:n});
  // 每 ~16384 根让出一次：本循环对 ~162 万根日线是秒级 CPU 块，不切会把事件循环冻住。
  if(coop&&(bi&0x3FFF)===0x3FFF)await coop.yield();
 }
 coop?.progress?.("生成技术特征",0.1);
 if(opts.capFallback){
  // Backward pass: bars before a stock's first known cap take the next known cap scaled by price (<=250 bars).
  const nextCap=new Map<string,{cap:number;close:number;n:number}>();
  for(let k=raw.length-1;k>=0;k--){const b=raw[k],nc=nextCap.get(b.stockCode);
   if(b.floatMarketCap!==null&&b.floatMarketCap>0&&!b.capEstimated)nextCap.set(b.stockCode,{cap:b.floatMarketCap,close:b.close,n:0});
   else if(b.floatMarketCap===null&&nc&&nc.n<(opts.capBackfillMaxBars??250)&&nc.close>0){nc.n++;b.floatMarketCap=nc.cap*b.close/nc.close;b.capEstimated=true;}
   if(coop&&(k&0x3FFF)===0x3FFF)await coop.yield();}
 }
 const active=basics.filter(x=>x.status==="active"&&!/ST|退市|摘牌/i.test(x.stockName)).length;
 // Historical windows: today's active count overstates the universe years ago, so count stocks already listed on each day.
 const listedSorted=basics.filter(x=>x.status==="active"&&!/ST|退市|摘牌/i.test(x.stockName)).map(x=>x.listingDate??"").sort();
 const activeOn=(d:string)=>{if(!endDate)return active;let lo=0,hi=listedSorted.length;while(lo<hi){const m=(lo+hi)>>1;if(listedSorted[m]<=d)lo=m+1;else hi=m;}return lo;};
 const set=new Set(cal);
 const valid:TrendBar[]=[];
 for(let vi=0;vi<raw.length;vi++){const x=raw[vi];if(set.has(x.tradeDate)&&x.status==="active"&&!x.isSt&&validBar(x))valid.push(x);if(coop&&(vi&0xFFFF)===0xFFFF)await coop.yield();}
 coop?.progress?.("生成技术特征",0.15);
 // coop 注入时：特征计算用可让出版（同一套 buildFeaturesStock / rpsRows，结果与同步版逐字段一致），
 // 子进度重映射到 loadTrendData 总进度的 0.15→0.60 区间。
 const featCoop=coop&&{yield:coop.yield,progress:(s:string,r:number)=>coop.progress?.("生成技术特征",0.15+0.45*Math.min(1,Math.max(0,r)))};
 const barsAll=featCoop?await buildFeaturesAsync(valid,featCoop):buildFeatures(valid),sent=new Map(sentiments.map(x=>[x.tradeDate,x]));
 const market=new Map<string,MarketDay>();for(const x of markets)if(set.has(x.tradeDate)){const s=sent.get(x.tradeDate);market.set(x.tradeDate,{tradeDate:x.tradeDate,limitUpCount:x.limitUpCount,brokenCount:x.brokenCount,highestBoard:s?.highestBoard??0,breadthAboveMa20:0,sentimentStage:s?.sentimentStage??null,sentimentTemperature:s?.sentimentTemperature??null});}
 // Days without a DailyMarket row (historical windows) still need a market record for the engine.
 for(const d of cal)if(!market.has(d)){const s=sent.get(d);market.set(d,{tradeDate:d,limitUpCount:0,brokenCount:0,highestBoard:s?.highestBoard??0,breadthAboveMa20:0,sentimentStage:s?.sentimentStage??null,sentimentTemperature:s?.sentimentTemperature??null});}
 for(const [d,rs] of barsAll){const m=market.get(d);if(m)m.breadthAboveMa20=rs.length?rs.filter(x=>x.close>x.ma20).length/rs.length:0;}
 const themes=new Map<string,Map<string,number>>();for(const x of limitUps){if(!set.has(x.tradeDate))continue;let ts:string[]=[];try{const parsed=x.themes?JSON.parse(x.themes):[];ts=Array.isArray(parsed)?parsed.filter((t):t is string=>typeof t==="string"):[];}catch{}const a=themes.get(x.tradeDate)||new Map<string,number>();for(const t of ts)a.set(t,(a.get(t)||0)+1);themes.set(x.tradeDate,a);}
 for(const x of concepts){if(!set.has(x.tradeDate))continue;const a=themes.get(x.tradeDate)||new Map<string,number>();if(!a.has(x.conceptName))a.set(x.conceptName,x.limitUpCount);themes.set(x.tradeDate,a);let members:Array<{code?:string;stockCode?:string}>=[];try{const parsed=x.members?JSON.parse(x.members):[];members=Array.isArray(parsed)?parsed.filter((m):m is {code?:string;stockCode?:string}=>!!m&&typeof m==="object"):[];}catch{}for(const member of members){const code=member.code||member.stockCode;if(!code)continue;const k=key(x.tradeDate,code),tags=stockThemes.get(k)||[];if(!tags.includes(x.conceptName))tags.push(x.conceptName);stockThemes.set(k,tags);}
  if(coop&&Date.now()-coopYieldAt>=FEATURE_YIELD_MS){await coop.yield();coopYieldAt=Date.now();}}
 // Full-market theme membership (B): as-of the latest snapshot ≤ day, merged into stockThemes for every stock with a bar.
 const snapshots=await loadThemeSnapshots(toDate),resolver=themeResolver(snapshots),approxDates=new Set(snapshots.filter(x=>x.approx).map(x=>x.date));
 let universeDays=0,approxDays=0;const windowSet=new Set(cal.slice(-220));
 coop?.progress?.("合并题材快照",0.62);
 for(const d of cal){const byCode=resolver.themesByCode(d);if(!byCode)continue;if(windowSet.has(d)){universeDays++;if(approxDates.has(resolver.snapshotFor(d)!))approxDays++;}
  for(const r of barsAll.get(d)||[]){const ts=byCode.get(r.stockCode);if(!ts?.length)continue;const k=key(d,r.stockCode),old=stockThemes.get(k);stockThemes.set(k,old?[...new Set([...old,...ts])]:ts);}
  if(coop&&Date.now()-coopYieldAt>=FEATURE_YIELD_MS){await coop.yield();coopYieldAt=Date.now();}}
 coop?.progress?.("统计覆盖度",0.78);
 const coverage:CoverageDay[]=[];
 for(const d of cal){const rs=barsAll.get(d)||[],cap=rs.filter(x=>x.floatMarketCap!==null&&Number.isFinite(x.floatMarketCap)&&x.floatMarketCap>0).length,theme=rs.filter(x=>(stockThemes.get(key(d,x.stockCode))||[]).length>0).length,act=activeOn(d),barCoverage=act?rs.length/act:0,capCoverage=act?cap/act:0;
  coverage.push({tradeDate:d,activeStocks:act,barStocks:rs.length,capStocks:cap,themeStocks:theme,stageAvailable:!!sent.get(d)?.sentimentStage,barCoverage,capCoverage,dataGap:barCoverage<.9||capCoverage<.9});
  if(coop&&Date.now()-coopYieldAt>=FEATURE_YIELD_MS){await coop.yield();coopYieldAt=Date.now();}}
 const warmupDates=cal.slice(-300,-220),dates=cal.slice(-220),dateSet=new Set(dates);
 return{barsByDate:barsAll,dates,warmupDates,marketByDate:market,themeByDate:themes,stockThemes,coverage:coverage.filter(x=>dateSet.has(x.tradeDate)),asOf:dates[dates.length-1]||"",fieldVersions:[...new Set(dailyStocks.map(x=>(x as any).fieldVersion).filter(Boolean))],
  themeUniverse:{days:universeDays,approxDays,firstSnapshot:snapshots[0]?.date??null,lastSnapshot:snapshots[snapshots.length-1]?.date??null}};
}
export function assertBacktestCoverage(coverage:CoverageDay[]){
 const active=coverage.reduce((n,x)=>n+x.activeStocks,0),bars=coverage.reduce((n,x)=>n+x.barStocks,0),caps=coverage.reduce((n,x)=>n+x.capStocks,0);
 const barRate=active?bars/active:0,capRate=active?caps/active:0;
 if(barRate<.9||capRate<.9){
  const gaps=coverage.filter(x=>x.dataGap),sample=gaps.slice(0,5).map(x=>`${x.tradeDate}(bar=${(x.barCoverage*100).toFixed(1)}%,cap=${(x.capCoverage*100).toFixed(1)}%)`).join(", ");
  throw new Error(`趋势回测已阻断：当前库不可产出收益结论。全窗口加权覆盖率不足90%（日线 ${(barRate*100).toFixed(1)}%，市值 ${(capRate*100).toFixed(1)}%；dataGap ${gaps.length}/${coverage.length}日）。该阻断/零交易不得解释为策略表现；当前代码库没有可用的历史全市场流通市值数据源，需先补齐可信历史市值后再评估。示例：${sample||"无可用覆盖记录"}`);
 }
}
/**
 * Strategy-specific data gates. B excludes limit-up stocks, so it needs full-market theme membership
 * (DailyConcept kind=theme_universe, written by scripts/collect-theme-membership.ts) on ≥90% of window days.
 * The message keeps the STRATEGY_NOT_IMPLEMENTED token so CLI status classification is unchanged.
 */
export function assertStrategyData(data:TrendDataSet,strategy:TrendStrategyId){
 if(strategy!=="B_LIMITUP_MIDCAP")return;
 const u=data.themeUniverse,need=Math.ceil(data.dates.length*.9);
 if(!u||u.days<need)throw new Error(`STRATEGY_NOT_IMPLEMENTED: B_LIMITUP_MIDCAP needs full-market theme membership on ≥90% of window days (have ${u?.days??0}/${data.dates.length}; first snapshot ${u?.firstSnapshot??"none"}). Run: bun scripts/collect-theme-membership.ts [--backfill-since <window start>]. Do not interpret zero candidates/trades as no signal.`);
}
export async function runTrendBacktest(strategy:TrendStrategyId,overrides:Partial<Params>={},config:Partial<TrendConfig>={}):Promise<TrendBacktestResult>{
 const data=await loadTrendData();assertBacktestCoverage(data.coverage);assertStrategyData(data,strategy);
 return runTrendBacktestOnData(data,strategy,overrides,config);
}
/** Pure (DB-free) entry point: same computation as runTrendBacktest on an already-loaded data set. */
export function runTrendBacktestOnData(data:TrendDataSet,strategy:TrendStrategyId,overrides:Partial<Params>={},config:Partial<TrendConfig>={}):TrendBacktestResult{
 const capRate=data.coverage.reduce((n,x)=>n+x.capStocks,0)/Math.max(1,data.coverage.reduce((n,x)=>n+x.activeStocks,0));
 const cfg={...DEFAULT_CONFIG,...config},params=resolveParams(strategy,overrides);
 const base=runCore(data,strategy,params,cfg),regimes=marketRegimeByDate(data),toMetrics=(r:ReturnType<typeof runCore>)=>metrics(strategy,r.trades,r.curve,data.dates,r.validTradingDays,r.exposure,r.stageReturns,r.capReturns);
 const sensitivity:TrendBacktestResult["sensitivity"]=[];for(const [name,value]of Object.entries(params)){if(!Number.isFinite(value)||value===0||isSwitchParam(name))continue;
  const lo=runCore(data,strategy,{...params,[name]:value*.8},cfg),hi=runCore(data,strategy,{...params,[name]:value*1.2},cfg);
  sensitivity.push({parameter:name,base:value,minus20:toMetrics(lo),plus20:toMetrics(hi)});}
 const frictionSensitivity:TrendBacktestResult["frictionSensitivity"]=[];for(const feeRate of [.0015,.002,.003])for(const slippageRate of [0,.0005,.001]){
  const r=runCore(data,strategy,params,{...cfg,feeRate,slippageRate});frictionSensitivity.push({feeRate,slippageRate,metrics:toMetrics(r)});}
 const regimeGroups:RegimeGroup[]=(["牛","震荡","熊"] as const).map(regime=>{
  const rets=base.curve.filter(x=>regimes.get(x.tradeDate)===regime).map(x=>x.dailyReturn),days=rets.length,total=rets.reduce((v,r)=>v*(1+r),1)-1;
  const tr=base.trades.filter(t=>regimes.get(t.signalDate)===regime),ok=days>=40&&tr.length>=10;
  return{regime,days,totalReturnPct:total*100,annualizedReturnPct:days>=40&&total>-1?((1+total)**(252/days)-1)*100:null,maxDrawdownPct:days?ddOf(rets):null,
   trades:tr.length,winRatePct:tr.length?tr.filter(t=>t.netReturn>0).length/tr.length*100:null,averageReturnPct:tr.length?avg(tr.map(t=>t.netReturn))*100:null,status:ok?"OK":"样本不足"};});
 return{strategy,metrics:toMetrics(base),trades:base.trades,equityCurve:base.curve,sensitivity,frictionSensitivity,coverage:data.coverage,asOf:data.asOf,fieldVersions:data.fieldVersions,
 regimeGroups,regimeDefinition:"市场阶段按全市场个股 60 日收益的横截面中位数划分（等权代理，库内无指数日线）：≥+8% 牛，≤-8% 熊，其余震荡。日收益按交易日归类，交易按信号日归类；天数<40 或交易<10 标记样本不足。",notes:[
  "最近220个交易日统计，之前80个交易日仅预热；交易日历取DailyMarket。",
  "策略按2026-11-29候选清单执行：A不叠加市场宽度/振幅门槛；C以MA20±2%为回踩区间、缩量阈值0.7，确认日收阳并站回MA10/MA20；D按方案§2.4分档。",
  "DailyBarAll仅读取OHLCV/amount；市值仅回退DailyStock.floatMarketCap，NULL不估算；IntradaySnap不参与成交价。",
  `历史流通市值覆盖率为${(capRate*100).toFixed(1)}%，${capRate>=.9?"达到90%启动阈值；仍需留意单日覆盖缺口。":"低于90%启动阈值；本次运行应被启动预检阻断，不能形成收益结论。"}`,
  "上市年龄优先按StockBasic.listingDate映射到DailyMarket交易日历；listingDate缺失时按该股可用日线计数，上市不足120交易日剔除；ST/退市、停牌、一字板及涨跌停不可成交。",
  "T+1成交只按开盘价与理论涨跌停价判断；开盘可成交、盘中随后触板仍按开盘成交。前复权数据在除权除息日可能使理论限价估算偏离真实限价。",
  "前复权开盘价是T+1成交价近似，不是真实历史成交价；成本往返0.15%/0.20%及高压0.30%，滑点0/5/10bp。",
  "有效交易日不足60或交易笔数不足20时，年化/MDD/Calmar标记数据不足。",
  "D为周频整组调仓，其余日频；待退出仓位在停牌/缺少日线时继续持有，复牌后仅在开盘可卖时按开盘价退出；不会按停牌前收盘价伪造成交。此类仓位在实际可卖出前持续占用一个组合仓位并计入5仓上限，可能长期阻挡新信号；不设置虚构的超时成交或自动释放仓位。样本期末仍未成交的仓位单独标记为最近可用收盘估值。",
  "当前StockBasic.status为当前状态而非历史状态，无法恢复历史退市股，存在幸存者偏差；报告不得将样本称为无幸存者偏差。",
  ...(strategy==="B_LIMITUP_MIDCAP"&&data.themeUniverse?[`B的非涨停股题材归属取自全市场题材快照（规则 matchThemes(名称,行业)，与 LimitUp.themes 同口径）：窗口内 ${data.themeUniverse.days} 日有快照，其中 ${data.themeUniverse.approxDays} 日用的是近似历史快照（今天的名称/行业/规则代表过去，存在前视偏差）。`]:[]),
  "Sharpe使用与净值曲线完全相同的全部交易日收益（包括dataGap日的持仓盯市变化）；有效交易日门槛仍只统计非dataGap日。",
 ]};
}
