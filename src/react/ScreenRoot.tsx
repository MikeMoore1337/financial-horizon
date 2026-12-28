import { StrictMode, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { type CalendarProps } from './Calendar';
import { ConnectedCalendar } from './ConnectedCalendar';
import { type OverviewProps } from './Overview';
import { ConnectedOverview } from './ConnectedOverview';
import { Obligations, type ObligationsProps } from './Obligations';
import { Loans, type LoansProps } from './Loans';
import { Settings, type SettingsProps } from './Settings';
import { AuthBoundary, type AuthAccess } from './AuthBoundary';
import { Accounts, type AccountsProps } from './Accounts';
import { ConnectedAccounts, type ConnectedAccountsProps } from './ConnectedAccounts';
import { OfflineSyncAccounts } from './OfflineSyncAccounts';
import { CashflowWorkspace, type CashflowWorkspaceProps } from './cashflow/CashflowWorkspace';
import { Budgets } from './Budgets';
import { AnalyticsWorkspace, type AnalyticsWorkspaceProps } from './analytics/AnalyticsWorkspace';
import { GoalWorkspace, type GoalWorkspaceProps } from './goals/GoalWorkspace';
import { BankImport, type BankImportProps } from '../importers/bank-statements/BankImport';
import './desktop.css';

export type ScreenView =
  | { view: 'calendar'; props: CalendarProps }
  | { view: 'overview'; props: OverviewProps }
  | { view: 'obligations'; props: ObligationsProps }
  | { view: 'loans'; props: LoansProps }
  | { view: 'settings'; props: SettingsProps }
  | { view: 'accounts'; props: AccountsProps }
  | { view: 'accounts-connected'; props: ConnectedAccountsProps }
  | { view: 'bank-import'; props: BankImportProps }
  | { view: 'goals'; props: GoalWorkspaceProps }
  | { view: 'cashflow'; props: Extract<CashflowWorkspaceProps, { mode: 'guest' }> }
  | { view: 'analytics'; props: Extract<AnalyticsWorkspaceProps, { mode: 'guest' }> }
  | { view: 'budgets'; props: Extract<ComponentProps<typeof Budgets>, { mode: 'guest' }> };

/** Separate local-key entry: never mounts the legacy account or guest ledger. */
export function createOfflineSyncRoot(
  host: HTMLElement,
  actor: string,
  onBack: () => void,
  offlineOnly = true,
  onSessionRevoked?: () => void,
  allowOfflineBudgets = false,
  allowOfflineGoals = false,
  allowOfflineCashflow = false,
  allowOfflineAnalytics = false,
  accountOnly = false,
) {
  const root = createRoot(host);
  let pending = false;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  // Arm synchronously before submit() can issue a network request. React
  // effects would run too late to protect the initial, ambiguous response.
  const onPendingChange = (value: boolean) => {
    if (pending === value) return;
    pending = value;
    if (value) window.addEventListener('beforeunload', warn);
    else window.removeEventListener('beforeunload', warn);
  };
  const render = (
    budgetMode = false,
    goalMode = false,
    cashflowMode = false,
    analyticsMode = false,
    plannerMode: 'obligations' | 'loans' | null = null,
    linkedAccount = false,
    archivedPreferences?: ComponentProps<typeof OfflineSyncAccounts>['archivedPreferences'],
    addIntent?: ComponentProps<typeof OfflineSyncAccounts>['addIntent'],
  ) =>
    flushSync(() =>
      root.render(
        <StrictMode>
          <OfflineSyncAccounts
            actor={actor}
            offlineOnly={offlineOnly}
            budgetMode={budgetMode}
            goalMode={goalMode}
            cashflowMode={cashflowMode}
            analyticsMode={analyticsMode}
            plannerMode={plannerMode}
            linkedAccount={linkedAccount}
            accountOnly={accountOnly}
            onPendingChange={onPendingChange}
            archivedPreferences={archivedPreferences}
            addIntent={addIntent}
            allowOfflineAnalytics={allowOfflineAnalytics}
            allowOfflineCashflow={allowOfflineCashflow}
            allowOfflineGoals={allowOfflineGoals}
            allowOfflineBudgets={allowOfflineBudgets}
            onBack={onBack}
            onSessionRevoked={onSessionRevoked}
          />
        </StrictMode>,
      ),
    );
  render();
  return {
    unmount: () => {
      onPendingChange(false);
      root.unmount();
    },
    setBudgetMode: render,
    hasPending: () => pending,
  };
}

/** One React owner for any migrated screen, never shared with legacy innerHTML. */
export function createScreenRoot(
  host: HTMLElement,
  getAccess: () => AuthAccess = () => ({ kind: 'guest' }),
) {
  const root = createRoot(host);
  return {
    render(screen: ScreenView) {
      // Existing delegated handlers and keyboard focus depend on a committed view.
      flushSync(() =>
        root.render(
          <StrictMode>
            <AuthBoundary access={getAccess()}>
              {screen.view === 'calendar' ? (
                <ConnectedCalendar {...screen.props} />
              ) : screen.view === 'overview' ? (
                <ConnectedOverview {...screen.props} />
              ) : screen.view === 'obligations' ? (
                <Obligations {...screen.props} />
              ) : screen.view === 'loans' ? (
                <Loans {...screen.props} />
              ) : screen.view === 'accounts' ? (
                <Accounts key={screen.props.activeProfileId ?? 'locked'} {...screen.props} />
              ) : screen.view === 'accounts-connected' ? (
                <ConnectedAccounts
                  key={screen.props.verifiedActorUserId ?? 'locked'}
                  {...screen.props}
                />
              ) : screen.view === 'analytics' ? (
                <AnalyticsWorkspace key="guest-analytics" {...screen.props} />
              ) : screen.view === 'cashflow' ? (
                <CashflowWorkspace key="guest-cashflow" {...screen.props} />
              ) : screen.view === 'goals' ? (
                <GoalWorkspace {...screen.props} />
              ) : screen.view === 'budgets' ? (
                <Budgets {...screen.props} />
              ) : screen.view === 'bank-import' ? (
                <BankImport
                  key={screen.props.verifiedActorUserId ?? screen.props.mode}
                  {...screen.props}
                />
              ) : (
                <Settings {...screen.props} />
              )}
            </AuthBoundary>
          </StrictMode>,
        ),
      );
    },
    unmount() {
      root.unmount();
    },
  };
}
