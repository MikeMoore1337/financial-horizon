import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCompleteFinanceState } from '../src/domain/accounts/server-snapshot.ts';
import { monthlyCashFlowMinor } from '../src/domain/accounts/ledger.ts';
import { buildServerAnalyticsReport, toAnalyticsTransactions, toAuthoritativeAnalyticsTransactions, exportAnalyticsCsv } from '../src/domain/analytics/index.ts';

const P = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = 'a'.repeat(32);
const id = n => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [A, PAY, FACT, REV, EXP, CAT, TOTAL, RULE, ASSIGN1, ASSIGN2, LOAN] = Array.from({length:11}, (_,i)=>id(i+1));
const entity = (id, kind, data, entity_revision = 1) => ({id, kind, data, entity_revision});
const tx = (id, kind, day, amount, reversed = null, link) => entity(id, 'transaction', {
  kind, occurred_on: day, note: null, posted_at: day+'T12:00:00Z',
  reversed_transaction_id: reversed, postings: [{account_id:A,signed_minor:amount}],
  ...(link ? {payment_link:link} : {}),
});
const rule = category_id => ({category_id,limit_minor:100_000,recurrence:'monthly',
  from_month:'2026-01',ends_before_month:null,archived_from_month:null});
function wire() {
  return {schema_version:1,profile_id:P,currency:'RUB',revision:9,server_at:'2026-02-28T12:00:00Z',
    entities:[
      entity(A,'account',{name:'Синтетический счёт',type:'bank',currency:'RUB',opening_minor:1_000_000,
        balance_minor:920_000,reserved_minor:0,available_minor:920_000,archived_at:null}),
      tx(PAY,'payment','2026-01-20',-100_000,null,{settlement_id:null,loan_payment_id:FACT}),
      entity(FACT,'loan_payment',{loan_id:LOAN,paid_on:'2026-01-20',amount_minor:100_000,
        strategy:'term',voided_at:'2026-02-02T12:00:00Z'},2),
      tx(REV,'reversal','2026-02-02',100_000,PAY),
      tx(EXP,'expense','2026-02-02',-80_000),
      entity(CAT,'budget_category',{name:'Кредиты',archived:true}),
      entity(TOTAL,'budget_rule',rule(null)),
      entity(RULE,'budget_rule',rule(CAT)),
      entity(ASSIGN1,'budget_assignment',{transaction_id:PAY,category_id:CAT}),
      entity(ASSIGN2,'budget_assignment',{transaction_id:EXP,category_id:CAT}),
    ]};
}
const query = (raw=wire(),from='2026-01-01',to='2026-02-28') => ({
  raw,expectedProfileId:P,verifiedActorUserId:USER,from,to,
});
test('authoritative analytics reconciles atomic payment void with ledger and separates budget fact',()=>{
  const raw=wire(), before=structuredClone(raw);
  const result=buildServerAnalyticsReport(query(raw));
  const view=decodeCompleteFinanceState(raw,P,USER);
  assert.equal(result.revision,9);
  assert.deepEqual(result.report.monthly.map(x=>x.expenseMinor),[100_000,-20_000]);
  for(const row of result.report.monthly) {
    const expected=monthlyCashFlowMinor(view.ledger,row.month);
    assert.equal(row.incomeMinor,expected.incomeMinor);
    assert.equal(row.expenseMinor,expected.expenseMinor);
  }
  assert.equal(result.report.totals.netMinor,-80_000);
  assert.equal(result.report.categories.find(x=>x.categoryId===CAT).archived,true);
  assert.deepEqual(result.budgetComparison.months.map(x=>[x.budgetSpentMinor,x.remainingMinor,x.overrunMinor]),
    [[0,100_000,0],[80_000,20_000,0]]);
  assert.deepEqual(result.budgetComparison.months.map(x=>x.categoryBudgets[0].spentMinor),[0,80_000]);
  assert.equal(result.plannedEventsIncluded,false);
  assert.equal(result.report.hasDebtHistory,false);
  assert.equal(result.report.hasSavingsHistory,false);
  assert.deepEqual(raw,before);
});
test('structural projection cannot accept even a proof-shaped linked payment cancellation',()=>{
  const {ledger}=decodeCompleteFinanceState(wire(),P,USER);
  assert.throws(()=>toAnalyticsTransactions(ledger,P),/отмена связанного платежа/);
  assert.equal(toAuthoritativeAnalyticsTransactions(ledger,P).length,3);
  for(const mutate of [
    x=>{delete x.linkedPaymentVoids},
    x=>{x.linkedPaymentVoids[0].factId=A},
    x=>{x.linkedPaymentVoids[0].profileId=A},
    x=>{x.linkedPaymentVoids.push(structuredClone(x.linkedPaymentVoids[0]))},
  ]) {
    const bad=structuredClone(ledger);mutate(bad);
    assert.throws(()=>toAuthoritativeAnalyticsTransactions(bad,P));
  }
});
test('partial, foreign, corrupted or unproved server snapshots fail closed',()=>{
  for(const mutate of [
    x=>{x.next_cursor='more'},
    x=>{x.profile_id=A},
    x=>{x.entities.find(e=>e.id===A).data.balance_minor=10},
    x=>{x.entities.find(e=>e.id===FACT).data.voided_at=null},
    x=>{x.entities.find(e=>e.id===ASSIGN1).data.transaction_id=id(99)},
  ]) {
    const raw=wire();mutate(raw);
    assert.throws(()=>buildServerAnalyticsReport(query(raw)));
  }
});
test('partial calendar month does not use full month budget limit',()=>{
  const result=buildServerAnalyticsReport(query(wire(),'2026-02-02','2026-02-20'));
  assert.equal(result.report.totals.expenseMinor,-20_000);
  assert.equal(result.budgetComparison.months[0].status,'partial');
  assert.equal(result.budgetComparison.months[0].limitMinor,null);
});

