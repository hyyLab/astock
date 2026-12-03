import assert from "node:assert/strict";
import {buildC2Plan,calculateC2Stop,evaluateC2Open,isOneWordLimitUp,summarizeC2SkipRates} from "../src/backtest/limitUpPlaybookC2";
const b={closeT:10,lowT:9.5,openT:9.8,previousClose:9.09,limitRate:.1,sigma:.04,atr14:.1,grade:"A" as const},p=buildC2Plan(b);
assert.equal(p.status,"READY");assert.equal(p.previewEntry,Math.round(((p.BL!+p.BU!)/2)*100)/100);
assert.deepEqual(p.previewTarget,{lower:Math.round((p.previewEntry!+.14)*100)/100,upper:Math.round((p.previewEntry!+.24)*100)/100});
const inv=buildC2Plan({...b,lowT:10.2});assert.equal(inv.status,"SKIP");assert.ok(inv.skipReasons.some(x=>x.includes("BU < BL")));
const atr=buildC2Plan({...b,atr14:.8});assert.equal(atr.status,"SKIP");assert.ok(atr.skipReasons.some(x=>x.includes("BL − S(BL)")));
assert.equal(evaluateC2Open(p,p.BL!,10.5,.04,.1).status,"SKIP");assert.equal(evaluateC2Open(p,p.BL!,9.5,.04,.8).status,"SKIP");
assert.equal(evaluateC2Open(p,p.BL!-.01,9.5,.04,.1).status,"NO_FILL");
assert.equal(isOneWordLimitUp(11,11,10,.1),true);assert.equal(isOneWordLimitUp(11,10.99,10,.1),false);assert.equal(isOneWordLimitUp(10.99,11,10,.1),false);assert.equal(isOneWordLimitUp(11.0008,11.0008,10,.1),true);
assert.equal(calculateC2Stop(10,9,.04,"C"),9.52);assert.equal(calculateC2Stop(10,10,.04,"C"),9.8);
for(const [g,m] of [["B",[1,1.7]],["C",[.65,1.1]]] as const){const q=buildC2Plan({...b,grade:g});assert.equal(q.previewTarget!.lower,Math.round((q.previewEntry!+m[0]*.1)*100)/100);assert.equal(q.previewTarget!.upper,Math.round((q.previewEntry!+m[1]*.1)*100)/100)}
const rates=summarizeC2SkipRates([p,inv,atr],[{status:"BUY",entry:9.7,stop:9.4,reason:null},{status:"SKIP",entry:9.7,stop:9.5,reason:"skip"},{status:"NO_FILL",entry:null,stop:null,reason:"no fill"}]);
assert.equal(rates.tDayCandidates,3);assert.equal(rates.tDaySkipped,2);assert.equal(rates.tDaySkipRate,2/3);
assert.equal(rates.tPlus1InZoneChecks,2);assert.equal(rates.tPlus1Skipped,1);assert.equal(rates.tPlus1SkipRate,.5);
console.log("C2 synthetic checks passed.");