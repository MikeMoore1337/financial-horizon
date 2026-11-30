/** Read-only #41 projection of a complete, authenticated #33/#67 snapshot.
 * No network, persistence, commands or profile guessing. The caller must bind
 * expectedProfileId and verifiedActorUserId to the current authenticated scope,
 * and discard the result on logout/scope change. Do not pass a cursor page.
 */
import { decodeCompleteFinanceState } from '../accounts/server-snapshot.ts';
import { calculateBudgetReport } from '../budgets/index.ts';
import { toAuthoritativeBudgetOperations } from '../budgets/ledger-adapter.ts';
import { buildAnalyticsReport } from './engine.ts';
import { toAuthoritativeAnalyticsTransactions } from './ledger-adapter.ts';
import { compareAnalyticsToBudgets } from './budget-comparison.ts';

export interface ServerAnalyticsInput {
  raw: unknown;
  expectedProfileId: string;
  verifiedActorUserId: string;
  from: string;
  to: string;
}

/** Only confirmed postings and existing limits are included. Planned events,
 * historical debt/reserve/goal balances are deliberately not reconstructed.
 * The UI must not display confirmed-only plannedEventsMinor as a complete plan.
 */
export function buildServerAnalyticsReport(input: ServerAnalyticsInput) {
  const { ledger, budget } = decodeCompleteFinanceState(
    input.raw, input.expectedProfileId, input.verifiedActorUserId,
  );
  const report = buildAnalyticsReport({
    from: input.from, to: input.to,
    transactions: toAuthoritativeAnalyticsTransactions(ledger, input.expectedProfileId, budget.assignments),
    categories: budget.categories,
  });
  const operations = toAuthoritativeBudgetOperations(ledger, budget.assignments);
  const budgets = report.monthly.map(({ month }) => calculateBudgetReport({
    profileId: ledger.profileId, month, rules: budget.rules, operations,
  }));
  return {
    profileId: ledger.profileId, revision: ledger.revision, report,
    budgetComparison: compareAnalyticsToBudgets(report, ledger.profileId, budgets, false),
    plannedEventsIncluded: false as const,
  };
}
