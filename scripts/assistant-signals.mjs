import { readFileSync } from 'node:fs';
import { decodeCompleteFinanceState } from '../src/domain/accounts/server-snapshot.ts';
import { toAuthoritativeBudgetOperations } from '../src/domain/budgets/ledger-adapter.ts';
import { calculateBudgetReport } from '../src/domain/budgets/index.ts';
import { calculateGoal } from '../src/domain/goals/engine.ts';
import { projectAuthorizedCashflow } from '../src/domain/cashflow/server-projection.ts';
import { risk, allowance } from '../src/domain/cashflow/planning.ts';

const { state, actor, day, rules, settings } = JSON.parse(readFileSync(0, 'utf8'));
const id = state.profile_id;
const view = decodeCompleteFinanceState(state, id, actor);
const signals = [];
const month = day.slice(0, 7);
if (settings.types.includes('goal')) {
  for (const g of view.goals) {
    const goal = calculateGoal(g.record, day);
    if (goal.reachedOn === day) signals.push(['goal', g.id, goal.savedCents]);
  }
}
if (settings.types.some((t) => ['category', 'budget'].includes(t))) {
  const report = calculateBudgetReport({
    month,
    profileId: id,
    rules: view.budget.rules,
    operations: toAuthoritativeBudgetOperations(view.ledger, view.budget.assignments),
  });
  for (const row of [...report.categories, report.total].filter(Boolean)) {
    const key = row.ruleId + month;
    if (row.exceeded) signals.push(['budget', key, row.overrunMinor]);
    else if (
      row !== report.total &&
      row.limitMinor > 0 &&
      BigInt(row.spentMinor) * 100n >= BigInt(row.limitMinor) * BigInt(settings.percent)
    )
      signals.push(['category', key, row.remainingMinor]);
  }
}
if (rules?.opening && settings.types.some((t) => ['gap', 'account'].includes(t))) {
  const proof = {
    profileId: id,
    revision: state.revision,
    openingDate: rules.opening,
    accounts: Object.entries(rules.balances).map(([id, openingBalanceCents]) => ({
      id,
      currency: 'RUB',
      openingBalanceCents,
    })),
  };
  const wallets = state.entities
    .filter((e) => e.kind === 'account' && e.data.archived_at === null)
    .map((e) => ({
      id: e.id,
      name: e.data.name,
      available: e.data.available_minor,
      revision: e.entity_revision,
    }));
  for (const months of [1, 3, 6, 12]) {
    const p = projectAuthorizedCashflow(state, id, actor, proof, day, months);
    const cap = allowance(p.result, p.scenarioBasis, rules.incomes, rules.floor);
    if (!cap && months < 12) continue;
    const end = cap?.next ?? p.result.endDate;
    const gap = p.result.days.find(
      (d) => d.date >= day && d.date <= end && d.expectedAvailableCents < d.projectedIncomeCents,
    );
    if (gap || view.availableMinor < 0)
      signals.push([
        'gap',
        'total',
        view.availableMinor < 0
          ? -view.availableMinor
          : gap.projectedIncomeCents - gap.expectedAvailableCents,
      ]);
    for (const row of risk(p.result, wallets, rules.accounts, p.allocations).rows)
      if (row.first && row.first <= end)
        signals.push(['account', row.id, -(row.lows.get(row.first) ?? row.available)]);
    break;
  }
}
process.stdout.write(JSON.stringify(signals));
