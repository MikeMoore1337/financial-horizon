import test from 'node:test';
import assert from 'node:assert/strict';
import {projectAuthorizedCashflow} from '../src/domain/cashflow/server-projection.ts';
import {createGoal} from '../src/domain/goals/engine.ts';

const id = n => 'c0000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [P,A,BILL,SALARY,R,F,T,V,L,LF,G,GE,RE,VE] = Array.from({length:14},(_,i)=>id(i+1));
const USER = 'a'.repeat(32);
const entity = (kind,id,data,entity_revision=1) => ({kind,id,data,entity_revision});
const obligation = (id, direction, starts_on, amount_minor, recurrence_unit='none', recurrence_every=1) =>
  entity('obligation',id,{title:'Синтетический план',direction,starts_on,amount_minor,
    recurrence_unit,recurrence_every,timezone:'UTC',category:null,deleted_at:null});
const txn = (id,kind,occurred_on,signed_minor,extra={}) =>
  entity('transaction',id,{kind,occurred_on,posted_at:occurred_on+'T12:00:00Z',note:null,
    reversed_transaction_id:null,postings:[{account_id:A,signed_minor}],...extra});
const settlement = (on,paid,amount,voided=false) =>
  entity('settlement',F,{obligation_id:BILL,occurrence_on:on,paid_on:paid,
    amount_minor:amount,voided_at:voided?'2026-11-09T12:00:00Z':null},voided?2:1);
const checkpoint = (opening='2026-11-01',cash=2_000_000) =>
  ({profileId:P,revision:20,openingDate:opening,accounts:[{id:A,currency:'RUB',openingBalanceCents:cash}]});
function wire(rows=[], reserved=0, cash=2_000_000) {
  const balance=rows.filter(e=>e.kind==='transaction')
    .flatMap(e=>e.data.postings).reduce((sum,p)=>sum+p.signed_minor,cash);
  return {schema_version:1,profile_id:P,currency:'RUB',revision:20,next_cursor:null,
    entities:[entity('account',A,{name:'Синтетический счёт',type:'bank',currency:'RUB',
      opening_minor:cash,balance_minor:balance,reserved_minor:reserved,available_minor:balance-reserved,
      archived_at:null}),...rows]};
}
const project = (raw,horizon=1,cp=checkpoint(),asOf='2026-11-10') =>
  projectAuthorizedCashflow(raw,P,USER,cp,asOf,horizon);
const on = (p,date) => {
  const result=p.result.days.find(d=>d.date===date);
  assert.ok(result,date);
  return result;
};

test('authorized obligation and salary are projected at all horizons from one revision',()=>{
  const raw=wire([obligation(BILL,'expense','2026-11-12',2_500_000),
    obligation(SALARY,'income','2026-11-20',5_000_000)]);
  const original=structuredClone(raw);
  for(const h of [1,3,6,12]){
    const p=project(raw,h);
    assert.deepEqual(p.result.firstCashGap,{date:'2026-11-12',shortfallCents:500_000});
    assert.equal(on(p,'2026-11-20').expectedBalanceCents,4_500_000);
    assert.equal(p.revision,20);
  }
  assert.deepEqual(raw,original);
});

test('an explicitly covered old debt is carried without rewriting current plan/fact',()=>{
  const raw=wire([obligation(BILL,'expense','2026-10-12',100_000,'month')]);
  const p=project(raw);
  assert.equal(p.result.totalOverdueExpenseCents,100_000);
  assert.equal(p.result.planVsActual.plannedExpenseCents,0);
  assert.equal(on(p,'2026-11-10').expectedBalanceCents,1_900_000);
  assert.equal(p.result.occurrences.find(o=>o.date==='2026-10-12').overdue,true);
  assert.equal(on(p,'2026-11-12').projectedExpenseCents,100_000);
});

test('old payment already in checkpoint does not create a second debit or debt',()=>{
  const raw=wire([obligation(BILL,'expense','2026-10-12',100_000,'month'),
    settlement('2026-10-12','2026-10-12',100_000),
    txn(T,'payment','2026-10-12',-100_000,{payment_link:{settlement_id:F,loan_payment_id:null}})]);
  const p=project(raw,1,checkpoint('2026-11-01',1_900_000));
  assert.equal(p.result.totalOverdueExpenseCents,0);
  assert.equal(p.result.confirmedAsOfBalanceCents,1_900_000);
  assert.equal(p.result.planVsActual.actualExpenseCents,0);
  assert.equal(on(p,'2026-11-12').projectedExpenseCents,100_000);
});

