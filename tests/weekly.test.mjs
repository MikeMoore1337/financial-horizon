import test from 'node:test';
import assert from 'node:assert/strict';
import { getMonthEvents } from '../finance.js';
test('weekly subscription has separate settlement keys across a year boundary',()=>{
 const state={entries:[{id:'a',kind:'expense',date:'2026-12-25',recurrence:'weekly',amountCents:10000}],settlements:[{entryId:'a',occurrence:'2027-01',exactDate:'2027-01-08',amountCents:6000}]};
 const rows=getMonthEvents(state,'2027-01');
 assert.deepEqual(rows.map(e=>e.date),['2027-01-01','2027-01-08','2027-01-15','2027-01-22','2027-01-29']);
 assert.deepEqual(rows.map(e=>e.paidCents),[0,6000,0,0,0]);
 assert.equal(new Set(rows.map(e=>e.key)).size,5);
});
