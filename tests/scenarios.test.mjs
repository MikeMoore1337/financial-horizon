import test from 'node:test';
import assert from 'node:assert/strict';
import {compareScenario,scenarioLoanSignature} from '../src/domain/cashflow/scenarios.ts';
import {createGoal} from '../src/domain/goals/engine.ts';
import {withGoalCashflowSources} from '../src/domain/goals/cashflow-bridge.ts';
const salary={id:'salary',kind:'income',amountCents:4_000_000,dueDate:'2026-12-10'};
const payment={id:'payment',kind:'obligation',amountCents:2_500_000,dueDate:'2026-12-05'};
const source=(patch={})=>({cashflow:{openingDate:'2026-12-01',asOfDate:'2026-12-01',horizonMonths:1,
  accounts:[{id:'a',currency:'RUB',openingBalanceCents:2_000_000}],reserves:[],actuals:[],plans:[salary,payment],...patch},
  flows:[{id:'salary',seriesId:'salary',title:'Зарплата'},{id:'payment',seriesId:'payment',title:'Платёж'}],
  goals:[],loans:[],loanFacts:[]});
function frozen(x){if(x&&typeof x==='object'){Object.values(x).forEach(frozen);Object.freeze(x)}return x}
const move={kind:'change-flow',sourceId:'salary',anchor:'2026-12-10',series:false,date:'2026-12-03'};
const expense={kind:'add-flow',direction:'expense',amountCents:700_000,date:'2026-12-04',monthly:false};
test('FH42 exact oracle, independence, deep immutability and cancellation',()=>{
 const b=frozen(source()), before=structuredClone(b);
 const a=compareScenario(b,[move]),c=compareScenario(b,[expense]);
 assert.equal(a.baseline.minimumExpectedAvailableCents,-500_000);
 assert.equal(a.baseline.expectedClosingAvailableCents,3_500_000);
 assert.equal(a.scenario.minimumExpectedAvailableCents,2_000_000);
 assert.equal(a.scenario.firstCashGap,null);
 assert.equal(a.scenario.expectedClosingAvailableCents,3_500_000);
 assert.deepEqual(c.scenario.firstCashGap,{date:'2026-12-05',shortfallCents:1_200_000});
 assert.equal(c.scenario.expectedClosingAvailableCents,2_800_000);
 assert.deepEqual(compareScenario(b,[]).scenario,a.baseline);
 assert.deepEqual(b,before);
 assert.deepEqual(compareScenario(b,[move]),a);
});
test('rebase, linked payment and deleted target fail closed',()=>{
 const b=source({plans:[{...salary,amountCents:5_000_000},payment]});
 assert.equal(compareScenario(b,[move]).scenario.expectedClosingAvailableCents,4_500_000);
 assert.throws(()=>compareScenario(source({plans:[payment]}),[move]));
 assert.throws(()=>compareScenario(source({actuals:[{id:'paid',date:'2026-12-01',kind:'income',amountCents:100,planId:'salary',occurrenceDate:salary.dueDate}]}),[move]));
 assert.throws(()=>compareScenario(source(),[move,move]));
 assert.throws(()=>compareScenario(source(),[{...move,date:'2026-02-29'}]));
});
test('monthly anchors, zero amounts and earmarking without cash expense',()=>{
 const b=source({asOfDate:'2026-12-01',horizonMonths:3});
 const a=compareScenario(b,[{kind:'add-flow',direction:'income',amountCents:100,date:'2026-12-31',monthly:true},
  {kind:'reserve',amountCents:200,date:'2026-12-31',monthly:true}]);
 for(const date of ['2026-12-31','2027-01-31','2027-02-28']){
  const d=a.scenario.days.find(x=>x.date===date);
  assert.equal(d.projectedIncomeCents,100);assert.equal(d.projectedReserveDeltaCents,200);
 }
 assert.equal(a.scenario.expectedClosingBalanceCents-a.baseline.expectedClosingBalanceCents,300);
 assert.equal(a.scenario.expectedClosingAvailableCents-a.baseline.expectedClosingAvailableCents,-300);
 assert.equal(compareScenario(source(),[{...move,date:undefined,amountCents:0}]).scenario.expectedClosingBalanceCents,-500_000);
});
test('goal future plan is recalculated by #37, confirmed savings remain unchanged',()=>{
 const b=source({horizonMonths:6});
 const g=createGoal({id:'g',eventId:'create',on:'2026-12-01',title:'Цель',targetCents:600_000,
  targetDate:'2027-06-01',monthlyCents:100_000,openingCents:0});
 b.goals=[{record:g,accountId:'a'}];b.cashflow=withGoalCashflowSources(b.cashflow,[g],[{goalId:'g',accountId:'a'}]);
 const before=structuredClone(b);
 const a=compareScenario(frozen(b),[{kind:'goal',goalId:'g',changes:{monthlyCents:200_000}}]);
 assert.equal(a.goals[0].baselineDate,'2027-06-01');
 assert.equal(a.goals[0].scenarioDate,'2027-03-01');
 assert.equal(a.baseline.confirmedAsOfReservedCents,a.scenario.confirmedAsOfReservedCents);
 assert.deepEqual(b,before);
});
test('explicit future daily loan model compares both sides without history writes',()=>{
 const loan={id:'l',openingCents:1_000_000,paymentCents:100_000,apr:0,termMonths:10,dueDay:15,asOfDate:'2026-12-01'};
 const b=source({plans:[salary,payment,{id:'l1',kind:'loan',amountCents:100_000,dueDate:'2026-12-15',loanCoveredCents:0,loanExposureCents:100_000}]});
 b.loans=[{loan,title:'Кредит',planIds:['l1']}];
 const terms={principalCents:1_000_000,startDate:'2026-12-01',firstDueDate:'2026-12-15',dueDayAnchor:15,
  termMonths:10,annualRateMicroPercent:0,dayCount:'ACT/365F',rounding:'HALF_UP',scheduleType:'annuity',paymentCents:100_000};
 const edit={kind:'loan',loanId:'l',sourceSignature:scenarioLoanSignature(b,'l'),terms,confirmed:true,change:{kind:'extra',amountCents:200_000,strategy:'shorten-term'}};
 const a=compareScenario(frozen(b),[edit]);
 assert.equal(a.loanBasisChanged,true);assert.equal(a.baselineDebtCents,900_000);assert.equal(a.scenarioDebtCents,700_000);
 assert.equal(a.scenario.expectedClosingBalanceCents,a.baseline.expectedClosingBalanceCents-200_000);
 assert.equal(a.scenario.confirmedAsOfBalanceCents,a.baseline.confirmedAsOfBalanceCents);
 assert.throws(()=>compareScenario(b,[{...edit,confirmed:false}]));
 assert.throws(()=>compareScenario(b,[{...edit,terms:{...terms,annualRateMicroPercent:undefined}}]));
});

