/** Guest-only, read-only projection. The caller must obtain the state from
 * the isolated guest store and supply an independently confirmed checkpoint
 * and explicitly reconciled payment links. No state or backup is changed. */
import { validateState, guestBankBalance, entryDueDate } from '../../../finance.js';
import { projectEstimatedLoanOccurrences } from './estimated-loans.ts';
import { readGuestBankLedger, guestBankMovements } from '../../importers/bank-statements/guest-ledger.js';
import { addCents, adaptCashflowSources, cents } from './adapters.ts';
import { addMonthsAnchored, dayNumber } from './calendar.ts';
import { forecastCashflow } from './engine.ts';
import { withGoalCashflowSources } from '../goals/cashflow-bridge.ts';
import type { ScenarioBasis } from './scenarios.ts';
import type { FinanceStateV2 } from '../../types/finance.ts';
import type { BookedFlowDto, CashflowResult, CashflowSourcesDto, HorizonMonths, PlannedFlowDto } from './types.ts';

type Account = CashflowSourcesDto['accounts'][number];
type Movement = {id:string; date:string; kind:'income'|'expense'|'transfer'; amountCents:number;
  accountId:string; targetAccountId:string | null; voidedAt:string | null};
export interface GuestPaymentLink {
  readonly kind: 'settlement' | 'loan-payment';
  readonly factId: string;
  readonly movementId: string;
}
export interface GuestCashflowCheckpoint {
  readonly scope: 'guest-state-v2';
  readonly revision: number;
  readonly openingDate: string;
  readonly accounts: readonly Account[];
  /** Selected from verified bank movements, NEVER inferred from amount/date. */
  readonly paymentLinks: readonly GuestPaymentLink[];
}
export type GuestProjection =
  | {status: 'insufficient-data'; reason: 'missing-checkpoint' | 'missing-accounts' | 'unreconciled-payments'}
  | {status: 'ready'; revision: number; result: CashflowResult; scenarioBasis: ScenarioBasis; loanProjection: 'none' | 'estimated-calendar'};

