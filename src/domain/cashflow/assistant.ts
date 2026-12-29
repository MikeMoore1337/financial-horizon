import { addCents as add } from './adapters.ts';
import { dayNumber } from './calendar.ts';
import { boundaries, purchaseDecision, source, type risk } from './planning.ts';
import type { CashflowResult, BookedFlowDto } from './types.ts';
import type { ScenarioBasis } from './scenarios.ts';

export function daily(
  margin: number,
  days: number,
  day: string,
  facts: readonly BookedFlowDto[],
  linked: Set<string>,
) {
  if (!Number.isSafeInteger(days) || days < 1) throw RangeError();
  let spent = 0;
  for (const f of facts)
    if (
      f.date === day &&
      f.kind === 'expense' &&
      !f.voided &&
      !f.historicalOnly &&
      !f.planId &&
      !linked.has(f.id)
    )
      spent = add(spent, f.amountCents);
  const start = Math.floor(Math.max(0, add(margin, spent)) / days);
  return {
    start,
    spent,
    left: start - spent,
    tomorrow: days > 1 ? Math.floor(Math.max(0, margin) / (days - 1)) : null,
  };
}
export function timeline(r: CashflowResult) {
  const grouped = new Map<string, CashflowResult['occurrences'][number][]>();
  for (const o of r.occurrences) {
    if (!o.remainingCents || (o.kind === 'income' && o.date <= r.asOfDate)) continue;
    const date = o.date < r.asOfDate ? r.asOfDate : o.date;
    const group = grouped.get(date) ?? [];
    group.push(o);
    grouped.set(date, group);
  }
  return r.days
    .filter((d) => d.date >= r.asOfDate)
    .map((d) => ({
      ...d,
      items: grouped.get(d.date) ?? [],
      low: add(d.expectedAvailableCents, -d.projectedIncomeCents),
    }));
}
export function simulate(
  r: CashflowResult,
  b: ScenarioBasis,
  selected: string[],
  date: string,
  price: number,
  floor: number,
  target: number,
  wallet?: ReturnType<typeof risk>['rows'][number],
) {
  if (![price, floor, target].every((n) => Number.isSafeInteger(n) && n >= 0) || price === 0)
    throw RangeError();
  const dates = boundaries(r, b, selected);
  const decision = purchaseDecision(r, date, price, floor, wallet);
  const days = timeline(r);
  const current = add(r.confirmedAsOfBalanceCents, -r.confirmedAsOfReservedCents);
  let balance = wallet?.available ?? 0;
  const balances = days.map((d) => (balance = wallet?.timeline.get(d.date) ?? balance));
  let suffix = Infinity,
    account = Infinity,
    period = Infinity,
    next = '',
    safe = null,
    first = '',
    prior = false;
  const earlier = days.find((d) => d.low < 0 || (wallet?.lows.get(d.date) ?? 0) < 0)?.date;
  const income = new Set(dates);
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i]!;
    if (d.date < date) break;
    const onHand = d.date === r.asOfDate ? Math.min(current, d.low) : d.expectedAvailableCents;
    const low = Math.min(onHand, suffix),
      cash = Math.min(
        account,
        balances[i]!,
        d.date === r.asOfDate ? (wallet?.lows.get(d.date) ?? Infinity) : Infinity,
      );
    const minimum = add(low, -price);
    if ((d.date === date ? onHand : d.low) < price) first = d.date;
    const n = next ? dayNumber(next) - dayNumber(d.date) : 0;
    const before = add(Math.min(period, onHand), -floor);
    const after = add(before, -price);
    const average = n ? Math.floor(Math.max(0, after) / n) : 0;
    prior = !!earlier && earlier <= d.date;
    if (n && !prior && minimum >= floor && (!wallet || cash >= price) && average >= target)
      safe = {
        date: d.date,
        remaining: add(d.expectedAvailableCents, -price),
        average,
        conditional: d.projectedIncomeCents > 0,
      };
    if (d.date === date) {
      const status = {
        existing: 'Дефицит был и без покупки',
        new: 'Покупка создаст дефицит',
        worsened: 'Покупка увеличит дефицит',
        account: 'Недостаточно на счёте',
        floor: 'Будет затронут страховой остаток',
        ok: n && average < target ? 'Ниже выбранного лимита' : 'Покупка укладывается в план',
      }[decision.kind];
      return {
        decision,
        status,
        first,
        safe,
        minimum,
        low,
        before,
        after,
        average,
        n,
        next,
        cash,
        conditional: d.projectedIncomeCents > 0,
        current,
        now: date === r.asOfDate ? add(current, -price) : current,
      };
    }
    if (income.has(d.date)) {
      next = d.date;
      period = Infinity;
    }
    period = Math.min(period, d.low);
    suffix = Math.min(suffix, d.low);
    account = Math.min(account, balances[i]!, wallet?.lows.get(d.date) ?? Infinity);
  }
  throw RangeError();
}
export function delayed(r: CashflowResult, selected: string[]) {
  return r.occurrences.some(
    (o) =>
      o.kind === 'income' &&
      o.remainingCents > 0 &&
      !o.settledCents &&
      o.date < r.asOfDate &&
      selected.includes(source(o.planId)),
  );
}
