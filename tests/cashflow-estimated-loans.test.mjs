import test from 'node:test';
import assert from 'node:assert/strict';
import {projectEstimatedLoanOccurrences} from '../src/domain/cashflow/estimated-loans.ts';
import {forecastCashflow} from '../src/domain/cashflow/engine.ts';

const loan=(patch={})=>({id:'loan',openingCents:250000,paymentCents:100000,apr:0,
  termMonths:3,dueDay:12,asOfDate:'2026-11-01',...patch});
const fact=(date,amountCents,patch={})=>({id:'payment-'+date,loanId:'loan',date,amountCents,
  strategy:'term',createdAt:date+'T12:00:00Z',...patch});
const project=(loans=[loan()],facts=[],asOf='2026-11-10',end='2027-11-10')=>
  projectEstimatedLoanOccurrences(loans,facts,asOf,end);

test('estimated loan pays 100k + 100k + 50k once, not 12 full installments',()=>{
  const input=[loan()],original=structuredClone(input);
  const rows=project(input);
  assert.deepEqual(rows.map(r=>[r.date,r.plannedCents,r.remainingCents]),[
    ['2026-11-12',100000,100000],['2026-12-12',100000,100000],['2027-01-12',50000,50000],
  ]);
  assert.deepEqual(input,original);
});
test('late full payoff clears obsolete overdue exposure but preserves historical calendar plan and real facts',()=>{
  const payments=[fact('2026-12-06',250000)];
  const rows=project([loan()],payments,'2026-12-10','2027-12-10');
  assert.deepEqual(rows.map(r=>[r.date,r.plannedCents,r.paidCents,r.remainingCents]),[
    ['2026-11-12',100000,0,0],
  ]);
  const p=forecastCashflow({openingDate:'2026-11-01',asOfDate:'2026-12-10',horizonMonths:3,
    openingBalanceCents:1000000,openingReservedCents:0,
    plans:rows.map(r=>({id:r.date,kind:'loan',dueDate:r.date,amountCents:r.plannedCents,
      loanCoveredCents:r.paidCents,loanExposureCents:r.remainingCents,carryUnpaidBeforeOpening:true})),
    actuals:[{id:'real',date:'2026-12-06',kind:'expense',amountCents:250000}]});
  assert.equal(p.confirmedAsOfBalanceCents,750000);
  assert.equal(p.planVsActual.plannedExpenseCents,100000);
  assert.equal(p.planVsActual.actualExpenseCents,250000);
  assert.equal(p.occurrences[0].settledCents,0);
  assert.equal(p.occurrences[0].remainingCents,0);
  assert.equal(p.totalOverdueExpenseCents,0);
  assert.equal(p.expectedClosingBalanceCents,750000);
});
test('partial payment before due and hypothetical future payments conserve zero-interest principal',()=>{
  const rows=project([loan()],[fact('2026-11-06',40000)]);
  assert.deepEqual(rows.map(r=>[r.date,r.paidCents,r.remainingCents]),[
    ['2026-11-12',40000,60000],['2026-12-12',0,100000],['2027-01-12',0,50000],
  ]);
});
test('old missed monthly amount is caught up once and never exceeds total remaining debt',()=>{
  const rows=project([loan()],[],'2026-12-10','2027-12-10');
  assert.deepEqual(rows.map(r=>[r.date,r.remainingCents]),[
    ['2026-11-12',100000],['2026-12-12',100000],['2027-01-12',50000],
  ]);
  const small=project([loan({openingCents:50000})],[],'2026-12-20','2027-12-20');
  assert.deepEqual(small.map(r=>r.remainingCents),[50000,0]);
});
test('interest and final payment follow the legacy monthly rounding model',()=>{
  const rows=project([loan({openingCents:150000,paymentCents:100000,apr:12})]);
  // November interest 1500, principal remains 51500. December interest 515.
  assert.deepEqual(rows.map(r=>r.remainingCents),[100000,52015]);
});
test('month-end anchor clamps in leap February without drift',()=>{
  const rows=project([loan({openingCents:300000,dueDay:31,asOfDate:'2028-01-01'})],[],
    '2028-01-05','2028-05-05');
  assert.deepEqual(rows.map(r=>r.date),['2028-01-31','2028-02-29','2028-03-31']);
});
test('unknown schedule, invalid or ambiguous facts cannot become zero debt',()=>{
  assert.throws(()=>project([loan({paymentCents:0})]));
  assert.throws(()=>project([loan()],[fact('2026-11-20',100000)]));
  assert.throws(()=>project([loan()],[fact('2026-11-06',10000,{strategy:'amount'}),
    fact('2026-11-06',10000,{id:'different'})]));
  assert.throws(()=>project([loan({openingCents:Number.MAX_SAFE_INTEGER+1})]));
  assert.throws(()=>project([loan({openingCents:1_000_000_000_001})]));
  assert.throws(()=>project([loan({paymentCents:1_000_000_000_001})]));
  assert.throws(()=>project([loan()],[fact('2026-11-06',1_000_000_000_001)]));
  assert.throws(()=>project([loan({asOfDate:'0099-11-01'})]));
});
test('loan exposure cannot fabricate facts or be applied to other plans',()=>{
  const base={openingDate:'2026-11-01',asOfDate:'2026-11-10',horizonMonths:1,
    openingBalanceCents:1000000,openingReservedCents:0,actuals:[]};
  const p={id:'loan',kind:'loan',dueDate:'2026-11-12',amountCents:100000,loanCoveredCents:20000};
  for(const patch of [{loanExposureCents:80001},{loanExposureCents:-1},{loanExposureCents:NaN},
    {kind:'income',loanExposureCents:0},{loanCoveredCents:undefined,loanExposureCents:0}]){
    assert.throws(()=>forecastCashflow({...base,plans:[{...p,...patch}]}));
  }
  const r=forecastCashflow({...base,plans:[{...p,loanExposureCents:50000}]});
  assert.equal(r.occurrences[0].settledCents,20000);
  assert.equal(r.occurrences[0].remainingCents,50000);
  assert.equal(r.confirmedAsOfBalanceCents,1000000);
  assert.equal(r.expectedClosingBalanceCents,950000);
});
