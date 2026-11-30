import test from 'node:test';
import assert from 'node:assert/strict';
import { readServerLoanReplaySource, replayConfirmedServerLoan } from '../src/domain/loans/server-replay.ts';
import { monthlyCashFlowMinor } from '../src/domain/accounts/ledger.ts';
import { decodeCompleteFinanceState } from '../src/domain/accounts/server-snapshot.ts';

const id = n => 'c0000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [P,A,L,F,T,V,F2,T2] = Array.from({length:8},(_,i)=>id(i+1));
const USER = 'a'.repeat(32);
const e = (kind,id,data,entity_revision=1) => ({kind,id,data,entity_revision});
const loan = () => e('loan',L,{title:'Synthetic loan',opening_minor:100_000,payment_minor:25_000,
  apr_basis_points:0,term_months:4,due_day:1,as_of_date:'2026-01-01',
  calculation_version:1,imported_schedule:null,deleted_at:null});
const fact = (fid=F,on='2026-02-01',amount=25_000,strategy='term',voided_at=null) =>
  e('loan_payment',fid,{loan_id:L,paid_on:on,amount_minor:amount,strategy,voided_at},voided_at?2:1);
const tx = (tid=T,fid=F,on='2026-02-01',amount=25_000) =>
  e('transaction',tid,{kind:'payment',occurred_on:on,posted_at:on+'T12:00:00Z',note:null,
    reversed_transaction_id:null,postings:[{account_id:A,signed_minor:-amount}],
    payment_link:{settlement_id:null,loan_payment_id:fid}});
const reversal = () => e('transaction',V,{kind:'reversal',occurred_on:'2026-02-02',
  posted_at:'2026-02-02T12:00:00Z',note:null,reversed_transaction_id:T,
  postings:[{account_id:A,signed_minor:25_000}]});
function wire(rows) {
  const opening=200_000;
  const balance=opening+rows.filter(x=>x.kind==='transaction')
    .flatMap(x=>x.data.postings).reduce((sum,p)=>sum+p.signed_minor,0);
  return {schema_version:1,profile_id:P,currency:'RUB',revision:7,next_cursor:null,
    entities:[e('account',A,{name:'Synthetic account',type:'cash',currency:'RUB',opening_minor:opening,
      balance_minor:balance,reserved_minor:0,available_minor:balance,archived_at:null}),loan(),...rows]};
}
const approved={agreementConfirmed:true,openingBalanceDateConfirmed:true,firstDueDate:'2026-02-01',
  dueDayAnchor:1,annualRateMicroPercent:0,dayCount:'ACT/365F',rounding:'HALF_UP',
  scheduleType:'annuity',installmentBasis:'fixed-contractual'};
const read=(raw,on='2026-02-10')=>readServerLoanReplaySource(raw,P,USER,L,on);
const regular=[{id:F,kind:'regular'}];

test('confirmed server loan facts are replayed once, with separate forecast and no ledger mutation',()=>{
  const raw=wire([fact(),tx()]);
  const before=structuredClone(raw);
  const source=read(raw);
  assert.equal(source.history.status,'ready');
  assert.equal(source.history.facts[0].accountId,A);
  const result=replayConfirmedServerLoan(source,approved,true,regular);
  assert.equal(result.actual.principalBalanceCents,75_000);
  assert.equal(result.actual.history.length,1);
  assert.equal(result.forecast.paidOffDate,'2026-05-01');
  assert.equal(result.forecast.rows.filter(row=>row.kind==='forecast').reduce((s,r)=>s+r.amountCents,0),75_000);
  assert.equal(result.bankParityVerified,false);
  assert.equal(result.storedDataChanged,false);
  assert.equal(monthlyCashFlowMinor(decodeCompleteFinanceState(raw,P,USER).ledger,'2026-02').expenseMinor,25_000);
  assert.deepEqual(raw,before);
});

