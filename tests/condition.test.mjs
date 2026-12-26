import {test} from 'node:test';
import assert from 'node:assert/strict';
import {composition,ratio,shareDifference,targetFor,warnings} from '../src/domain/analytics/condition.ts';
import {runway} from '../src/domain/cashflow/planning.ts';
const car={id:'a',version:1,name:'Авто',effective:'2026-10-01',position_type:'Автомобиль',amount_minor:115000000,archived:false,liquid:false};
const history=[car,{...car,version:2,effective:'2026-11-01',amount_minor:120000000},{...car,version:3,effective:'2026-12-01',archived:true}];
test('Only the latest effective valuation is counted, archive is not a sale',()=>{
 for(const [date,value] of [['2026-09-30',0],['2026-10-31',115000000],['2026-11-30',120000000],['2026-12-01',0]]){
  assert.equal(composition(history,date,[],[]).net,value);
 }
 assert.equal(composition(history,'2026-12-01',[],null).net,null);
});
test('Debt and overdraft remain liabilities',()=>{
 const a=composition([],'2026-11-30',[{name:'cash',value:12500000},{name:'card',value:-20000000}],[]);
 assert.equal(a.net,-7500000);
 assert.equal(a.debt,20000000);
 assert.equal(a.assets,12500000);
 assert.equal(composition([{...car,position_type:'Недвижимость',amount_minor:600000000}],'2026-10-31',[],[{name:'mortgage',value:320000000}]).net,280000000);
});
test('Target and ratios use integer rounding',()=>{
 assert.equal(ratio(100,0),null);
 assert.equal(ratio(1,16),6.3);
 assert.equal(ratio(-1,16),-6.3);
 assert.equal(targetFor(0,3,100,6),null);
 assert.deepEqual(targetFor(24000000,3,24000000,6),{goal:48000000,average:8000000,progress:50,remaining:24000000});
});
test('Essential expense selection is a union',()=>{
 const b={cashflow:{asOfDate:'2026-12-10',openingDate:'2026-08-01',actuals:[{id:'a',date:'2026-09-15',kind:'expense',amountCents:8000000,planId:'p'}]}};
 assert.equal(runway(b,24000000,3,new Set(['a']),{extra:new Set(['a']),exclude:new Set(),credit:true}).required,8000000);
 assert.equal(runway(b,24000000,6,new Set()),null);
});
const sample=(totals)=>totals.flatMap((amount,j)=>Array.from({length:4},(_,i)=>({date:'2026-'+String(11-j).padStart(2,'0')+'-10',category:'taxi',account:'a',amount:amount*25,id:j+':'+i,note:'trip '+i})));
test('Median and both materiality thresholds',()=>{
 const run=a=>warnings(sample(a),'2026-11-20').signals;
 assert.equal(run([14300,9900,10000,10500])[0].change,430000);
 assert.equal(run([10,5,5,5]).length,0);
 assert.equal(run([15000,10000,10000]).length,0);
 assert.equal(run([12000,10000,10000,10000]).length,0);
});
test('Same amount alone cannot identify duplicate purchases',()=>{
 const a=sample([400])[0];
 const b={...a,id:'other'};
 assert.equal(warnings([a,b],'2026-11-20').pairs.length,1);
 for(const diff of [{account:'b'},{category:'other'},{note:''},{date:'2026-11-12'}])
 assert.equal(warnings([a,{...b,...diff}],'2026-11-20').pairs.length,0);
});

test('Round the difference only once',()=>assert.equal(shareDifference(1,6,1,3),16.7));
test('Regular series and outlying receipt',()=>{
 const series=sample([599,399,399,399]).filter((_,i)=>i%4===0).map(x=>({...x,series:'one',amount:x.amount*4}));
 assert.equal(warnings(series,'2026-11-20').unusual.length,1);
 assert.equal(warnings(sample([15000,4000,4000,4000]),'2026-11-20').unusual.length,4);
});
test('Annual cost and split are counted once',()=>{
 const b={cashflow:{asOfDate:'2026-12-10',openingDate:'2026-08-01',actuals:[{id:'a',date:'2026-09-15',kind:'expense',amountCents:1200000,planId:'p'},{id:'b',date:'2026-10-20',kind:'expense',amountCents:80000}]}};
 const result=runway(b,24000000,3,new Set(),{extra:new Set(['a','b']),exclude:new Set(),credit:true,split:new Map([['b',30000]]),annual:new Map([['p',1200000]])});
 assert.equal(result.required,330000);
 assert.equal(result.all,1280000);
 b.cashflow.actuals[0].planId='occ:'+JSON.stringify(['p','2026-09-15']);
 assert.equal(runway(b,24000000,3,new Set(),{extra:new Set(),exclude:new Set(),credit:true,split:new Map([['b',30000]]),annual:new Map([['p',1200000]])}).required,330000);
});