test('hypothetical goal funding changes only projected reserves',()=>{
 const b=source({horizonMonths:3});const g=createGoal({id:'g',eventId:'create',on:'2026-12-01',title:'Цель',targetCents:600_000,targetDate:'2027-06-01',monthlyCents:0,openingCents:100_000});b.goals=[{record:g,accountId:'a'}];b.cashflow=withGoalCashflowSources(b.cashflow,[g],[{goalId:'g',accountId:'a'}]);const before=structuredClone(b);
 const a=compareScenario(frozen(b),[{kind:'goal',goalId:'g',changes:{},savedDeltaCents:200_000}]);assert.equal(a.scenario.confirmedAsOfReservedCents,100_000);assert.equal(a.scenario.expectedClosingReservedCents,300_000);assert.equal(a.scenario.expectedClosingBalanceCents,a.baseline.expectedClosingBalanceCents);assert.deepEqual(b,before);
 assert.throws(()=>compareScenario(b,[{kind:'goal',goalId:'g',changes:{},savedDeltaCents:-200_000}]));
});


test('FH42 separate income assumptions, zero balance and unchanged baseline',()=>{
 const b=frozen(source()),before=structuredClone(b);
 const a=compareScenario(b,[{...move,date:'2026-12-03',amountCents:500_000}]);
 const c=compareScenario(b,[{...move,date:'2026-12-03',amountCents:1_000_000}]);
 assert.equal(a.scenario.minimumExpectedAvailableCents,0);
 assert.equal(a.scenario.firstCashGap,null);
 assert.equal(c.scenario.minimumExpectedAvailableCents,500_000);
 assert.equal(c.scenario.firstCashGap,null);
 assert.deepEqual(a.baseline,c.baseline);
 assert.deepEqual(compareScenario(b,[]).scenario,a.baseline);
 assert.deepEqual(b,before);
});
