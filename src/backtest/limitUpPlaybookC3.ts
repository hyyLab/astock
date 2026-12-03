import { deriveSigma } from "./limitUpPlaybookC1";

export type C3Branch = "CONTINUATION" | "BULLISH_UNSEALED" | "BEARISH_RECOVERED" | "STOP_BROKEN";
export interface C3PlanInput { entry:number; stopS:number; open1:number; close1:number; low1:number; atr14T1:number; limitUp1:number }
export interface C3Plan { branch:C3Branch; entry:number; close1:number; sigma1:number; execTarget:number|null; slT2:number|null; panicFloor:number|null; reboundExit:number|null; intradayStopRecovered:boolean }
const valid=(...v:number[])=>v.every(Number.isFinite);
const r2=(v:number)=>Math.round((v+Number.EPSILON)*100)/100;
const near=(a:number,b:number)=>Math.abs(a-b)<=.001;

export function buildC3Plan(i:C3PlanInput):C3Plan {
 const {entry,stopS,open1,close1,low1,atr14T1,limitUp1}=i;
 if(!valid(entry,stopS,open1,close1,low1,atr14T1,limitUp1)||entry<=0||stopS<=0||close1<=0||atr14T1<=0||limitUp1<=0||stopS>=entry) throw new Error("C3 输入无效");
 const sigma1=deriveSigma(atr14T1,close1);
 if(sigma1===null) throw new Error("无法计算 sigma1");
 const intradayStopRecovered=low1<=stopS&&close1>stopS;
 let branch:C3Branch,execTarget:number|null,slT2:number|null;
 if(close1<=stopS){branch="STOP_BROKEN";execTarget=null;slT2=null;}
 else if(near(close1,limitUp1)){branch="CONTINUATION";execTarget=r2(close1*(1+sigma1));slT2=r2(Math.max(close1*(1-sigma1),entry*.995));}
 else if(close1>open1){branch="BULLISH_UNSEALED";execTarget=r2(Math.max(close1*(1+.6*sigma1),entry*(1+1.5*sigma1)));slT2=r2(Math.max(close1*(1-.8*sigma1),entry*.995));}
 else {branch="BEARISH_RECOVERED";execTarget=r2(Math.max(entry*1.005,close1*(1+.5*sigma1)));slT2=r2(stopS);}
 return {branch,entry:r2(entry),close1:r2(close1),sigma1,execTarget,slT2,
  panicFloor:branch==="STOP_BROKEN"?r2(close1-.35*atr14T1):null,
  reboundExit:branch==="STOP_BROKEN"?r2(Math.min(stopS,close1+.30*atr14T1)):null,intradayStopRecovered};
}
export interface C3DailyBar {date:string;open:number;high:number;low:number;close:number;previousClose:number;limitRate:number;reboundFilled?:boolean;reboundFillPrice?:number|null;reboundFillTime?:string|null;downQueueFilled?:boolean;downQueueFillPrice?:number|null}
export type C3ExitReason="ONE_WORD_UP_HOLD"|"ONE_WORD_DOWN_QUEUE"|"PANIC_OPEN_EXIT"|"PANIC_REBOUND_EXIT"|"PANIC_0945_MARKET_EXIT"|"OPEN_TP"|"OPEN_SL"|"OPEN_BREAKEVEN"|"INTRADAY_SL_FIRST_PROXY"|"INTRADAY_TP"|"CLOSE_PROXY"|"FORCED_T5_CLOSE";
export interface C3Execution {status:"EXITED"|"HOLDING"|"QUEUED";reason:C3ExitReason;exitPrice:number|null;exitDate:string|null;extendedHold:boolean;sampleGroup:"T2_CLOSE_SAMPLE"|"EXTENDED_HOLD"|"NOT_T2_CLOSE";reportLabel:string;trace:string[]}
function up(b:C3DailyBar){if(!valid(b.open,b.low,b.previousClose,b.limitRate)||b.previousClose<=0||b.limitRate<=0)return false;const p=r2(b.previousClose*(1+b.limitRate));return near(b.open,p)&&near(b.low,p);}
function down(b:C3DailyBar){if(!valid(b.open,b.high,b.previousClose,b.limitRate)||b.previousClose<=0||b.limitRate<=0)return false;const p=r2(b.previousClose*(1-b.limitRate));return near(b.open,p)&&near(b.high,p);}
function done(reason:C3ExitReason,price:number,date:string,label:string):C3Execution{return{status:"EXITED",reason,exitPrice:r2(price),exitDate:date,extendedHold:false,sampleGroup:"T2_CLOSE_SAMPLE",reportLabel:label,trace:[]};}