const reject = (reason: string): never => { throw Error('GUEST_CASHFLOW: ' + reason); };
const key = (kind: string, id: string) => JSON.stringify([kind,id]);
const planId = (id: string, due: string) => 'guest-entry:' + key(id,due);
function active(stamp: unknown): boolean {
  if (stamp === null || stamp === undefined) return true;
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(stamp) || !Number.isFinite(Date.parse(stamp)))
    return reject('Некорректная дата удаления или отмены');
  return false;
}
function unique<T extends {id: string}>(rows: readonly T[]): Map<string,T> {
  const result = new Map<string,T>();
  for (const row of rows) {
    if (typeof row.id !== 'string' || !row.id || row.id.includes('\0') || result.has(row.id))
      return reject('Повторяющийся или некорректный идентификатор');
    result.set(row.id,row);
  }
  return result;
}
export function projectGuestCashflow(
  raw: unknown, scope: string, checkpoint: GuestCashflowCheckpoint | null,
  asOfDate: string, horizonMonths: HorizonMonths,
): GuestProjection {
  if (scope !== 'guest-state-v2') return reject('Ожидается изолированное гостевое хранилище');
  const validated = validateState(raw);
  if (validated.version !== 2 || !checkpoint)
    return {status:'insufficient-data',reason:'missing-checkpoint'};
  const state = validated as FinanceStateV2;
  if (checkpoint.scope !== scope || checkpoint.revision !== state.revision)
    return reject('Ревизия или область контрольной точки не совпадает');
  dayNumber(asOfDate);
  const opening = checkpoint.openingDate;
  const end = addMonthsAnchored(asOfDate,horizonMonths);
  if (![1,3,6,12].includes(horizonMonths) || dayNumber(opening)>dayNumber(asOfDate) ||
      dayNumber(end)-dayNumber(opening)>2000) return reject('Некорректный горизонт');
  const bank = readGuestBankLedger(state);
  if (!bank.accounts.length) return {status:'insufficient-data',reason:'missing-accounts'};
  const accounts = unique(checkpoint.accounts);
  if (accounts.size !== bank.accounts.length || bank.accounts.some((a: {id:string}) => !accounts.has(a.id)))
    return reject('Неполный набор подтверждённых счетов');
  for (const a of accounts.values()) {
    if (a.currency !== 'RUB') return reject('Неизвестная валюта');
    cents(a.openingBalanceCents,'openingBalanceCents');
  }
  for (const b of bank.batches) {
    if (b.committedStateRevision > state.revision ||
        (b.cancelledStateRevision !== null && b.cancelledStateRevision > state.revision))
      return reject('Журнал содержит будущую ревизию');
  }
  const movements: Movement[] = guestBankMovements(bank).filter((m: Movement) => m.voidedAt===null);
  const byMovement = unique(movements);
  const balances = new Map([...accounts].map(([id,a])=>[id,a.openingBalanceCents]));
  for (const m of movements) {
    if (dayNumber(m.date)>dayNumber(asOfDate)) return reject('Будущая проводка не подтверждена');
    if (m.date < opening) continue;
    balances.set(m.accountId, addCents(balances.get(m.accountId)!, m.kind==='income'?m.amountCents:-m.amountCents));
    if (m.kind==='transfer') {
      if (!m.targetAccountId) return reject('Неизвестный счёт перевода');
      balances.set(m.targetAccountId,addCents(balances.get(m.targetAccountId)!,m.amountCents));
    }
  }
  let confirmed=0;
  for (const [id,balance] of balances) {
    if (balance!==guestBankBalance(bank,id)) return reject('Начальный остаток не сходится с журналом');
    confirmed=addCents(confirmed,balance);
  }

  const entries=unique(state.entries), loans=unique(state.loans);
  const settlements=unique(state.settlements), loanPayments=unique(state.loanPayments);
  const linked=new Map<string,GuestPaymentLink>();
  const used=new Set<string>();
  for (const link of checkpoint.paymentLinks) {
    if (link.kind!=='settlement' && link.kind!=='loan-payment') return reject('Неизвестный вид связи');
    const facts=link.kind==='settlement'?settlements:loanPayments;
    const fact=facts.get(link.factId);
    const movement=byMovement.get(link.movementId);
    const id=key(link.kind,link.factId);
    if (!fact || !active(fact.voidedAt) || !movement || linked.has(id) || used.has(link.movementId) ||
        movement.date!==fact.date || movement.amountCents!==fact.amountCents)
      return reject('Неподтверждённая или повторная связь оплаты');
    linked.set(id,link); used.add(link.movementId);
  }
  for (const [id,fact] of settlements) {
    if (active(fact.voidedAt) && !linked.has(key('settlement',id)))
      return {status:'insufficient-data',reason:'unreconciled-payments'};
  }
  for (const [id,fact] of loanPayments) {
    if (active(fact.voidedAt) && !linked.has(key('loan-payment',id)))
      return {status:'insufficient-data',reason:'unreconciled-payments'};
  }

  const plans: PlannedFlowDto[]=[];
  const planIds=new Set<string>();
  const factByMovement=new Map<string,{planId:string; occurrenceDate:string}>();
  const dueLimits=new Map<string,string>();
  for (const [id,fact] of settlements) {
    if (!active(fact.voidedAt)) continue;
    const entry=entries.get(fact.entryId);
    const link=linked.get(key('settlement',id))!;
    const m=byMovement.get(link.movementId)!;
    if (!entry || m.kind!==entry.kind || !/^\d{4}-(0[1-9]|1[0-2])$/.test(fact.occurrence))
      return reject('Связь оплаты не соответствует обязательству');
    const due=entryDueDate({...entry,deletedAt:null},fact.occurrence);
    if (!due) return reject('Несогласованная дата обязательства');
    dayNumber(due);
    factByMovement.set(m.id,{planId:planId(entry.id,due),occurrenceDate:due});
    if (due>(dueLimits.get(entry.id)??end)) dueLimits.set(entry.id,due);
  }
  for (const [id,fact] of loanPayments) {
    if (!active(fact.voidedAt)) continue;
    const m=byMovement.get(linked.get(key('loan-payment',id))!.movementId)!;
    if (!loans.has(fact.loanId) || m.kind!=='expense' || !['amount','term'].includes(fact.strategy) ||
        typeof fact.createdAt!=='string' || !Number.isFinite(Date.parse(fact.createdAt)))
      return reject('Связь кредитного платежа не соответствует журналу');
  }

  const linkedPlans=new Set([...factByMovement.values()].map(x=>x.planId));
  function add(plan: PlannedFlowDto) {
    if (planIds.has(plan.id) || plans.length>=20_000) reject('Слишком много или дублирование обязательств');
    plans.push(plan); planIds.add(plan.id);
  }
  let generated=0;
  for (const entry of entries.values()) {
    dayNumber(entry.date);
    if (!['income','expense'].includes(entry.kind) || !['once','monthly','yearly'].includes(entry.recurrence))
      return reject('Некорректный вид обязательства');
    cents(entry.amountCents,'entry.amountCents',true);
    const every=Object.hasOwn(entry,'recurrenceEvery')?(entry as typeof entry & {recurrenceEvery:number}).recurrenceEvery:1;
    if (!Number.isSafeInteger(every)||every<1||every>120) return reject('Некорректная периодичность');
    const period=entry.recurrence==='once'?0:every*(entry.recurrence==='yearly'?12:1);
    const isActive=active(entry.deletedAt);
    for (let n=0;;n++) {
      const due=n===0?entry.date:addMonthsAnchored(entry.date,n*period);
      if (due>(dueLimits.get(entry.id)??end)) break;
      if (++generated>20_000) return reject('История обязательств слишком велика');
      const id=planId(entry.id,due);
      if (isActive||linkedPlans.has(id)) add({id,dueDate:due,amountCents:entry.amountCents,
        kind:entry.kind==='income'?'income':period?'obligation':'irregular',
        confidence:'estimated',cancelled:!isActive,carryUnpaidBeforeOpening:entry.kind==='expense'});
      if (!period) break;
    }
  }
  if ([...linkedPlans].some(id=>!planIds.has(id))) return reject('Связанное обязательство не найдено');
  const activeLoans=[...loans.values()].filter(l=>active(l.deletedAt));
  if(activeLoans.length){
    const facts=[...loanPayments.values()].filter(f=>active(f.voidedAt));
    for(const row of projectEstimatedLoanOccurrences(activeLoans,facts,asOfDate,end)){
      add({id:'guest-loan:'+key(row.loanId,row.date),dueDate:row.date,kind:'loan',
        amountCents:row.plannedCents,loanCoveredCents:row.paidCents,loanExposureCents:row.remainingCents,
        carryUnpaidBeforeOpening:true,confidence:'estimated'});
    }
  }

  const actuals: BookedFlowDto[]=movements.map((m: {id:string; date:string; kind:'income'|'expense'|'transfer'; amountCents:number})=>{
    const base={id:m.id,date:m.date,amountCents:m.amountCents};
    if (m.kind==='transfer') return {...base,kind:'transfer'};
    return {...base,kind:m.kind,...factByMovement.get(m.id)};
  });
  const goals=state.guestGoals?.goals??[];
  if (goals.some(g=>g.data.event_log.some(e=>e.on>asOfDate))) return reject('Будущее событие цели');
  const goalSources=goals.map(g=>({record:{version:1 as const,id:g.id,events:g.data.event_log},accountId:g.data.account_id}));
  const source=withGoalCashflowSources({
    openingDate:opening,asOfDate,horizonMonths,accounts:[...accounts.values()],
    reserves:[],actuals,plans,
  },goals.map(g=>({version:1,id:g.id,events:g.data.event_log})),
    goals.map(g=>({goalId:g.id,accountId:g.data.account_id})));
  const result=forecastCashflow(adaptCashflowSources(source));
  const reserved=goals.reduce((sum,g)=>addCents(sum,g.data.saved_minor),0);
  if (result.confirmedAsOfBalanceCents!==confirmed||result.confirmedAsOfReservedCents!==reserved)
    return reject('Итог не совпадает с подтверждёнными данными');
  const scenarioBasis: ScenarioBasis = {
    cashflow: source,
    flows: plans.flatMap(p=>{
      if(!p.id.startsWith('guest-entry:')) return [];
      const [id]=JSON.parse(p.id.slice('guest-entry:'.length)) as [string,string];
      return [{id:p.id,seriesId:id,title:entries.get(id)?.title??'Плановая операция'}];
    }),
    goals:goalSources,
    loans:activeLoans.map(loan=>({loan,title:loan.title,planIds:plans.filter(p=>
      p.kind==='loan'&&p.id.startsWith('guest-loan:')&&
      (JSON.parse(p.id.slice('guest-loan:'.length)) as [string,string])[0]===loan.id).map(p=>p.id)})),
    loanFacts:[...loanPayments.values()].filter(f=>active(f.voidedAt)),
  };
  return {status:'ready',revision:state.revision,result,scenarioBasis,loanProjection:activeLoans.length?'estimated-calendar':'none'};
}
