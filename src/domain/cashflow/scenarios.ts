/** #42: immutable what-if projection. No IO, commands or storage. */
import { addCents, adaptCashflowSources, cents } from './adapters.ts';
import { addMonthsAnchored, dayNumber, isoDay } from './calendar.ts';
import { forecastCashflow } from './engine.ts';
import { buildGoalCashflowBundle } from '../goals/cashflow-bridge.ts';
import { applyGoalEvent, calculateGoal } from '../goals/engine.ts';
import type { GoalChanges, GoalRecord } from '../goals/types.ts';
import type { CashflowSourcesDto, CashflowResult, PlannedFlowDto, ReserveMovementDto, OccurrenceOverrideDto } from './types.ts';
import { projectEstimatedLoanSchedule, type EstimatedLoanInput, type EstimatedLoanPayment } from './estimated-loans.ts';
import { calculateLoan } from '../loans/engine.ts';
import type { LoanTerms, LoanEvent, RepaymentStrategy } from '../loans/types.ts';

export interface ScenarioFlowSource { id: string; seriesId: string; title: string }
export interface ScenarioGoalSource { record: GoalRecord; accountId: string }
export interface ScenarioLoanSource { loan: EstimatedLoanInput; title: string; planIds: readonly string[] }
export interface ScenarioBasis {
  cashflow: CashflowSourcesDto;
  flows: readonly ScenarioFlowSource[];
  goals: readonly ScenarioGoalSource[];
  loans: readonly ScenarioLoanSource[];
  loanFacts: readonly EstimatedLoanPayment[];
}
type FlowChange = { kind: 'change-flow'; sourceId: string; anchor: string; series: boolean;
  amountCents?: number; date?: string; cancelled?: boolean };
type NewFlow = { kind: 'add-flow'; direction: 'income' | 'expense'; amountCents: number; date: string; monthly: boolean };
type NewReserve = { kind: 'reserve'; amountCents: number; date: string; monthly: boolean };
type GoalEdit = { kind: 'goal'; goalId: string; changes: Pick<GoalChanges,'targetCents'|'targetDate'|'monthlyCents'>; savedDeltaCents?:number };
/** Separate explicitly entered future assumption, never a conversion of legacy history. */
export type LoanEdit = {kind: 'loan'; loanId: string; sourceSignature:string; terms: LoanTerms; confirmed: true;
  change: {kind:'extra'; amountCents:number; strategy:RepaymentStrategy} |
    {kind:'rate'; annualRateMicroPercent:number} |
    {kind:'payment'; amountCents:number} |
    {kind:'date'; firstDueDate:string; dueDayAnchor:number}};
