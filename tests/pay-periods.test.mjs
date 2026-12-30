import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyState,getMonthEvents,monthTotals} from '../finance.js';
import {projectPayPeriods,withPayPeriod,readPayPeriod,withoutPayPeriod} from '../src/domain/planner/pay-periods.mjs';
test('pay period follows source assignment, not calendar day, and recomputes when amounts change',()=>{
 const entries=[{id:'a',note:withPayPeriod('Income','Зарплата')},{id:'b',note:withPayPeriod('Income','Аванс')},
  {id:'x',note:withPayPeriod('Original note','Аванс')},{id:'y',note:withPayPeriod('Original note','Зарплата')}];
 const loans=[{id:'l',note:withPayPeriod('Synthetic loan','Зарплата')}];
 const events=[{source:'entry',id:'a',kind:'income',plannedCents:900000,date:'2026-11-15'},
  {source:'entry',id:'b',kind:'income',plannedCents:800000,date:'2026-11-30'},
  {source:'entry',id:'x',kind:'expense',plannedCents:170000,date:'2026-11-03'},
  {source:'entry',id:'y',kind:'expense',plannedCents:20000,date:'2026-11-21'},
  {source:'loan',id:'l',kind:'expense',plannedCents:300000,date:'2026-11-24'},
  {source:'entry',id:'new',kind:'expense',plannedCents:10000,date:'2026-11-25'}];
 const p=projectPayPeriods(events,entries,loans);
 assert.deepEqual(p.map(x=>[x.name,x.netCents]),[['Зарплата',580000],['Аванс',630000],['Без распределения',-10000]]);
 events[2].plannedCents=180000;
 assert.equal(projectPayPeriods(events,entries,loans)[1].netCents,620000);
 assert.equal(readPayPeriod(withPayPeriod(entries[2].note,'Зарплата')),'Зарплата');
 assert.equal(withoutPayPeriod(entries[2].note),'Original note');
 assert.deepEqual(projectPayPeriods(events,[],[]),[]);
});

function advancePlan(...expenses) {
 const note = withPayPeriod('', 'Аванс');
 const planner = emptyState();
 planner.entries = [
  {id:'advance', title:'Доход', kind:'income', amountCents:2_000_000, date:'2026-11-30', recurrence:'monthly', note},
  ...expenses.map(row => ({title:'Платёж', kind:'expense', recurrence:'once', note, ...row})),
 ];
 return planner;
}

function advanceFor(planner, month) {
 const events = getMonthEvents(planner, month);
 return projectPayPeriods(events, planner.entries, planner.loans).find(row => row.name === 'Аванс');
}

test('December advance funds both January due dates exactly once without moving calendar totals', () => {
 const planner = advancePlan(
  {id:'first', date:'2027-01-10', amountCents:240_000},
  {id:'second', date:'2027-01-11', amountCents:360_000},
 );
 const december = getMonthEvents(planner, '2026-12');
 const january = getMonthEvents(planner, '2027-01');
 assert.equal(monthTotals(december, planner, '2026-12').expenseCents, 0);
 assert.equal(monthTotals(january, planner, '2027-01').expenseCents, 600_000);
 assert.deepEqual(january.filter(e => e.kind === 'expense').map(e => [e.id, e.date]), [
  ['first', '2027-01-10'], ['second', '2027-01-11'],
 ]);
 const dec = advanceFor(planner, '2026-12');
 const jan = advanceFor(planner, '2027-01');
 assert.deepEqual([dec.expenseCents, dec.netCents, jan.expenseCents, jan.netCents],
  [600_000, 1_400_000, 0, 2_000_000]);
 assert.deepEqual(dec.assignments.map(e => [e.id, e.date]), [
  ['first', '2027-01-10'], ['second', '2027-01-11'],
 ]);
 assert.deepEqual(jan.assignments, []);
});

test('equal monthly payments belong to three distinct advance and due-date pairs across New Year', () => {
 const planner = advancePlan({id:'repeat', date:'2026-12-10', amountCents:240_000, recurrence:'monthly'});
 const advances = ['2026-11', '2026-12', '2027-01'].map(month => advanceFor(planner, month));
 assert.deepEqual(advances.map(row => row.expenseCents), [240_000, 240_000, 240_000]);
 assert.deepEqual(advances.map(row => [row.id, row.date, row.assignments.map(e => [e.id, e.date])]), [
  ['advance', '2026-11-30', [['repeat', '2026-12-10']]],
  ['advance', '2026-12-30', [['repeat', '2027-01-10']]],
  ['advance', '2027-01-30', [['repeat', '2027-02-10']]],
 ]);
});
