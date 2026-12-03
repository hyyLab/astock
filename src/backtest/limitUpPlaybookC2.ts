import type { SealQualityGrade } from "./limitUpPlaybookC1";
export type C2Status="READY"|"SKIP"; export type C2OpenStatus="BUY"|"SKIP"|"NO_FILL";
export interface C2PlanInput{closeT:number;lowT:number;openT:number;previousClose:number;limitRate:number;sigma:number|null;atr14:number|null;grade:SealQualityGrade}
export interface C2Plan{status:C2Status;grade:SealQualityGrade;alpha:number|null;beta:number|null;BL:number|null;BU:number|null;previewEntry:number|null;previewStop:number|null;previewTarget:{lower:number;upper:number}|null;skipReasons:string[];oneWordBoard:boolean}
export interface C2OpenEvaluation{status:C2OpenStatus;entry:number|null;stop:number|null;reason:string|null}
const r2=(v:number)=>Math.round(v*100)/100;
export function isOneWordLimitUp(o:number,l:number,p:number,r:number){if(![o,l,p,r].every(Number.isFinite)||p<=0||r<=0)return false;const u=r2(p*(1+r));return Math.abs(o-u)<=.001&&Math.abs(l-u)<=.001}
export function calculateC2StopRaw(e:number,l:number,s:number,g:SealQualityGrade):number|null{if(![e,l,s].every(Number.isFinite)||e<=0||l<=0||s<=0||!["A","B","C"].includes(g))return null;const b=Math.max(e*(1-1.5*s),l*.99);return g==="C"?Math.min(b+.3*s*e,e*(1-.5*s)):b}
export function calculateC2Stop(e:number,l:number,s:number,g:SealQualityGrade){const v=calculateC2StopRaw(e,l,s,g);return v===null?null:r2(v)}
export function buildC2Plan(i:C2PlanInput):C2Plan{
 const {closeT:c,lowT:l,openT:o,previousClose:p,limitRate:r,sigma:s,atr14:a,grade:g}=i,oneWordBoard=isOneWordLimitUp(o,l,p,r);
 const ok=[c,l,s,a].every(v=>v!==null&&Number.isFinite(v))&&c>0&&l>0&&(s as number)>0&&(a as number)>0&&["A","B","C"].includes(g);
 if(!ok)return{status:"SKIP",grade:g,alpha:null,beta:null,BL:null,BU:null,previewEntry:null,previewStop:null,previewTarget:null,skipReasons:["C1 等级或 ATR14/σ 缺失"],oneWordBoard};
 const v=s as number,atr=a as number,alpha=g==="A"?.1:g==="B"?.15:.2,beta=g==="A"?.6:g==="B"?.8:1;
 const BU=r2(c*(1-alpha*v)),BL=r2(Math.max(c*(1-beta*v),c*.93,l*1.005)),previewEntry=r2((BL+BU)/2);
 const sr=calculateC2StopRaw(previewEntry,l,v,g),previewStop=sr===null?null:r2(sr),m=g==="A"?[1.4,2.4]:g==="B"?[1,1.7]:[.65,1.1];
 const previewTarget={lower:r2(previewEntry+m[0]*atr),upper:r2(previewEntry+m[1]*atr)},sb=calculateC2StopRaw(BL,l,v,g),skipReasons:string[]=[];
 if(oneWordBoard)skipReasons.push("一字涨停");
 if(BU<BL)skipReasons.push("BU < BL");
 if((BU-BL)/c<.3*v)skipReasons.push("区间宽度 < 0.30×σ×close_T");
 if(sb===null||!(BL>sb)||BL-sb<.5*atr)skipReasons.push("BL − S(BL) < 0.5×ATR14");
 return{status:skipReasons.length?"SKIP":"READY",grade:g,alpha,beta,BL,BU,previewEntry,previewStop,previewTarget,skipReasons,oneWordBoard};
}
export function evaluateC2Open(p:C2Plan,o:number,l:number,s:number|null,a:number|null):C2OpenEvaluation{
 if(p.status!=="READY"||p.BL===null||p.BU===null)return{status:"SKIP",entry:null,stop:null,reason:"T日盘后SKIP"};
 if(!Number.isFinite(o)||o<=0)return{status:"SKIP",entry:null,stop:null,reason:"T+1开盘价无效"};
 if(o<p.BL||o>p.BU)return{status:"NO_FILL",entry:null,stop:null,reason:"开盘价不在[BL,BU]"};
 if(s===null||a===null||!Number.isFinite(s)||!Number.isFinite(a)||a<=0)return{status:"SKIP",entry:null,stop:null,reason:"T+1 ATR14/σ缺失"};
 const stop=calculateC2StopRaw(o,l,s,p.grade);
 if(stop===null||!(o>stop)||o-stop<.5*a)return{status:"SKIP",entry:r2(o),stop:stop===null?null:r2(stop),reason:"T+1 entry−S(entry)<0.5×ATR14"};
 return{status:"BUY",entry:r2(o),stop:r2(stop),reason:null};
}
export interface C2SkipRateReport {
  tDayCandidates: number;
  tDaySkipped: number;
  tDaySkipRate: number;
  tPlus1InZoneChecks: number;
  tPlus1Skipped: number;
  tPlus1SkipRate: number;
}
/** Aggregate the two filters separately. Pass only actual T+1 in-zone open evaluations. */
export function summarizeC2SkipRates(plans: C2Plan[], openChecks: C2OpenEvaluation[]): C2SkipRateReport {
  const tDaySkipped = plans.filter(plan => plan.status === "SKIP").length;
  const tPlus1Checks = openChecks.filter(check => check.status !== "NO_FILL");
  const tPlus1Skipped = tPlus1Checks.filter(check => check.status === "SKIP").length;
  return {
    tDayCandidates: plans.length,
    tDaySkipped,
    tDaySkipRate: plans.length ? tDaySkipped / plans.length : 0,
    tPlus1InZoneChecks: tPlus1Checks.length,
    tPlus1Skipped,
    tPlus1SkipRate: tPlus1Checks.length ? tPlus1Skipped / tPlus1Checks.length : 0,
  };
}
