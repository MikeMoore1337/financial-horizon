import type { AnalyticsBudgetComparison } from '../../domain/analytics/budget-comparison.ts';

export type AnalyticsPeriod = { from: string; to: string };
export type Horizon = 1 | 3 | 6 | 12;
export const horizons: readonly Horizon[] = [1, 3, 6, 12];

function iso(date: Date): string {
  return date.toISOString().slice(0, 10);
}
function day(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1900-01-01' || value > '2200-12-31') {
    throw new RangeError('Некорректная дата');
  }
  const d = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime()) || iso(d) !== value) throw new RangeError('Некорректная дата');
  return d;
}

export function validatePeriod(period: AnalyticsPeriod, asOf: string): AnalyticsPeriod {
  day(period.from);
  day(period.to);
  day(asOf);
  const from = day(period.from), to = day(period.to);
  const months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 +
    to.getUTCMonth() - from.getUTCMonth() + 1;
  if (period.from > period.to || period.to > asOf || months > 12) {
    throw new RangeError('Выберите период до сегодняшней даты продолжительностью не более 12 календарных месяцев.');
  }
  return period;
}

export function presetPeriod(asOf: string, horizon: Horizon, offset = 0): AnalyticsPeriod {
  const end = day(asOf);
  if (!horizons.includes(horizon) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError('Некорректный период');
  }
  const first = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - offset * horizon - horizon + 1, 1));
  const last = offset === 0 ? end :
    new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - offset * horizon + 1, 0));
  return validatePeriod({ from: iso(first), to: iso(last) }, asOf);
}

function sum(values: readonly number[]): number {
  const n = values.reduce((a,b) => {
    if (!Number.isSafeInteger(b)) throw new RangeError('Некорректная сумма бюджета');
    return a + BigInt(b);
  }, 0n);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('Переполнение бюджета');
  }
  return Number(n);
}

export function summarizeAnalyticsBudgets(budget: AnalyticsBudgetComparison) {
  const complete = budget.months.filter(m => m.status === 'complete');
  const withTotal = complete.filter(m => m.limitMinor !== null && m.budgetSpentMinor !== null);
  const hasTotal = complete.length > 0 && withTotal.length === complete.length;
  const limit = hasTotal ? sum(withTotal.map(m => m.limitMinor!)) : null;
  const spent = hasTotal ? sum(withTotal.map(m => m.budgetSpentMinor!)) : null;
  const groups = new Map<string, {categoryId:string; limits:number[]; spent:number[]; remaining:number[]; overrun:number[]; months:number}>();
  for (const m of complete) for (const c of m.categoryBudgets) {
    const row = groups.get(c.categoryId) ?? {categoryId:c.categoryId,limits:[],spent:[],remaining:[],overrun:[],months:0};
    row.limits.push(c.limitMinor); row.spent.push(c.spentMinor); row.remaining.push(c.remainingMinor);
    row.overrun.push(c.overrunMinor); row.months++; groups.set(c.categoryId,row);
  }
  const categories = [...groups.values()].map(c=>({categoryId:c.categoryId,limitMinor:sum(c.limits),
    spentMinor:sum(c.spent),remainingMinor:sum(c.remaining),overrunMinor:sum(c.overrun),months:c.months}))
    .sort((a,b)=>b.spentMinor-a.spentMinor || a.categoryId.localeCompare(b.categoryId));
  const planned = complete.length && complete.every(m=>m.plannedEventsMinor!==null)
    ? sum(complete.map(m=>m.plannedEventsMinor!)) : null;
  return { limit, spent, remaining:hasTotal?sum(withTotal.map(m=>m.remainingMinor!)):null,
    percent:limit===null||limit===0||spent===null?null:spent/limit*100,
    categoryOverrun:categories.length?sum(categories.map(c=>c.overrunMinor)):null,
    categories, planned, months:complete.length, selectedMonths:budget.months.length };
}