test('yearly cadence and leap-year month anchors do not drift',()=>{
  const start='2028-01-01';
  const raw=wire([obligation(BILL,'expense','2028-01-31',10_000,'month'),
    obligation(SALARY,'income','2028-02-29',50_000,'year',6)]);
  const p=project(raw,3,checkpoint(start),'2028-01-10');
  assert.deepEqual(p.result.occurrences.filter(x=>x.kind==='obligation').map(x=>x.date),
    ['2028-01-31','2028-02-29','2028-03-31']);
  assert.equal(on(p,'2028-02-29').projectedIncomeCents,50_000);
});

function reserve(events=[],allocated=500_000,overrides={}){
  return entity('reserve',R,{title:'Синтетический резерв',target_minor:2_500_000,
    target_on:'2026-11-15',archived_at:null,allocated_minor:allocated,obligation_id:BILL,
    account_id:A,opened_on:'2026-11-01',first_due_on:'2026-11-15',period_months:1,due_day:15,
    contribution_mode:'fixed',fixed_monthly_minor:200_000,opening_reserved_minor:500_000,
    opening_target_minor:2_500_000,cycle_number:1,
    allocations_by_account:allocated?[{account_id:A,allocated_minor:allocated}]:[],event_log:events,
    ...overrides},events.length+1);
}
function goal(){
  const record=createGoal({id:G,eventId:GE,on:'2026-11-02',title:'Цель',
    targetCents:100_000,targetDate:'2027-01-01',openingCents:100_000});
  return entity('goal',G,{account_id:A,saved_minor:100_000,event_log:record.events},record.events.length);
}
const baseBill=()=>obligation(BILL,'expense','2026-11-12',2_500_000,'month');
const reservePayment={id:RE,reserve_id:R,revision:5,cycle_number:1,
  occurred_on:'2026-11-06',kind:'payment',amount_minor:300_000,reserved_used_minor:300_000,
  transaction_id:T};
const postedReserve=()=>txn(T,'payment','2026-11-06',-300_000,{
  payment_link:{settlement_id:F,loan_payment_id:null},
  reserve_allocation:{id:id(99),reserve_id:R,account_id:A,delta_minor:-300_000,reverses_allocation_id:null}});

test('mandatory reserve replaces its obligation date; goal lock is added exactly once',()=>{
  const p=project(wire([baseBill(),reserve(),goal()],600_000),3);
  assert.equal(p.result.confirmedAsOfBalanceCents,2_000_000);
  assert.equal(p.result.confirmedAsOfReservedCents,600_000);
  assert.equal(on(p,'2026-11-12').projectedExpenseCents,0);
  assert.equal(on(p,'2026-11-15').projectedExpenseCents,2_500_000);
  assert.equal(on(p,'2026-11-15').expectedBalanceCents,-500_000);
  assert.equal(on(p,'2026-11-15').expectedReservedCents,100_000);
  assert.deepEqual(p.result.firstCashGap,{date:'2026-11-15',shortfallCents:600_000});
  assert.equal(on(p,'2026-12-15').projectedExpenseCents,2_500_000);
  assert.equal(on(p,'2026-12-12').projectedExpenseCents,0);
});

test('reserve payment releases only the posted portion and keeps one expense',()=>{
  const p=project(wire([baseBill(),reserve([reservePayment],200_000),goal(),
    settlement('2026-11-15','2026-11-06',300_000),postedReserve()],300_000));
  assert.equal(p.result.confirmedAsOfBalanceCents,1_700_000);
  assert.equal(p.result.confirmedAsOfReservedCents,300_000);
  assert.equal(p.result.planVsActual.actualExpenseCents,300_000);
  assert.equal(on(p,'2026-11-15').projectedExpenseCents,2_200_000);
  assert.equal(on(p,'2026-11-15').expectedBalanceCents,-500_000);
  assert.equal(on(p,'2026-11-15').expectedReservedCents,100_000);
});

