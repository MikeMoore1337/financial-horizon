import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyState,getMonthEvents,monthTotals} from '../finance.js';
import {projectPayPeriods,payPeriodSummary,withPayPeriod,readPayPeriod,withoutPayPeriod} from '../src/domain/planner/pay-periods.mjs';
test('pay period follows source assignment, not calendar day, and recomputes when amounts change',()=>{
 const planner=advancePlan(
  {id:'x',date:'2026-12-03',amountCents:170000,note:withPayPeriod('Original note','Аванс')},
  {id:'y',date:'2026-11-21',amountCents:20000,note:withPayPeriod('Original note','Зарплата')},
  {id:'new',date:'2026-11-25',amountCents:10000,note:''},
 );
 const entries=planner.entries;
 entries[0].amountCents=800000;
 entries.unshift({id:'salary',title:'Доход',kind:'income',amountCents:900000,date:'2026-11-15',
  recurrence:'monthly',note:withPayPeriod('Income','Зарплата')});
 planner.loans.push({id:'l',title:'Кредит',note:withPayPeriod('Synthetic loan','Зарплата'),
  asOfDate:'2026-11-01',dueDay:24,paymentCents:300000,openingCents:600000,apr:0,termMonths:2});
 const summary=()=>payPeriodSummary(projectPayPeriods(planner,'2026-11','profile'));
 assert.deepEqual(summary().map(x=>[x.name,x.netCents]),[['Зарплата',580000],['Аванс',630000],['Без распределения',-10000]]);
 entries[2].amountCents=180000;
 assert.equal(summary()[1].netCents,620000);
 assert.equal(readPayPeriod(withPayPeriod(entries[2].note,'Зарплата')),'Зарплата');
 assert.equal(withoutPayPeriod(entries[2].note),'Original note');
 assert.deepEqual(projectPayPeriods(emptyState(),'2026-11','profile'),[]);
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
 return projectPayPeriods(planner, month, 'profile', events).find(row => row.name === 'Аванс');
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

test('receipt, partial settlement, reversal and overpayment affect only the exact occurrence', () => {
 const planner = advancePlan(
  {id:'first', date:'2027-01-10', amountCents:240_000},
  {id:'second', date:'2027-01-11', amountCents:360_000},
 );
 const read = () => advanceFor(planner,'2026-12');
 assert.deepEqual([read().receivedCents, read().settledCents, read().unpaidCents], [0,0,600_000]);
 planner.settlements.push(
  {id:'received',entryId:'advance',occurrence:'2026-12',date:'2027-01-01',amountCents:1_000_000},
  {id:'payment',entryId:'first',occurrence:'2027-01',date:'2026-12-31',amountCents:90_000},
 );
 const before=structuredClone(planner);
 const partial=read();
 assert.deepEqual(partial.assignments.map(e=>[e.id,e.settledCents,e.unpaidCents]),
  [['first',90_000,150_000],['second',0,360_000]]);
 assert.deepEqual([partial.receivedCents,partial.settledCents,partial.unpaidCents,partial.netCents],
  [1_000_000,90_000,510_000,1_400_000]);
 assert.deepEqual(read(),partial);
 assert.deepEqual(planner,before);
 assert.equal(monthTotals(getMonthEvents(planner,'2026-12'),planner,'2026-12').expensePaidCents,90_000);
 assert.equal(monthTotals(getMonthEvents(planner,'2027-01')).expensePaidCents,90_000);
 planner.settlements[1].voidedAt='2027-01-02T00:00:00Z';
 assert.deepEqual([read().settledCents,read().unpaidCents,read().netCents],[0,600_000,1_400_000]);
 planner.settlements.push({id:'extra',entryId:'first',occurrence:'2027-01',date:'2027-01-10',amountCents:300_000});
 planner.entries[0].amountCents=500_000;
 assert.deepEqual([read().settledCents,read().unpaidCents,read().netCents],[300_000,360_000,-100_000]);
 assert.equal(read().assignments[0].unpaidCents,0);
});

test('same-day boundaries, intervening salary, leap day and anchored March payday', () => {
 for (const [year,last] of [['2027','28'],['2028','29']]) {
  const planner=advancePlan(
   {id:'early',date:year+'-02-20',amountCents:20},
   {id:'same',date:year+'-02-'+last,amountCents:30},
   {id:'march',date:year+'-03-29',amountCents:40},
   {id:'annual',date:'2024-02-29',amountCents:50,recurrence:'yearly'},
  );
  planner.entries.push({id:'salary',title:'Аванс',kind:'income',amountCents:8_000,
   date:'2026-12-15',recurrence:'monthly',note:withPayPeriod('','Зарплата')});
  assert.deepEqual(advanceFor(planner,year+'-01').assignments.map(e=>e.id),['early']);
  const feb=advanceFor(planner,year+'-02');
  assert.equal(feb.date,year+'-02-'+last);
  assert.deepEqual(feb.assignments.map(e=>[e.id,e.date]),[
   ['same',feb.date],['annual',feb.date],['march',year+'-03-29'],
  ]);
  assert.equal(advanceFor(planner,year+'-03').date,year+'-03-30');
  assert.equal(advanceFor(planner,year+'-03').expenseCents,0);
 }
});

test('ties, missing or conflicting labels and historical debt never fall through to a guessed payday',()=>{
 const planner=advancePlan(
  {id:'unknown',date:'2027-01-01',amountCents:100,note:'Аванс'},
  {id:'conflict',date:'2027-01-02',amountCents:200,note:'Расчётный период: Аванс\nРасчётный период: Зарплата'},
  {id:'tied',date:'2027-01-03',amountCents:300},
  {id:'missing',date:'2027-01-04',amountCents:400,note:withPayPeriod('','Зарплата')},
  {id:'overdue',date:'2026-12-12',amountCents:90},
 );
 planner.entries.push({...planner.entries[0],id:'second',date:'2026-12-30'});
 const dec=projectPayPeriods(planner,'2026-12','A');
 assert.equal(dec.length,2);
 assert.ok(dec.every(e=>e.expenseCents===0));
 assert.deepEqual(advanceFor(planner,'2026-11').assignments.map(e=>e.id),['overdue']);
 const jan=projectPayPeriods(planner,'2027-01','A');
 const other=jan.find(row=>row.name==='Без распределения');
 assert.deepEqual(other.assignments.map(e=>e.id),['unknown','conflict','tied','missing']);
 assert.equal(other.expenseCents,1000);
 assert.equal(new Set(jan.map(e=>e.key)).size,3);
 planner.paydayAssignments=[{profileId:'A',source:'entry',id:'tied',date:'2027-01-03',
  incomeId:'second',incomeDate:'2026-12-30'}];
 const linked=projectPayPeriods(planner,'2026-12','A');
 assert.deepEqual(linked.map(e=>[e.id,e.expenseCents]),[['advance',0],['second',300]]);
 assert.equal(projectPayPeriods(planner,'2027-01','A').at(-1).expenseCents,700);
 const foreign=projectPayPeriods(planner,'2026-12','B');
 assert.notEqual(foreign[1].key,linked[1].key);
 assert.equal(foreign[1].expenseCents,0);
 planner.paydayAssignments.push({...planner.paydayAssignments[0],incomeId:'advance'});
 assert.equal(projectPayPeriods(planner,'2027-01','A').at(-1).expenseCents,1000);
});

test('weekly repeats, nonmonthly paydays and partial payments remain distinct',()=>{
 const planner=advancePlan({id:'week',date:'2026-12-30',amountCents:101,recurrence:'weekly'});
 planner.entries[0].date='2026-12-30';
 planner.entries[0].recurrenceEvery=3;
 planner.settlements.push({id:'part',entryId:'week',occurrence:'2027-01',exactDate:'2027-01-13',
  amountCents:71,date:'2027-01-10'});
 const row=advanceFor(planner,'2026-12');
 assert.equal(row.assignments.length,13);
 assert.equal(new Set(row.assignments.map(e=>e.key)).size,13);
 assert.equal(row.assignments.at(-1).date,'2027-03-24');
 assert.deepEqual(row.assignments.filter(e=>e.settledCents).map(e=>[e.date,e.unpaidCents]),[['2027-01-13',30]]);
 assert.deepEqual(projectPayPeriods(planner,'2027-01','profile'),[]);
 planner.entries[0].recurrence='weekly';
 planner.entries[0].recurrenceEvery=2;
 assert.deepEqual(projectPayPeriods(planner,'2027-01','profile').map(row=>[row.date,row.assignments.map(e=>e.date)]),
  [['2027-01-13',['2027-01-13','2027-01-20']],['2027-01-27',['2027-01-27','2027-02-03']]]);
});

test('one-off sources cover dated bills, with no arbitrary cutoff or unbounded balance',()=>{
 const planner=advancePlan({id:'future',date:'2029-03-10',amountCents:123});
 planner.entries[0].recurrence='once';
 assert.equal(advanceFor(planner,'2026-11').expenseCents,123);
 planner.entries[1].recurrence='yearly';
 assert.equal(projectPayPeriods(planner,'2026-11','profile'),null);
 planner.entries[1].recurrence='once';
 planner.entries[1].amountCents=Number.MAX_SAFE_INTEGER;
 planner.entries.push({...planner.entries[1],id:'extra',amountCents:1});
 assert.throws(()=>advanceFor(planner,'2026-11'),/сумма/);
 planner.missing=true;
 assert.equal(projectPayPeriods(planner,'2026-11','profile'),null);
 assert.deepEqual(payPeriodSummary(null),[]);
});

test('invalid links stay visible, exact links override a newer payday, records are never grouped by title',()=>{
 const p=advancePlan({id:'due',date:'2027-01-10',amountCents:1000});
 const link={profileId:'profile',source:'entry',id:'due',date:'2027-01-10',
  incomeId:'advance',incomeDate:'2026-11-30'};
 p.paydayAssignments=[link, {...link}];
 assert.deepEqual(advanceFor(p,'2026-11').assignments.map(e=>e.id),['due']);
 assert.equal(advanceFor(p,'2026-12').expenseCents,0);
 assert.equal(projectPayPeriods(p,'2027-01','profile').length,1);
 for(const incomeDate of ['2026-12-29','2027-01-30']){
  p.paydayAssignments=[{...link,incomeDate}];
  assert.equal(advanceFor(p,'2026-12').expenseCents,0);
  assert.equal(projectPayPeriods(p,'2027-01','profile').at(-1).name,'Без распределения');
 }
 p.entries.push({...p.entries[1]});
 assert.throws(()=>advanceFor(p,'2026-12'),/Повторный/);
});
