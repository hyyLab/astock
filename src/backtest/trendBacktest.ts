import { db } from "@/lib/db";

export type TrendStrategyId = "A_BREAKOUT_60" | "B_LIMITUP_MIDCAP";
export interface TrendBar {
  tradeDate: string; stockCode: string; open: number; high: number; low: number; close: number;
  volume: number; amount: number | null; floatMarketCap: number | null; stockName: string;
  listingDate: string | null; isSt: boolean; isSuspended: boolean; limitRate: number;
}
export interface TrendFeature extends TrendBar {
  ma10: number; ma20: number; ma60: number; ma20Slope10: number; ma60Slope10: number;
  volumeRatio: number; rps60: number; return20: number; return60: number;
  amplitude20: number; high20Close: number; high60: number; low20: number;
  isOneWord: boolean; isLimitUp: boolean; isLimitDown: boolean; return5: number;
}
export interface MarketDay {
  tradeDate: string; limitUpCount: number; brokenCount: number; highestBoard: number;
  breadthAboveMa20: number;
}
export interface TrendDataSet {
  barsByDate: Map<string, TrendFeature[]>; dates: string[]; marketByDate: Map<string, MarketDay>;
  themeByDate: Map<string, Map<string, number>>; stockThemes: Map<string, string[]>;
}
export interface TrendTrade {
  strategy: TrendStrategyId; stockCode: string; stockName: string; signalDate: string;
  entryDate: string; entryPrice: number; exitDate: string; exitPrice: number; weight: number;
  grossReturn: number; netReturn: number; holdingDays: number; exitReason: string; floatMarketCap: number | null;
}
export interface TrendMetrics {
  strategy: TrendStrategyId; startDate: string; endDate: string; tradingDays: number;
  totalReturnPct: number; annualizedReturnPct: number; maxDrawdownPct: number; calmar: number | null;
  sharpe: number | null; winRatePct: number | null; profitLossRatio: number | null;
  turnoverPct: number; averageHoldingDays: number | null; tradeCount: number; exposurePct: number;
  marketCapGroups: Array<{group:string;trades:number;winRatePct:number|null;averageReturnPct:number|null}>;
}
export interface TrendBacktestResult {
  strategy: TrendStrategyId; metrics: TrendMetrics; trades: TrendTrade[];
  equityCurve: Array<{tradeDate:string;equity:number;dailyReturn:number}>;
  sensitivity: Array<{parameter:string;base:number;minus20:TrendMetrics;plus20:TrendMetrics}>;
  notes: string[];
}
export interface TrendConfig {
  initialCapital:number; feeRate:number; slippageRate:number; maxPositions:number;
  maxWeight:number; maxPortfolioWeight:number;
}
const DEFAULT_CONFIG:TrendConfig={initialCapital:1_000_000,feeRate:0.0015,slippageRate:0,maxPositions:5,maxWeight:0.1,maxPortfolioWeight:0.5};
const pct=(a:number,b:number)=>b>0?a/b-1:0;
const avg=(a:number[])=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const quantile=(xs:number[],q:number)=>{
  const a=xs.filter(Number.isFinite).sort((x,y)=>x-y); if(!a.length)return NaN;
  const p=Math.max(0,Math.min(1,q))*(a.length-1),lo=Math.floor(p);
  return a[lo]+(a[Math.ceil(p)]-a[lo])*(p-lo);
};
const pairKey=(d:string,c:string)=>d+"|"+c;
function limitRate(code:string,name:string){
  if(/ST/i.test(name))return 0.05;
  if(code.startsWith("4")||code.startsWith("8"))return 0.30;
  if(code.startsWith("688")||code.startsWith("689")||code.startsWith("300")||code.startsWith("301"))return 0.20;
  return 0.10;
}
function buildFeatures(bars:TrendBar[]){
  const byCode=new Map<string,TrendBar[]>();
  for(const b of bars){const a=byCode.get(b.stockCode)??[];a.push(b);byCode.set(b.stockCode,a);}
  const byDate=new Map<string,TrendFeature[]>();
  for(const rows of byCode.values()){
    rows.sort((a,b)=>a.tradeDate.localeCompare(b.tradeDate));
    for(let i=0;i<rows.length;i++){
      const b=rows[i]; if(![b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)||b.volume<=0||b.close<=0)continue;
      const window=(n:number)=>rows.slice(Math.max(0,i-n+1),i+1);
      const s10=window(10),s20=window(20),s60=window(60);
      const ma=(n:number)=>avg(window(n).map(x=>x.close));
      const ma10=ma(10),ma20=ma(20),ma60=ma(60);
      const old20=rows.slice(Math.max(0,i-29),Math.max(0,i-9));
      const old60=rows.slice(Math.max(0,i-69),Math.max(0,i-9));
      const prevClose=rows[i-1]?.close??b.close,rate=limitRate(b.stockCode,b.stockName);
      const oneWord=Math.abs(b.high-b.low)<0.000001;
      const f:TrendFeature={...b,ma10,ma20,ma60,
        ma20Slope10:old20.length===20?pct(ma20,avg(old20.map(x=>x.close))):0,
        ma60Slope10:old60.length===60?pct(ma60,avg(old60.map(x=>x.close))):0,
        volumeRatio:s20.length===20?b.volume/avg(s20.map(x=>x.volume)):0,rps60:0,
        return5:window(5).length===5?pct(b.close,window(5)[0].close):0,
        return5:window(5).length===5?pct(b.close,window(5)[0].close):0,
        return20:s20.length===20?pct(b.close,s20[0].close):0,
        return60:s60.length===60?pct(b.close,s60[0].close):0,
        amplitude20:s20.length===20?Math.max(...s20.map(x=>x.high))/Math.min(...s20.map(x=>x.low))-1:Infinity,
        high20Close:s20.length?Math.max(...s20.map(x=>x.close)):0,
        high60:s60.length?Math.max(...s60.map(x=>x.high)):0,
        low20:s20.length?Math.min(...s20.map(x=>x.low)):0,isOneWord:oneWord,
        isLimitUp:Math.abs(b.close-prevClose*(1+rate))<=0.01,
        isLimitDown:Math.abs(b.close-prevClose*(1-rate))<=0.011};
      const a=byDate.get(b.tradeDate)??[];a.push(f);byDate.set(b.tradeDate,a);
    }
  }
  for(const rows of byDate.values()){
    const all=rows.filter(x=>x.return60!==0).map(x=>x.return60);
    for(const r of rows){let rank=0;for(const x of all)if(x<=r.return60)rank++;r.rps60=all.length?rank/all.length:0;}
  }
  return byDate;
}
function rollingBand(history:number[],lowQ:number,highQ:number,fallbackLow:number,fallbackHigh:number){
  const h=history.slice(-60);return h.length>=20?[quantile(h,lowQ),quantile(h,highQ)] as const:[fallbackLow,fallbackHigh] as const;
}
function isBuyable(r:TrendFeature,prevClose:number){
  return !r.isSuspended&&!r.isOneWord&&!r.isLimitUp&&Math.abs(r.open-prevClose*(1+r.limitRate))>0.01;
}
function isSellable(r:TrendFeature,prevClose:number){
  return !r.isSuspended&&!r.isOneWord&&!r.isLimitDown&&Math.abs(r.open-prevClose*(1-r.limitRate))>0.011;
}
type Position={code:string;name:string;signalDate:string;entryDate:string;entryPrice:number;signalClose:number;weight:number;cap:number|null;highClose:number;age:number;noNewHigh:number};
type Params=Record<string,number>;
const DEFAULT_PARAMS:Record<TrendStrategyId,Params>={
  A_BREAKOUT_60:{breakoutMax:1.03,dayReturnMax:0.095,vrMin:1.5,vrMax:4,amplitudeMax:0.35,breadthMin:0.45,vrExit:5},
  B_LIMITUP_MIDCAP:{limitUpsMin:30,brokenRateMax:0.30,themeLimitUpsMin:3,return20Min:0.10,return20Max:0.45,vrMin:1.2,vrMax:3.5,highCloseRatio:0.92}
};
function signalsA(rows:TrendFeature[],history:Map<string,TrendFeature[]>,market:MarketDay,p:Params){
  if(market.breadthAboveMa20<p.breadthMin)return [];
  const caps=rows.map(x=>x.floatMarketCap??NaN).filter(Number.isFinite),capFloor=quantile(caps,0.2);
  return rows.filter(r=>{
    const h=history.get(r.stockCode)??[],prior=h.slice(-60),priorHigh=prior.length===60?Math.max(...prior.map(x=>x.high)):0;
    const [vLo,vHi]=rollingBand(prior.map(x=>x.volumeRatio),0.6,0.95,p.vrMin,p.vrMax);
    const dayRet=prior.length?pct(r.close,prior[prior.length-1].close):0,cap=r.floatMarketCap??NaN;
    return prior.length===60&&r.close/priorHigh>1&&r.close/priorHigh<=p.breakoutMax&&dayRet<p.dayReturnMax&&
      r.volumeRatio>=vLo&&r.volumeRatio<=vHi&&r.ma20>r.ma60&&r.ma60Slope10>0&&r.amplitude20<=p.amplitudeMax&&
      Number.isFinite(cap)&&cap>=50e8&&cap<=800e8&&cap>=capFloor&&!r.isSt&&!r.isSuspended&&!r.isOneWord&&!r.isLimitUp;
  }).sort((a,b)=>b.rps60-a.rps60);
}
function signalsB(rows:TrendFeature[],history:Map<string,TrendFeature[]>,market:MarketDay,data:TrendDataSet,di:number,p:Params){
  const prevDate=data.dates[di-1],prevMarket=prevDate?data.marketByDate.get(prevDate):undefined;
  if(market.highestBoard<4||market.highestBoard<(prevMarket?.highestBoard??0)||market.limitUpCount<p.limitUpsMin||
    market.brokenCount/Math.max(1,market.limitUpCount+market.brokenCount)>=p.brokenRateMax)return [];
  const themes=data.themeByDate.get(market.tradeDate)??new Map<string,number>();
  const qualified=[...themes].filter(([theme,count])=>count>=p.themeLimitUpsMin&&!!prevDate&&
    (data.themeByDate.get(prevDate)?.get(theme)??0)>=p.themeLimitUpsMin);
  if(!qualified.length)return [];
  const qualifiedNames=new Set(qualified.map(([name])=>name));
  const score=(r:TrendFeature)=>{
    const memberships=data.stockThemes.get(r.stockCode)??[];
    const direct=qualified.filter(([name])=>memberships.includes(name)).reduce((best,[,count])=>Math.max(best,count),0);
    const cluster="__RET5_"+String(Math.floor((r.return5+0.2)/0.05));
    return Math.max(direct,qualifiedNames.has(cluster)?(themes.get(cluster)??0):0)*r.rps60;
  };
  return rows.filter(r=>{
    const h=history.get(r.stockCode)??[],last5=h.slice(-5),cap=r.floatMarketCap??NaN;
    const [vLo,vHi]=rollingBand(h.map(x=>x.volumeRatio),0.6,0.95,p.vrMin,p.vrMax);
    return score(r)>0&&Number.isFinite(cap)&&cap>=50e8&&cap<=500e8&&!r.isSt&&!r.isSuspended&&!r.isOneWord&&!r.isLimitUp&&
      r.close>r.ma20&&r.ma20>r.ma60&&r.ma20Slope10>0&&r.return20>=p.return20Min&&r.return20<=p.return20Max&&
      r.volumeRatio>=vLo&&r.volumeRatio<=vHi&&r.close>=r.high20Close*p.highCloseRatio&&
      ![...last5,r].some((x,i,a)=>i>0&&x.close/a[i-1].close-1 < -0.07);
  }).sort((a,b)=>score(b)-score(a)).slice(0,3);
}
function metrics(strategy:TrendStrategyId,trades:TrendTrade[],curve:Array<{tradeDate:string;equity:number;dailyReturn:number}>,dates:string[],exposure:number):TrendMetrics{
  let peak=1,dd=0;for(const x of curve){peak=Math.max(peak,x.equity);dd=Math.min(dd,x.equity/peak-1);}
  const total=curve.length?curve[curve.length-1].equity-1:0,rets=curve.map(x=>x.dailyReturn),m=avg(rets),v=avg(rets.map(x=>(x-m)**2));
  const win=trades.filter(x=>x.netReturn>0),loss=trades.filter(x=>x.netReturn<=0);
  const ann=dates.length?((1+total)**(252/dates.length)-1)*100:0;
  const groups=[["<50亿",0,50e8],["50-100亿",50e8,100e8],["100-300亿",100e8,300e8],["300-500亿",300e8,500e8],["500-800亿",500e8,800e8],[">800亿",800e8,Infinity]] as const;
  return {strategy,startDate:dates[0]??"",endDate:dates[dates.length-1]??"",tradingDays:dates.length,totalReturnPct:total*100,
    annualizedReturnPct:ann,maxDrawdownPct:dd*100,calmar:dd<0?ann/Math.abs(dd*100):null,sharpe:v>0?m/Math.sqrt(v)*Math.sqrt(252):null,
    winRatePct:trades.length?win.length/trades.length*100:null,
    profitLossRatio:win.length&&loss.length?(avg(win.map(x=>x.netReturn))/Math.abs(avg(loss.map(x=>x.netReturn)))):null,
    turnoverPct:dates.length?trades.reduce((s,x)=>s+x.weight*2,0)/dates.length*100:0,
    averageHoldingDays:trades.length?avg(trades.map(x=>x.holdingDays)):null,tradeCount:trades.length,exposurePct:exposure*100,
    marketCapGroups:groups.map(([group,min,max])=>{const a=trades.filter(x=>x.floatMarketCap!==null&&x.floatMarketCap>=min&&x.floatMarketCap<max);
      return {group,trades:a.length,winRatePct:a.length?a.filter(x=>x.netReturn>0).length/a.length*100:null,averageReturnPct:a.length?avg(a.map(x=>x.netReturn))*100:null};})};
}
function runCore(data:TrendDataSet,strategy:TrendStrategyId,p:Params,cfg:TrendConfig){
  const positions=new Map<string,Position>(),trades:TrendTrade[]=[];
  const curve:Array<{tradeDate:string;equity:number;dailyReturn:number}>=[];
  const history=new Map<string,TrendFeature[]>(),pendingEntries=new Set<string>(),pendingExits=new Map<string,string>();
  let equity=1,exposureDays=0,hasSeenFourBoard=false,lowBoardStreak=0;
  for(let di=0;di<data.dates.length;di++){
    const date=data.dates[di],rows=data.barsByDate.get(date)??[],byCode=new Map(rows.map(x=>[x.stockCode,x]));
    const prevDate=data.dates[di-1],prevRows=prevDate?data.barsByDate.get(prevDate)??[]:[],prevMap=new Map(prevRows.map(x=>[x.stockCode,x]));
    const market=data.marketByDate.get(date)??{tradeDate:date,limitUpCount:0,brokenCount:0,highestBoard:0,breadthAboveMa20:0};
    let dailyPnl=0;
    for(const [code,pos] of [...positions]){
      const r=byCode.get(code),prev=prevMap.get(code);if(!r||!prev)continue;
      const reason=pendingExits.get(code);
      if(reason&&isSellable(r,prev.close)){
        const exit=r.open*(1-cfg.slippageRate),gross=pct(exit,pos.entryPrice),net=gross-cfg.feeRate;
        trades.push({strategy,stockCode:code,stockName:pos.name,signalDate:pos.signalDate,entryDate:pos.entryDate,
          entryPrice:pos.entryPrice,exitDate:date,exitPrice:exit,weight:pos.weight,grossReturn:gross,
          netReturn:net,holdingDays:pos.age,exitReason:reason,floatMarketCap:pos.cap});
        dailyPnl+=pos.weight*(pct(exit,prev.close)-cfg.feeRate/2);
        positions.delete(code);pendingExits.delete(code);
      }else{dailyPnl+=pos.weight*pct(r.close,prev.close);}
    }
    for(const code of [...pendingEntries]){
      pendingEntries.delete(code);if(positions.size>=cfg.maxPositions)break;
      const r=byCode.get(code),prev=prevMap.get(code);
      if(!r||!prev||positions.has(code)||!isBuyable(r,prev.close))continue;
      const weight=Math.min(cfg.maxWeight,cfg.maxPortfolioWeight/cfg.maxPositions),entry=r.open*(1+cfg.slippageRate);
      positions.set(code,{code,name:r.stockName,signalDate:prevDate??date,entryDate:date,entryPrice:entry,
        signalClose:prev.close,weight,cap:r.floatMarketCap,highClose:r.close,age:1,noNewHigh:r.close>prev.close?0:1});
      dailyPnl+=weight*(pct(r.close,entry)-cfg.feeRate/2);
    }
    for(const [code,pos] of positions){
      const r=byCode.get(code),prev=prevMap.get(code);if(!r||!prev||pos.entryDate===date)continue;
      pos.age++;
      pos.noNewHigh=r.close>pos.signalClose?0:pos.noNewHigh+1;
    }
    if(market.highestBoard>=4)hasSeenFourBoard=true;
    if(hasSeenFourBoard&&market.highestBoard<=2)lowBoardStreak++;else lowBoardStreak=0;
    for(const [code,pos] of positions){
      const r=byCode.get(code);if(!r)continue;let reason:string|null=null;
      if(strategy==="A_BREAKOUT_60"){
        if(r.close<r.ma20)reason="收盘跌破MA20";
        else if(r.close<pos.signalClose*0.95)reason="收盘跌破突破日收盘5%";
        else if(pos.age>=5&&pos.noNewHigh>=5)reason="5日未再创新高";
        else if(r.volumeRatio>=p.vrExit&&r.close<r.open)reason="VR放大且收阴";
        else if(pos.age>=20)reason="持有满20日";
      }else{
        if(r.close<r.ma10)reason="收盘跌破MA10";
        else if(r.close/(prevMap.get(code)?.close??r.close)-1<-.07&&r.volumeRatio>2)reason="单日跌幅超7%且VR>2";
        else if(lowBoardStreak>=2)reason="市场连板高度连续两日降至2及以下";
        else if(r.close<=pos.highClose*.92)reason="最高收盘回撤8%";
        else if(pos.age>=10)reason="持有满10日";
      }
      if(reason)pendingExits.set(code,reason);
      pos.highClose=Math.max(pos.highClose,r.close);
    }
    if(di<data.dates.length-1){
      const picks=strategy==="A_BREAKOUT_60"?signalsA(rows,history,market,p):signalsB(rows,history,market,data,di,p);
      for(const r of picks){if(positions.size+pendingEntries.size>=cfg.maxPositions)break;if(!positions.has(r.stockCode))pendingEntries.add(r.stockCode);}
    }
    if(positions.size)exposureDays++;
    equity*=1+dailyPnl;curve.push({tradeDate:date,equity,dailyReturn:dailyPnl});
    for(const r of rows){const a=history.get(r.stockCode)??[];a.push(r);if(a.length>120)a.shift();history.set(r.stockCode,a);}
  }
  const last=data.dates[data.dates.length-1],lastRows=last?data.barsByDate.get(last)??[]:[];
  for(const pos of positions.values()){
    const r=lastRows.find(x=>x.stockCode===pos.code);if(!r)continue;const gross=pct(r.close,pos.entryPrice);
    trades.push({strategy,stockCode:pos.code,stockName:pos.name,signalDate:pos.signalDate,entryDate:pos.entryDate,
      entryPrice:pos.entryPrice,exitDate:last!,exitPrice:r.close,weight:pos.weight,grossReturn:gross,
      netReturn:gross-cfg.feeRate,holdingDays:pos.age,exitReason:"样本期末按收盘估值",floatMarketCap:pos.cap});
  }
  return {trades,curve,exposure:data.dates.length?exposureDays/data.dates.length:0};
}
export async function loadTrendData():Promise<TrendDataSet>{
  const bars=await db.$queryRawUnsafe<Array<{tradeDate:string;stockCode:string;open:number;high:number;low:number;close:number;volume:number;amount:number|null;floatMarketCap:number|null}>>(
    "SELECT \"tradeDate\",\"stockCode\",\"open\",\"high\",\"low\",\"close\",\"volume\",\"amount\", CASE WHEN to_jsonb(b)->>'floatMarketCap' IS NOT NULL THEN (to_jsonb(b)->>'floatMarketCap')::double precision ELSE NULL END AS \"floatMarketCap\" FROM \"DailyBarAll\" b ORDER BY \"tradeDate\",\"stockCode\"");
  const [basics,dailyStocks,markets,sentiments,limitUps,concepts,stockConcepts]=await Promise.all([
    db.stockBasic.findMany({select:{stockCode:true,stockName:true,listingDate:true}}),
    db.dailyStock.findMany({select:{tradeDate:true,stockCode:true,floatMarketCap:true}}),
    db.dailyMarket.findMany({select:{tradeDate:true,limitUpCount:true,brokenCount:true}}),
    db.sentimentDaily.findMany({select:{tradeDate:true,highestBoard:true}}),
    db.limitUp.findMany({select:{tradeDate:true,stockCode:true,boardCount:true,themes:true}}),
    db.dailyConcept.findMany({where:{kind:"theme"},select:{tradeDate:true,conceptName:true,limitUpCount:true}}),
    db.stockConcept.findMany({include:{concept:{select:{conceptName:true}}}})
  ]);
  const basic=new Map(basics.map(x=>[x.stockCode,x])),stockThemes=new Map<string,string[]>();
  for(const sc of stockConcepts){const a=stockThemes.get(sc.stockCode)??[];a.push(sc.concept.conceptName);stockThemes.set(sc.stockCode,a);}
  const capMap=new Map(dailyStocks.map(x=>[pairKey(x.tradeDate,x.stockCode),x.floatMarketCap]));
  const normalized:TrendBar[]=bars.map(b=>{
    const info=basic.get(b.stockCode),cap=b.floatMarketCap??capMap.get(pairKey(String(b.tradeDate).slice(0,10),b.stockCode))??null;
    const tradeDate=String(b.tradeDate).slice(0,10),listingDate=info?.listingDate??null;
    return {tradeDate,stockCode:b.stockCode,open:Number(b.open),high:Number(b.high),low:Number(b.low),close:Number(b.close),volume:Number(b.volume),
      amount:b.amount===null?null:Number(b.amount),floatMarketCap:cap===null?null:Number(cap),stockName:info?.stockName??b.stockCode,
      listingDate,isSt:/ST/i.test(info?.stockName??""),isSuspended:!Number.isFinite(Number(b.volume))||Number(b.volume)<=0,
      limitRate:limitRate(b.stockCode,info?.stockName??"")};
  }).filter(b=>!b.isSt&&(!b.listingDate||Math.floor((Date.parse(b.tradeDate)-Date.parse(b.listingDate))/86400000)>=60));
  const marketByDate=new Map<string,MarketDay>();
  for(const x of markets)marketByDate.set(x.tradeDate,{tradeDate:x.tradeDate,limitUpCount:x.limitUpCount,brokenCount:x.brokenCount,highestBoard:0,breadthAboveMa20:0});
  for(const x of sentiments){const m=marketByDate.get(x.tradeDate);if(m)m.highestBoard=x.highestBoard;}
  const themeByDate=new Map<string,Map<string,number>>();
  for(const x of limitUps){let themes:string[]=[];try{themes=x.themes?JSON.parse(x.themes):[];}catch{themes=[];}
    for(const theme of themes){const m=themeByDate.get(x.tradeDate)??new Map<string,number>();m.set(theme,(m.get(theme)??0)+1);themeByDate.set(x.tradeDate,m);}}
  if(!themeByDate.size)for(const x of concepts){const m=themeByDate.get(x.tradeDate)??new Map<string,number>();m.set(x.conceptName,x.limitUpCount);themeByDate.set(x.tradeDate,m);}
  const barsByDate=buildFeatures(normalized),dates=[...barsByDate.keys()].sort();
  for(const lu of limitUps){const row=barsByDate.get(lu.tradeDate)?.find(x=>x.stockCode===lu.stockCode);if(!row)continue;
    const cluster="__RET5_"+String(Math.floor((row.return5+0.2)/0.05));
    const m=themeByDate.get(lu.tradeDate)??new Map<string,number>();m.set(cluster,(m.get(cluster)??0)+1);themeByDate.set(lu.tradeDate,m);}
  for(const date of dates){const rows=barsByDate.get(date)??[],m=marketByDate.get(date);if(m)m.breadthAboveMa20=rows.filter(x=>x.volumeRatio>0).length?rows.filter(x=>x.volumeRatio>0&&x.close>x.ma20).length/rows.filter(x=>x.volumeRatio>0).length:0;}
  return {barsByDate,dates,marketByDate,themeByDate,stockThemes};
}
export async function runTrendBacktest(strategy:TrendStrategyId,overrides:Partial<Params>={},config:Partial<TrendConfig>={}):Promise<TrendBacktestResult>{
  const data=await loadTrendData(),cfg={...DEFAULT_CONFIG,...config},params={...DEFAULT_PARAMS[strategy],...overrides};
  const base=runCore(data,strategy,params,cfg),baseMetrics=metrics(strategy,base.trades,base.curve,data.dates,base.exposure);
  const sensitivity:TrendBacktestResult["sensitivity"]=[];
  for(const [name,value] of Object.entries(params)){if(!Number.isFinite(value)||value===0)continue;
    const low=runCore(data,strategy,{...params,[name]:value*.8},cfg),high=runCore(data,strategy,{...params,[name]:value*1.2},cfg);
    sensitivity.push({parameter:name,base:value,minus20:metrics(strategy,low.trades,low.curve,data.dates,low.exposure),plus20:metrics(strategy,high.trades,high.curve,data.dates,high.exposure)});
  }
  return {strategy,metrics:baseMetrics,trades:base.trades,equityCurve:base.curve,sensitivity,notes:[
    "信号T日收盘确认，T+1开盘成交；一字板、涨停买入、跌停卖出和停牌均视为不可成交。",
    "往返总成本0.15%，每票权重不超过10%，最多5只，组合总目标仓位50%。",
    "A策略60日突破仅比较此前60根日线；VR上下界采用该股此前滚动60日样本分位数，样本不足时回退默认区间。",
    "B策略优先使用LimitUp.themes并要求题材连续两日涨停数达标；无themes时回退DailyConcept(kind=theme)，未找到主题数据不产生信号。",
    "DailyBarAll若存在floatMarketCap列则直接使用，否则回退DailyStock.floatMarketCap；缺市值样本不参与策略。",
    "敏感性逐一对数值参数做±20%单参数扰动；非线性阈值的扰动结果用于观察稳健性，不代表重新优化参数。"
  ]};
}
export const trendStrategyDefaults=DEFAULT_PARAMS;
