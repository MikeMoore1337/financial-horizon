import { getMonthEvents } from '../../../finance.js';
import type { projectServerPaymentPlanner } from '../../react/reserves-finance-gateway.ts';
import type { NormalizedBankOperation, ReconciledBankRow } from './types.ts';

type Planner = ReturnType<typeof projectServerPaymentPlanner>;
type Occurrence = { key: string; due: string; title: string; left: number };

// Use the calendar's anchored dates and the verified ledger's active settlements.
// Monthly legacy facts can carry the first of the month. Weekly facts never can
// stand in for all the other occurrences in the month.
export function statementSchedule(planner: Planner, reservedPlans: readonly string[] = []) {
  const months = new Map<string, Occurrence[]>();
  const reserved = new Set(reservedPlans);
  return (op: NormalizedBankOperation) => {
    if (op.kind !== 'expense') return [];
    const month = op.date.slice(0, 7);
    let occurrences = months.get(month);
    if (!occurrences) {
      occurrences = [];
      for (const event of getMonthEvents(planner, month)) {
        if (!event || event.kind !== 'expense' || event.source !== 'entry' || reserved.has(event.id)) continue;
        const left = event.plannedCents - event.paidCents;
        if (!Number.isSafeInteger(left) || left <= 0) continue;
        occurrences.push({
          key: event.id + '|' + event.date, title: event.title, due: event.date, left,
        });
      }
      months.set(month, occurrences);
    }
    const description = op.description.toLowerCase();
    const distance = (date: string) => Math.abs(Number(date.slice(-2)) - Number(op.date.slice(-2)));
    return occurrences.filter(item => item.left >= op.amountCents).map(item => ({
      ...item, distance: distance(item.due),
      full: item.left === op.amountCents,
      named: description.includes(item.title.toLowerCase()),
    })).sort((a, b) =>
      Number(b.distance === 0) - Number(a.distance === 0) ||
      Number(b.full) - Number(a.full) || Number(b.named) - Number(a.named) ||
      a.distance - b.distance || a.due.localeCompare(b.due) || a.key.localeCompare(b.key));
  };
}

// Only included rows participate. A second link to an existing debit or a
// stale selection must never silently turn into an independent expense.
export function validStatementBindings(
  selected: ReconciledBankRow[], bindings: Record<string, string>,
  candidates: ReturnType<typeof statementSchedule>,
  eligiblePayments?: ReadonlySet<string>,
) {
  const remaining = new Map<string, number>();
  for (const row of selected) {
    const op = row.operation;
    if (!op) return false;
    const binding = bindings[op.sourceKey];
    if (!binding) continue;
    if (binding.startsWith('paid|')) {
      const id = binding.slice(5);
      if (remaining.has(binding) || !row.existingIds.includes(id) ||
          (eligiblePayments && !eligiblePayments.has(id))) return false;
      remaining.set(binding, 0);
      continue;
    }
    if (row.status !== 'ready') return false;
    const occurrence = candidates(op).find(item => item.key === binding);
    if (!occurrence) return false;
    const left = (remaining.get(binding) ?? occurrence.left) - op.amountCents;
    if (left < 0) return false;
    remaining.set(binding, left);
  }
  return true;
}