test('reserve payment void compensates cash and lock on the actual reversal date',()=>{
  const voidEvent={id:VE,reserve_id:R,revision:6,cycle_number:1,
    occurred_on:'2026-11-09',kind:'void',target_event_id:RE};
  const rev=txn(V,'reversal','2026-11-09',300_000,{reversed_transaction_id:T,
    reserve_allocation:{id:id(100),reserve_id:R,account_id:A,delta_minor:300_000,
      reverses_allocation_id:id(99)}});
  const p=project(wire([baseBill(),reserve([reservePayment,voidEvent]),goal(),
    settlement('2026-11-15','2026-11-06',300_000,true),postedReserve(),rev],600_000));
  assert.equal(on(p,'2026-11-06').confirmedBalanceCents,1_700_000);
  assert.equal(on(p,'2026-11-06').confirmedReservedCents,300_000);
  assert.equal(on(p,'2026-11-09').confirmedBalanceCents,2_000_000);
  assert.equal(on(p,'2026-11-09').confirmedReservedCents,600_000);
  assert.equal(on(p,'2026-11-15').projectedExpenseCents,2_500_000);
});

test('closed reserve cycle is not charged again and future cadence is retained',()=>{
  const paid={...reservePayment,amount_minor:2_500_000,reserved_used_minor:500_000};
  const close={id:VE,reserve_id:R,revision:6,cycle_number:1,occurred_on:'2026-11-07',kind:'cycle_close'};
  const post=txn(T,'payment','2026-11-06',-2_500_000,{
    payment_link:{settlement_id:F,loan_payment_id:null},
    reserve_allocation:{id:id(99),reserve_id:R,account_id:A,delta_minor:-500_000,reverses_allocation_id:null}});
  const p=project(wire([baseBill(),reserve([paid,close],0,{target_on:'2026-12-15',cycle_number:2}),
    settlement('2026-11-15','2026-11-06',2_500_000),post],0,3_000_000),3,
    checkpoint('2026-11-01',3_000_000));
  assert.equal(p.result.confirmedAsOfBalanceCents,500_000);
  assert.equal(on(p,'2026-11-15').projectedExpenseCents,0);
  assert.equal(on(p,'2026-12-15').projectedExpenseCents,2_500_000);
});

test('loan payoff uses the current approximate calendar and never posts another installment',()=>{
  const loan=entity('loan',L,{title:'Кредит',opening_minor:1_000_000,payment_minor:100_000,
    apr_basis_points:0,term_months:10,due_day:12,as_of_date:'2026-11-01',calculation_version:1,
    imported_schedule:null,deleted_at:null});
  const fact=entity('loan_payment',LF,{loan_id:L,paid_on:'2026-11-06',amount_minor:1_000_000,
    strategy:'term',voided_at:null});
  const p=project(wire([loan,fact,txn(T,'payment','2026-11-06',-1_000_000,
    {payment_link:{settlement_id:null,loan_payment_id:LF}})]),12);
  assert.equal(p.loanProjection,'estimated-calendar');
  assert.equal(p.result.confirmedAsOfBalanceCents,1_000_000);
  assert.equal(p.result.expectedClosingBalanceCents,1_000_000);
  assert.equal(p.result.planVsActual.actualExpenseCents,1_000_000);
  assert.equal(p.result.days.some(d=>d.projectedExpenseCents!==0),false);
});

test('incomplete, stale and ambiguous reserve data fail closed',()=>{
  const raw=wire([baseBill(),reserve(),goal()],600_000);
  assert.throws(()=>project({...raw,next_cursor:'partial'}));
  assert.throws(()=>project(raw,1,{...checkpoint(),revision:19}));
  const wrong=structuredClone(raw);
  wrong.entities[0].data.reserved_minor=500_000;
  wrong.entities[0].data.available_minor=1_500_000;
  assert.throws(()=>project(wrong));
  const missing=wire([baseBill(),reserve([reservePayment],200_000)],200_000);
  assert.throws(()=>project(missing),/проводка|проводкой/);
  const legacy=wire([baseBill(),reserve([],500_000,{period_months:null})],500_000);
  assert.throws(()=>project(legacy),/Старый резерв/);
  const ambiguous=wire([obligation(BILL,'expense','2026-11-01',2_500_000,'month'),
    reserve([],500_000,{opened_on:'2026-11-02'})],500_000);
  assert.throws(()=>project(ambiguous),/неоднозначен/);
});


test('annual mandatory reserve allocates within a short horizon even when payment is outside it',()=>{
  const annual=obligation(BILL,'expense','2027-10-15',2_500_000,'year');
  const r=reserve([],500_000,{target_on:'2027-10-15',first_due_on:'2027-10-15',period_months:12});
  const p=project(wire([annual,r],500_000),1);
  assert.equal(on(p,'2026-11-15').projectedReserveDeltaCents,200_000);
  assert.equal(p.result.expectedClosingReservedCents,700_000);
  assert.equal(p.result.expectedClosingAvailableCents,1_300_000);
  assert.equal(p.result.days.some(d=>d.projectedExpenseCents>0),false);
});

