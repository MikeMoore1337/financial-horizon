import test from 'node:test';
import assert from 'node:assert/strict';
import { projectServerPaymentPlanner } from '../src/react/reserves-finance-gateway.ts';
import { statementSchedule, validStatementBindings } from '../src/importers/bank-statements/occurrences.ts';

const id = '11111111-1111-4111-8111-111111111111';
const due = '2026-12-08';
const movement = (date, amountCents=150000) =>
  ({kind:'expense',date,description:'Тренировка',amountCents,sourceKey:date});
function series(recurrence_unit='week', recurrence_every=1, starts_on='2026-12-01', payments=[], reserved=[]) {
  const planner = projectServerPaymentPlanner([
    {kind:'obligation',id,entity_revision:1,data:{
      direction:'expense',title:'Тренировка',amount_minor:150000,starts_on,recurrence_unit,recurrence_every,
    }},
    ...payments.map(([occurrence_on, amount_minor, voided_at=null],i)=>({
      kind:'settlement',id:id.slice(0,-1)+(i+2),entity_revision:1,
      data:{obligation_id:id,paid_on:occurrence_on,occurrence_on,amount_minor,voided_at},
    })),
  ]);
  return statementSchedule(planner,reserved);
}
for(const [unit,every,start,day,expected] of [
  ['week',1,'2026-12-01',due,due],
  ['week',1,'2026-12-01','2027-01-05','2027-01-05'],
  ['week',2,'2026-12-01','2027-01-05','2027-01-12'],
  ['week',2,'2026-12-01','2026-12-15','2026-12-15'],
  ['month',1,'2027-01-31','2027-02-25','2027-02-28'],
  ['month',1,'2027-01-31','2027-03-31','2027-03-31'],
  ['month',2,'2026-12-29','2027-02-28','2027-02-28'],
  ['month',2,'2026-12-29','2027-01-29',undefined],
  ['year',1,'2024-02-29','2027-02-27','2027-02-28'],
  ['year',1,'2024-02-29','2028-02-29','2028-02-29'],
  ['none',1,due,'2026-12-01',due],
  ['none',1,due,'2027-01-08',undefined],
]) test('#355 '+[unit,every,start,day].join(' '),()=>{
  assert.equal(series(unit,every,start)(movement(day))[0]?.due,expected);
});

test('#355 partial, voided, legacy monthly and simultaneous statement allocations',()=>{
  const candidates=series('week',1,'2026-12-01',[
    ['2026-12-01',150000],[due,50000],[due,60000,'2026-12-12T10:00:00Z'],
  ]);
  const op=movement(due,100000);
  const [exact,...later]=candidates(op);
  assert.deepEqual([exact.key,exact.left],[id+'|'+due,100000]);
  assert.deepEqual(later.map(item=>item.due),['2026-12-15','2026-12-22','2026-12-29']);
  assert.ok(candidates(movement(due,100001)).every(item=>item.due!==due));
  const monthly=series('month',1,'2026-10-31',[['2026-12-01',50000]]);
  assert.equal(monthly(op)[0].left,100000);
  const rows=[{status:'ready',existingIds:['tx'],operation:{...op,sourceKey:'a',amountCents:60000}},
    {status:'ready',existingIds:['tx'],operation:{...op,sourceKey:'b',amountCents:40000}}];
  const bindings={a:exact.key,b:exact.key};
  assert.ok(validStatementBindings(rows,bindings,candidates));
  rows[1].operation.amountCents++;
  assert.equal(validStatementBindings(rows,bindings,candidates),false);
  assert.ok(validStatementBindings(rows,{a:exact.key,b:later[0].key},candidates));
  assert.ok(validStatementBindings(rows.slice(1),bindings,candidates));
  assert.equal(validStatementBindings(rows,{a:'paid|tx',b:'paid|tx'},candidates),false);
  assert.equal(validStatementBindings(rows,{a:'paid|tx'},candidates,new Set()),false);
  assert.equal(validStatementBindings(rows,{a:'paid|tx'},candidates,new Set(['tx'])),true);
  rows[0].status='possible-duplicate';
  assert.equal(validStatementBindings(rows,{a:exact.key},candidates),false);
});

test('#355 active reserve and stale matches cannot turn into a separate debit',()=>{
  const reserved=series('week',1,'2026-12-01',[],[id]);
  const op=movement(due);
  assert.deepEqual(reserved(op),[]);
  const stale=[{operation:op,status:'ready',existingIds:[]}];
  assert.equal(validStatementBindings(stale,{[due]:id+'|'+due},reserved),false);
  assert.equal(validStatementBindings(stale,{[due]:'paid|earlier'},reserved),false);
  assert.equal(validStatementBindings(stale,{},reserved),true);
});
