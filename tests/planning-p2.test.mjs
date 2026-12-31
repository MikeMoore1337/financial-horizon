import test from 'node:test'
import assert from 'node:assert/strict'
import {allowance,period,bands,boundaries,contribution,risk,purchase,runway} from '../src/domain/cashflow/planning.ts'
import {compareScenario} from '../src/domain/cashflow/scenarios.ts'
const today='2027-01-11',salary='2027-01-25'
const event=(id,kind,dueDate,amountCents)=>({id,kind,dueDate,amountCents})
const base=(extra={})=>({cashflow:{openingDate:today,asOfDate:today,horizonMonths:1,accounts:[{id:'a',currency:'RUB',openingBalanceCents:10000000}],reserves:[{id:'rent',accountId:'a',openingReservedCents:2000000}],plans:[event('rent','obligation','2027-01-12',1500000),event('loan','loan','2027-01-20',2000000),event('pay','income',salary,7000000),event('class','obligation','2027-02-02',2500000)],actuals:[],...extra},flows:[],goals:[],loans:[],loanFacts:[]})
const forecast=b=>compareScenario(b,[]).baseline
test('278: 14 days, exactly one floor, one kopeck and absent source',()=>{
 const b=base(),r=forecast(b)
 const c=allowance(r,b,['pay'],1000000)
 assert.equal(c.days,14);assert.equal(c.margin,3500000);assert.equal(c.daily,250000)
 assert.equal(allowance(r,b,['pay'],4500000).margin,0)
 assert.equal(allowance(r,b,['pay'],4500001).margin,-1)
 assert.equal(allowance(r,b,[],0),null)
 for(const amountCents of [500000,1500000]){
 const covered=base({reserveMovements:[{id:'use',date:'2027-01-12',kind:'release',status:'planned',amountCents}]})
 assert.equal(allowance(forecast(covered),covered,['pay'],1000000).margin,3500000+amountCents)
 }
})
test('279: boundaries, reschedule, actual salary and deduplication',()=>{
 const b=base(),r=forecast(b)
 assert.deepEqual(bands(['2027-12-25','2028-01-10','2028-03-01']),[{from:'2027-12-25',to:'2028-01-09'},{from:'2028-01-10',to:'2028-02-29'}])
 const dates=boundaries({...r,occurrences:[...r.occurrences,{planId:'two',date:salary,kind:'income',remainingCents:1}]},b,['pay','two'])
 assert.deepEqual(dates,[salary])
 assert.equal(period(r,today,'2027-01-24',1000000).closing,6500000)
 assert.equal(period(r, salary,'2027-02-09',1000000).closing,11000000)
 assert.equal(period(r,salary,today,0),null)
 b.cashflow.actuals.push({id:'early',planId:'pay',kind:'income',date:today,amountCents:7000000,occurrenceDate:salary})
 assert.deepEqual(boundaries(r,b,['pay']),[today])
})
test('280: individual risk despite consolidated surplus, protected funds and ambiguous order',()=>{
 const r=forecast(base()),w=[{id:'a',available:300000},{id:'b',available:10000000}]
 const v=risk(r,w,{rent:'a',loan:'b',class:'b'},[])
 assert.equal(v.rows[0].minimum,-1200000);assert.equal(v.rows[1].minimum,5500000)
 assert.deepEqual(risk(r,w,{},[]).unknown,['rent','loan','class'])
 const cover=risk(r,w,{rent:'a'},[{date:'2027-01-12',account:'a',series:'rent',delta:1500000}])
 assert.equal(cover.rows[0].minimum,300000)
 const same={...r,occurrences:[...r.occurrences,{planId:'more',kind:'income',remainingCents:1500000,date:'2027-01-12'}]}
 assert.equal(risk(same,w,{rent:'a',more:'a'},[]).rows[0].ambiguous,true)
})
test('382: exact prepared occurrence overrides the series wallet only for that instalment',()=>{
 const first='occ:'+JSON.stringify(['rent','2027-01-03']),second='occ:'+JSON.stringify(['rent','2027-01-08'])
 const r={asOfDate:today,occurrences:[first,second].map((planId,i)=>({planId,date:i?'2027-01-08':'2027-01-03',remainingCents:i?40000:360000,kind:'obligation'}))}
 const wallets=[{id:'a',available:0},{id:'b',available:0}]
 const covered=risk(r,wallets,{rent:'a'},[{date:today,account:'b',series:'rent',planId:first,delta:360000}])
 assert.deepEqual(covered.rows.map(row=>row.minimum),[-40000,0])
 assert.equal(covered.rows.reduce((n,row)=>n+row.minimum,0),-40000)
})
test('281: remainder, partial funding, date change and exact final cents',()=>{
 assert.equal(contribution(6000000,0,6).each,1000000)
 assert.equal(contribution(6000000,1500000,6).each,750000)
 assert.equal(contribution(6000000,1500000,3).each,1500000)
 assert.deepEqual(contribution(10000,0,3),{need:10000,each:3333,last:3334})
 assert.equal(contribution(500,600,0).need,0)
})
test('282: full suffix, equality, gap and no write',()=>{
 const b=base(),copy=structuredClone(b)
 const p=purchase(b,today,5000000,1000000)
 assert.equal(p.immediate,3000000);assert.equal(p.minimum,-500000);assert.equal(p.first,'2027-01-20')
 assert.equal(p.safe,salary);assert.equal(p.deficit,1500000)
 assert.equal(purchase(b,salary,5000000,1000000).minimum,4000000)
 assert.equal(purchase(b,today,3500000,1000000).first,'')
 assert.equal(purchase(b,today,3500001,1000000).safe,salary)
 assert.equal(purchase(b,today,15000000,1000000).safe,'')
 assert.equal(purchase(b,today,100,9000000).increase,100)
 assert.deepEqual(b,copy)
})
test('283: complete months, no transfers, reversed spending or technical corrections',()=>{
 const b=base({openingDate:'2026-10-01'})
 const tx={date:'2026-11-15',kind:'expense',amountCents:10500000}
 b.cashflow.actuals=[tx,{...tx,planId:'rent',amountCents:22500000},{...tx,voided:true},{...tx,kind:'transfer'},{...tx,kind:'adjustment-debit'},{...tx,date:today}]
 const m=runway(b,45000000,3,new Set())
 assert.equal(m.essential,6);assert.equal(m.normal,4.1)
 assert.equal(runway(b,45000000,6,new Set()),null)
 b.cashflow.actuals=[]
 assert.equal(runway(b,1,3,new Set()).normal,null)
})

