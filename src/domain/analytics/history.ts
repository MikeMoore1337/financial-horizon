/** Historical balances from existing validated event journals, not forecasts.
 * Input must belong to a single trusted complete state revision. No IO.
 */
import { calculateGoal } from '../goals/engine.ts';
import type { ServerGoal } from '../goals/server-goals.ts';
import { calculateReserve } from '../reserves/index.ts';
import { decodeServerReserve, projectServerReserve } from '../reserves/server-snapshot.ts';
import type { AccountServerView } from '../accounts/server-snapshot.ts';
import type { AnalyticsSnapshot } from './types.ts';

type Period = { from: string; to: string };
type GoalPoint = { date: string; savedMinor: number; targetMinor: number; progressBps: number };
export interface AnalyticsGoalProgress {
  goalId: string;
  title: string;
  start: GoalPoint | null;
  end: GoalPoint;
}
export interface AnalyticsBalanceHistory {
  savings: AnalyticsSnapshot[];
  reserves: AnalyticsSnapshot[];
  goals: AnalyticsGoalProgress[];
  reserveStatus: 'available' | 'no_history' | 'legacy_unavailable';
  /** Calculated loan schedules are not bank-confirmed historical balances. */
  debtStatus: 'no_verified_snapshots';
}

function calendarDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && value >= '1900-01-01' && value <= '2200-12-31'
    && Number.isFinite(Date.parse(value + 'T00:00:00Z'))
    && new Date(value + 'T00:00:00Z').toISOString().slice(0,10) === value;
}

/** Complete server state carries its own UTC observation timestamp. */
export function analyticsServerAsOf(raw: unknown): string | null {
  const value = (raw as {server_at?: unknown} | null)?.server_at;
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
      || !calendarDay(value.slice(0,10)) || !Number.isFinite(Date.parse(value))
      || new Date(value).toISOString().slice(0,10) !== value.slice(0,10)) return null;
  return value.slice(0,10);
}

function sampleDays(period: Period, asOf: string | null): string[] {
  if (!calendarDay(period.from) || !calendarDay(period.to) || !calendarDay(asOf)
      || period.from > period.to || period.from > asOf) return [];
  const end = period.to < asOf ? period.to : asOf;
  const cursor = new Date(period.from.slice(0,7) + '-01T00:00:00Z');
  const dates: string[] = [];
  while (cursor.toISOString().slice(0,10) <= end) {
    cursor.setUTCMonth(cursor.getUTCMonth()+1);
    const monthEnd = new Date(cursor.getTime()-86_400_000).toISOString().slice(0,10);
    dates.push(monthEnd < end ? monthEnd : end);
    if (dates.length > 1200) throw new RangeError('Слишком длинная история аналитики');
  }
  return dates;
}
function sum(values: readonly number[]): number {
  const total = values.reduce((a,b) => {
    if (!Number.isSafeInteger(b) || b < 0) throw new RangeError('Некорректный остаток аналитики');
    return a + BigInt(b);
  }, 0n);
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Переполнение остатка аналитики');
  return Number(total);
}
export function projectGoalAnalyticsHistory(goals: readonly ServerGoal[], period: Period, asOf: string | null) {
  const dates = sampleDays(period, asOf);
  const savings: AnalyticsSnapshot[] = [];
  const progress: AnalyticsGoalProgress[] = [];
  if (!dates.length || !goals.length) return { savings, goals: progress };
  const finalDate = dates.at(-1)!;
  for (const date of dates) {
    const known = goals.filter(g => g.record.events[0]!.on <= date);
    if (!known.length) continue;
    savings.push({date, balanceMinor: sum(known.map(g => calculateGoal(g.record,date).savedCents))});
  }
  for (const goal of goals) {
    if (goal.record.events[0]!.on > finalDate) continue;
    const end = calculateGoal(goal.record, finalDate);
    const point = (g: typeof end): GoalPoint => ({date:g.asOf,savedMinor:g.savedCents,
      targetMinor:g.targetCents,progressBps:g.progressBasisPoints});
    const start = goal.record.events[0]!.on <= period.from
      ? point(calculateGoal(goal.record, period.from)) : null;
    progress.push({goalId:goal.id,title:end.title,start,end:point(end)});
  }
  return {savings,goals:progress};
}

export function projectServerAnalyticsHistory(raw: unknown, view: AccountServerView,
  period: Period): AnalyticsBalanceHistory {
  const asOf = analyticsServerAsOf(raw);
  const goalHistory = projectGoalAnalyticsHistory(view.goals, period, asOf);
  const result: AnalyticsBalanceHistory = {
    ...goalHistory, reserves:[], reserveStatus:'no_history', debtStatus:'no_verified_snapshots',
  };
  const rows = (raw as {entities: {kind:string}[]}).entities.filter(e => e.kind === 'reserve');
  if (!rows.length) return result;
  const decoded = rows.map(row => ({row, source:decodeServerReserve(row)}));
  // A legacy reserve without a dated journal makes the entire mandatory series unknown.
  if (decoded.some(x=>x.source===null)) return {...result,reserveStatus:'legacy_unavailable'};
  if (!asOf) return result;
  const totals = new Map<string,number[]>();
  const add = (id:string,value:number) => {
    if (!Object.hasOwn(view.reservedMinorByAccount,id)) throw new Error('Чужой счёт резерва');
    const parts=totals.get(id)??[];parts.push(value);totals.set(id,parts);
  };
  for (const g of view.goals) add(g.accountId,g.savedMinor);
  for (const {row,source} of decoded) {
    const reserve=source!;
    if (reserve.definition.openedOn>asOf || reserve.events.some(e=>e.date>asOf)) {
      throw new Error('Неподтверждённая будущая история резерва');
    }
    projectServerReserve(row,asOf); // verifies latest amount, due date, cycle
    add(reserve.accountId,reserve.allocatedCents);
  }
  for (const [id,value] of Object.entries(view.reservedMinorByAccount)) {
    if (sum(totals.get(id)??[])!==value) throw new Error('Резервы и цели не сходятся со счётом');
  }
  for (const date of sampleDays(period,asOf)) {
    const known=decoded.filter(x=>x.source!.definition.openedOn<=date);
    if (!known.length) continue;
    result.reserves.push({date,balanceMinor:sum(known.map(({source})=>
      calculateReserve(source!.definition,source!.events.filter(e=>e.date<=date),date).reservedCents))});
  }
  result.reserveStatus=result.reserves.length?'available':'no_history';
  return result;
}
