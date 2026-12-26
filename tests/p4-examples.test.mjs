import test from 'node:test';
import assert from 'node:assert/strict';
import {daily,timeline,simulate,delayed} from '../src/domain/cashflow/assistant.ts';
import {allowance,risk} from '../src/domain/cashflow/planning.ts';
import {equivalent} from '../src/domain/cashflow/services.ts';
import {compareScenario} from '../src/domain/cashflow/scenarios.ts';
const d='2026-12-26', t='2027-01-05', tomorrow='2026-12-27', later='2026-12-28';
const eq=assert.deepEqual;
function forecast(c, events=[], end=t, floor=0, start=d, actuals=[], reserve=0){
 const plans=events.map(([dueDate,n],i)=>({id:String(i),dueDate,kind:n>0?'income':'obligation',amountCents:Math.abs(n)*100}));
 if(end)plans.push({id:'pay',kind:'income',dueDate:end,amountCents:2000000});
 const b={cashflow:{openingDate:start,asOfDate:start,horizonMonths:1,accounts:[{id:'a',currency:'RUB',openingBalanceCents:c*100}],reserves:reserve?[{id:'rs',accountId:'a',openingReservedCents:reserve*100}]:[],plans,actuals},flows:[],goals:[],loans:[],loanFacts:[]};
 const r=compareScenario(b,[]).baseline;
 return {r,b,a:allowance(r,b,['pay'],floor*100)};
}
const spend=(margin,x,props={})=>daily(margin,3,d,[{id:'x',date:d,kind:'expense',amountCents:x,...props}],new Set());
const rate=(amount_minor,recurrence_unit)=>equivalent([{amount_minor,recurrence_unit,recurrence_every:1}]);
const purchase=n=>{const {r,b}=forecast(1500);return simulate(r,b,['pay'],d,n,50000,0)};
const examples=[
 ()=>eq(forecast(40000,[[tomorrow,-8000]],t,2000).a.daily,300000),
 ()=>eq(forecast(10000,[[tomorrow,4000],[later,-6000]],'2026-12-30').a.daily,200000),
 ()=>{eq(forecast(5000,[],d).a,null);eq(forecast(25000).a.daily,250000)},
 ()=>eq(forecast(10000,[],null).a,null),
 ()=>{const {r,b}=forecast(500,[],null);r.occurrences.push({date:'2026-12-25',kind:'income',remainingCents:2000000,planId:'pay'});eq(delayed(r,['pay']),true);eq(allowance(r,b,['pay'],0),null)},
 ()=>eq(forecast(0,[],'2026-12-31').a.daily,0),
 ()=>eq(forecast(0,[[tomorrow,-100]],'2026-12-31').a.margin,-10000),
 ()=>eq(forecast(1000,[[tomorrow,500],[later,-2000]]).a.minimum,-50000),
 ()=>eq(risk(forecast(3500,[[tomorrow,-800]]).r,[{id:'a',available:50000},{id:'b',available:300000}],{'0':'a'},[]).rows[0].minimum,-30000),
 ()=>eq(forecast(800,[[tomorrow,-900]]).a.minimum,-10000),
 ()=>eq(forecast(500,[[tomorrow,-800],[later,2000]]).a.minimum,-30000),
 ()=>eq(forecast(2000,[[d,-1000]],t,0,d,[{id:'part',kind:'expense',date:d,planId:'0',occurrenceDate:d,amountCents:40000}]).a.minimum,100000),
 ()=>eq(forecast(10000,[],t,1000,d,[],3000).a.margin,600000),
 ()=>eq(spend(100000,30000,{kind:'transfer'}).spent,0),
 ()=>{eq(forecast(9500,[],t,0,d,[],2500).a.margin,700000);eq(spend(700000,50000,{planId:'rs'}).spent,0)},
 ()=>eq(spend(250000,50000).left,50000),
 ()=>eq(spend(300000,70000,{voided:true}).left,100000),
 ()=>eq(spend(780000,120000).tomorrow,390000),
 ()=>eq(spend(480000,420000).tomorrow,240000),
 ()=>eq(spend(780000,120000,{date:'2026-12-25'}).left,260000),
 ()=>eq(forecast(2000,[],'2027-05-02',0,'2027-04-30').a.daily,100000),
 ()=>eq(forecast(3000,[],'2027-01-03',0,'2026-12-31').a.daily,100000),
 ()=>eq(forecast(3000,[],'2028-03-01',0,'2028-02-28').a.daily,150000),
 ()=>eq(timeline(forecast(600,[[tomorrow,-900],[tomorrow,1500]]).r)[1].low,-30000),
 ()=>eq(rate(120000,'year').month,10000),
 ()=>eq(rate(10000,'week').month,43333),
 ()=>eq(rate(40000,'month').year,480000),
 ()=>eq([100,67,34].map((n,i)=>daily(n,3-i,d,[],new Set()).start),[33,33,34]),
 ()=>eq(purchase(100000).safe.date,d),
 ()=>eq(purchase(100001).minimum,49999)
];
examples.forEach((fn,i)=>test('P4 v1 / '+(i+1),fn));