test('salary today, partial receipts, first slot, pressure on payday and earlier gap',async()=>{
 const {slots}=await import('../src/domain/cashflow/planning.ts')
 assert.equal(slots('2027-01-26','2027-07-15',1),6)
 const b=base()
 const r=forecast(b)
 const unpaid={...r,occurrences:[...r.occurrences,{planId:'now',date:today,kind:'income',remainingCents:100}]}
 assert.equal(allowance(unpaid,b,['pay','now'],0),null)
 const actuals=[today,'2027-01-09'].map(date=>({date,kind:'income',planId:'now'}))
 assert.deepEqual(boundaries(unpaid,base({actuals}),['now','pay']),['2027-01-09',salary])
 b.cashflow.plans.push(event('utility','obligation',salary,2000000))
 assert.equal(allowance(forecast(b),b,['pay'],1000000).margin,1500000)
 const c=base({plans:[event('new','obligation',salary,6000000),event('old','obligation','2027-01-26',3000000)]})
 const v=purchase(c,today,3000000,0)
 assert.equal(v.firstNew,salary);assert.equal(v.firstBase,'2027-01-26');assert.equal(v.growth,3000000)
 assert.equal(purchase(c,'2027-01-27',1,0).firstBase,'2027-01-26')
})
test('year horizon: 4000 obligations and no budget mutation',()=>{
 const plans=Array.from({length:4000},(_,i)=>event('o'+i,'obligation','2027-12-01',100))
 const b=base({plans,horizonMonths:12})
 const p=purchase(b,today,7600000,0)
 assert.equal(p.minimum,0);assert.equal(p.first,'');assert.equal(b.cashflow.plans.length,4000)
})
