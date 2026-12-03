import assert from "node:assert/strict";
import {buildC3Plan,evaluateC3Execution,summarizeC3Executions} from "../src/backtest/limitUpPlaybookC3";
const base={entry:10,stopS:9.5,open1:10,close1:10.4,low1:9.8,atr14T1:.4,limitUp1:11};
const c1=buildC3Plan({...base,open1:10.5,close1:11,low1:10.4,limitUp1:11});
assert.equal(c1.branch,"CONTINUATION");assert.ok(Math.abs(c1.sigma1-(.4/11))<1e-12);assert.equal(c1.execTarget,11.4);
const c2=buildC3Plan({...base});assert.equal(c2.branch,"BULLISH_UNSEALED");
const c3=buildC3Plan({...base,open1:10.5,close1:10.2,low1:9.4});assert.equal(c3.branch,"BEARISH_RECOVERED");assert.equal(c3.intradayStopRecovered,true);
const c4=buildC3Plan({...base,close1:9.4,low1:9.2});assert.equal(c4.branch,"STOP_BROKEN");
const bar=(date:string,o:number,h:number,l:number,c:number,prev=10.5)=>({date,open:o,high:h,low:l,close:c,previousClose:prev,limitRate:.1});
assert.equal(evaluateC3Execution(c2,[bar("T2",11.55,11.55,11.55,11.55)]).reason,"ONE_WORD_UP_HOLD");
const ext=evaluateC3Execution(c2,[bar("T2",11.55,11.55,11.55,11.55),bar("T3",11.55,11.55,11.55,11.55),bar("T4",11.55,11.55,11.55,11.55),bar("T5",11.55,11.55,11.55,11.55)]);
assert.equal(ext.reason,"FORCED_T5_CLOSE");assert.equal(ext.sampleGroup,"EXTENDED_HOLD");
const queued=evaluateC3Execution(c4,[bar("T2",9.45,9.45,9.45,9.45),bar("T3",9.5,9.6,9.45,9.55)]);
assert.equal(queued.reason,"ONE_WORD_DOWN_QUEUE");assert.equal(queued.status,"QUEUED");
const filled=evaluateC3Execution(c4,[bar("T2",9.45,9.45,9.45,9.45),{...bar("T3",9.5,9.6,9.45,9.55),downQueueFilled:true,downQueueFillPrice:9.45}]);
assert.equal(filled.status,"EXITED");assert.equal(filled.exitPrice,9.45);
assert.equal(evaluateC3Execution(c4,[bar("T2",9.8,10,9.7,9.9)]).reason,"PANIC_OPEN_EXIT");
assert.equal(evaluateC3Execution(c4,[bar("T2",c4.panicFloor!,c4.panicFloor!+.1,c4.panicFloor!-.1,c4.panicFloor!)]).reason,"PANIC_0945_MARKET_EXIT");
assert.equal(evaluateC3Execution(c2,[bar("T2",10.5,11.5,10.4,11)]).reason,"INTRADAY_TP");
assert.equal(evaluateC3Execution(c2,[bar("T2",10.5,11.5,9.5,10)]).reason,"INTRADAY_SL_FIRST_PROXY");
assert.equal(evaluateC3Execution(c3,[bar("T2",10,10.5,9.8,10.1)]).reason,"OPEN_BREAKEVEN");
// 一字跌停在任何分支都卖不出：不得按开盘价记 OPEN_SL
for(const plan of [c1,c2,c3]){const r=evaluateC3Execution(plan,[bar("T2",9.45,9.45,9.45,9.45)]);assert.equal(r.status,"QUEUED");assert.equal(r.reason,"ONE_WORD_DOWN_QUEUE");}
const cfill=evaluateC3Execution(c1,[bar("T2",9.45,9.45,9.45,9.45),{...bar("T3",9.3,9.6,9.2,9.4,9.45),downQueueFilled:true,downQueueFillPrice:9.3}]);
assert.equal(cfill.status,"EXITED");assert.equal(cfill.exitPrice,9.3);assert.equal(cfill.sampleGroup,"NOT_T2_CLOSE");
// 非一字的跌停开盘（盘中打开过）仍按开盘止损
assert.equal(evaluateC3Execution(c2,[bar("T2",9.45,9.8,9.45,9.6)]).reason,"OPEN_SL");
// 涨停价按整数分比对：prevClose 1.15 的涨停价是 1.27
assert.equal(buildC3Plan({entry:1.2,stopS:1.1,open1:1.2,close1:1.27,low1:1.18,atr14T1:.04,limitUp1:1.27}).branch,"CONTINUATION");
const s=summarizeC3Executions([c1,c2,c3,c4],[ext]);assert.equal(s.extendedHoldSamples,1);
console.log("C3 synthetic checks passed.");