test('next reserve cycle begins funding within the horizon after the current payment',()=>{
  const annual=obligation(BILL,'expense','2026-11-15',500_000,'year');
  const r=reserve([],500_000,{target_minor:500_000,opening_target_minor:500_000,
    period_months:12});
  const p=project(wire([annual,r],500_000),3);
  assert.equal(on(p,'2026-11-15').projectedExpenseCents,500_000);
  assert.equal(on(p,'2026-12-15').projectedReserveDeltaCents,200_000);
  assert.equal(on(p,'2027-01-15').projectedReserveDeltaCents,200_000);
  assert.equal(p.result.expectedClosingReservedCents,400_000);
  assert.equal(p.result.expectedClosingBalanceCents,1_500_000);
});

import {compareScenario,editableScenarioFlows} from '../src/domain/cashflow/scenarios.ts';
test('FH42 authorized scenario uses full verified snapshot and protects linked reserves',()=>{
 const raw=wire([baseBill(),reserve(),goal(),obligation(SALARY,'income','2026-11-20',4_000_000)],600_000);
 const original=structuredClone(raw),projection=project(raw,12),basis={...projection.scenarioBasis,cashflow:{...projection.scenarioBasis.cashflow,horizonMonths:1}};
 const base=project(raw,1).result;
 const flows=editableScenarioFlows(basis);assert.ok(!flows.some(f=>f.seriesId===BILL));
 const salary=flows.find(f=>f.seriesId===SALARY);assert.ok(salary);
 const c=compareScenario(basis,[{kind:'change-flow',sourceId:salary.id,anchor:salary.plan.dueDate,date:'2026-11-13',series:false}]);
 assert.deepEqual(c.baseline,base);assert.equal(c.scenario.firstCashGap,null);
 assert.equal(c.scenario.expectedClosingBalanceCents,base.expectedClosingBalanceCents);
 assert.equal(c.scenario.confirmedAsOfReservedCents,600_000);assert.deepEqual(raw,original);
});

test('confirmed historical XLSX payment reduces the remaining obligation but never books cash',()=>{
  const raw=wire([obligation(BILL,'expense','2026-11-12',100_000,'month'),
    settlement('2026-11-01','2026-11-09',25_000)]);
  assert.throws(()=>project(raw),/проводки/);
  const cp={...checkpoint(),historicalSettlementIds:[F]};
  const p=project(raw,1,cp);
  assert.equal(p.result.confirmedAsOfBalanceCents,2_000_000);
  assert.equal(p.result.planVsActual.actualExpenseCents,0);
  assert.equal(on(p,'2026-11-12').projectedExpenseCents,75_000);
  assert.equal(p.result.occurrences.find(o=>o.date==='2026-11-12').settledCents,25_000);
  assert.throws(()=>project(raw,1,{...checkpoint(),historicalSettlementIds:[F,F]}));
  assert.throws(()=>project(raw,1,{...checkpoint(),historicalSettlementIds:[F,id(88)]}));
  const linked=wire([obligation(BILL,'expense','2026-11-12',100_000,'month'),
    settlement('2026-11-12','2026-11-09',25_000),
    txn(T,'payment','2026-11-09',-25_000,{payment_link:{settlement_id:F,loan_payment_id:null}})]);
  assert.throws(()=>project(linked,1,cp),/уже связанная/);
  assert.equal(project(linked).result.confirmedAsOfBalanceCents,1_975_000);
});


test('#364 #365 один расход меняет долг и минимум до дохода только при активном зачёте',()=>{
  const day='2026-12-30';
  for(const [amount,status,balance,unpaid,min] of [
    [3000000,'separate',2000000,3000000,-1000000],
    [3000000,'active',2000000,0,2000000],
    [3000000,'removed',2000000,3000000,-1000000],
    [1200000,'active',3800000,1800000,2000000],
  ]){
    const rows=[obligation(BILL,'expense',day,3000000),obligation(SALARY,'income','2027-01-09',9800000),
      txn(T,'expense',day,-amount)];
    if(status!=='separate'){
      const fact=settlement(day,day,amount);
      fact.data.expense_transaction_id=T;
      if(status==='removed'){fact.entity_revision=2;fact.data.voided_at='2026-12-30T13:00:00Z';}
      rows.push(fact);
    }
    const p=project(wire(rows,0,5000000),1,checkpoint(day,5000000),day);
    assert.equal(p.result.confirmedAsOfBalanceCents,balance);
    assert.equal(p.result.planVsActual.actualExpenseCents,amount);
    assert.equal(p.result.occurrences.find(o=>o.date===day)?.remainingCents??0,unpaid);
    const before=p.result.days.filter(d=>d.date<'2027-01-09');
    assert.equal(before.length,10);
    assert.equal(Math.min(...before.map(d=>d.expectedBalanceCents)),min);
  }
});

