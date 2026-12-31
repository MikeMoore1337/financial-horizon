import { addCents as add } from './adapters.ts';
import { dayNumber, isoDay, addMonthsAnchored } from './calendar.ts';
import { compareScenario, type ScenarioBasis } from './scenarios.ts';
import type { CashflowResult, CashflowDay } from './types.ts';

export function source(id: string): string {
  return id.startsWith('occ:') ? JSON.parse(id.slice(4))[0] : id;
}
export function boundaries(r: CashflowResult, b: ScenarioBasis, selected: string[]) {
  const chosen = new Set(selected);
  const dates = new Set<string>(),
    paid = new Map<string, string>();
  for (const a of b.cashflow.actuals) {
    if (a.kind === 'income' && !a.voided && a.planId && chosen.has(source(a.planId))) {
      if (a.date < (paid.get(a.planId) ?? '9999-12-31')) paid.set(a.planId, a.date);
    }
  }
  for (const o of r.occurrences)
    if (
      o.kind === 'income' &&
      o.remainingCents &&
      !paid.has(o.planId) &&
      chosen.has(source(o.planId)) &&
      o.date >= r.asOfDate
    )
      dates.add(o.date);
  return [...new Set([...dates, ...paid.values()])].sort();
}
export const before = (date: string) => isoDay(dayNumber(date) - 1);
export function bands(dates: string[]) {
  return dates.slice(1).map((next, i) => ({ from: dates[i]!, to: before(next) }));
}
const low = (d: CashflowDay) => add(d.expectedAvailableCents, -d.projectedIncomeCents);
export function allowance(r: CashflowResult, b: ScenarioBasis, selected: string[], floor: number) {
  const received = new Set(
    b.cashflow.actuals.filter((a) => a.kind === 'income' && !a.voided).map((a) => a.planId),
  );
  if (
    r.occurrences.some(
      (o) =>
        o.kind === 'income' &&
        o.date === r.asOfDate &&
        o.remainingCents &&
        !received.has(o.planId) &&
        selected.includes(source(o.planId)),
    )
  )
    return null;
  const next = boundaries(r, b, selected).find((d) => d > r.asOfDate);
  if (!next || next > r.endDate) return null;
  const days = dayNumber(next) - dayNumber(r.asOfDate);
  const current = add(r.confirmedAsOfBalanceCents, -r.confirmedAsOfReservedCents);
  let minimum = current,
    at = r.asOfDate,
    expenses = 0,
    reserve = 0,
    income = 0;
  for (const d of r.days) {
    if (d.date < r.asOfDate || d.date > next) continue;
    expenses = add(expenses, d.projectedExpenseCents);
    reserve = add(reserve, d.projectedReserveDeltaCents);
    if (d.date < next) income = add(income, d.projectedIncomeCents);
    if (low(d) < minimum) {
      minimum = low(d);
      at = d.date;
    }
  }
  const margin = add(minimum, -floor);
  return {
    next,
    days,
    current,
    minimum,
    at,
    margin,
    expenses,
    reserve,
    income,
    floor,
    daily: Math.floor(Math.max(margin, 0) / days),
  };
}
export function period(r: CashflowResult, from: string, to: string, floor: number) {
  if (from < r.openingDate || to > r.endDate || from > to) return null;
  const rows = r.days.filter((d) => d.date >= from && d.date <= to);
  if (!rows.length) return null;
  const first = rows[0]!,
    last = rows[rows.length - 1]!;
  const sum = (f: (d: CashflowDay) => number) => rows.reduce((s, d) => add(s, f(d)), 0);
  const opening = add(
    add(
      add(
        add(add(first.expectedBalanceCents, -first.actualIncomeCents), first.actualExpenseCents),
        -first.actualAdjustmentCents,
      ),
      first.projectedExpenseCents,
    ),
    -first.projectedIncomeCents,
  );
  const prev = r.days[dayNumber(from) - dayNumber(r.openingDate) - 1];
  let min =
    from <= r.asOfDate
      ? add(r.confirmedAsOfBalanceCents, -r.confirmedAsOfReservedCents)
      : prev!.expectedAvailableCents;
  for (const d of rows) if (d.date >= r.asOfDate) min = Math.min(min, low(d));
  return {
    opening,
    income: sum((d) => d.actualIncomeCents),
    expected: sum((d) => d.projectedIncomeCents),
    spent: sum((d) => d.actualExpenseCents),
    adjustment: sum((d) => d.actualAdjustmentCents),
    planned: sum((d) => d.projectedExpenseCents),
    reserved: last.expectedReservedCents,
    closing: last.expectedBalanceCents,
    available: last.expectedAvailableCents,
    margin: to < r.asOfDate ? null : add(min, -floor),
  };
}
export function slots(first: string, due: string, frequency: number) {
  if (!Number.isSafeInteger(frequency) || frequency < 1) throw RangeError();
  let count = 0;
  while (count < 60 && addMonthsAnchored(first, count * frequency) < due) count++;
  return count;
}
export function contribution(remaining: number, saved: number, count: number) {
  const need = Math.max(0, add(remaining, -saved));
  if (!Number.isSafeInteger(count) || count <= 0) return { need, each: 0, last: need };
  const each = Math.floor(need / count);
  return { need, each, last: need - each * (count - 1) };
}
export function runway(b: {cashflow:Pick<ScenarioBasis['cashflow'],'asOfDate'|'openingDate'|'actuals'>}, liquid: number, months: number, loans: Set<string>, selection?:{extra:Set<string>;exclude:Set<string>;credit:boolean;split?:Map<string,number>;annual?:Map<string,number>;skip?:Set<string>}) {
  const end = b.cashflow.asOfDate.slice(0, 7) + '-01';
  const start = addMonthsAnchored(end, -months);
  if (start < b.cashflow.openingDate) return null;
  let all = 0,
    required = 0;
  for (const a of b.cashflow.actuals) {
    if (a.date < start || a.date >= end || a.kind !== 'expense' || a.voided || a.historicalOnly)
      continue;
    all = add(all, a.amountCents);
    if(!selection){
      if(a.planId||loans.has(a.id))required=add(required,a.amountCents);
      continue;
    }
    if(loans.has(a.id)){
      if(selection.credit)required=add(required,a.amountCents);
      continue;
    }
    if(selection.exclude.has(a.id)||selection.skip?.has(source(a.planId??''))||selection.annual?.has(source(a.planId??'')))continue;
    const portion=selection.split?.get(a.id);
    if(a.planId)required=add(required,a.amountCents);
    else if(portion!==undefined)required=add(required,Math.min(a.amountCents,portion));
    else if(selection.extra.has(a.id))required=add(required,a.amountCents);
  }
  if(selection?.annual){
    const yearly=[...selection.annual.values()].reduce((s,v)=>s+BigInt(v),0n);
    required=add(required,Number((yearly*BigInt(months)+6n)/12n));
  }
  const duration = (total: number) =>
    total
      ? Number(
          (BigInt(Math.max(0, liquid)) * BigInt(months) * 10n + BigInt(total) / 2n) / BigInt(total),
        ) / 10
      : null;
  return {
    start,
    end: before(end),
    required,
    all,
    essential: duration(required),
    normal: duration(all),
  };
}

