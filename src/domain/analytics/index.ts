export { buildAnalyticsTextAlternatives, formatKopecks } from './text-alternatives.ts';
export type { AnalyticsTextAlternatives, BalanceTextRow, CashflowTextRow, CategoryTextRow, ChartTextAlternative } from './text-alternatives.ts';
export { buildAnalyticsReport, percentageChangeBps, compareReportMonths, compareReportPeriods, previousAnalyticsPeriod, buildPreviousPeriodComparison } from './engine.ts';
export { exportAnalyticsCsv } from './csv.ts';
export type {
  AnalyticsCategory, AnalyticsInput, AnalyticsPlan, AnalyticsReport, AnalyticsSnapshot,
  AnalyticsTransaction, CashflowDirection, CategorySummary, ChangeSummary, MonthlySummary,
  PeriodComparison, PeriodTotals, TransactionKind,
} from './types.ts';
export { toAnalyticsTransactions, toAuthoritativeAnalyticsTransactions, buildLedgerAnalyticsReport } from './ledger-adapter.ts';
export type { LedgerAnalyticsSnapshot, AnalyticsCategoryAssignment, LedgerAnalyticsInput } from './ledger-adapter.ts';
export { compareAnalyticsToBudgets } from './budget-comparison.ts';
export type {
  AnalyticsBudgetComparison, BudgetCategoryComparison, BudgetMonthComparison,
  BudgetUsageSnapshot, MonthlyBudgetSnapshot,
} from './budget-comparison.ts';

export { buildServerAnalyticsReport } from './server-report.ts';
export type { ServerAnalyticsInput } from './server-report.ts';

export { projectGoalAnalyticsHistory, projectServerAnalyticsHistory } from './history.ts';
export type { AnalyticsBalanceHistory, AnalyticsGoalProgress } from './history.ts';
