import test from 'node:test';
import assert from 'node:assert/strict';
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
