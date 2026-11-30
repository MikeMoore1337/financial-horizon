import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServerAnalyticsReport, buildAnalyticsTextAlternatives, exportAnalyticsCsv,
  buildAnalyticsReport, compareReportPeriods, previousAnalyticsPeriod, buildPreviousPeriodComparison } from '../src/domain/analytics/index.ts';
import { buildGuestAnalyticsReport } from '../src/domain/analytics/guest.mjs';
import { emptyState } from '../finance.js';
import { addGuestBankAccount } from '../src/importers/bank-statements/guest-ledger.js';
import { applyGuestGoalCommand } from '../src/domain/goals/guest.mjs';

const P='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', USER='a'.repeat(32);
const id=n=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0');
const [A,G,R,O,CREATED,CONTRIBUTION,VOID,CONTR_RES,RELEASE_RES]=Array.from({length:9},(_,i)=>id(i+1));
const create={id:CREATED,type:'create',on:'2026-01-15',title:'Синтетическая цель',category:'other',
  targetCents:100000,targetDate:'2027-01-15',openingCents:10000,monthlyCents:1000,plannedFunding:'virtual'};
const contribution={id:CONTRIBUTION,type:'contribution',on:'2026-02-01',amountCents:5000,funding:'virtual'};
const voidEvent={id:VOID,type:'void',on:'2026-03-02',eventId:CONTRIBUTION,reason:'Синтетическая отмена'};
function goal(events=[create,contribution,voidEvent],saved=10000) {
  return {kind:'goal',id:G,entity_revision:events.length,data:{account_id:A,event_log:events,saved_minor:saved}};
}
const reserveEvent=(id,revision,kind,occurred_on,amount_minor)=>({id,reserve_id:R,revision,cycle_number:1,
  kind,occurred_on,amount_minor,target_minor:null,reserved_used_minor:null,slot_on:null,target_event_id:null,
  allocation_id:null,transaction_id:null,note:null});
function reserve() {
  return {id:R,kind:'reserve',entity_revision:3,data:{title:'Обязательный резерв',account_id:A,obligation_id:O,
    opened_on:'2026-01-15',first_due_on:'2027-01-15',target_on:'2027-01-15',period_months:12,due_day:15,
    contribution_mode:'auto',fixed_monthly_minor:null,opening_reserved_minor:2000,opening_target_minor:100000,
    target_minor:100000,cycle_number:1,allocated_minor:4000,
    allocations_by_account:[{account_id:A,allocated_minor:4000}],
    event_log:[reserveEvent(CONTR_RES,2,'contribution','2026-02-01',3000),
      reserveEvent(RELEASE_RES,3,'release','2026-03-02',1000)]}};
}
function wire() {
  return {schema_version:1,profile_id:P,currency:'RUB',revision:10,server_at:'2026-03-15T12:00:00Z',
    entities:[{id:A,kind:'account',entity_revision:1,data:{name:'Синтетический счёт',type:'bank',currency:'RUB',
      opening_minor:1000000,balance_minor:1000000,reserved_minor:14000,available_minor:986000,archived_at:null}},
      goal(),reserve()]};
}
const query=(raw=wire(),from='2026-01-01',to='2026-04-30')=>({
  raw,expectedProfileId:P,verifiedActorUserId:USER,from,to,
});

