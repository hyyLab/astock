import { db } from "@/lib/db";

export type TrendStrategyId = "A_BREAKOUT_60" | "B_LIMITUP_MIDCAP" | "C_PULLBACK_MA10" | "D_SIZE_RPS_ROTATION";
type Params = Record<string, number>;
export interface TrendBar {
  tradeDate:string; stockCode:string; open:number; high:number; low:number; close:number; volume:number;
  amount:number|null; floatMarketCap:number|null; stockName:string; listingDate:string|null;
  status:string; isSt:boolean; isSuspended:boolean; limitRate:number; tradingAge:number;
}
export interface TrendFeature extends TrendBar {
  ma10:number; ma20:number; ma60:number; ma20Slope10:number; ma60Slope10:number;
  volumeRatio:number; rps60:number; return5:number; return20:number; return60:number;
  amplitude20:number; high20Close:number; high60:number; low20:number; drawdown20:number;
  isOneWord:boolean; isLimitUp:boolean; isLimitDown:boolean;
}
export interface MarketDay { tradeDate:string; limitUpCount:number; brokenCount:number; highestBoard:number; breadthAboveMa20:number; sentimentStage:string|null }
export interface CoverageDay {
  tradeDate:string; activeStocks:number; barStocks:number; capStocks:number; themeStocks:number;
  stageAvailable:boolean; barCoverage:number; capCoverage:number; dataGap:boolean;
}
export interface TrendDataSet {
  barsByDate:Map<string,TrendFeature[]>; dates:string[]; marketByDate:Map<string,MarketDay>;
  themeByDate:Map<string,Map<string,number>>; stockThemes:Map<string,string[]>;
  coverage:CoverageDay[]; warmupDates:string[]; asOf:string; fieldVersions:string[];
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
export interface TrendConfig { initialCapital:number; feeRate:number; slippageRate:number; maxPositions:number; maxWeight:number; maxPortfolioWeight:number; maxPendingExitDays:number }
export interface TrendBacktestResult {
  strategy:TrendStrategyId; metrics:TrendMetrics; trades:TrendTrade[];
  equityCurve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>;
  sensitivity:Array<{parameter:string;base:number;minus20:TrendMetrics;plus20:TrendMetrics}>;
  frictionSensitivity:Array<{feeRate:number;slippageRate:number;metrics:TrendMetrics}>;
  coverage:CoverageDay[]; notes:string[]; asOf:string; fieldVersions:string[];
}
type Position={
  code:string;name:string;signalDate:string;stage:string;entryDate:string;entryPrice:number;signalClose:number;
  weight:number;cap:number|null;highClose:number;age:number;noNewHigh:number;belowMa20:number;
  pendingExit:string|null;pendingAge:number;
};
type StrategySignalContext={rows:TrendFeature[];hist:Map<string,TrendFeature[]>;market:MarketDay;data:TrendDataSet;dayIndex:number;activeStocks:number};
type StrategyExitContext={r:TrendFeature;prev:TrendFeature;pos:Position;lowBoardDays:number;p:Params};
export interface TrendStrategyDefinition {
  schedule:"daily"|"weekly";
  select:(context:StrategySignalContext,params:Params)=>TrendFeature[];
  exit:(context:StrategyExitContext)=>string|null;
}
const DEFAULT_CONFIG:TrendConfig={initialCapital:1_000_000,feeRate:.0015,slippageRate:0,maxPositions:5,maxWeight:.1,maxPortfolioWeight:.5,maxPendingExitDays:2};
export const trendStrategyDefaults:Record<TrendStrategyId,Params>={
  A_BREAKOUT_60:{breakoutMax:1.03,dayReturnMax:.095,vrMin:1.5,vrMax:4},
  B_LIMITUP_MIDCAP:{limitUpsMin:30,brokenRateMax:.30,themeLimitUpsMin:3,return20Min:.10,return20Max:.45,vrMin:1.2,vrMax:3.5,highCloseRatio:.92},
  C_PULLBACK_MA10:{slopeMin:0,pullbackLow:.98,pullbackHigh:1.02,pullbackVolumeMax:.7,maxDrawdown:.07,maxHoldingDays:20},
  D_SIZE_RPS_ROTATION:{rpsMin:.8,tierGap:.03,maxDrawdown:.12,volumeMin:.8,volumeMax:2.5},
};
const pct=(a:number,b:number)=>b>0?a/b-1:0;
const avg=(a:number[])=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const quantile=(xs:number[],q:number)=>{const a=xs.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return NaN;const p=Math.max(0,Math.min(1,q))*(a.length-1),i=Math.floor(p);return a[i]+(a[Math.ceil(p)]-a[i])*(p-i);};
const key=(d:string,c:string)=>d+"|"+c;
function limitRate(code:string,name:string){if(/ST/i.test(name))return .05;const digits=code.replace(/\D/g,"");if(/^(4|8|92)/.test(digits))return .30;if(/^(688|689|300|301)/.test(digits))return .20;return .10;}
function validBar(b:TrendBar){return [b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.open>0&&b.high>0&&b.low>0&&b.close>0&&b.volume>0;}
function rollingBand(a:number[],lo:number,hi:number,fl:number,fh:number){const x=a.filter(Number.isFinite).slice(-60);return x.length>=20?[quantile(x,lo),quantile(x,hi)] as const:[fl,fh] as const;}
function buildFeatures(bars:TrendBar[]){
  const groups=new Map<string,TrendBar[]>();for(const b of bars){const a=groups.get(b.stockCode)||[];a.push(b);groups.set(b.stockCode,a);}
  const out=new Map<string,TrendFeature[]>();
  for(const rows of groups.values()){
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
        isOneWord:Math.abs(b.high-b.low)<1e-6,isLimitUp:Math.abs(b.close-prev*(1+b.limitRate))<=.01,
        isLimitDown:Math.abs(b.close-prev*(1-b.limitRate))<=.01};
      const a=out.get(b.tradeDate)||[];a.push(f);out.set(b.tradeDate,a);
    }
  }
  for(const rows of out.values()){const all=rows.filter(x=>x.tradingAge>=61&&x.return60!==0).map(x=>x.return60);for(const r of rows){let n=0;for(const x of all)if(x<=r.return60)n++;r.rps60=all.length&&r.tradingAge>=61&&r.return60!==0?n/all.length:0;}}
  return out;
}
const baseEligible=(r:TrendFeature)=>r.status==="active"&&!r.isSt&&r.tradingAge>=120&&!r.isSuspended&&!r.isOneWord&&!r.isLimitUp&&!r.isLimitDown;
function buyable(r:TrendFeature,prev:number){return !r.isSuspended&&!r.isOneWord&&Math.abs(r.open-prev*(1+r.limitRate))>.01;}
function sellable(r:TrendFeature,prev:number){return !r.isSuspended&&!r.isOneWord&&Math.abs(r.open-prev*(1-r.limitRate))>.011;}
function signalA(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,p:Params){
 return rows.filter(r=>{const h=hist.get(r.stockCode)||[],prior=h.slice(-60),hi=prior.length===60?Math.max(...prior.map(x=>x.high)):0;
 const [lo,up]=rollingBand(prior.map(x=>x.volumeRatio),.6,.95,p.vrMin,p.vrMax),cap=r.floatMarketCap??NaN;
 return baseEligible(r)&&prior.length===60&&r.close/hi>1&&r.close/hi<=p.breakoutMax&&pct(r.close,prior[prior.length-1].close)<p.dayReturnMax
 &&r.volumeRatio>=lo&&r.volumeRatio<=up&&r.ma20>r.ma60&&r.close>r.ma20
 &&Number.isFinite(cap)&&cap>=50e8&&cap<=800e8;}).sort((a,b)=>b.rps60-a.rps60);
}
function signalB(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,m:MarketDay,data:TrendDataSet,di:number,p:Params){
 const pd=data.dates[di-1],pm=pd?data.marketByDate.get(pd):undefined;
 if(m.highestBoard<4||m.highestBoard<(pm?.highestBoard??0)||m.limitUpCount<p.limitUpsMin||m.brokenCount/Math.max(1,m.limitUpCount+m.brokenCount)>=p.brokenRateMax)return[];
 const themes=data.themeByDate.get(m.tradeDate)||new Map<string,number>();
 const qualified=[...themes].filter(([t,n])=>!t.startsWith("__RET5_")&&n>=p.themeLimitUpsMin&&!!pd&&(data.themeByDate.get(pd)?.get(t)??0)>=p.themeLimitUpsMin);
 if(!qualified.length)return[];
 const score=(r:TrendFeature)=>{const own=data.stockThemes.get(key(m.tradeDate,r.stockCode))||[],direct=qualified.filter(([t])=>own.includes(t)).reduce((v,[,n])=>Math.max(v,n),0),bucket="__RET5_"+String(Math.floor((r.return5+.2)/.05));return (direct>0?direct:(themes.get(bucket)||0))*r.rps60;};
 return rows.filter(r=>{const h=hist.get(r.stockCode)||[],cap=r.floatMarketCap??NaN,[lo,hi]=rollingBand(h.map(x=>x.volumeRatio),.6,.95,p.vrMin,p.vrMax);
 return baseEligible(r)&&h.length>=60&&score(r)>0&&Number.isFinite(cap)&&cap>=50e8&&cap<=500e8&&r.close>r.ma20&&r.ma20>r.ma60&&r.ma20Slope10>0
 &&r.return20>=p.return20Min&&r.return20<=p.return20Max&&r.volumeRatio>=lo&&r.volumeRatio<=hi&&r.close>=r.high20Close*p.highCloseRatio
 &&![...h.slice(-5),r].some((x,i,a)=>i>0&&pct(x.close,a[i-1].close)<-.07);}).sort((a,b)=>score(b)-score(a)).slice(0,3);
}
function signalC(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,p:Params){
 return rows.filter(r=>{const h=hist.get(r.stockCode)||[],cap=r.floatMarketCap??NaN,window=h.slice(-8);
 const pull=window.some((x,i)=>i>=2&&i<=7&&x.low>=x.ma20*p.pullbackLow&&x.low<=x.ma20*p.pullbackHigh&&x.volumeRatio<=p.pullbackVolumeMax&&window.slice(i).every((day,j,arr)=>j===0||pct(day.close,arr[j-1].close)>-.07));
 return baseEligible(r)&&h.length>=60&&Number.isFinite(cap)&&cap>=30e8&&cap<=500e8&&r.close>r.ma60&&r.ma20>r.ma60&&r.ma20Slope10>p.slopeMin
 &&pull&&r.close>r.open&&r.close>r.ma10&&r.close>r.ma20;
 }).sort((a,b)=>b.rps60-a.rps60).slice(0,3);
}
function signalD(rows:TrendFeature[],hist:Map<string,TrendFeature[]>,p:Params,activeStocks:number){
 const caps=rows.map(x=>x.floatMarketCap).filter((x):x is number=>x!==null&&Number.isFinite(x)&&x>0);
 if(!rows.length||caps.length/Math.max(1,activeStocks)<.5)return[];
 const q30=quantile(caps,.3),q80=quantile(caps,.8);
 const tier=(r:TrendFeature)=>r.floatMarketCap===null?null:r.floatMarketCap<=q30?"SMALL":r.floatMarketCap>=q80?"LARGE":"MID";
 const scores=["LARGE","MID","SMALL"].map(name=>{const a=rows.filter(r=>baseEligible(r)&&tier(r)===name&&r.return20!==0);return{name,a,ret:avg(a.map(x=>x.return20))};}).filter(x=>x.a.length).sort((a,b)=>b.ret-a.ret);
 if(scores.length<2||scores[0].ret<=0||scores[0].ret-scores[1].ret<p.tierGap)return[];
 return scores[0].a.filter(r=>{const h=hist.get(r.stockCode)||[],vol=avg(h.slice(-19).map(x=>x.volumeRatio).concat([r.volumeRatio]));
 return r.rps60>=p.rpsMin&&r.close>r.ma20&&r.ma20>r.ma60&&r.drawdown20<=p.maxDrawdown&&vol>=p.volumeMin&&vol<=p.volumeMax;
 }).sort((a,b)=>b.rps60-a.rps60).slice(0,5);
}
export const trendStrategyDefinitions:Record<TrendStrategyId,TrendStrategyDefinition>={
 A_BREAKOUT_60:{schedule:"daily",select:(c,p)=>signalA(c.rows,c.hist,p),exit:({r,pos})=>r.close<r.ma20?"收盘跌破MA20":r.close<pos.signalClose*.95?"跌破突破日收盘5%":pos.age>=5&&pos.noNewHigh>=5?"5日未创新高":pos.age>=20?"持有满20日":null},
 B_LIMITUP_MIDCAP:{schedule:"daily",select:(c,p)=>signalB(c.rows,c.hist,c.market,c.data,c.dayIndex,p),exit:({r,prev,pos,lowBoardDays})=>r.close<r.ma10?"收盘跌破MA10":pct(r.close,prev.close)<-.07&&r.volumeRatio>2?"单日跌幅超7%且VR>2":lowBoardDays>=2?"市场连板高度连续两日降至2及以下":r.close<=pos.highClose*.92?"最高收盘回撤8%":pos.age>=10?"持有满10日":null},
 C_PULLBACK_MA10:{schedule:"daily",select:(c,p)=>signalC(c.rows,c.hist,p),exit:({r,pos,p})=>pos.belowMa20>=2?"连续两日跌破MA20":r.close<=pos.highClose*(1-p.maxDrawdown)?"最高收盘回撤7%":pos.age>=p.maxHoldingDays?"持有满20日":null},
 D_SIZE_RPS_ROTATION:{schedule:"weekly",select:(c,p)=>signalD(c.rows,c.hist,p,c.activeStocks),exit:({r})=>r.close<r.ma20?"日频硬止损跌破MA20":null},
};
function ddOf(rs:number[]){let e=1,peak=1,dd=0;for(const r of rs){e*=1+r;peak=Math.max(peak,e);dd=Math.min(dd,e/peak-1);}return dd*100;}
function metrics(strategy:TrendStrategyId,trades:TrendTrade[],curve:Array<{tradeDate:string;equity:number;dailyReturn:number;validTradingDay:boolean}>,dates:string[],validTradingDays:number,exposure:number,stageReturns:Map<string,number[]>,capReturns:Map<string,number[]>):TrendMetrics{
 let peak=1,dd=0;for(const x of curve){peak=Math.max(peak,x.equity);dd=Math.min(dd,x.equity/peak-1);}
 const total=curve.length?curve[curve.length-1].equity-1:0,rets=curve.filter(x=>x.validTradingDay).map(x=>x.dailyReturn),mean=avg(rets),variance=avg(rets.map(x=>(x-mean)**2));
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
 tradeCount:trades.length,exposurePct:exposure*100,status:enough?"OK":"数据不足",marketCapGroups:capGroups,stageGroups,
 exitReasonGroups:[...reasons].map(([reason,a])=>({reason,trades:a.length,winRatePct:a.filter(t=>t.netReturn>0).length/a.length*100,averageReturnPct:avg(a.map(t=>t.netReturn))*100}))};
}
function groupMetric(group:string,a:TrendTrade[],daily:number[],days:number,validDays:number):GroupMetric{const ok=a.length>=20&&validDays>=60,dd=ok?ddOf(daily):null,total=daily.reduce((v,r)=>v*(1+r),1)-1,ann=ok&&total>-1?((1+total)**(252/days)-1)*100:null;return{group,trades:a.length,winRatePct:a.length?a.filter(t=>t.netReturn>0).length/a.length*100:null,averageReturnPct:a.length?avg(a.map(t=>t.netReturn))*100:null,maxDrawdownPct:dd,calmar:dd!==null&&dd<0&&ann!==null?ann/Math.abs(dd):null,status:ok?"OK":"样本不足"};}
function weekKey(date:string){const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+4-(d.getUTCDay()||7));const y=new Date(Date.UTC(d.getUTCFullYear(),0,1));return String(d.getUTCFullYear())+"-"+String(Math.ceil((((d.getTime()-y.getTime())/86400000)+1)/7));}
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
  const addPnl=(pos:Position,value:number)=>{pnl+=value;byStage.set(pos.stage,(byStage.get(pos.stage)||0)+value);byStageWeight.set(pos.stage,(byStageWeight.get(pos.stage)||0)+pos.weight);const c=pos.cap===null?"UNKNOWN":pos.cap<50e8?"<50亿":pos.cap<100e8?"50-100亿":pos.cap<300e8?"100-300亿":pos.cap<500e8?"300-500亿":pos.cap<800e8?"500-800亿":">800亿";byCap.set(c,(byCap.get(c)||0)+value);byCapWeight.set(c,(byCapWeight.get(c)||0)+pos.weight);};
  if(cov?.dataGap){pending.clear();if(positions.size)exposure++;for(const [code,pos] of positions){const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];pos.age++;if(r){if(pr)addPnl(pos,pos.weight*pct(r.close,pr.close));else addPnl(pos,0);pos.noNewHigh=r.close>pos.highClose?0:pos.noNewHigh+1;pos.highClose=Math.max(pos.highClose,r.close);pos.belowMa20=r.close<r.ma20?pos.belowMa20+1:0;}}for(const k of stageKeys){const w=byStageWeight.get(k)||0;stageReturns.get(k)!.push(w?(byStage.get(k)||0)/w:0);stageWeights.get(k)!.push(w);}for(const k of capKeys){const w=byCapWeight.get(k)||0;capReturns.get(k)!.push(w?(byCap.get(k)||0)/w:0);capWeights.get(k)!.push(w);}equity*=1+pnl;curve.push({tradeDate:date,equity,dailyReturn:pnl,validTradingDay:false});for(const r of rows){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}continue;}
  validTradingDays++;
  for(const [code,pos] of [...positions]){
   const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];
   if(!r){if(pos.entryDate!==date)pos.age++;if(pos.pendingExit&&++pos.pendingAge>cfg.maxPendingExitDays&&pr){const exit=pr.close,gross=pct(exit,pos.entryPrice);trades.push({strategy,stockCode:code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:date,exitPrice:exit,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason:"unfillable_timeout",floatMarketCap:pos.cap});addPnl(pos,-pos.weight*cfg.feeRate/2);positions.delete(code);}continue;}
   if(!pr)continue;
   if(pos.pendingExit&&sellable(r,pr.close)){
    const exit=r.open*(1-cfg.slippageRate),gross=pct(exit,pos.entryPrice);
    trades.push({strategy,stockCode:code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:date,exitPrice:exit,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason:pos.pendingExit,floatMarketCap:pos.cap});
    addPnl(pos,pos.weight*(pct(exit,pr.close)-cfg.feeRate/2));positions.delete(code);
   }else if(pos.pendingExit&&++pos.pendingAge>cfg.maxPendingExitDays){
    const exit=r.close,gross=pct(exit,pos.entryPrice);
    trades.push({strategy,stockCode:code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:date,exitPrice:exit,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason:"unfillable_timeout",floatMarketCap:pos.cap});
    addPnl(pos,pos.weight*(pct(exit,pr.close)-cfg.feeRate/2));positions.delete(code);
   }else addPnl(pos,pos.weight*pct(r.close,pr.close));
  }
  for(const code of [...pending]){pending.delete(code);if(positions.size>=cfg.maxPositions)continue;const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];if(!r||!pr||!baseEligible(r)||positions.has(code)||!buyable(r,pr.close))continue;
   const weight=Math.min(cfg.maxWeight,cfg.maxPortfolioWeight/cfg.maxPositions),entry=r.open*(1+cfg.slippageRate),signalDate=prevDate||date,stageCandidate=data.marketByDate.get(signalDate)?.sentimentStage,stage=stageKeys.includes(stageCandidate||"")?stageCandidate!:"UNLABELED";
   positions.set(code,{code,name:r.stockName,signalDate,stage,entryDate:date,entryPrice:entry,signalClose:pr.close,weight,cap:r.floatMarketCap,highClose:r.close,age:1,noNewHigh:0,belowMa20:0,pendingExit:null,pendingAge:0});
   addPnl(positions.get(code)!,weight*(pct(r.close,entry)-cfg.feeRate/2));
  }
  for(const [code,pos] of positions){const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];if(!r||!pr||pos.entryDate===date)continue;pos.age++;pos.noNewHigh=r.close>pos.highClose?0:pos.noNewHigh+1;pos.highClose=Math.max(pos.highClose,r.close);pos.belowMa20=r.close<r.ma20?pos.belowMa20+1:0;}
  if(m.highestBoard>=4)seenFourBoard=true;if(seenFourBoard&&m.highestBoard<=2)lowBoardDays++;else lowBoardDays=0;
  for(const [code,pos] of positions){const r=by.get(code),pr=prev.get(code)||hist.get(code)?.[hist.get(code)!.length-1];if(!r||!pr||pos.pendingExit)continue;const why=definition.exit({r,prev:pr,pos,lowBoardDays,p});if(why){pos.pendingExit=why;pos.pendingAge=0;}}
  const next=data.dates[i+1];
  if(next){
   const context:StrategySignalContext={rows,hist,market:m,data,dayIndex:i,activeStocks:cov?.activeStocks??rows.length};
   if(definition.schedule==="weekly"){const wk=weekKey(date);if(wk!==weekKey(next)&&wk!==lastWeek){const picks=definition.select(context,p),want=new Set(picks.map(x=>x.stockCode));for(const [code,pos] of positions)if(!want.has(code)&&pos.age>=5){pos.pendingExit="周频风格轮动调仓";pos.pendingAge=0;}for(const r of picks)if(!positions.has(r.stockCode))pending.add(r.stockCode);lastWeek=wk;}}
   else{const picks=definition.select(context,p);for(const r of picks){if(positions.size+pending.size>=cfg.maxPositions)break;if(!positions.has(r.stockCode))pending.add(r.stockCode);}}
  }
  if(positions.size)exposure++;equity*=1+pnl;curve.push({tradeDate:date,equity,dailyReturn:pnl,validTradingDay:true});for(const k of stageKeys){const w=byStageWeight.get(k)||0;stageReturns.get(k)!.push(w?(byStage.get(k)||0)/w:0);stageWeights.get(k)!.push(w);}for(const k of capKeys){const w=byCapWeight.get(k)||0;capReturns.get(k)!.push(w?(byCap.get(k)||0)/w:0);capWeights.get(k)!.push(w);}
  for(const r of rows){const a=hist.get(r.stockCode)||[];a.push(r);if(a.length>120)a.shift();hist.set(r.stockCode,a);}
 }
 const last=data.dates[data.dates.length-1],end=data.barsByDate.get(last)||[],lastIndex=curve.length-1;
 for(const pos of positions.values()){const r=end.find(x=>x.stockCode===pos.code)||hist.get(pos.code)?.[hist.get(pos.code)!.length-1];if(!r)continue;const gross=pct(r.close,pos.entryPrice),exitReason=r.tradeDate===last?"样本期末按收盘估值":"样本期末最近可用收盘估值";trades.push({strategy,stockCode:pos.code,stockName:pos.name,signalDate:pos.signalDate,stage:pos.stage,entryDate:pos.entryDate,entryPrice:pos.entryPrice,exitDate:last,exitPrice:r.close,weight:pos.weight,grossReturn:gross,netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason,floatMarketCap:pos.cap});
  if(lastIndex>=0){const feeImpact=pos.weight*cfg.feeRate/2,previousEquity=lastIndex>0?curve[lastIndex-1].equity:1;curve[lastIndex].equity*=1-feeImpact;curve[lastIndex].dailyReturn=curve[lastIndex].equity/previousEquity-1;const stageWeight=stageWeights.get(pos.stage)?.[lastIndex]||0;if(stageWeight>0)stageReturns.get(pos.stage)![lastIndex]-=feeImpact/stageWeight;const capKey=pos.cap===null?"UNKNOWN":pos.cap<50e8?"<50亿":pos.cap<100e8?"50-100亿":pos.cap<300e8?"100-300亿":pos.cap<500e8?"300-500亿":pos.cap<800e8?"500-800亿":">800亿",capWeight=capWeights.get(capKey)?.[lastIndex]||0;if(capWeight>0)capReturns.get(capKey)![lastIndex]-=feeImpact/capWeight;}
 }
 return{trades,curve,validTradingDays,exposure:data.dates.length?exposure/data.dates.length:0,stageReturns,capReturns};
}
export async function loadTrendData():Promise<TrendDataSet>{
 // Read 420 market-calendar days to calculate the 120-day listing-age gate; OHLCV/features use only the latest 300 days.
 const markets=await db.dailyMarket.findMany({select:{tradeDate:true,limitUpCount:true,brokenCount:true},orderBy:{tradeDate:"desc"},take:420});
 const allCalendar=markets.map(x=>x.tradeDate).sort(),cal=allCalendar.slice(-300),fromDate=cal[0]??"9999-12-31";
 // DailyBarAll schema is OHLCV + amount only; floatMarketCap comes solely from DailyStock.
 const [bars,basics,dailyStocks,sentiments,limitUps,concepts,stockConcepts]=await Promise.all([
  db.$queryRawUnsafe<Array<{tradeDate:string;stockCode:string;open:number;high:number;low:number;close:number;volume:number;amount:number}>>(
   'SELECT "tradeDate","stockCode","open","high","low","close","volume","amount" FROM "DailyBarAll" WHERE "tradeDate" >= $1 ORDER BY "tradeDate","stockCode"',fromDate),
  db.stockBasic.findMany({select:{stockCode:true,stockName:true,listingDate:true,status:true}}),
  db.dailyStock.findMany({where:{tradeDate:{gte:fromDate}},select:{tradeDate:true,stockCode:true,floatMarketCap:true,fieldVersion:true}}),
  db.sentimentDaily.findMany({where:{tradeDate:{gte:fromDate}},select:{tradeDate:true,highestBoard:true,sentimentStage:true}}),
  db.limitUp.findMany({where:{tradeDate:{gte:fromDate}},select:{tradeDate:true,stockCode:true,boardCount:true,themes:true}}),
  db.dailyConcept.findMany({where:{kind:"theme",tradeDate:{gte:fromDate}},select:{tradeDate:true,conceptName:true,limitUpCount:true,members:true}}),
  db.stockConcept.findMany({include:{concept:{select:{conceptName:true}}}}),
 ]);
 const basic=new Map(basics.map(x=>[x.stockCode,x])),caps=new Map(dailyStocks.map(x=>[key(x.tradeDate,x.stockCode),x.floatMarketCap]));
 const stockThemes=new Map<string,string[]>();for(const x of stockConcepts){const a=stockThemes.get(x.stockCode)||[];a.push(x.concept.conceptName);stockThemes.set(x.stockCode,a);}
 for(const x of limitUps){let ts:string[]=[];try{const parsed=x.themes?JSON.parse(x.themes):[];ts=Array.isArray(parsed)?parsed.filter((t):t is string=>typeof t==="string"):[];}catch{}if(ts.length)stockThemes.set(key(x.tradeDate,x.stockCode),ts);}
 const calendarIndex=new Map(allCalendar.map((d,i)=>[d,i]));
 const listingIndex=new Map(basics.map(b=>[b.stockCode,b.listingDate?allCalendar.findIndex(d=>d>=b.listingDate!):-1]));
 const age=new Map<string,number>(),raw:TrendBar[]=bars.map(x=>{const d=String(x.tradeDate).slice(0,10),b=basic.get(x.stockCode),fallback=(age.get(x.stockCode)||0)+1;age.set(x.stockCode,fallback);const start=listingIndex.get(x.stockCode)??-1,n=start>=0?(calendarIndex.get(d)??-1)-start+1:fallback;const name=b?.stockName||x.stockCode;
  const cap=caps.get(key(d,x.stockCode))??null;return{tradeDate:d,stockCode:x.stockCode,open:Number(x.open),high:Number(x.high),low:Number(x.low),close:Number(x.close),volume:Number(x.volume),amount:Number(x.amount),floatMarketCap:cap===null?null:Number(cap),stockName:name,listingDate:b?.listingDate??null,status:b?.status??"unknown",isSt:/ST|退市|摘牌/i.test(name),isSuspended:!Number.isFinite(Number(x.volume))||Number(x.volume)<=0,limitRate:limitRate(x.stockCode,name),tradingAge:n};});
 const active=basics.filter(x=>x.status==="active"&&!/ST|退市|摘牌/i.test(x.stockName)).length;
 const set=new Set(cal),valid=raw.filter(x=>set.has(x.tradeDate)&&x.status==="active"&&!x.isSt&&validBar(x));
 const barsAll=buildFeatures(valid),sent=new Map(sentiments.map(x=>[x.tradeDate,x]));
 const market=new Map<string,MarketDay>();for(const x of markets)if(set.has(x.tradeDate)){const s=sent.get(x.tradeDate);market.set(x.tradeDate,{tradeDate:x.tradeDate,limitUpCount:x.limitUpCount,brokenCount:x.brokenCount,highestBoard:s?.highestBoard??0,breadthAboveMa20:0,sentimentStage:s?.sentimentStage??null});}
 for(const [d,rs] of barsAll){const m=market.get(d);if(m)m.breadthAboveMa20=rs.length?rs.filter(x=>x.close>x.ma20).length/rs.length:0;}
 const themes=new Map<string,Map<string,number>>();for(const x of limitUps){if(!set.has(x.tradeDate))continue;let ts:string[]=[];try{const parsed=x.themes?JSON.parse(x.themes):[];ts=Array.isArray(parsed)?parsed.filter((t):t is string=>typeof t==="string"):[];}catch{}const a=themes.get(x.tradeDate)||new Map<string,number>();for(const t of ts)a.set(t,(a.get(t)||0)+1);themes.set(x.tradeDate,a);}
 for(const x of concepts){if(!set.has(x.tradeDate))continue;const a=themes.get(x.tradeDate)||new Map<string,number>();if(!a.has(x.conceptName))a.set(x.conceptName,x.limitUpCount);themes.set(x.tradeDate,a);let members:Array<{code?:string;stockCode?:string}>=[];try{const parsed=x.members?JSON.parse(x.members):[];members=Array.isArray(parsed)?parsed.filter((m):m is {code?:string;stockCode?:string}=>!!m&&typeof m==="object"):[];}catch{}for(const member of members){const code=member.code||member.stockCode;if(!code)continue;const k=key(x.tradeDate,code),tags=stockThemes.get(k)||[];if(!tags.includes(x.conceptName))tags.push(x.conceptName);stockThemes.set(k,tags);}}
 for(const x of limitUps){const r=barsAll.get(x.tradeDate)?.find(v=>v.stockCode===x.stockCode);if(!r)continue;const k="__RET5_"+String(Math.floor((r.return5+.2)/.05)),a=themes.get(x.tradeDate)||new Map<string,number>();a.set(k,(a.get(k)||0)+1);themes.set(x.tradeDate,a);}
 const coverage:CoverageDay[]=cal.map(d=>{const rs=barsAll.get(d)||[],cap=rs.filter(x=>x.floatMarketCap!==null&&Number.isFinite(x.floatMarketCap)&&x.floatMarketCap>0).length,theme=rs.filter(x=>(stockThemes.get(key(d,x.stockCode))||[]).length>0).length,barCoverage=active?rs.length/active:0,capCoverage=active?cap/active:0;
  return{tradeDate:d,activeStocks:active,barStocks:rs.length,capStocks:cap,themeStocks:theme,stageAvailable:!!sent.get(d)?.sentimentStage,barCoverage,capCoverage,dataGap:barCoverage<.9||capCoverage<.9};});
 const warmupDates=cal.slice(-300,-220),dates=cal.slice(-220),dateSet=new Set(dates);
 return{barsByDate:barsAll,dates,warmupDates,marketByDate:market,themeByDate:themes,stockThemes,coverage:coverage.filter(x=>dateSet.has(x.tradeDate)),asOf:dates[dates.length-1]||"",fieldVersions:[...new Set(dailyStocks.map(x=>(x as any).fieldVersion).filter(Boolean))]};
}
export async function runTrendBacktest(strategy:TrendStrategyId,overrides:Partial<Params>={},config:Partial<TrendConfig>={}):Promise<TrendBacktestResult>{
 const data=await loadTrendData(),cfg={...DEFAULT_CONFIG,...config},params={...trendStrategyDefaults[strategy],...overrides};
 const base=runCore(data,strategy,params,cfg),toMetrics=(r:ReturnType<typeof runCore>)=>metrics(strategy,r.trades,r.curve,data.dates,r.validTradingDays,r.exposure,r.stageReturns,r.capReturns);
 const sensitivity:TrendBacktestResult["sensitivity"]=[];for(const [name,value]of Object.entries(params)){if(!Number.isFinite(value)||value===0)continue;
  const lo=runCore(data,strategy,{...params,[name]:value*.8},cfg),hi=runCore(data,strategy,{...params,[name]:value*1.2},cfg);
  sensitivity.push({parameter:name,base:value,minus20:toMetrics(lo),plus20:toMetrics(hi)});}
 const frictionSensitivity:TrendBacktestResult["frictionSensitivity"]=[];for(const feeRate of [.0015,.002,.003])for(const slippageRate of [0,.0005,.001]){
  const r=runCore(data,strategy,params,{...cfg,feeRate,slippageRate});frictionSensitivity.push({feeRate,slippageRate,metrics:toMetrics(r)});}
 return{strategy,metrics:toMetrics(base),trades:base.trades,equityCurve:base.curve,sensitivity,frictionSensitivity,coverage:data.coverage,asOf:data.asOf,fieldVersions:data.fieldVersions,notes:[
  "最近220个交易日统计，之前80个交易日仅预热；交易日历取DailyMarket。",
  "策略按2026-11-29候选清单执行：A不叠加市场宽度/振幅门槛；C以MA20±2%为回踩区间、缩量阈值0.7，确认日收阳并站回MA10/MA20；D按方案§2.4分档。",
  "DailyBarAll仅读取OHLCV/amount；市值仅回退DailyStock.floatMarketCap，NULL不估算；IntradaySnap不参与成交价。",
  "市值非空率低于90%的日期不发信号、不执行买卖；已有仓位仅按该股当日可用日线盯市，缺行则沿用最近收盘；D策略市值样本不足全市场50%时该周空仓。",
  "上市年龄优先按StockBasic.listingDate映射到DailyMarket交易日历；listingDate缺失时按该股可用日线计数，上市不足120交易日剔除；ST/退市、停牌、一字板及涨跌停不可成交。",
  "T+1成交只按开盘价与理论涨跌停价判断；开盘可成交、盘中随后触板仍按开盘成交。前复权数据在除权除息日可能使理论限价估算偏离真实限价。",
  "前复权开盘价是T+1成交价近似，不是真实历史成交价；成本往返0.15%/0.20%及高压0.30%，滑点0/5/10bp。",
  "有效交易日不足60或交易笔数不足20时，年化/MDD/Calmar标记数据不足。",
  "D为周频整组调仓，其余日频；退出不可成交最多顺延2个交易日，超时按最近可用收盘估值。",
  "当前StockBasic.status为当前状态而非历史状态，无法恢复历史退市股，存在幸存者偏差；报告不得将样本称为无幸存者偏差。",
  "市值覆盖率以当日StockBasic(status=active、非ST)股票数为分母；市值非空率不足90%即触发整日data_gap。",
 ]};
}
