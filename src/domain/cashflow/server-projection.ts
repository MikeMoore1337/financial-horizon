/**
 * Assemble one revision-consistent read-only server forecast.
 * The caller owns authentication and the independently confirmed checkpoint.
 * No endpoint, persistence, bank posting or cross-profile merge is performed.
 */
import { decodeCompleteFinanceState } from '../accounts/server-snapshot.ts';
import { readServerBudgetLoanInputs } from '../budgets/server-loan-plan.mjs';
import { projectEstimatedLoanOccurrences } from './estimated-loans.ts';
import { calculateGoal } from '../goals/engine.ts';
import { buildGoalCashflowBundle } from '../goals/cashflow-bridge.ts';
import { calculateReserve, type ReserveEvent } from '../reserves/index.ts';
import { decodeServerReserve, projectServerReserve } from '../reserves/server-snapshot.ts';
import { addMonthsAnchored, dayNumber, isoDay } from './calendar.ts';
import { addCents, adaptCashflowSources } from './adapters.ts';
import { decisions, effective } from '../planner/payday-rules.ts';
import { forecastCashflow } from './engine.ts';
import { readConfirmedCashflowLedger, type ConfirmedCashflowCheckpoint } from './confirmed-ledger.ts';
import type { ScenarioBasis } from './scenarios.ts';
import type { BookedFlowDto, CashflowResult, CashflowSourcesDto, HorizonMonths,
  PlannedFlowDto, ReserveMovementDto } from './types.ts';

type Entity = { id: string; kind: string; entity_revision: number; data: Record<string, unknown> };
type OpeningReserve = CashflowSourcesDto['reserves'][number];
type Plan = { id: string; kind: 'income' | 'expense'; start: string; months: number; weeks:number;
  amount: number; deleted: boolean };
const MAX_MINOR = 1_000_000_000_000;
const fail = (reason: string): never => { throw Error('CASHFLOW_SOURCE: ' + reason); };
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    return fail('Некорректная сумма или период');
  return value;
}
function date(value: unknown): string {
  if (typeof value !== 'string') return fail('Некорректная дата');
  dayNumber(value);
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('Неполная сущность');
  return value as Record<string, unknown>;
}
const occurrenceKey = (id: string, on: string) => JSON.stringify([id, on]);
const active = (e: Entity, field: string) => {
  if (e.data[field] === null) return true;
  const stamp = e.data[field];
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(stamp) ||
      !Number.isFinite(Date.parse(stamp))) return fail('Некорректная дата архивации');
  return false;
};

function ordinary(row: Entity): Plan {
  const d = row.data;
  if (d.direction !== 'income' && d.direction !== 'expense') return fail('Неизвестное обязательство');
  const unit = d.recurrence_unit;
  if (unit !== 'none' && unit !== 'week' && unit !== 'month' && unit !== 'year') return fail('Неизвестная периодичность');
  const every = integer(d.recurrence_every, 1, 120);
  return { id: row.id, kind: d.direction, start: date(d.starts_on),
    weeks:unit==='week'?every:0, months: unit === 'none' || unit==='week' ? 0 : every * (unit === 'year' ? 12 : 1),
    amount: integer(d.amount_minor, 0, MAX_MINOR), deleted: !active(row, 'deleted_at') };
}
function deltaOf(event: ReserveEvent): number {
  if (event.kind === 'contribution') return event.amountCents;
  if (event.kind === 'release') return -event.amountCents;
  if (event.kind === 'payment') return -event.reservedUsedCents;
  return 0;
}

export interface ServerCashflowProjection {
  readonly result: CashflowResult;
  readonly allocations: import('./planning.ts').Allocation[];
  readonly funded: Record<string,number>;
  readonly scenarioBasis: ScenarioBasis;
  readonly profileId: string;
  readonly revision: number;
  readonly loanProjection: 'none' | 'estimated-calendar';
  readonly assumptions: readonly string[];
}

/** All numbers are checked integer kopecks. Unsupported historical contracts
 * throw instead of silently showing a lower debt/reserve or fake cash. */