test('missing confirmation or exact classification never guesses the historical payment kind',()=>{
  const source=read(wire([fact(),tx()]));
  for(const [terms,confirmed,classes] of [[{},true,regular],[approved,false,regular],
    [approved,true,[]],[approved,true,[{id:F2,kind:'regular'}]]]) {
    assert.throws(()=>replayConfirmedServerLoan(source,terms,confirmed,classes));
  }
  const extra=read(wire([fact(F,'2026-02-01',25_000,'amount'),tx()]));
  assert.throws(()=>replayConfirmedServerLoan(extra,approved,true,regular));
  const result=replayConfirmedServerLoan(extra,approved,true,[{id:F,kind:'extra'}]);
  assert.equal(result.actual.history[0].principalPaidCents,25_000);
});

test('legacy unlinked, mismatched amount or date never become a confirmed replay',()=>{
  for(const raw of [wire([fact()]),wire([fact(),tx(T,F,'2026-02-01',24_999)]),
    wire([fact(),tx(T,F,'2026-02-02')])]){
    const source=read(raw);
    assert.deepEqual(source.history,{status:'blocked',reason:'unlinked-or-inconsistent'});
    assert.throws(()=>replayConfirmedServerLoan(source,approved,true,regular));
  }
});

test('linked compensation excludes the voided fact while preserving the original ledger',()=>{
  const raw=wire([fact(F,'2026-02-01',25_000,'term','2026-02-02T12:00:00Z'),tx(),reversal()]);
  const before=structuredClone(raw);
  const source=read(raw);
  assert.deepEqual(source.history,{status:'ready',facts:[]});
  assert.equal(replayConfirmedServerLoan(source,approved,true,[]).actual.principalBalanceCents,100_000);
  assert.equal(monthlyCashFlowMinor(decodeCompleteFinanceState(raw,P,USER).ledger,'2026-02').expenseMinor,0);
  assert.deepEqual(raw,before);
});

test('opening-day, future or multiple same-day facts block replay; prior facts are not counted twice',()=>{
  for(const raw of [
    wire([fact(F,'2026-01-01'),tx(T,F,'2026-01-01')]),
    wire([fact(F,'2026-02-11'),tx(T,F,'2026-02-11')]),
    wire([fact(),tx(),fact(F2),tx(T2,F2)]),
  ]) assert.deepEqual(read(raw).history,{status:'blocked',reason:'ambiguous-date'});
  const old=read(wire([fact(F,'2025-12-01'),tx(T,F,'2025-12-01')]));
  assert.deepEqual(old.history,{status:'ready',facts:[]});
});

test('partial snapshots, another profile, unavailable loans and duplicated link proofs are rejected',()=>{
  const raw=wire([fact(),tx()]);
  assert.throws(()=>read({...raw,next_cursor:'partial'}));
  assert.throws(()=>readServerLoanReplaySource(raw,id(99),USER,L,'2026-02-10'));
  assert.throws(()=>readServerLoanReplaySource(raw,P,'',L,'2026-02-10'));
  assert.throws(()=>readServerLoanReplaySource(raw,P,USER,id(99),'2026-02-10'));
  assert.throws(()=>read(wire([fact(),tx(),tx(T2)])));
});

test('full imported bank schedule stays a separate read-only source with nullable fields',()=>{
  const raw=wire([]);
  raw.entities.find(x=>x.kind==='loan').data.imported_schedule=[
    {date:'2026-02-01',amountCents:25_000,balanceCents:75_000},
    {date:'2026-03-01',amountCents:25_000,interestCents:0,principalCents:25_000,balanceCents:50_000},
  ];
  const source=read(raw);
  assert.equal(source.bankSchedule.length,2);
  assert.equal(source.bankSchedule[0].interestCents,null);
  assert.equal(source.bankSchedule[1].principalCents,25_000);
});

test('a compensation across the opening checkpoint or after asOf is not silently discarded',()=>{
  const voided='2026-02-02T12:00:00Z';
  assert.deepEqual(read(wire([fact(F,'2025-12-01',25_000,'term',voided),
    tx(T,F,'2025-12-01'),reversal()])).history,{status:'blocked',reason:'ambiguous-date'});
  assert.deepEqual(read(wire([fact(F,'2026-02-01',25_000,'term',voided),
    tx(),reversal()]),'2026-02-01').history,{status:'blocked',reason:'ambiguous-date'});
  assert.deepEqual(read(wire([fact(F,'2026-02-01',25_000,'term',voided)]))
    .history,{status:'blocked',reason:'unlinked-or-inconsistent'});
});
