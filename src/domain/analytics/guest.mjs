// Read-only adapter for a caller-selected guest finance state. No storage or network access.
import { guestBankMovements, readGuestBankLedger } from '../../importers/bank-statements/guest-ledger.js';
import { projectGuestBudget } from '../budgets/guest.mjs';
import { calculateBudgetReport } from '../budgets/index.ts';
import { buildAnalyticsReport, buildPreviousPeriodComparison } from './engine.ts';
import { compareAnalyticsToBudgets } from './budget-comparison.ts';
import { projectGuestGoals } from '../goals/guest.mjs';
import { projectGoalAnalyticsHistory } from './history.ts';

/** @param {string | null} [asOf] - Verified observation date, when available. */
export function buildGuestAnalyticsReport(state, from, to, asOf = null) {
  if (state?.version !== 2 || !Number.isSafeInteger(state.revision) || state.revision < 0) {
    throw new Error('Некорректное локальное финансовое состояние');
  }
  const firstMonth = from.slice(0, 7);
  const first = projectGuestBudget(state, firstMonth);
  const expenses = new Map(first.operations
    .filter(op => op.status === 'confirmed' && op.kind === 'expense')
    .map(op => [op.id, op]));
  const aliases = new Map(first.categories.flatMap(c => c.aliases.map(a => [a, c.id])));
  const transactions = guestBankMovements(readGuestBankLedger(state))
    .filter(row => row.voidedAt === null)
    .map(row => {
      if (row.kind === 'expense') {
        const op = expenses.get(row.id);
        if (!op || op.signedMinor !== -row.amountCents || op.occurredOn !== row.date) {
          throw new Error('Расхождение локального журнала и бюджетных операций');
        }
        return { id: row.id, date: row.date, kind: row.kind, signedMinor: op.signedMinor, categoryId: op.categoryId };
      }
      return {
        id: row.id, date: row.date, kind: row.kind,
        signedMinor: row.kind === 'income' ? row.amountCents : 0,
        categoryId: row.kind === 'income' && typeof row.category === 'string'
          ? aliases.get(row.category.toLocaleLowerCase('ru-RU')) ?? null : null,
      };
    });
  const goalHistory=projectGoalAnalyticsHistory(projectGuestGoals(state).goals,{from,to},asOf);
  const history={...goalHistory,reserves:[],reserveStatus:'no_history',debtStatus:'no_verified_snapshots'};
  const report = buildAnalyticsReport({ from, to, transactions, categories: first.categories,
    savingsSnapshots:history.savings });
  const budgets = report.monthly.map(({ month }) => {
    const model = month === firstMonth ? first : projectGuestBudget(state, month);
    return calculateBudgetReport({ ...model, month });
  });
  return {
    revision: state.revision, report, history, categories:first.categories,
    guestExpenses:transactions.filter(row=>row.kind==='expense' && row.date>=from && row.date<=to),
    comparison:buildPreviousPeriodComparison(report,transactions,asOf),
    budgetComparison: compareAnalyticsToBudgets(report, first.profileId, budgets),
    plannedEventsIncluded: true,
  };
}