export function projectAuthorizedCashflow(
  raw: unknown, profileId: string, actor: string, checkpoint: ConfirmedCashflowCheckpoint,
  asOfDate: string, horizonMonths: HorizonMonths,
): ServerCashflowProjection {
  const ledger = readConfirmedCashflowLedger(raw, profileId, actor, checkpoint, asOfDate);
  const view = decodeCompleteFinanceState(raw, profileId, actor);
  const entities = (raw as { entities: Entity[] }).entities;
  const end = addMonthsAnchored(asOfDate, horizonMonths);
  const opening = ledger.openingDate;
  if (![1, 3, 6, 12].includes(horizonMonths) || dayNumber(end) - dayNumber(opening) > 2000)
    return fail('Некорректный горизонт');
  const planRows = new Map(entities.filter(e => e.kind === 'obligation').map(e => [e.id, ordinary(e)]));
  const facts = ledger.actuals.filter(a => a.planId !== undefined);
  const actualById = new Map(ledger.actuals.map(a => [a.id, a]));
  const txById = new Map(entities.filter(e => e.kind === 'transaction').map(e => [e.id, e.data]));
  const factOccurrences = new Set<string>();
  const paidByOccurrence = new Map<string, number>();
  const latest = new Map<string, string>();
  for (const a of facts) {
    const key = occurrenceKey(a.planId!, a.occurrenceDate!);
    factOccurrences.add(key);
    if (!a.voided) paidByOccurrence.set(key, addCents(paidByOccurrence.get(key) ?? 0, a.amountCents));
    if (a.occurrenceDate! > (latest.get(a.planId!) ?? end)) latest.set(a.planId!, a.occurrenceDate!);
  }

  const plans: PlannedFlowDto[] = [];
  const planIds = new Map<string, string>();
  const reserves: OpeningReserve[] = [];
  const movements: ReserveMovementDto[] = [];
  const allocations: import('./planning.ts').Allocation[] = [];
  const funded:Record<string,number>={};
  const accountTotals = new Map(ledger.accounts.map(a => [a.id, 0]));
  const reserveStarts = new Map<string, { opened: string; firstDue: string }>();
  const reserveObligations = new Set<string>();
  const seenReservePayments = new Set<string>();
  function plan(id: string, on: string, kind: PlannedFlowDto['kind'], amount: number,
    carry = false, cancelled = false, loanCoveredCents?: number, loanExposureCents?: number) {
    const key = occurrenceKey(id, on);
    if (planIds.has(key) || plans.length >= 20_000) fail('Дублирование или слишком много обязательств');
    const planId = 'occ:' + key;
    planIds.set(key, planId);
    plans.push({id: planId, dueDate: on, kind, amountCents: amount,
      confidence: 'estimated', ...(carry ? {carryUnpaidBeforeOpening: true} : {}),
      ...(cancelled ? {cancelled: true} : {}),
      ...(loanCoveredCents !== undefined ? {loanCoveredCents} : {}),
      ...(loanExposureCents !== undefined ? {loanExposureCents} : {})});
  }
  function addAccount(id: string, amount: number) {
    const prior = accountTotals.get(id);
    if (prior === undefined) return fail('Резерв относится к неизвестному счёту');
    accountTotals.set(id, addCents(prior, amount));
  }
  function movement(id: string, on: string, delta: number, status: 'actual' | 'planned') {
    if (delta === 0) return;
    movements.push({id, date: on, kind: delta > 0 ? 'allocate' : 'release',
      amountCents: Math.abs(delta), status});
  }

  const coverage: {id:string; series:string; account:string; due:string; amount:number}[] = [];
  for (const row of entities.filter(e => e.kind === 'reserve')) {
    const source = decodeServerReserve(row);
    if (source === null) {
      // Only B+ allocations have an immutable event, exact assignment and source account.
      const log=row.data.event_log;
      if (!Array.isArray(log) || !log.length) return fail('Старый резерв не содержит подтверждённой истории по датам');
      const due=date(row.data.target_on);
      const balances=new Map<string,number>(), initial=new Map<string,number>();
      let previous=0, series='';
      for(const entry of log){
        const e=object(entry), link=object(e.distribution), account=link.account;
        const on=date(e.occurred_on);
        if(typeof account!=='string'||typeof link.assignment!=='string'||on>asOfDate||
          e.reserve_id!==row.id || !e.allocation_id || (e.kind!=='contribution' && e.kind!=='release'))
          return fail('Некорректная история распределения');
        previous=integer(e.revision,previous+1,ledger.revision);
        if(series && series!==link.assignment) return fail('Изменилось назначение резерва');
        series=link.assignment;
        const delta=(e.kind==='release'?-1:1)*integer(e.amount_minor,1,MAX_MINOR);
        const next=addCents(balances.get(account)??0,delta);
        if(next<0) return fail('Недостаточно подготовленных средств');
        balances.set(account,next);
        if(on<opening) initial.set(account,next);
        else movement('dist:'+row.id+':'+previous,on,delta,'actual');
      }
      let total=0;
      for(const [account,amount] of balances){
        total=addCents(total,amount);
        addAccount(account,amount);
        const id='dist:'+row.id+':'+account;
        reserves.push({id,accountId:account,openingReservedCents:initial.get(account)??0});
        if(amount)coverage.push({id,account,amount,due,series:planRows.has(series)?series:'loan:'+series});
      }
      if(total!==row.data.allocated_minor) return fail('Не сходится остаток распределения');
      continue;
    }
    const def = source.definition;
    const obligation = planRows.get(source.obligationId);
    if (!obligation || obligation.kind !== 'expense' || reserveObligations.has(source.obligationId))
      return fail('Неоднозначная история обязательства и резерва');
    reserveObligations.add(source.obligationId);
    if (def.openedOn > asOfDate || source.events.some(e => e.date > asOfDate))
      return fail('Снимок резерва содержит будущее событие');
    const projection = projectServerReserve(row, asOfDate)!;
    const isActive = active(row, 'archived_at');
    if (isActive && obligation.deleted) return fail('Действующий резерв у удалённого обязательства');
    if (!isActive && (source.allocatedCents !== 0 || source.events.some(e => e.kind === 'payment')))
      return fail('Архивный резерв требует отдельной исторической сверки');
    if (isActive) reserveStarts.set(obligation.id, {opened: def.openedOn, firstDue: def.firstDueDate});

    let locked = 0, beforeOpening = 0;
    function factual(id: string, on: string, delta: number) {
      locked = addCents(locked, delta);
      if (locked < 0) fail('Отрицательный подтверждённый резерв');
      if (on < opening) beforeOpening = addCents(beforeOpening, delta);
      else movement('reserve:' + row.id + ':' + id, on, delta, 'actual');
    }
    factual('opening', def.openedOn, def.openingReservedCents);
    const byEvent = new Map<string, {event: ReserveEvent; wire: Record<string, unknown>}>();
    const rawEvents = row.data.event_log as unknown[];
    const dueFor = (cycle: number) => addMonthsAnchored(def.firstDueDate,
      (cycle - 1) * def.periodMonths, def.dueDay);
    for (let i = 0; i < source.events.length; i++) {
      const event = source.events[i]!;
      const wire = object(rawEvents[i]);
      if (event.kind === 'payment') {
        const txId = wire.transaction_id;
        if (typeof txId !== 'string' || seenReservePayments.has(txId))
          return fail('Повторная или отсутствующая проводка резерва');
        seenReservePayments.add(txId);
        const a = actualById.get(txId);
        const cycle = integer(wire.cycle_number, 1, 10_000);
        if (!a || a.kind !== 'expense' || a.planId !== obligation.id ||
            a.occurrenceDate !== dueFor(cycle) || a.date !== event.date ||
            a.amountCents !== event.amountCents ||
            Boolean(a.voided) !== projection.history[i]?.voided)
          return fail('Оплата резерва не совпадает с проводкой');
        const tx = txById.get(txId)!;
        if (event.reservedUsedCents > 0) {
          const allocation = object(tx.reserve_allocation);
          if (allocation.reserve_id !== row.id || allocation.account_id !== source.accountId ||
              allocation.delta_minor !== -event.reservedUsedCents)
            return fail('Освобождение резерва не совпадает с оплатой');
        } else if (Object.hasOwn(tx, 'reserve_allocation'))
          return fail('Лишнее освобождение резерва');
      }
      let delta = deltaOf(event);
      if (event.kind === 'void') {
        const prior = byEvent.get(event.targetEventId);
        if (!prior) return fail('Отсутствует отменяемое событие');
        delta = -deltaOf(prior.event);
        if (prior.event.kind === 'payment') {
          const tx = actualById.get(String(prior.wire.transaction_id));
          if (!tx?.voided || tx.reversedOn !== event.date)
            return fail('Несогласованная дата отмены оплаты резерва');
        }
      }
      factual(event.id, event.date, delta);
      byEvent.set(event.id, {event, wire});
    }
    if (locked !== source.allocatedCents || beforeOpening < 0)
      return fail('История резерва не сходится');
    reserves.push({id: 'reserve:' + row.id, accountId: source.accountId,
      openingReservedCents: beforeOpening});
    addAccount(source.accountId, locked);
    if (!isActive) continue;

    // For the reserve-owned portion, #6 defines the payment amount and
    // due date, not a second copy of the base obligation's recurrence.
    let cycle = 1, target = def.targetCents;
    for (const event of projection.history) {
      if (event.voided || event.kind === 'void') continue;
      if (event.kind === 'target_change') target = event.targetCents;
      if (event.kind === 'cycle_close') {
        const due = dueFor(cycle);
        if ((paidByOccurrence.get(occurrenceKey(obligation.id, due)) ?? 0) !== target)
          return fail('Закрытый цикл не совпадает с подтверждёнными оплатами');
        plan(obligation.id, due, 'obligation', target, true);
        cycle++;
      }
    }
    if (cycle !== projection.cycleNumber || target !== projection.targetCents)
      return fail('Не согласованы циклы резерва');
    funded[occurrenceKey(obligation.id,projection.dueDate)] = locked;
    const currentPaid = paidByOccurrence.get(occurrenceKey(obligation.id, projection.dueDate)) ?? 0;
    if (currentPaid !== projection.paidThisCycleCents)
      return fail('Частичная оплата цикла требует сверки с резервом');
    plan(obligation.id, projection.dueDate, 'obligation', target, true);

    // Model future allocations and payment releases. These are proposals,
    // not writes. After the current cycle assume unchanged target/cadence.
    let modeledLocked = locked;
    let previousPayment = asOfDate;
    for (let n = cycle; n <= 10_000; n++) {
      const due = dueFor(n);
      // The next cycle may require contributions inside this horizon even
      // when the payment itself is outside it. Process its funding schedule
      // before deciding whether the payment is included.
      const current = n === cycle;
      if (!current && due <= asOfDate)
        return fail('Незакрытый резерв имеет несколько прошедших циклов');
      if (!current && due <= end) plan(obligation.id, due, 'obligation', target, true);
      const paid = current ? currentPaid : paidByOccurrence.get(occurrenceKey(obligation.id, due)) ?? 0;
      if (!current && paid !== 0) return fail('Предоплата будущего цикла требует сверки');
      const remaining = target - paid;
      if (remaining < 0) return fail('Переплата обязательства');
      const schedule = current ? projection.schedule :
        calculateReserve({...def, openedOn: previousPayment, firstDueDate: due,
          openingReservedCents: modeledLocked, targetCents: target}, [], previousPayment).schedule;
      for (const slot of schedule) {
        if (slot.date > end) break;
        const amount = Math.min(slot.amountCents, Math.max(0, remaining - modeledLocked));
        if(amount) allocations.push({account:source.accountId,date:slot.date,delta:-amount});
        movement('reserve-plan:' + row.id + ':' + n + ':' + slot.date, slot.date, amount, 'planned');
        modeledLocked = addCents(modeledLocked, amount);
      }
      if (due > end) break;
      const paymentDate = due < asOfDate ? asOfDate : due;
      const release = Math.min(modeledLocked, remaining);
      if(release) allocations.push({account:source.accountId,date:paymentDate,delta:release,series:obligation.id});
      movement('reserve-use:' + row.id + ':' + n, paymentDate, -release, 'planned');
      modeledLocked -= release;
      previousPayment = paymentDate;
    }
  }

  const overrides: import('./types.ts').OccurrenceOverrideDto[] = [];
  const preferences = new Map(entities.filter(e=>e.kind==='obligation').map(e=>[e.id,
    {payday:decisions(e.data.payday,e.id)}]));
  // A B+ setup can override a recurring link even before the first contribution.
  const goalLinks = new Map<string, Set<string>>();
  for (const e of entities.filter(e=>e.kind==='obligation')) {
    for(const field of ['goal_links','goal_coverage']){
      const links=e.data[field];
      if(links===undefined)continue;
      if(!Array.isArray(links))return fail('Некорректные привязки цели');
      for(const entry of links){
        const row=object(entry),key=occurrenceKey(e.id,date(row.date));
        const goals=goalLinks.get(key)??new Set<string>();
        if(row.goal!==null){
          if(typeof row.goal!=='string')return fail('Неизвестный формат цели');
          goals.add(row.goal);
        }
        goalLinks.set(key,goals);
      }
    }
  }
  const goalDates = new Map<string, Set<string>>();
  const goalPlans: {id:string; goal:string; account:string; date:string; amount:number}[] = [];
  const cover = new Map<string,number>();
  for (const e of entities.filter(e=>e.kind==='obligation' && e.data.contribution_coverage)) {
    const saved=e.data.contribution_coverage;
    if(!Array.isArray(saved))return fail('Неизвестный формат взносов');
    for(const entry of saved) {
      const row=object(entry);
      const key=JSON.stringify([e.id,row.goal,date(row.date)]);
      if(cover.has(key))return fail('Повторная привязка взноса');
      cover.set(key,integer(row.saved,1,MAX_MINOR));
    }
  }
  let generated = plans.length;
  for (const p of planRows.values()) {
    const reserveStart = reserveStarts.get(p.id);
    const prefs = preferences.get(p.id)!;
    let limit = latest.get(p.id) ?? end;
    for (const x of prefs.payday)
      if (x.kind === 'plan' && x.expected && x.expected <= end && x.date > limit) limit = x.date;
    for (let n = 0; n <= 20_000; n++) {
      const due = p.weeks ? isoDay(dayNumber(p.start)+n*p.weeks*7) : n === 0 ? p.start : addMonthsAnchored(p.start, n * p.months);
      if (due > limit || reserveStart && due >= reserveStart.opened) break;
      if (++generated > 20_000) return fail('История обязательств слишком велика');
      if (reserveStart && due.slice(0, 7) === reserveStart.firstDue.slice(0, 7)) {
        return fail('Срок обычного обязательства и первого цикла резерва неоднозначен');
      }
      if (!p.deleted || factOccurrences.has(occurrenceKey(p.id, due))) {
        const kind = p.kind === 'income' ? 'income' : p.months||p.weeks ? 'obligation' : 'irregular';
        plan(p.id, due, kind, p.amount, p.kind === 'expense', p.deleted);
        const edit = effective(prefs, 'plan', due);
        if (edit && kind === 'income') overrides.push({planId:planIds.get(occurrenceKey(p.id,due))!,
          occurrenceDate:due, date:edit.expected, amountCents:edit.amount, closed:edit.closed});
        const exact=goalLinks.get(occurrenceKey(p.id,due));
        if (!p.deleted && (prefs.payday.length || exact)) {
          const on=edit?.expected??due;
          const inherited=effective(prefs,'rule',due)?.goal;
          const linked=exact??new Set(inherited?[inherited]:[]);
          const candidates=new Set([...linked,...prefs.payday.map(x=>x.goal).filter((x):x is string=>!!x)]);
          for(const goal of candidates){
            const contribution=effective(prefs,'contribution',due,goal);
            if(!contribution && !linked.has(goal)) continue;
            const dates=goalDates.get(goal)??new Set<string>();
            dates.add(on.slice(0,7));goalDates.set(goal,dates);
            if(!contribution || on<asOfDate || on>end)continue;
            const key=JSON.stringify([p.id,goal,due]);
            const amount=integer(contribution.amount,1,MAX_MINOR)-(cover.get(key)??0);
            if(amount>0)goalPlans.push({id:key,goal,account:contribution.account!,date:on,amount});
          }
        }
      }
      if (!p.months&&!p.weeks) break;
      if (n === 20_000) fail('История обязательства слишком велика');
    }
  }
  const actuals: BookedFlowDto[] = ledger.actuals.map(a => {
    if (a.planId === undefined) return a;
    const key = occurrenceKey(a.planId, a.occurrenceDate!);
    const id = planIds.get(key);
    if (!id) return fail('Не найдена исходная дата подтверждённой оплаты');
    return {...a, planId: id};
  });

  const base: CashflowSourcesDto = {openingDate: opening, asOfDate, horizonMonths,
    accounts: ledger.accounts, actuals, plans, reserves, reserveMovements: movements, ...(overrides.length ? {overrides} : {})};
  // #37's existing bridge replays each goal once. Compare its opening +
  // movements with the authoritative allocation, before summing #6 and #37.
  for (const goal of view.goals) {
    if (goal.record.events.some(e => e.on > asOfDate)) return fail('Снимок цели содержит будущее событие');
    const bundle = buildGoalCashflowBundle([goal.record], base, [{goalId: goal.id, accountId: goal.accountId}]);
    const total = bundle.openingReserves.reduce((s, a) => addCents(s, a.openingReservedCents), 0);
    const actual = bundle.movements.filter(e => e.status === 'actual')
      .reduce((s, e) => addCents(s, e.kind === 'allocate' ? e.amountCents : -e.amountCents), total);
    if (actual !== goal.savedMinor) return fail('История финансовой цели не сходится');
    reserves.push(...bundle.openingReserves);
    // Replay facts unconditionally. Only forecast money still needed by this goal.
    movements.push(...bundle.movements.filter(e=>e.status==='actual'));
    const status=calculateGoal(goal.record,asOfDate);
    if(status.status==='active' && !status.reached) {
      let remaining=status.remainingCents;
      const proposals=bundle.movements.filter(e=>e.status==='planned' &&
        !goalDates.get(goal.id)?.has(e.date.slice(0,7))).map(e=>({...e,fixed:false}));
      for(const entry of goalPlans){
        if(entry.goal!==goal.id || entry.account!==goal.accountId)continue;
        proposals.push({id:'goal-rule:'+entry.id, date:entry.date, amountCents:entry.amount,
          kind:'allocate',status:'planned',fixed:true});
      }
      proposals.sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
      for(const entry of proposals){
        if(!remaining)break;
        // A fixed payment above the remaining target needs the owner's attention.
        if(entry.fixed && entry.amountCents>remaining)continue;
        const amount=Math.min(remaining,entry.amountCents);
        movement(entry.id,entry.date,amount,'planned');
        allocations.push({account:goal.accountId,date:entry.date,delta:-amount});
        remaining-=amount;
      }
    }
    addAccount(goal.accountId, actual);
  }
  for (const [id, total] of accountTotals) {
    if (total !== view.reservedMinorByAccount[id]) return fail('Резервы и цели не сходятся со счётом');
  }

  const loans = entities.filter(e => e.kind === 'loan' && active(e, 'deleted_at'));
  const normalized=loans.length?readServerBudgetLoanInputs(entities):{loans:[],loanPayments:[],missing:false};
  if (loans.length) {
    if (normalized.missing) return fail('Недостаточно данных кредитного графика');
    for (const row of projectEstimatedLoanOccurrences(normalized.loans, normalized.loanPayments, asOfDate, end)) {
      plan('loan:' + row.loanId, row.date, 'loan', row.plannedCents, true, false,
        row.paidCents, row.remainingCents);
    }
  }
  const goalRemaining=new Map(view.goals.map(g=>[g.id,g.savedMinor]));
  for(const plan of entities.filter(e=>e.kind==='obligation' && e.data.goal_coverage)){
    const links=plan.data.goal_coverage;
    if(!Array.isArray(links)) return fail('Некорректные привязки цели');
    for(const [part,entry] of links.entries()){
      const link=object(entry), goal=view.goals.find(g=>g.id===link.goal);
      if(!goal) return fail('Не найдена цель распределения');
      const due=date(link.date), amount=integer(link.saved,1,goalRemaining.get(goal.id)!);
      goalRemaining.set(goal.id,goalRemaining.get(goal.id)!-amount);
      // The server emits exact coverage in dist:row key order (original before :rest).
      coverage.push({id:'goal-use:'+plan.id+':'+due+':'+part,account:goal.accountId,amount,due,series:plan.id});
    }
  }
  const byId=new Map(plans.map(p=>[p.id,p]));
  const seenCoverage=new Set<string>();
  for(const c of coverage){
    const key=occurrenceKey(c.series,c.due);
    const already=funded[key]??0;
    if(Object.hasOwn(funded,key)){
      const prefs=preferences.get(c.series);
      if(!prefs || !effective(prefs,'move',c.due)?.fixed || seenCoverage.has(key))
        return fail('Повторное покрытие платежа');
      seenCoverage.add(key);
    }
    funded[key]=addCents(already,c.amount);
    if(c.due>end)continue;
    const planned=byId.get(planIds.get(key)??'');
    if(!planned || planned.cancelled)continue;
    const remaining=planned.loanExposureCents ?? Math.max(0,planned.amountCents-(paidByOccurrence.get(key)??0));
    const release=Math.min(c.amount,Math.max(0,remaining-already));
    const on=c.due<asOfDate?asOfDate:c.due;
    movement(c.id+':use',on,-release,'planned');
    if(release)allocations.push({account:c.account,date:on,delta:release,series:c.series,planId:planned.id});
  }
  const result = forecastCashflow(adaptCashflowSources(base));
  if (result.confirmedAsOfBalanceCents !== ledger.confirmedAsOfBalanceCents ||
      result.confirmedAsOfReservedCents !== ledger.confirmedAsOfReservedCents)
    return fail('Итог расчёта не совпадает с подтверждённым снимком');
  const ordinaryTitles=new Map(entities.filter(e=>e.kind==='obligation').map(e=>[e.id,e.data.title]));
  const scenarioBasis:ScenarioBasis={
    cashflow:base,
    flows:plans.flatMap(p=>{
      if(p.kind==='loan') return [];
      const [id]=JSON.parse(p.id.slice('occ:'.length)) as [string,string];
      if(reserveObligations.has(id)) return [];
      const title=ordinaryTitles.get(id);
      return [{id:p.id,seriesId:id,title:typeof title==='string'?title:'Плановая операция'}];
    }),
    goals:view.goals.map(g=>({record:g.record,accountId:g.accountId})),
    loans:normalized.loans.map(loan=>({loan,title:loan.title,planIds:plans.filter(p=>
      p.kind==='loan'&&(JSON.parse(p.id.slice('occ:'.length)) as [string,string])[0]==='loan:'+loan.id).map(p=>p.id)})),
    loanFacts:normalized.loanPayments,
  };
  return {result, scenarioBasis, allocations, funded, profileId: ledger.profileId, revision: ledger.revision,
    loanProjection: loans.length ? 'estimated-calendar' : 'none',
    assumptions: [
      'Будущие поступления и взносы являются оценкой. Подтверждённые остатки относятся к финансовому журналу, а не к банковской выписке.',
      'Будущие циклы резервов рассчитаны при неизменной цели и периодичности.',
      ...(loans.length ? ['Кредитные платежи рассчитаны по существующему приблизительному календарю на основе подтверждённых оплат. Будущие платежи моделируются только для расчёта остатка долга, банковская точность не подтверждена.'] : []),
    ]};
}