export type ScenarioEdit = FlowChange | NewFlow | NewReserve | GoalEdit | LoanEdit;
export interface ScenarioComparison {
  baseline: CashflowResult;
  scenario: CashflowResult;
  baselineDebtCents: number | null;
  scenarioDebtCents: number | null;
  goals: readonly {id:string; title:string; baselineDate:string|null; scenarioDate:string|null}[];
  loanBasisChanged: boolean;
}
const fail = (): never => { throw new RangeError('Сценарий неприменим к текущему плану. Проверьте даты, суммы и исходные записи.'); };
function positive(value:number) {
  cents(value,'scenario amount',true);
  if(value<=0 || value>1_000_000_000_000) return fail();
  return value;
}
function future(date:string, asOf:string, sameDay=false) {
  if(dayNumber(date)<dayNumber(asOf) || !sameDay && date===asOf) return fail();
  return date;
}
function uniqueId(used:Set<string>, stem:string) {
  let id=stem;
  for(let n=1;used.has(id);n++) id=stem+':'+n;
  used.add(id);return id;
}
export function editableScenarioFlows(basis:ScenarioBasis) {
  const linked=new Set(basis.cashflow.actuals.flatMap(a=>a.planId?[a.planId]:[]));
  const plans=new Map(basis.cashflow.plans.map(p=>[p.id,p]));
  return basis.flows.flatMap(f=>{
    const p=plans.get(f.id);
    return p && !p.cancelled && p.kind!=='loan' && p.dueDate>basis.cashflow.asOfDate &&
      !linked.has(p.id) && p.everyMonths===undefined ? [{...f,plan:structuredClone(p)}] : [];
  });
}
export function scenarioLoanSignature(basis:ScenarioBasis,id:string):string {
  const source=basis.loans.find(l=>l.loan.id===id);
  if(!source)return fail();
  const l=source.loan;
  return JSON.stringify([[l.id,l.openingCents,l.paymentCents,l.apr,l.termMonths,l.dueDay,l.asOfDate],
    basis.loanFacts.filter(f=>f.loanId===id).map(f=>[f.id,f.date,f.amountCents,f.strategy,f.createdAt,f.voidedAt??null]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))]);
}
function loanModel(terms:LoanTerms, edit:LoanEdit['change']|null,end:string) {
  if(edit&&!['extra','rate','payment','date'].includes(edit.kind))return fail();
  const model=structuredClone(terms);
  const events:LoanEvent[]=[];
  if(edit?.kind==='rate') model.annualRateMicroPercent=edit.annualRateMicroPercent;
  if(edit?.kind==='payment') {
    if(model.scheduleType!=='annuity') return fail();
    model.paymentCents=positive(edit.amountCents);
  }
  if(edit?.kind==='date') {
    model.firstDueDate=edit.firstDueDate;
    model.dueDayAnchor=edit.dueDayAnchor;
  }
  if(edit?.kind==='extra') events.push({id:'scenario-extra',date:model.startDate,type:'payment',
    paymentKind:'extra',amountCents:positive(edit.amountCents),strategy:edit.strategy});
  const projection=calculateLoan(model,events,{mode:'forecast',asOfDate:model.startDate});
  const rows=projection.rows.filter(r=>r.kind==='forecast'&&r.date<=end&&r.amountCents>0);
  // Projected payments are replayed in an isolated calculation to obtain debt
  // at the horizon, not as booked cash movements.
  const scheduled:LoanEvent[]=rows.map((r,i)=>({id:'scenario-installment:'+i,
    type:'payment',paymentKind:'regular',date:r.date,amountCents:r.amountCents}));
  const debt=calculateLoan(model,[...events,...scheduled],{mode:'actual',asOfDate:end});
  return {rows,extra:edit?.kind==='extra'?edit.amountCents:0,debt:debt.remainingDebtCents};
}
export function compareScenario(basis:ScenarioBasis, edits:readonly ScenarioEdit[]):ScenarioComparison {
  if(edits.length>100) return fail();
  const base=structuredClone(basis.cashflow);
  const scenario=structuredClone(basis.cashflow);
  const asOf=base.asOfDate;
  const end=addMonthsAnchored(asOf,base.horizonMonths);
  const allowed=editableScenarioFlows(basis);
  const used=new Set([...base.plans.map(p=>p.id),...base.actuals.map(a=>a.id),...(base.reserveMovements??[]).map(r=>r.id)]);
  const altered=new Set<string>();
  const goalEdits=new Map<string,GoalEdit>();
  const loanEdits=new Map<string,LoanEdit>();
  const overrides:OccurrenceOverrideDto[]=[...(scenario.overrides??[])];
  const planned:PlannedFlowDto[]=[...scenario.plans];
  const reserveMovements:ReserveMovementDto[]=[...(scenario.reserveMovements??[])];
  for(const [index, edit] of edits.entries()) {
    if(edit.kind==='add-flow') {
      future(edit.date,asOf);
      const amount=positive(edit.amountCents);
      if(!['income','expense'].includes(edit.direction)||typeof edit.monthly!=='boolean') return fail();
      planned.push({id:uniqueId(used,'scenario:flow:'+index),dueDate:edit.date,amountCents:amount,
        kind:edit.direction==='income'?'income':'irregular',confidence:'estimated',
        ...(edit.monthly?{everyMonths:1}:{})});
    } else if(edit.kind==='change-flow') {
      future(edit.anchor,asOf);
      if(typeof edit.series!=='boolean'||(edit.cancelled!==undefined&&typeof edit.cancelled!=='boolean')||
          (edit.amountCents===undefined&&edit.date===undefined&&edit.cancelled!==true)) return fail();
      if(edit.amountCents!==undefined) {
        cents(edit.amountCents,'scenario amount',true);
        if(edit.amountCents>1_000_000_000_000) return fail();
      }
      const anchor=allowed.find(f=>f.id===edit.sourceId&&f.plan.dueDate===edit.anchor);
      if(!anchor) return fail();
      const selected=edit.series?allowed.filter(f=>f.seriesId===anchor.seriesId&&f.plan.dueDate>=edit.anchor):[anchor];
      const offset=edit.date===undefined?0:dayNumber(future(edit.date,asOf))-dayNumber(edit.anchor);
      for(const row of selected) {
        if(altered.has(row.id)||overrides.some(o=>o.planId===row.id)) return fail();
        altered.add(row.id);
        const date=edit.date===undefined?undefined:future(isoDay(dayNumber(row.plan.dueDate)+offset),asOf);
        overrides.push({planId:row.id,occurrenceDate:row.plan.dueDate,
          ...(date!==undefined?{date}:{}),...(edit.amountCents!==undefined?{amountCents:edit.amountCents}:{}),
          ...(edit.cancelled===true?{cancelled:true}:{})});
      }
    } else if(edit.kind==='reserve') {
      future(edit.date,asOf,true);
      const amount=positive(edit.amountCents);
      if(typeof edit.monthly!=='boolean') return fail();
      for(let n=0;;n++){
        const date=addMonthsAnchored(edit.date,n);
        if(date>end) break;
        reserveMovements.push({id:uniqueId(used,'scenario:reserve:'+index+':'+n),date,
          kind:'allocate',amountCents:amount,status:'planned'});
        if(!edit.monthly) break;
      }
    } else if(edit.kind==='goal') {
      if(goalEdits.has(edit.goalId)||!basis.goals.some(g=>g.record.id===edit.goalId)) return fail();
      goalEdits.set(edit.goalId,edit);
    } else if(edit.kind==='loan') {
      if(loanEdits.has(edit.loanId)||!basis.loans.some(l=>l.loan.id===edit.loanId)) return fail();
      loanEdits.set(edit.loanId,edit);
    } else return fail();
  }
  const goals=basis.goals.map(g=>{
    const original=calculateGoal(g.record,asOf);
    const edit=goalEdits.get(g.record.id);
    if(!edit) return {id:g.record.id,title:original.title,baselineDate:original.projectedCompletionDate,scenarioDate:original.projectedCompletionDate};
    if(original.status!=='active'||(!Object.keys(edit.changes).length&&!edit.savedDeltaCents)||
      Object.keys(edit.changes).some(k=>!['targetCents','targetDate','monthlyCents'].includes(k))) return fail();
    const binding=[{goalId:g.record.id,accountId:g.accountId}];
    const previous=buildGoalCashflowBundle([g.record],base,binding);
    const goal=structuredClone(g.record);
    const eventId=uniqueId(new Set(goal.events.map(e=>e.id)),'scenario:goal');
    let changed=Object.keys(edit.changes).length?applyGoalEvent(goal,{type:'update',id:eventId,on:asOf,changes:structuredClone(edit.changes)}):goal;
    const savedDelta=edit.savedDeltaCents??0;
    cents(savedDelta,'scenario savings');
    if(savedDelta!==0){
      const size=positive(Math.abs(savedDelta));
      const fundingId=uniqueId(new Set(changed.events.map(e=>e.id)),'scenario:funding');
      changed=applyGoalEvent(changed,savedDelta>0
        ?{type:'contribution',id:fundingId,on:asOf,amountCents:size,funding:'virtual'}
        :{type:'use',id:fundingId,on:asOf,amountCents:size,usage:'virtual-release'});
      reserveMovements.push({id:uniqueId(used,'scenario:saving:'+g.record.id),date:asOf,amountCents:size,
        kind:savedDelta>0?'allocate':'release',status:'planned'});
    }
    const next=calculateGoal(changed,asOf);
    if(next.savedCents!==addCents(original.savedCents,savedDelta)) return fail();
    const after=buildGoalCashflowBundle([changed],base,binding);
    const oldIds=new Set(previous.movements.filter(m=>m.status==='planned').map(m=>m.id));
    for(let i=reserveMovements.length-1;i>=0;i--)
      if(oldIds.has(reserveMovements[i]!.id)) reserveMovements.splice(i,1);
    reserveMovements.push(...after.movements.filter(m=>m.status==='planned'));
    return {id:g.record.id,title:original.title,baselineDate:original.projectedCompletionDate,scenarioDate:next.projectedCompletionDate};
  });
  const debt=projectEstimatedLoanSchedule(basis.loans.map(l=>l.loan),basis.loanFacts,asOf,end);
  let baseDebt:number|null=debt.closingDebtCents;
  let changedDebt:number|null=debt.closingDebtCents;
  let basePlans=[...base.plans];
  let scenarioPlans=planned;
  for(const [id,edit] of loanEdits) {
    const source=basis.loans.find(l=>l.loan.id===id)!;
    const ids=new Set(source.planIds);
    const history=forecastCashflow(adaptCashflowSources(base)).occurrences.filter(o=>ids.has(o.planId));
    if(edit.confirmed!==true||edit.sourceSignature!==scenarioLoanSignature(basis,id)||edit.terms.startDate!==asOf||history.some(o=>
      o.date<=asOf&&o.remainingCents>0 || o.date>asOf&&o.settledCents>0)) return fail();
    if(base.actuals.some(a=>a.planId&&ids.has(a.planId))||
      base.plans.some(p=>ids.has(p.id)&&p.dueDate>asOf&&(p.loanCoveredCents??0)>0)) return fail();
    const reference=loanModel(edit.terms,null,end);
    const candidate=loanModel(edit.terms,edit.change,end);
    const prior=debt.debts.find(d=>d.loanId===id)?.amountCents;
    if(prior===undefined||baseDebt===null||changedDebt===null) return fail();
    baseDebt=addCents(addCents(baseDebt,-prior),reference.debt);
    changedDebt=addCents(addCents(changedDebt,-prior),candidate.debt);
    const withoutFuture=(rows:PlannedFlowDto[])=>rows.filter(p=>!ids.has(p.id)||p.dueDate<=asOf);
    const rowsFor=(model:ReturnType<typeof loanModel>,label:string):PlannedFlowDto[]=>{
      const flows:PlannedFlowDto[]=model.rows.map((row,i)=>({id:uniqueId(used,'scenario:loan:'+id+':'+label+':'+i),
        dueDate:row.date,kind:'loan',amountCents:row.amountCents,confidence:'estimated'}));
      if(model.extra) flows.push({id:uniqueId(used,'scenario:extra:'+id),dueDate:asOf,kind:'loan',
        amountCents:model.extra,confidence:'estimated'});
      return flows;
    };
    basePlans=[...withoutFuture(basePlans),...rowsFor(reference,'base')];
    scenarioPlans=[...withoutFuture(scenarioPlans),...rowsFor(candidate,'candidate')];
  }
  const baseline=forecastCashflow(adaptCashflowSources({...base,plans:basePlans}));
  const result=forecastCashflow(adaptCashflowSources({...scenario,plans:scenarioPlans,overrides,reserveMovements}));
  if(result.confirmedAsOfBalanceCents!==baseline.confirmedAsOfBalanceCents||
      result.confirmedAsOfReservedCents!==baseline.confirmedAsOfReservedCents||
      result.confirmedAdjustmentCents!==baseline.confirmedAdjustmentCents) return fail();
  return {baseline,scenario:result,baselineDebtCents:baseDebt,scenarioDebtCents:changedDebt,goals,
    loanBasisChanged:loanEdits.size>0};
}
