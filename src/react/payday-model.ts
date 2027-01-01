import { instalmentLimit } from '../domain/planner/instalment-limit';
import { getMonthEvents, shiftMonth, loanLedger } from '../../finance.js';
import { projectPayPeriods, readPayPeriod } from '../domain/planner/pay-periods.mjs';
import type { ReservesServerView } from './reserves-finance-gateway';

import type { Config, Options } from './distribution-model';
import type { Decision } from '../domain/planner/payday-rules';

type Planner =
  | ReservesServerView['planner']
  | (Omit<ReservesServerView['planner'], 'loans' | 'loanPayments'> &
      NonNullable<ReservesServerView['loanPlanner']>);
type Calendar = ReturnType<typeof getMonthEvents>;
export interface Assignment {
  key: string;
  id: string;
  source: string;
  date: string;
  title: string;
  category: string;
  plannedCents: number;
  settledCents: number;
  capped?: boolean;
  config?: Config;
  rule?: Decision;
  move?: Decision;
  late?: boolean;
  attention?: boolean;
  recurrence?: string;
  unpaidCents: number;
}
export interface Payday {
  key: string;
  name: string;
  id?: string;
  date?: string;
  expected?: string;
  closed?: boolean;
  incomeCents: number;
  receivedCents: number;
  expenseCents: number;
  netCents: number;
  unpaidCents: number;
  assignments: Assignment[];
}

// Navigation hints live only in the shell's current session. Never store a snapshot or amount.
export interface PaydayNavigation {
  manual?: boolean;
  choice?: { profile: string; month: string; key: string; unpaid: boolean };
  returnTo?: { key: string; top: number };
}

export function relevantMonth(planner: Planner, day: string) {
  const month = day.slice(0, 7);
  const marked = new Set(
    planner.entries
      .filter((e) => !e.deletedAt && e.kind === 'income' && readPayPeriod(e.note))
      .map((e) => e.id),
  );
  if (!marked.size) return month;
  const previous = shiftMonth(month, -1);
  const arrived = (m: string) =>
    getMonthEvents(planner, m).some(
      (e) => e.kind === 'income' && marked.has(e.id) && e.date <= day,
    );
  return !arrived(month) && arrived(previous) ? previous : month;
}

export function paydayPlan(
  planner: Planner,
  month: string,
  profile: string,
  events: Calendar,
  incomplete: boolean,
  options?: Options,
) {
  if (incomplete) return null;
  try {
    const groups: Payday[] | null = projectPayPeriods(planner, month, profile, events, options);
    if (!groups) return null;
    // The projection owns the plan and the allocation. Only the amount still
    // payable can be smaller, e.g. when the last instalment clears the loan.
    const loans = { loans: planner.loans, loanPayments: planner.loanPayments, missing: false };
    for (const group of groups) {
      for (const row of group.assignments) {
        if (row.source !== 'loan' || !row.unpaidCents) continue;
        const limit = instalmentLimit(loans, { ...row, paidCents: row.settledCents }, row.date);
        if (limit === row.unpaidCents) continue;
        if (!limit) {
          const credit = loans.loans.find((loan) => loan.id === row.id);
          // A rejected preview alone is not proof of repayment.
          if (!credit || loanLedger(credit, loans.loanPayments).outstandingCents) return null;
        }
        group.unpaidCents -= row.unpaidCents - limit;
        row.unpaidCents = limit;
        row.capped = true;
      }
    }
    const periods = groups.filter(
      (p): p is Payday & { date: string; id: string } => !!p.date && !!p.id,
    );
    const other = groups.find((p) => !p.id);
    const standard = periods.length === 2 && periods[0]!.name !== periods[1]!.name;
    if (standard && periods[0]!.name === 'Аванс') periods.reverse();
    const configured =
      planner.entries.some((e) => !e.deletedAt && readPayPeriod(e.note)) ||
      planner.loans.some((e) => readPayPeriod(e.note));
    const names = new Map(planner.entries.map((e) => [e.id, e.title]));
    const assigned = new Map<string, Assignment>();
    if (configured)
      for (const group of groups)
        for (const row of group.assignments) {
          const series = (row.source === 'loan' ? 'loan:' : '') + row.id;
          assigned.set(JSON.stringify([series, row.date]), row);
        }
    const extras = other
      ? events.filter(
          (e) => e.kind === 'income' && !periods.some((p) => p.id === e.id && p.date === e.date),
        )
      : [];
    return { configured, periods, other, standard, extras, assigned, names };
  } catch {
    return null;
  }
}
export type PaydayPlan = NonNullable<ReturnType<typeof paydayPlan>>;

// A plan rule can suggest a debit account. A posted fact is evidence for its own
// occurrence only. Do not copy it to a different month or weekly repeat.
export function paymentAccounts(view: ReservesServerView, links: Record<string, string> = {}) {
  const accounts = new Map(view.accounts.map((a) => [a.id, a]));
  const postings = new Map(
    view.ledger.postings
      .filter((p) => p.signedMinor < 0)
      .map((p) => [p.transactionId, p.accountId]),
  );
  const facts = new Map(
    view.ledger.paymentLinks.map((l) => [
      l.settlementId ?? l.loanPaymentId,
      postings.get(l.transactionId),
    ]),
  );
  const settled = new Map<string, Set<string>>();
  const add = (key: string, id: string) => {
    const account = facts.get(id);
    if (!account) return;
    const ids = settled.get(key) ?? new Set<string>();
    ids.add(account);
    settled.set(key, ids);
  };
  for (const s of view.planner.settlements)
    if (!s.voidedAt) add(s.entryId + ':' + (s.exactDate ?? s.occurrence), s.id);
  for (const p of view.loanPlanner?.loanPayments ?? [])
    add('loan:' + p.loanId + ':' + p.date.slice(0, 7), p.id);
  const reserves = view.reserves.filter((r) => !r.archived);
  return (e: Assignment, configured?: string) => {
    const loan = e.source === 'loan';
    const series = loan ? 'loan:' + e.id : e.id;
    const relevant = loan ? [] : reserves.filter((r) => r.obligationId === e.id);
    const reserve = relevant.find((r) => r.source.currentDueDate === e.date);
    const paid =
      settled.get(series + ':' + e.date) ?? settled.get(series + ':' + e.date.slice(0, 7));
    const known = paid?.size === 1 ? Array.from(paid)[0] : undefined;
    const planned = accounts.get(reserve?.accountId ?? configured ?? links[series] ?? known ?? '');
    const active = planned && !planned.archived ? planned : undefined;
    const names = Array.from(paid ?? [], (id) => accounts.get(id)?.name).filter(Boolean);
    const label = names.length ? names.join(', ') : active?.name;
    const showPlan = e.unpaidCents > 0 && active && names.length && !paid?.has(active.id);
    return {
      protectedPlan: !!relevant.length,
      label: showPlan
        ? 'Списано · ' + label + ' / По плану · ' + active.name
        : (label ?? 'Счёт не указан'),
      reserve,
      account: active?.id,
    };
  };
}