test('confirmed goal and reserve journals are replayed separately, bounded by server observation and period',()=>{
  const raw=wire(), before=structuredClone(raw);
  const out=buildServerAnalyticsReport(query(raw));
  const days=['2026-01-31','2026-02-28','2026-03-15'];
  assert.deepEqual(out.report.savings,days.map((date,i)=>({date,balanceMinor:[10000,15000,10000][i]})));
  assert.deepEqual(out.report.reserves,days.map((date,i)=>({date,balanceMinor:[2000,5000,4000][i]})));
  assert.equal(out.history.reserveStatus,'available');
  assert.equal(out.history.debtStatus,'no_verified_snapshots');
  assert.equal(out.report.hasDebtHistory,false);
  assert.equal(out.report.totals.hasActual,false,'earmarks do not create cash flows');
  assert.equal(out.history.goals[0].start,null);
  assert.equal(out.history.goals[0].end.progressBps,1000);
  assert.equal(buildAnalyticsTextAlternatives(out.report).reserves.rows.at(-1).balance,'40,00 ₽');
  const csv=exportAnalyticsCsv(out.report);
  assert.match(csv,/"обязательный резерв"/);
  assert.match(csv,/"накопления"/);
  assert.ok(!csv.includes(G)&&!csv.includes(R)&&!csv.includes(P));
  assert.deepEqual(raw,before);
});
test('goal progress as of selected period, corrections not applied retroactively',()=>{
  const out=buildServerAnalyticsReport(query(wire(),'2026-01-20','2026-02-28'));
  assert.equal(out.history.goals[0].start.savedMinor,10000);
  assert.equal(out.history.goals[0].end.savedMinor,15000);
  assert.equal(out.history.goals[0].start.progressBps,1000);
  assert.equal(out.history.goals[0].end.progressBps,1500);
  assert.equal(out.report.reserves.at(-1).balanceMinor,5000);
});
test('legacy reserve does not turn partial known allocations into complete history',()=>{
  const raw=wire();
  raw.entities.find(e=>e.kind==='reserve').data.period_months=null;
  const out=buildServerAnalyticsReport(query(raw));
  assert.equal(out.history.reserveStatus,'legacy_unavailable');
  assert.equal(out.report.hasReserveHistory,false);
  assert.equal(out.report.hasSavingsHistory,true);
});
test('tampered reserve event or allocation is rejected',()=>{
  const raw=wire();
  raw.entities.find(e=>e.kind==='reserve').data.event_log[0].amount_minor=9999;
  assert.throws(()=>buildServerAnalyticsReport(query(raw)));
});
test('missing verified observation timestamp yields no historical balance guesses',()=>{
  const raw=wire();delete raw.server_at;
  const out=buildServerAnalyticsReport(query(raw));
  assert.equal(out.report.hasSavingsHistory,false);
  assert.equal(out.report.hasReserveHistory,false);
});
test('guest goal history uses the original local goal journal and explicit observation date',()=>{
  const state=emptyState();
  addGuestBankAccount(state,{id:A,name:'Счёт',openingMinor:1000000},state.revision);
  const command={schema_version:2,client_mutation_id:CREATED,base_revision:state.revision,action:'goal.append',
    expected_entity_revisions:{[A]:state.revision+1},payload:{goal_id:G,account_id:A,event:create}};
  applyGuestGoalCommand(state,command);state.revision++;
  const before=structuredClone(state);
  const out=buildGuestAnalyticsReport(state,'2026-01-01','2026-03-31','2026-02-15');
  assert.deepEqual(out.report.savings,[{date:'2026-01-31',balanceMinor:10000},{date:'2026-02-15',balanceMinor:10000}]);
  assert.equal(out.report.hasReserveHistory,false);
  assert.equal(out.report.totals.hasActual,false);
  assert.deepEqual(state,before);
});
test('adjacent period selection honors month lengths, leap day and partial intervals',()=>{
  assert.deepEqual(previousAnalyticsPeriod('2026-01-01','2026-03-31'),{from:'2025-10-01',to:'2025-12-31'});
  assert.deepEqual(previousAnalyticsPeriod('2024-03-01','2024-03-31'),{from:'2024-02-01',to:'2024-02-29'});
  assert.deepEqual(previousAnalyticsPeriod('2024-03-01','2024-03-10'),{from:'2024-02-20',to:'2024-02-29'});
  assert.throws(()=>previousAnalyticsPeriod('2026-02-30','2026-03-01'));
});
test('comparison does not show percentages for unequal full periods or overlap',()=>{
  const make=(from,to,dates)=>buildAnalyticsReport({from,to,transactions:dates.map((date,i)=>({
    id:'tx'+i,date,kind:'income',signedMinor:100}))});
  const january=make('2026-01-01','2026-01-31',['2026-01-01']);
  const febMarch=make('2026-02-01','2026-03-31',['2026-02-01','2026-03-01']);
  assert.equal(compareReportPeriods(febMarch,january).income.changeBps,null);
  assert.equal(compareReportPeriods(january,january).hasComparableHistory,false);
});

test('consumer comparison uses the same transaction set and suppresses incomplete history',()=>{
  const transactions=[
    {id:'jan',date:'2026-01-15',kind:'income',signedMinor:100000},
    {id:'feb',date:'2026-02-15',kind:'income',signedMinor:125000},
  ];
  const report=buildAnalyticsReport({from:'2026-02-01',to:'2026-02-28',transactions});
  assert.deepEqual(buildPreviousPeriodComparison(report,transactions,'2026-03-01').period,{from:'2026-01-01',to:'2026-01-31'});
  assert.equal(buildPreviousPeriodComparison(report,transactions,'2026-03-01').values.income.changeBps,2500);
  assert.equal(buildPreviousPeriodComparison(report,transactions,'2026-02-15').values,null);
  assert.equal(buildPreviousPeriodComparison(report,transactions.slice(1),'2026-03-01').values,null);
});
