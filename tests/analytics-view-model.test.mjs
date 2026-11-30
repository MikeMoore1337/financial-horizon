import test from 'node:test';
import assert from 'node:assert/strict';
import { presetPeriod, validatePeriod, summarizeAnalyticsBudgets } from '../src/react/analytics/analytics-view-model.ts';

test('preset and custom analytics dates use complete calendar windows without future dates',()=>{
  assert.deepEqual(presetPeriod('2026-11-30',3),{from:'2026-09-01',to:'2026-11-30'});
  assert.deepEqual(presetPeriod('2026-11-15',3),{from:'2026-09-01',to:'2026-11-15'});
  assert.deepEqual(presetPeriod('2024-03-05',1,1),{from:'2024-02-01',to:'2024-02-29'});
  assert.deepEqual(presetPeriod('2026-11-15',3,1),{from:'2026-06-01',to:'2026-08-31'});
  assert.throws(()=>validatePeriod({from:'2026-11-30',to:'2026-12-01'},'2026-11-30'));
  assert.throws(()=>validatePeriod({from:'2025-11-01',to:'2026-11-01'},'2026-11-30'));
  assert.throws(()=>validatePeriod({from:'2026-02-30',to:'2026-03-01'},'2026-11-30'));
  assert.deepEqual(validatePeriod({from:'2026-11-05',to:'2026-11-12'},'2026-11-30'),{from:'2026-11-05',to:'2026-11-12'});
});

test('budget card aggregates only comparable months and never double counts category limits',()=>{
  const category=(limitMinor,spentMinor)=>({categoryId:'food',limitMinor,spentMinor,
    remainingMinor:limitMinor-spentMinor,overrunMinor:Math.max(0,spentMinor-limitMinor),plannedMinor:null,percentUsed:spentMinor/limitMinor*100});
  const month=(month,limit,spent,c)=>({month,status:'complete',ledgerCashflowExpenseMinor:spent,limitMinor:limit,
    budgetSpentMinor:spent,remainingMinor:limit===null?null:limit-spent,overrunMinor:limit===null?null:Math.max(0,spent-limit),
    plannedEventsMinor:null,percentUsed:limit?spent/limit*100:null,budgetVarianceMinor:limit===null?null:spent-limit,categoryBudgets:c});
  const b={profileId:'test',period:{from:'2026-09-01',to:'2026-11-10'},months:[
    month('2026-09',1000,700,[category(300,400)]),
    month('2026-10',1000,600,[category(300,200)]),
    {...month('2026-11',null,0,[]),status:'partial',budgetSpentMinor:null},
  ]};
  const s=summarizeAnalyticsBudgets(b);
  assert.equal(s.limit,2000);assert.equal(s.spent,1300);assert.equal(s.remaining,700);assert.equal(s.percent,65);
  assert.equal(s.months,2);assert.equal(s.selectedMonths,3);
  assert.equal(s.categoryOverrun,100);assert.equal(s.categories[0].remainingMinor,0);
  assert.equal(s.planned,null);
  assert.equal(summarizeAnalyticsBudgets({...b,months:[month('2026-09',0,700,[])]}).percent,null);
  assert.equal(summarizeAnalyticsBudgets({...b,months:[month('2026-09',null,700,[category(300,400)])]}).limit,null);
});