test('#365 чужой, повторный или изменённый расход не проходит сверку',()=>{
  const day='2026-11-10',fact=settlement(day,day,20000);
  const rows=[obligation(BILL,'expense',day,50000),txn(T,'expense',day,-20000)];
  const linked={...fact,data:{...fact.data,expense_transaction_id:T}};
  for(const changes of [{amount_minor:19999},{paid_on:'2026-11-09'},{expense_transaction_id:V}])
    assert.throws(()=>project(wire([...rows,{...linked,data:{...linked.data,...changes}}])));
  assert.throws(()=>project(wire([...rows,linked,{...linked,id:V}])));
});

import {decodeCompleteFinanceState} from '../src/domain/accounts/server-snapshot.ts';
import {reconcileSignedBankMovements} from '../src/importers/bank-statements/server.ts';
test('#365 выписка распознаёт действующий зачёт и забывает снятую связь',()=>{
  const day='2026-11-10';
  for(const removed of [false,true]){
    const fact=settlement(day,day,20000,removed);
    fact.data.expense_transaction_id=T;
    const raw=wire([obligation(BILL,'expense',day,50000),txn(T,'expense',day,-20000),fact]);
    const state=decodeCompleteFinanceState(raw,P,USER);
    const rows=reconcileSignedBankMovements(state,[]);
    assert.equal(rows.length,1);
    assert.equal(rows[0].id,T);
    assert.equal(rows[0].linkedPaymentId,removed?null:F);
    assert.equal(rows[0].amountCents,20000);
  }
});

function openGoal(){
  const record=createGoal({id:G,eventId:GE,on:'2026-11-02',title:'Отпуск',
    targetCents:300_000,targetDate:'2027-02-02',openingCents:0});
  return entity('goal',G,{account_id:A,saved_minor:0,event_log:record.events},record.events.length);
}
test('#385 cumulative payday contributions stop at the target, including an already reached goal',()=>{
  const salary=obligation(SALARY,'income','2026-11-15',2_000_000,'month');
  salary.data.payday=[{kind:'contribution',active:true,id:SALARY,date:'2026-11-15',revision:1,
    account:A,goal:G,amount:300_000}];
  const p=project(wire([salary,openGoal()]),3);
  assert.equal(on(p,'2026-11-15').expectedReservedCents,300_000);
  assert.equal(p.result.expectedClosingReservedCents,300_000);
  assert.equal(project(wire([salary,goal()],100_000),3).result.expectedClosingReservedCents,100_000);
});
test('#385 exact B+ goal choice replaces the monthly recommendation before money is posted',()=>{
  const bill=obligation(BILL,'expense','2026-12-12',300_000,'month');
  const reserved=()=>on(project(wire([bill,openGoal()]),3),'2026-12-02').expectedReservedCents;
  assert.equal(reserved(),100_000);
  bill.data.goal_links=[{date:'2026-12-12',goal:G}];
  assert.equal(reserved(),0);
  bill.data.payday=[{kind:'rule',active:true,id:BILL,date:'2026-12-12',revision:1,goal:G}];
  bill.data.goal_links=[{date:'2026-12-12',goal:null}];
  assert.equal(reserved(),100_000);
});

test('#386 both funded portions release once after reversing the initial partial payment',()=>{
  const bill=obligation(BILL,'expense','2026-11-12',100_000,'month');
  bill.data.payday=[{kind:'move',id:BILL,date:'2026-11-12',active:true,revision:1,fixed:30000}];
  bill.data.goal_coverage=[30000,70000].map(saved=>({date:'2026-11-12',goal:G,saved}));
  const p=project(wire([bill,goal()],100000));
  assert.equal(p.result.confirmedAsOfReservedCents,100000);
  assert.equal(on(p,'2026-11-12').projectedExpenseCents,100000);
  assert.equal(on(p,'2026-11-12').expectedReservedCents,0);
  bill.data.payday=[];
  assert.throws(()=>project(wire([bill,goal()],100000)),/Повторное покрытие/);
});