export function evaluateC3Execution(plan:C3Plan,days:C3DailyBar[]):C3Execution {
 if(!days.length)throw new Error("缺少 T+2 日线");
 const b=days[0];
 if(!valid(b.open,b.high,b.low,b.close,b.previousClose,b.limitRate)||b.open<=0||b.high<b.low||b.previousClose<=0||b.limitRate<=0)throw new Error("T+2 OHLC 无效");
 // Highest priority: T+2 one-word limit-up.
 if(up(b)){
  const trace=["T+2 一字涨停优先，持有至后续开盘"];
  for(let n=1;n<Math.min(days.length,4);n++){const d=days[n],day=n+2;if(up(d)){trace.push("T+"+day+" 仍一字，继续持有");continue;}
   return {...done("ONE_WORD_UP_HOLD",d.open,d.date,"延长持有：后续开盘退出"),extendedHold:true,sampleGroup:"EXTENDED_HOLD",trace};}
  if(days.length>=4){const d=days[3];return{status:"EXITED",reason:"FORCED_T5_CLOSE",exitPrice:r2(d.close),exitDate:d.date,extendedHold:true,sampleGroup:"EXTENDED_HOLD",reportLabel:"T+5 收盘市价委托，回测假设必成交",trace};}
  return{status:"HOLDING",reason:"ONE_WORD_UP_HOLD",exitPrice:null,exitDate:null,extendedHold:true,sampleGroup:"EXTENDED_HOLD",reportLabel:"等待 T+3 至 T+5 开盘数据",trace};
 }
 // Panic branch, with one-word limit-down queue before rebound logic.
 if(plan.branch==="STOP_BROKEN"){
  if(down(b)){
   const trace=["T+2 一字跌停：跌停价排队"];
   for(let n=0;n<days.length;n++){
    const d=days[n];
    if(d.downQueueFilled===true&&d.downQueueFillPrice!==null&&d.downQueueFillPrice!==undefined)
     return {status:"EXITED",reason:"ONE_WORD_DOWN_QUEUE",exitPrice:r2(d.downQueueFillPrice),exitDate:d.date,extendedHold:true,sampleGroup:"NOT_T2_CLOSE",reportLabel:"跌停价排队，后续交易日有明确成交证据",trace};
    if(n>0)trace.push(down(d)?"后续仍一字跌停，继续排队":"后续未提供排队成交证据，仍按未成交顺延");
   }
   return{status:"QUEUED",reason:"ONE_WORD_DOWN_QUEUE",exitPrice:null,exitDate:null,extendedHold:true,sampleGroup:"NOT_T2_CLOSE",reportLabel:"跌停价排队顺延；无明确成交证据不假定成交",trace};
  }
  if(plan.panicFloor===null||plan.reboundExit===null)throw new Error("Panic 参数缺失");
  if(b.open>plan.panicFloor)return done("PANIC_OPEN_EXIT",b.open,b.date,"PanicFloor 上方，开盘退出");
  if(b.reboundFilled===true&&b.reboundFillPrice!==null&&b.reboundFillPrice!==undefined&&b.reboundFillTime&&b.reboundFillTime<="09:45")return done("PANIC_REBOUND_EXIT",b.reboundFillPrice,b.date,"09:45 前反抽挂单有成交证据");
  return done("PANIC_0945_MARKET_EXIT",b.close,b.date,"09:45 未成交强制市价；日线 close 仅为价格代理，非真实 09:45 成交价");
 }
 if(plan.execTarget===null||plan.slT2===null)throw new Error("TP2/SL_T2 缺失");
 if(plan.branch==="BEARISH_RECOVERED"&&b.open>=plan.entry)return done("OPEN_BREAKEVEN",b.open,b.date,"分支③开盘不低于 entry，开盘保本卖");
 if(b.open>=plan.execTarget)return done("OPEN_TP",b.open,b.date,"开盘止盈");
 if(b.open<=plan.slT2)return done("OPEN_SL",b.open,b.date,"开盘止损");
 const hs=b.low<=plan.slT2,ht=b.high>=plan.execTarget;
 if(hs)return done("INTRADAY_SL_FIRST_PROXY",plan.slT2,b.date,ht?"日线双触发按 SL 优先保守代理，不代表真实盘中顺序":"盘中触发 SL_T2");
 if(ht)return done("INTRADAY_TP",plan.execTarget,b.date,"盘中触发 TP2");
 return done("CLOSE_PROXY",b.close,b.date,"日终平仓近似，非 14:45 实价");
}
export function summarizeC3Executions(plans:C3Plan[],executions:C3Execution[]){
 const reasons:Record<string,number>={};for(const e of executions)reasons[e.reason]=(reasons[e.reason]??0)+1;
 return{t2CloseSamples:executions.filter(e=>e.sampleGroup==="T2_CLOSE_SAMPLE").length,
  extendedHoldSamples:executions.filter(e=>e.sampleGroup==="EXTENDED_HOLD").length,
  intradayStopRecovered:plans.filter(p=>p.branch==="BEARISH_RECOVERED"&&p.intradayStopRecovered).length,
  dualTriggerConservativeProxy:executions.filter(e=>e.reason==="INTRADAY_SL_FIRST_PROXY"&&e.reportLabel.includes("双触发")).length,exitsByReason:reasons};
}