export type Wallet = { id: string; name: string; available: number; revision: number };
export type Allocation = { account: string; date: string; delta: number; series?: string; planId?: string };
export function risk(
  r: CashflowResult,
  wallets: Wallet[],
  links: Record<string, string>,
  moves: Allocation[],
) {
  const byId = new Map(wallets.map((w) => [w.id, w]));
  const unknown = new Set<string>();
  type Event = { date: string; series: string; amount: number; release?: boolean };
  const events = new Map<string, Event[]>();
  const put = (id: string, event: Event) => {
    const list = events.get(id) ?? [];
    list.push(event);
    events.set(id, list);
  };
  // Two overdue instalments can share a release date but use different wallets.
  const prepared = new Map<string, Allocation>();
  for (const move of moves) {
    if (move.planId && move.delta > 0) prepared.set(move.planId, move);
  }
  for (const o of r.occurrences) {
    if (!o.remainingCents || (o.kind === 'income' && o.date <= r.asOfDate)) continue;
    const series = source(o.planId),
      id = prepared.get(o.planId)?.account ?? links[series];
    if (!id || !byId.has(id)) {
      if (o.kind !== 'income') unknown.add(series);
      continue;
    }
    put(id, {
      series,
      date: o.date < r.asOfDate ? r.asOfDate : o.date,
      amount: o.kind === 'income' ? o.remainingCents : -o.remainingCents,
    });
  }
  for (const m of moves) {
    if (m.delta > 0) {
      if (m.planId ? prepared.get(m.planId) !== m : !m.series || links[m.series] !== m.account) continue;
    }
    put(m.account, { date: m.date, amount: m.delta, release: m.delta > 0, series: m.series ?? '' });
  }
  const rows = wallets.map((w) => {
    let balance = w.available,
      minimum = balance,
      first = balance < 0 ? r.asOfDate : '',
      cause = '',
      ambiguous = false;
    const sorted = (events.get(w.id) ?? []).sort((a, b) => a.date.localeCompare(b.date));
    const timeline = new Map<string, number>(),
      lows = new Map<string, number>();
    for (let i = 0; i < sorted.length;) {
      const date = sorted[i]!.date;
      let credits = 0,
        debits = 0,
        name = '';
      while (i < sorted.length && sorted[i]!.date === date) {
        const e = sorted[i++]!;
        if (e.release) debits = add(debits, e.amount);
        else if (e.amount > 0) credits = add(credits, e.amount);
        else {
          debits = add(debits, e.amount);
          name = e.series;
        }
      }
      balance = add(balance, debits);
      if (!first && balance < 0) {
        first = date;
        cause = name;
        ambiguous = credits > 0 && add(balance, credits) >= 0;
      }
      lows.set(date, balance);
      minimum = Math.min(minimum, balance);
      balance = add(balance, credits);
      timeline.set(date, balance);
    }
    return { ...w, minimum, first, cause, ambiguous, timeline, lows };
  });
  return { rows, unknown: [...unknown] };
}
type PurchaseRisk = {
  kind: 'existing' | 'new' | 'worsened' | 'account' | 'floor' | 'ok';
  date: string;
  shortfall: number;
  increase: number;
};

