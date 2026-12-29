import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../finance.js';
import { addGuestBankAccount, commitGuestBankBatch, undoGuestBankBatch } from '../src/importers/bank-statements/guest-ledger.js';
import { applyGuestBudgetCommand } from '../src/domain/budgets/guest.mjs';
import { buildGuestAnalyticsReport } from '../src/domain/analytics/guest.mjs';

const id = n => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const hash = s => s.repeat(64);

function sample() {
  const state = emptyState();
  const accountId = id(1), secondId = id(2);
  addGuestBankAccount(state, {id:accountId,name:'Основной',openingMinor:2000000},state.revision);
  state.revision++;
  addGuestBankAccount(state, {id:secondId,name:'Резервный',openingMinor:0},state.revision);
  state.revision++;
  applyGuestBudgetCommand(state,'budget.create',{id:id(3),category_id:null,limit_minor:1000000,recurrence:'monthly',from_month:'2026-11'}, {},state.revision);
  state.revision++;
  state.entries.push({id:'legacy-entry',title:'План',kind:'expense',amountCents:99999,date:'2026-11-01',recurrence:'monthly',category:'Покупки'});
  state.settlements.push({id:'legacy-fact',entryId:'legacy-entry',occurrence:'2026-11',date:'2026-11-01',amountCents:99999});
  const rows = [
    {kind:'income',amountCents:200000,category:'Зарплата',targetAccountId:null},
    {kind:'expense',amountCents:150000,category:'Покупки',targetAccountId:null},
    {kind:'transfer',amountCents:20000,category:null,targetAccountId:secondId},
  ].map((row,i)=>({...row,sourceKey:hash(String(i+1)),fingerprint:hash(String(i+4)),
    externalId:'bank-'+i,accountId,date:'2026-11-07',description:'test',currency:'RUB'}));
  const batchKey=hash('a');
  commitGuestBankBatch(state,{batchKey,sourceKeys:rows.map(x=>x.sourceKey),operations:rows,expectedOperationCount:rows.length},hash('f'),state.revision);
  state.revision++;
  return {state,batchKey};
}

test('guest report reconciles confirmed bank movements and the budget without counting transfers or legacy settlements',()=>{
  const {state}=sample();
  const before=structuredClone(state);
  const result=buildGuestAnalyticsReport(state,'2026-11-01','2026-11-30');
  assert.equal(result.revision,state.revision);
  assert.deepEqual(result.guestExpenses.map(r=>[r.date,r.signedMinor]),[['2026-11-07',-150000]]);
  assert.deepEqual(buildGuestAnalyticsReport(state,'2026-11-08','2026-11-30').guestExpenses,[]);
  assert.equal(result.report.totals.incomeMinor,200000);
  assert.equal(result.report.totals.expenseMinor,150000);
  assert.equal(result.report.totals.netMinor,50000);
  const month=result.budgetComparison.months[0];
  assert.equal(month.budgetSpentMinor,150000);
  assert.equal(month.plannedEventsMinor,99999);
  assert.equal(month.percentUsed,15);
  assert.equal(result.report.categories.find(c=>c.name==='Покупки').expenseMinor,150000);
  assert.deepEqual(state,before);
});

test('guest report excludes voided imports, retains budget plan, and distinguishes missing actual history',()=>{
  const {state,batchKey}=sample();
  undoGuestBankBatch(state,batchKey,state.revision);
  state.revision++;
  const result=buildGuestAnalyticsReport(state,'2026-11-01','2026-11-30');
  assert.equal(result.report.totals.hasActual,false);
  assert.deepEqual(result.guestExpenses,[]);
  assert.equal(result.budgetComparison.months[0].budgetSpentMinor,0);
  assert.equal(result.budgetComparison.months[0].plannedEventsMinor,99999);
  assert.equal(result.report.charts.cashflow[0].expenseMinor,null);
});

test('guest report does not compare incomplete calendar months with full-month limits',()=>{
  const {state}=sample();
  const result=buildGuestAnalyticsReport(state,'2026-11-05','2026-11-12');
  assert.equal(result.report.totals.expenseMinor,150000);
  assert.equal(result.budgetComparison.months[0].status,'partial');
  assert.equal(result.budgetComparison.months[0].budgetSpentMinor,null);
});