test('combined CSV includes authoritative budgets and safe category names without identifiers',()=>{
  const raw=wire();
  raw.entities.find(e=>e.id===CAT).data.name='=danger';
  const out=buildServerAnalyticsReport(query(raw));
  const csv=exportAnalyticsCsv(out.report,{budget:out.budgetComparison,categories:out.categories});
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv,/"Лимит бюджета, коп\."/);
  assert.match(csv,/"бюджет категории";"'=danger"/);
  const rows=csv.trimEnd().split('\r\n').map(row=>row.split(';'));
  assert.ok(rows.every(row=>row.length===18));
  const jan=rows.find(row=>row[0]==='"2026-01"'&&row[1]==='"бюджет"');
  assert.deepEqual(jan.slice(11,17),['100000','0','100000','0','0.00','']);
  assert.ok(!csv.includes(P)&&!csv.includes(CAT)&&!csv.includes(RULE)&&!csv.includes(USER));
  assert.throws(()=>exportAnalyticsCsv(out.report,{budget:{...out.budgetComparison,period:{from:'2025-01-01',to:'2025-02-28'}}}));
  const partial=buildServerAnalyticsReport(query(raw,'2026-02-02','2026-02-20'));
  assert.match(exportAnalyticsCsv(partial.report,{budget:partial.budgetComparison}),/"неполный месяц"/);
});

test('#288 category portions preserve both monthly totals and cancellation',()=>{
  const raw=wire(),other=id(22);
  raw.entities.push(entity(other,'budget_category',{name:'Дом',archived:false}));
  raw.entities.find(e=>e.id===ASSIGN2).data.category_id=null;
  const parts={[EXP]:[{category:CAT,amount:55000},{category:other,amount:25000}]};
  const result=buildServerAnalyticsReport({...query(raw),parts});
  assert.equal(result.report.totals.netMinor,-80000);
  assert.equal(result.report.categories.find(c=>c.categoryId===other).expenseMinor,25000);
  assert.equal(result.budgetComparison.months[1].categoryBudgets[0].spentMinor,55000);
  assert.equal(result.budgetComparison.months[1].budgetSpentMinor,80000);
  raw.entities.push(tx(id(23),'reversal','2026-02-03',80000,EXP));
  Object.assign(raw.entities.find(e=>e.id===A).data,{balance_minor:1000000,available_minor:1000000});
  const reversed=buildServerAnalyticsReport({...query(raw),parts});
  assert.equal(reversed.report.totals.netMinor,0);
  assert.equal(reversed.budgetComparison.months[1].budgetSpentMinor,0);
});