/** Expenses precede projected income. A future purchase is made after that
 * day's events, so it cannot cause a gap that already occurred before pay. */
export function purchaseDecision(
  r: CashflowResult, date: string, price: number, floor: number,
  wallet?: ReturnType<typeof risk>['rows'][number],
) {
  if (!Number.isSafeInteger(price) || price <= 0 || price > 1_000_000_000_000 ||
      !Number.isSafeInteger(floor) || floor < 0 || date < r.asOfDate || date > r.endDate)
    throw RangeError();
  let gap: PurchaseRisk | undefined, account: PurchaseRisk | undefined, cushion: PurchaseRisk | undefined;
  let balance = wallet?.available ?? 0;
  let conditional = false, projected = false, found = false;
  for (const d of r.days) {
    if (d.date < r.asOfDate) continue;
    const buying = d.date === date;
    const before = d.date < date;
    if (buying) {
      found = true;
      conditional = d.projectedIncomeCents > 0;
    }
    projected ||= d.projectedIncomeCents > 0;
    const start = d.date === r.asOfDate
      ? Math.min(low(d), add(r.confirmedAsOfBalanceCents, -r.confirmedAsOfReservedCents))
      : low(d);
    const point = buying && d.date !== r.asOfDate ? d.expectedAvailableCents : start;
    const after = before ? point : add(point, -price);
    if (!gap && (before || (buying && conditional)) && start < 0) {
      gap = {kind:'existing',date:d.date,shortfall:-start,increase:0};
    }
    if (!gap && after < 0) {
      gap = {kind:point < 0 ? 'worsened' : 'new',date:d.date,shortfall:-after,
        increase:-after - Math.max(0, -point)};
    }
    if (wallet && !account) {
      const preCredit = wallet.lows.get(d.date) ?? balance;
      balance = wallet.timeline.get(d.date) ?? balance;
      const cash = buying && d.date !== r.asOfDate ? balance : Math.min(preCredit, balance);
      const remaining = before ? cash : add(cash, -price);
      const minimum = buying ? Math.min(preCredit, remaining) : remaining;
      if (minimum < 0) account = {kind:'account',date:d.date,shortfall:-minimum,increase:0};
    }
    if (floor > 0 && !before && !cushion && after < floor) {
      cushion = {kind:'floor',date:d.date,shortfall:add(floor,-after),increase:0};
    }
  }
  if (!found) throw RangeError();
  const first: PurchaseRisk = gap ?? account ?? cushion ??
    {kind:'ok',date,shortfall:0,increase:0};
  return {...first, conditional, projected, account, cushion};
}

