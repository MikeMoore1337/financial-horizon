import test from 'node:test';
import assert from 'node:assert/strict';
import {projectGuestCashflow} from '../src/domain/cashflow/guest-projection.ts';
import {createGoal} from '../src/domain/goals/engine.ts';

const uuid=n=>'c0000000-0000-4000-8000-'+String(n).padStart(12,'0');
const hash=n=>n.toString(16).padStart(64,'0');
const A=uuid(1),B=uuid(2),E=uuid(3),P=uuid(4),G=uuid(5),GE=uuid(6),L=uuid(7);
const scope='guest-state-v2', now='2026-11-10';
const account=(id=A,openingMinor=2_000_000)=>({id,name:'Тестовый счёт',currency:'RUB',openingMinor});
const entry=(id=E,kind='expense',date='2026-11-12',amountCents=2_500_000)=>({id,title:'Тест',kind,date,amountCents,recurrence:'once',category:'Тест'});
const state=(patch={})=>({version:2,revision:20,entries:[],loans:[],settlements:[],loanPayments:[],categories:[],audit:[],settings:{currency:'RUB'},
  bankStatements:{version:1,accounts:[account()],operations:[],batches:[]},...patch});
const cp=(accounts=[{id:A,currency:'RUB',openingBalanceCents:2_000_000}],paymentLinks=[])=>({scope,revision:20,openingDate:'2026-11-01',accounts,paymentLinks});
const project=(s,checkpoint=cp(),horizon=1)=>projectGuestCashflow(s,scope,checkpoint,now,horizon);
const op=(n,kind,date,amountCents,accountId=A,targetAccountId=null)=>({sourceKey:hash(n),fingerprint:hash(n+100),externalId:null,date,amountCents,kind,description:'Тест',accountId,targetAccountId,category:null,batchKey:hash(999)});
const bank=(operations=[],accounts=[account()],cancelled=false)=>({version:1,accounts,operations,batches:operations.length?[{batchKey:hash(999),fileDigest:hash(998),operationCount:operations.length,committedStateRevision:1,cancelledStateRevision:cancelled?2:null}]:[]});
const fact=(amountCents=500_000)=>({id:P,entryId:E,occurrence:'2026-11',date:'2026-11-06',amountCents,createdAt:'2026-11-06T12:00:00Z'});
test('guest oracle and all horizons without writes',()=>{
 const s=state({entries:[entry(),entry(uuid(99),'income','2026-11-20',5_000_000)]});
 const before=structuredClone(s);
 for(const h of [1,3,6,12]) {
  const p=project(s,cp(),h);
  assert.equal(p.status,'ready');
  assert.deepEqual(p.result.firstCashGap,{date:'2026-11-12',shortfallCents:500_000});
  assert.equal(p.result.confirmedAsOfBalanceCents,2_000_000);
 }
 assert.deepEqual(s,before);
});
test('legacy backup, missing accounts, and unreconciled payment yield explicit insufficient data',()=>{
 const s=state(); delete s.bankStatements;
 assert.deepEqual(project(s),{status:'insufficient-data',reason:'missing-accounts'});
 assert.deepEqual(project({...s,version:1},null),{status:'insufficient-data',reason:'missing-checkpoint'});
 assert.deepEqual(project(state(),null),{status:'insufficient-data',reason:'missing-checkpoint'});
 assert.deepEqual(project(state({entries:[entry()],settlements:[fact()]})),{status:'insufficient-data',reason:'unreconciled-payments'});
});
test('matching amount/date alone never establishes a link; explicit link books payment once',()=>{
 const s=state({entries:[entry()],settlements:[fact()],bankStatements:bank([op(1,'expense','2026-11-06',500_000)])});
 assert.equal(project(s).reason,'unreconciled-payments');
 const proof=cp(undefined,[{kind:'settlement',factId:P,movementId:hash(1)}]);
 const p=project(s,proof);
 assert.equal(p.result.confirmedAsOfBalanceCents,1_500_000);
 assert.equal(p.result.planVsActual.actualExpenseCents,500_000);
 assert.equal(p.result.days.find(d=>d.date==='2026-11-12').projectedExpenseCents,2_000_000);
 assert.deepEqual(p.result.firstCashGap,{date:'2026-11-12',shortfallCents:500_000});
});
test('duplicate, wrong amount, cancelled bank row and wrong kind cannot prove a payment',()=>{
 const s=state({entries:[entry()],settlements:[fact()],bankStatements:bank([op(1,'expense','2026-11-06',500_000)])});
 const link={kind:'settlement',factId:P,movementId:hash(1)};
 assert.throws(()=>project(s,cp(undefined,[link,link])));
 assert.throws(()=>project({...s,settlements:[fact(400_000)]},cp(undefined,[link])));
 assert.throws(()=>project({...s,bankStatements:bank([op(1,'expense','2026-11-06',500_000)],[account()],true)},cp(undefined,[link])));
 assert.throws(()=>project({...s,bankStatements:bank([op(1,'income','2026-11-06',500_000)])},cp(undefined,[link])));
});
test('checkpoint must match each account, scope and current revision; transfers are neutral',()=>{
 const accounts=[account(),account(B,100_000)];
 const s=state({bankStatements:bank([op(1,'transfer','2026-11-06',400_000,A,B)],accounts)});
 const valid=cp([{id:A,currency:'RUB',openingBalanceCents:2_000_000},{id:B,currency:'RUB',openingBalanceCents:100_000}]);
 const p=project(s,valid);
 assert.equal(p.result.confirmedAsOfBalanceCents,2_100_000);
 assert.equal(p.result.planVsActual.actualExpenseCents,0);
 assert.throws(()=>project(s,{...valid,revision:19}));
 assert.throws(()=>project(s,cp()));
 assert.throws(()=>projectGuestCashflow(s,'account-state-v2',valid,now,1));
 assert.throws(()=>project(s,{...valid,accounts:[{...valid.accounts[0],openingBalanceCents:1_999_999},{...valid.accounts[1],openingBalanceCents:100_001}]}));
});
test('cancelled import is excluded, not interpreted as refund',()=>{
 const p=project(state({bankStatements:bank([op(1,'expense','2026-11-06',500_000)],[account()],true)}));
 assert.equal(p.result.confirmedAsOfBalanceCents,2_000_000);
 assert.equal(p.result.planVsActual.actualExpenseCents,0);
 assert.equal(p.result.planVsActual.actualIncomeCents,0);
});
test('guest virtual goal reservation does not create an expense',()=>{
 const g=createGoal({id:G,eventId:GE,on:'2026-11-02',title:'Цель',targetCents:500_000,targetDate:'2027-01-02',openingCents:100_000,monthlyCents:0});
 const p=project(state({guestGoals:{version:1,goals:[{id:G,kind:'goal',entity_revision:1,data:{account_id:A,event_log:g.events,saved_minor:100_000}}]}}));
 assert.equal(p.result.confirmedAsOfReservedCents,100_000);
 assert.equal(p.result.confirmedAsOfBalanceCents,2_000_000);
 assert.equal(p.result.planVsActual.actualExpenseCents,0);
});
test('reconciled full early payoff has no repeated loan installments',()=>{
 const loan={id:L,title:'Кредит',openingCents:1_000_000,paymentCents:100_000,apr:0,termMonths:10,dueDay:12,asOfDate:'2026-11-01'};
 const payment={id:P,loanId:L,date:'2026-11-06',amountCents:1_000_000,strategy:'term',createdAt:'2026-11-06T12:00:00Z'};
 const s=state({loans:[loan],loanPayments:[payment],bankStatements:bank([op(1,'expense','2026-11-06',1_000_000)])});
 assert.equal(project(s).reason,'unreconciled-payments');
 const p=project(s,cp(undefined,[{kind:'loan-payment',factId:P,movementId:hash(1)}]),12);
 assert.equal(p.result.expectedClosingBalanceCents,1_000_000);
 assert.equal(p.result.planVsActual.actualExpenseCents,1_000_000);
 assert.equal(p.result.days.some(d=>d.projectedExpenseCents!==0),false);
});
test('future bank movements and future batch revisions are rejected',()=>{
 assert.throws(()=>project(state({bankStatements:bank([op(1,'expense','2026-11-20',100)])})));
 const b=bank([op(1,'expense','2026-11-06',100)]); b.batches[0].committedStateRevision=21;
 assert.throws(()=>project(state({bankStatements:b})));
});

import {compareScenario,editableScenarioFlows} from '../src/domain/cashflow/scenarios.ts';
test('FH42 guest future anchor can be moved inside a shorter horizon without mutation',()=>{
 const s=state({entries:[entry(),entry(uuid(99),'income','2027-01-20',4_000_000)]}),before=structuredClone(s);
 const p=project(s,cp(),12),basis={...p.scenarioBasis,cashflow:{...p.scenarioBasis.cashflow,horizonMonths:1}};
 const salary=editableScenarioFlows(basis).find(f=>f.seriesId===uuid(99));assert.ok(salary);
 const c=compareScenario(basis,[{kind:'change-flow',sourceId:salary.id,anchor:salary.plan.dueDate,date:'2026-11-11',series:false}]);
 assert.deepEqual(c.baseline,project(s,cp(),1).result);assert.equal(c.scenario.firstCashGap,null);
 assert.equal(c.scenario.expectedClosingBalanceCents,3_500_000);assert.deepEqual(s,before);
});
