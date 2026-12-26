import test from 'node:test';
import assert from 'node:assert/strict';
import {daily,timeline,simulate} from '../src/domain/cashflow/assistant.ts';
import {equivalent} from '../src/domain/cashflow/services.ts';
import {compareScenario} from '../src/domain/cashflow/scenarios.ts';
import {allowance,risk} from '../src/domain/cashflow/planning.ts';

const today='2026-12-26',next='2027-01-05';
const event=(id,kind,dueDate,amountCents)=>({id,kind,dueDate,amountCents});
function context(extra={}){
 const b={cashflow:{openingDate:today,asOfDate:today,horizonMonths:1,reserves:[],accounts:[{id:'a',currency:'RUB',openingBalanceCents:8500000}],plans:[event('rent','obligation','2026-12-27',4500000),event('bills','obligation','2026-12-29',500000),event('pay','income',next,8000000),event('pay2','income','2027-01-15',3000000)],actuals:[{id:'buy',kind:'expense',date:today,amountCents:120000}],...extra},flows:[],goals:[],loans:[],loanFacts:[]};
 const r=compareScenario(b,[]).baseline;
 return {b,r};
}
const selected=['pay','pay2'];
test('P4: one expenditure, two independent indicators',()=>{
 const {r,b}=context();
 const cap=allowance(r,b,selected,500000);
 assert.equal(cap.daily,288000);
 assert.deepEqual(daily(cap.margin,cap.days,today,b.cashflow.actuals,new Set()),{start:300000,spent:120000,left:180000,tomorrow:320000});
 const days=timeline(r);
 assert.equal(days.at(-1).expectedAvailableCents,r.expectedClosingAvailableCents);
 assert.deepEqual(days.filter(d=>d.items.length).map(d=>d.expectedAvailableCents),[3880000,3380000,11380000,14380000]);
 assert.equal(days.find(d=>d.date===next).low,3380000);
});
test('P4: ignore loan links, transfers, paid portions and voids',()=>{
 const facts=[{planId:'rent'},{voided:true},{historicalOnly:true},{kind:'transfer'},{id:'loan'},{date:'2026-12-25'}].map(v=>({kind:'expense',date:today,amountCents:10000,...v}));
 assert.equal(daily(1,1,today,facts,new Set(['loan'])).spent,0);
 assert.equal(daily(100,3,today,[],new Set()).start,33);
 assert.throws(()=>daily(0,0,today,[],new Set()));
});
for(const [spent,left,tomorrow] of [[120000,180000,390000],[420000,-120000,240000]]){
 test('P4: redistribution '+spent,()=>assert.deepEqual(daily(900000-spent,3,today,[{kind:'expense',date:today,amountCents:spent}],new Set()),{spent,left,tomorrow,start:300000}));
}
test('P4: one kopeck, floor, dated gap, threshold, full suffix and no writes',()=>{
 const data=context(), copy=structuredClone(data);
 const run=(price,limit=0,w)=>simulate(data.r,data.b,selected,today,price,500000,limit,w);
 assert.equal(run(2880000).safe.date,today);
 assert.equal(run(2880001).status,'Будет затронут страховой остаток');
 assert.equal(run(2500000,38001).safe.date,'2026-12-27');
 const failed=run(3500000);
 assert.equal(failed.first,'2026-12-29');
 assert.deepEqual(failed.safe,{date:next,remaining:7880000,average:738000,conditional:true});
 const w=risk(data.r,[{id:'a',name:'A',available:400000,revision:1}],{},[]).rows[0];
 assert.equal(run(500000,0,w).status,'Недостаточно на счёте');
 assert.deepEqual(data,copy);
});
test('P4: recurring equivalents do not assume four weeks',()=>{
 const item=(amount_minor,recurrence_unit='month',recurrence_every=1)=>({amount_minor,recurrence_unit,recurrence_every});
 assert.deepEqual(equivalent([item(39900),item(59900),item(29900)]),{month:129700,year:1556400});
 assert.deepEqual(equivalent([item(10000,'week')]),{month:43333,year:520000});
 assert.deepEqual(equivalent([item(120000,'year'),item(30000,'month',3),item(60000,'month',6)]),{month:30000,year:360000});
});
for(const debit of [9000,11000])test('P4: before salary risk '+debit,()=>{
 const {r,b}=context({actuals:[],accounts:[{id:'a',currency:'RUB',openingBalanceCents:10000}],plans:[event('rent','obligation',next,debit),event('pay','income',next,80000),event('pay2','income','2027-01-15',30000)]});
 const result=simulate(r,b,selected,today,2000,0,0);
 assert.equal(result.first,next);
 assert.equal(result.minimum,8000-debit);
 assert.equal(result.safe?.date,debit>10000?undefined:next);
});