export function purchase(
  b: ScenarioBasis,
  date: string,
  price: number,
  floor: number,
  wallet?: ReturnType<typeof risk>['rows'][number],
) {
  const today = b.cashflow.asOfDate;
  if (date < today || !Number.isSafeInteger(price) || price <= 0 || price > 1_000_000_000_000)
    throw RangeError();
  const c = compareScenario(
    b,
    date === today
      ? []
      : [{ kind: 'add-flow', direction: 'expense', date, monthly: false, amountCents: price }],
  );
  const rows = c.baseline.days.filter((d) => d.date >= date);
  if (rows[0]?.date !== date) throw RangeError();
  const decision = purchaseDecision(c.baseline, date, price, floor, wallet);
  let first = '',
    base = '',
    deficit = 0,
    increase = 0,
    minimum = Infinity,
    original = Infinity,
    safe = '',
    account = wallet?.available ?? 0;
  const balances = new Map<string, number>();
  if (wallet)
    for (const d of c.baseline.days) {
      account = wallet.timeline.get(d.date) ?? account;
      balances.set(d.date, account);
    }
  const firstBase = c.baseline.days.find(
    (d) =>
      d.date >= today &&
      (low(d) < floor || (wallet && (wallet.lows.get(d.date) ?? balances.get(d.date)!) < 0)),
  )?.date;
  let firstNew = '',
    increased = '',
    growth = 0;
  let suffix = Infinity;
  for (let i = rows.length - 1; i >= 0; i--) {
    const d = rows[i]!,
      v = d.expectedAvailableCents;

    const point = i ? low(d) : date === today ? Math.min(low(d),
      add(c.baseline.confirmedAsOfBalanceCents, -c.baseline.confirmedAsOfReservedCents)) : v;
    const cash = wallet
      ? i || date === today
        ? (wallet.lows.get(d.date) ?? balances.get(d.date)!)
        : balances.get(d.date)!
      : 0;
    const gap = Math.max(0, add(floor, -add(point, -price)), wallet ? add(price, -cash) : 0);
    const prior = Math.max(0, add(floor, -point), wallet ? -cash : 0);
    if (prior) base = d.date;
    if (gap && !prior) firstNew = d.date;
    if (prior && gap > prior) {
      increased = d.date;
      growth = gap - prior;
    }
    if (gap) {
      first = d.date;
      deficit = gap;
      increase = gap - prior;
    }
    minimum = Math.min(minimum, add(point, -price));
    original = Math.min(original, point);
    if (Math.min(suffix, add(v, -floor), wallet ? balances.get(d.date)! : Infinity) >= price)
      safe = d.date;
    suffix = Math.min(
      suffix,
      add(low(d), -floor),
      wallet ? (wallet.lows.get(d.date) ?? balances.get(d.date)!) : Infinity,
    );
  }
  const immediate = add(rows[0].expectedAvailableCents, -price);
  if (
    date !== today &&
    c.scenario.days.find((d) => d.date === date)?.expectedAvailableCents !== immediate
  )
    throw RangeError();
  return {
    decision,
    immediate,
    firstBase,
    firstNew,
    increased,
    growth,
    first,
    base,
    deficit,
    increase,
    minimum,
    original,
    safe,
    goals: c.goals,
  };
}
