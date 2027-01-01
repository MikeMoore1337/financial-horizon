import { RULES_SAVED, useDaily } from './DailyTemplates';
import { projectAuthorizedCashflow } from '../domain/cashflow/server-projection';
import {
  paymentPanels,
  paymentRecords,
  remainingPayments,
  usePaymentDetails,
} from './PaymentTotals';
import { MonthlyActivity } from './MonthlyActivity';
import { Situation } from './Situation';
import { snapshotErrorCode, snapshotMessage } from '../cloud/complete-snapshot.mjs';
import { allowance, risk } from '../domain/cashflow/planning';
import { formatSummaryMinor } from './accounts-view-model';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  getReminderMonthEvents,
  getMonthEvents,
  expectedMonthEvents,
  monthTotals,
  loanLedger,
  shiftMonth,
} from '../../finance.js';
import { Overview, type OverviewProps } from './Overview';
import { PaydayDashboard } from './PaydayDashboard';
import { paydayPlan, relevantMonth, type PaydayNavigation } from './payday-model';
import { projectOverviewCategories, projectOverviewLoan } from './OverviewModels';
import { ReservesFinanceGateway, type ReservesServerView } from './reserves-finance-gateway';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import { clearForecastPreview, readForecastPreview } from './cashflow/forecast-preview';

const desktopQuery =
  typeof window !== 'undefined' ? window.matchMedia?.('(min-width: 901px)') : undefined;

function subscribeDesktop(notify: () => void) {
  desktopQuery?.addEventListener('change', notify);
  return () => desktopQuery?.removeEventListener('change', notify);
}

function ServerOverview(props: OverviewProps & { actor: string }) {
  const [localNavigation] = useState<PaydayNavigation>({});
  const navigation = props.paydayNavigation ?? localNavigation;
  const desktop = useSyncExternalStore(subscribeDesktop, () => desktopQuery?.matches ?? false);
  const gateway = useMemo(() => new ReservesFinanceGateway(), [props.actor]);
  const [view, setView] = useState<ReservesServerView | null>(null);
  const [received, setReceived] = useState('');
  const [error, setError] = useState('');
  const [attemptNumber, retry] = useState(0);
  const [offline, setOffline] = useState(navigator.onLine === false);
  useEffect(() => {
    const controller = new AbortController();
    let ready = false;
    let loading = false;
    let generation = 0;
    let retryAfterLoad = false;
    const load = async () => {
      if (controller.signal.aborted || navigator.onLine === false) return;
      if (loading) {
        generation++;
        retryAfterLoad = true;
        return;
      }
      loading = true;
      const attempt = generation;
      // Keep the current screen mounted during a same-scope read. Account,
      // space and date changes remount ServerOverview with a different key.
      try {
        const next = ready
          ? await gateway.refresh(props.actor, props.currentDate, controller.signal)
          : await gateway.open(props.actor, props.currentDate, controller.signal);
        if (!controller.signal.aborted && Boolean(navigator.onLine) && attempt === generation) {
          ready = true;
          setOffline(false);
          setReceived(new Date().toLocaleString('ru-RU'));
          setView(next);
          setError('');
        }
      } catch (reason) {
        if (controller.signal.aborted) return;
        // A queued foreground read must not reopen a rejected session.
        if (snapshotErrorCode(reason) === 'locked') {
          delete navigation.choice;
          delete navigation.returnTo;
          delete navigation.manual;
          controller.abort();
          retryAfterLoad = false;
          clearForecastPreview();
        } else if (attempt !== generation) return;
        setOffline(!navigator.onLine);
        setView(null);
        setError(snapshotMessage(reason));
      } finally {
        loading = false;
        if (retryAfterLoad) {
          retryAfterLoad = false;
          void load();
        }
      }
    };
    const refresh = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) void load();
    };
    const goOffline = () => {
      clearForecastPreview();
      generation++;
      retryAfterLoad = false;
      setOffline(true);
      setView(null);
    };
    setOffline(navigator.onLine === false);
    setError('');
    setView(null);
    void load();
    // The shell coalesces focus, visibility and reconnect, then verifies
    // the session and reset generation before emitting a single read signal.
    window.addEventListener('offline', goOffline);
    window.addEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refresh);
    return () => {
      controller.abort();
      gateway.invalidate();
      window.removeEventListener('offline', goOffline);
      window.removeEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refresh);
    };
  }, [gateway, props.actor, props.currentDate, attemptNumber, navigation]);
  const settings = useDaily(
    props.actor,
    view && props.cashflowEnabled && !offline ? view.profileId : '',
    view?.revision ?? 0,
    false,
    view,
  );
  const refreshing = !!props.cashflowEnabled && !settings.value && !settings.error;
  const paymentDetails = usePaymentDetails(refreshing);
  const { feedFallback } = paymentDetails;
  // Saving planning rules does not increment the ledger revision. Reload this
  // mounted overview from its own authenticated space, without sharing balances.
  useEffect(() => {
    const refreshRules = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (view && detail?.actor === props.actor && detail?.profile === view.profileId) {
        clearForecastPreview();
        void settings.load();
      }
    };
    window.addEventListener(RULES_SAVED, refreshRules);
    return () => window.removeEventListener(RULES_SAVED, refreshRules);
  }, [settings.load, props.actor, view]);
  const rules = settings.value?.ruleset;
  const planning = useMemo(() => {
    if (
      !view ||
      !rules?.opening ||
      !rules.balances ||
      !props.cashflowEnabled ||
      !view.planningSnapshot ||
      settings.error
    )
      return null;
    try {
      const data = view.planningSnapshot() as {
        entities: {
          id: string;
          kind: string;
          entity_revision: number;
          data: Record<string, unknown>;
        }[];
      };
      const proof = {
        profileId: view.profileId,
        revision: view.revision,
        openingDate: rules.opening,
        accounts: Object.entries(rules.balances).map(([id, openingBalanceCents]) => ({
          id,
          currency: 'RUB' as const,
          openingBalanceCents,
        })),
      };
      const project = (months: 1 | 3 | 6 | 12) =>
        projectAuthorizedCashflow(
          data,
          view.profileId,
          props.actor,
          proof,
          props.currentDate,
          months,
        );
      const base = project(1);
      let p = base;
      if (rules.incomes.length) {
        try {
          p = project(3);
        } catch {
          p = base;
        }
      }
      let spending = allowance(p.result, p.scenarioBasis, rules.incomes, rules.floor);
      if (!spending && rules.incomes.length)
        for (const months of [3, 6, 12] as const) {
          try {
            const candidate = project(months);
            const next = allowance(
              candidate.result,
              candidate.scenarioBasis,
              rules.incomes,
              rules.floor,
            );
            if (next) {
              p = candidate;
              spending = next;
              break;
            }
          } catch {
            break;
          }
        }
      const r = p.result;
      if (
        r.confirmedAsOfBalanceCents !== view.totalMinor ||
        r.confirmedAsOfReservedCents !== view.reservedMinor
      )
        return null;
      const wallets = data.entities.flatMap((e) =>
        e.kind === 'account' && e.data.archived_at === null
          ? [
              {
                id: e.id,
                name: String(e.data.name),
                available: Number(e.data.available_minor),
                revision: e.entity_revision,
              },
            ]
          : [],
      );
      const check = risk(r, wallets, rules.accounts, p.allocations);
      const warning = check.rows
        .filter((w) => w.first)
        .sort((a, b) => a.first.localeCompare(b.first))[0];
      return {
        p,
        check,
        project,
        endDate: base.result.endDate,
        closingAvailableMinor: base.result.expectedClosingAvailableCents,
        minimumAvailableMinor: base.result.minimumExpectedAvailableCents,
        firstGap: base.result.firstCashGap,
        loanEstimated: p.loanProjection !== 'none',
        spending,
        warning: warning
          ? { name: warning.name, date: warning.first, amount: -warning.minimum }
          : undefined,
      };
    } catch {
      return null;
    }
  }, [view, rules, props.cashflowEnabled, settings.error, props.actor, props.currentDate]);
  if (offline || error)
    return (
      <section className="surface atlas-disconnected">
        <p role="alert">{offline ? 'Нет подключения. Финансовые данные недоступны.' : error}</p>
        <button type="button" className="button-secondary" onClick={() => retry((x) => x + 1)}>
          Проверить ещё раз
        </button>
      </section>
    );
  if (!view)
    return (
      <p role="status" className="loading-overview">
        Загрузка обзора аккаунта…
      </p>
    );
  try {
    const requested = props.month ?? props.currentDate.slice(0, 7);
    const planner =
      props.accountLinked && view.loanPlanner
        ? { ...view.planner, ...view.loanPlanner }
        : view.planner;
    // Only the first mobile visit is automatic. Calendar arrows are explicit.
    const previous = navigation.choice;
    const month =
      !desktop &&
      props.accountLinked &&
      !navigation.manual &&
      requested === props.currentDate.slice(0, 7)
        ? previous?.profile === view.profileId
          ? previous.month
          : relevantMonth(planner, props.currentDate)
        : requested;
    const events = getMonthEvents(planner, month);
    const lastDay = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0))
      .toISOString()
      .slice(0, 10);
    let planResult = planning?.p.result;
    if (planning && planResult && planResult.endDate < lastDay) {
      for (const months of [3, 6, 12] as const) {
        if (months <= planResult.horizonMonths) continue;
        try {
          planResult = planning.project(months).result;
          if (planResult.endDate >= lastDay) break;
        } catch {
          break;
        }
      }
    }
    let historyIncomplete = false;
    let history: ReturnType<typeof getReminderMonthEvents> = [];
    const currentMonth = props.currentDate.slice(0, 7);
    if (!planning) {
      try {
        history = getReminderMonthEvents(planner, props.currentDate.slice(0, 7), true);
      } catch {
        historyIncomplete = true;
        try {
          history = getMonthEvents(planner, props.currentDate.slice(0, 7));
        } catch {
          history = [];
        }
      }
    }
    const fallback = [
      ...history.filter((e) => e.date < props.currentDate && e.kind === 'expense'),
      ...[currentMonth, shiftMonth(currentMonth, 1)]
        .flatMap((m) => expectedMonthEvents(planner, m))
        .filter((e) => e.date >= props.currentDate),
    ]
      .filter(
        (e) => !(e.kind === 'income' && 'closed' in e && e.closed) && e.plannedCents > e.paidCents,
      )
      .sort((a, b) => a.date.localeCompare(b.date));
    const review = settings.value?.reviews
      ?.filter((x) => x.balances)
      .sort((a, b) => Date.parse(b.reviewed_at) - Date.parse(a.reviewed_at))[0];
    const totals = monthTotals(events, planner, month);
    const loan = planner.loans.find((row) => row.openingCents > 0) ?? null;
    const summary = loan ? projectOverviewLoan(loan, loanLedger(loan, planner.loanPayments)) : null;
    const caption = (
      <p className="small-hint source-caption">
        {props.accountLinked
          ? props.spaceName
            ? 'Подтверждённый семейный бюджет.'
            : 'Подтверждённый бюджет аккаунта.'
          : 'Обзор данных аккаунта. Локальные записи доступны отдельно.'}
      </p>
    );
    // Keep the month selector and posted amounts after the last obligation is archived.
    const hasMonthlyData =
      planner.entries.some((item) => !item.deletedAt) ||
      planner.loans.length > 0 ||
      planner.settlements.some((fact) => !fact.voidedAt);
    const payments = hasMonthlyData
      ? paymentPanels(
          {
            month,
            posted: totals.expensePaidCents,
            settled: monthTotals(events).expensePaidCents,
            remaining: remainingPayments(events),
            records: paymentRecords(planner, events, month),
            rubles: formatSummaryMinor,
          },
          paymentDetails,
        )
      : null;
    const activity = props.analyticsEnabled && props.accountLinked && !settings.error && (
      <MonthlyActivity
        actor={props.actor}
        view={view}
        day={props.currentDate}
        month={month}
        canExport={!props.spaceReadOnly}
        directory={settings.value}
      />
    );
    const plan = paydayPlan(
      planner,
      month,
      view.profileId,
      events,
      !!view.planner.serverLoanCount &&
        (!props.accountLinked || !view.loanPlanner || view.loanPlanner.missing),
    );
    const payday = plan?.configured ? (
      <PaydayDashboard
        key={view.profileId + month}
        actor={props.actor}
        {...{ plan, day: props.currentDate, view, month, desktop, navigation }}
        links={rules?.accounts}
      />
    ) : null;
    const summaryInFeed = desktop && props.cashflowEnabled;
    const feedTotals = summaryInFeed && payments?.totals;
    const setupLast =
      !!payday &&
      !!props.cashflowEnabled &&
      hasMonthlyData &&
      !view.accounts.some((w) => !w.archived);
    const situation = (
      <>
        {props.cashflowEnabled && (
          <Situation
            caption={desktop ? caption : null}
            refreshing={refreshing}
            pendingFallback={feedFallback.pending}
            monthly={feedTotals}
            payday={payday}
            setupLast={setupLast}
            assigned={plan?.assigned}
            activity={desktop || !hasMonthlyData ? activity : null}
            links={rules?.accounts}
            fallback={fallback}
            review={review}
            view={view}
            day={props.currentDate}
            received={received}
            opening={rules?.opening}
            selected={rules?.incomes ?? []}
            defaultFloor={rules?.floor}
            projection={planning?.p}
            check={planning?.check}
            limit={planning?.spending}
            incomplete={!!view.loanPlanner?.missing}
            space={props.spaceName}
          />
        )}
        {(!desktop || !props.cashflowEnabled) && caption}
      </>
    );
    return (
      <>
        {!props.accountLinked && view.planner.serverLoanCount > 0 && (
          <p className="small-hint">Серверные кредиты пока не показаны в обзоре.</p>
        )}
        {props.accountLinked && view.loanPlanner?.missing && (
          <p className="small-hint">Часть кредитных расчётов недоступна без сверки условий.</p>
        )}
        {settings.error && (
          <p role="alert">
            Не удалось обновить настройки прогноза и данные по категориям.{' '}
            <button className="button-text" onClick={() => void settings.load()}>
              Повторить загрузку
            </button>
          </p>
        )}
        {historyIncomplete && (
          <p role="alert">История платежей неполна. Проверьте обязательства по месяцам.</p>
        )}
        {!plan && (
          <p role="status">Данные для распределения неполны. Проверьте сроки и условия в планах.</p>
        )}
        <Overview
          {...props}
          feedFallback={feedFallback}
          situation={situation}
          planFirst={setupLast || (desktop && !payday)}
          rubles={formatSummaryMinor}
          hasData={hasMonthlyData}
          planResult={view.loanPlanner?.missing ? undefined : planResult}
          totals={totals}
          monthPayments={summaryInFeed ? null : payments?.totals}
          activity={!desktop && hasMonthlyData ? activity : null}
          payday={payday}
          assigned={plan?.assigned}
          month={month}
          monthTitle={
            month === requested
              ? props.monthTitle
              : new Date(month + '-01T12:00Z').toLocaleDateString('ru-RU', {
                  timeZone: 'UTC',
                  month: 'long',
                  year: 'numeric',
                })
          }
          categories={projectOverviewCategories(events)}
          upcoming={fallback}
          loan={summary}
          serverView
          serverReserveView={view}
          forecastPreview={
            !view.loanPlanner?.missing && props.cashflowEnabled
              ? (planning ??
                (settings.error || rules?.incomes.length
                  ? null
                  : readForecastPreview({
                      actor: props.actor,
                      profileId: view.profileId,
                      revision: view.revision,
                      asOfDate: props.currentDate,
                      totalMinor: view.totalMinor,
                      reservedMinor: view.reservedMinor,
                    })))
              : null
          }
        />
        {payments?.detail}
      </>
    );
  } catch {
    return <p role="alert">Не удалось рассчитать обзор аккаунта.</p>;
  }
}

export function ConnectedOverview(props: OverviewProps) {
  const [activeDay, setDay] = useState(props.currentDate);
  useEffect(() => {
    setDay(props.currentDate);
    let timer: number;
    function schedule() {
      const now = new Date();
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = window.setTimeout(
        () => {
          const d = new Date();
          setDay(
            [
              d.getFullYear(),
              String(d.getMonth() + 1).padStart(2, '0'),
              String(d.getDate()).padStart(2, '0'),
            ].join('-'),
          );
          schedule();
        },
        tomorrow.getTime() - now.getTime() + 10,
      );
    }
    schedule();
    return () => window.clearTimeout(timer);
  }, [props.currentDate]);
  const available = Boolean(props.financeEnabled && props.verifiedActorUserId);
  const [source, setSource] = useState<'server' | 'local'>(available ? 'server' : 'local');
  useEffect(() => {
    setSource(available ? 'server' : 'local');
  }, [available, props.verifiedActorUserId]);
  return (
    <>
      {props.connectionAvailable && (
        <section className="surface" aria-label="Подключение бюджета">
          <h2>Единый бюджет на устройствах</h2>
          <p>Подключите устройство после сравнения данных. Прежние локальные записи сохранятся.</p>
          <button className="button-primary" data-view="settings">
            Настроить синхронизацию
          </button>
        </section>
      )}
      {available && !props.accountLinked && (
        <div className="fh-reserve-tabs" role="group" aria-label="Источник обзора">
          <button
            type="button"
            className={source === 'server' ? 'selected' : ''}
            aria-pressed={source === 'server'}
            onClick={() => {
              setSource('server');
              props.onSourceChange?.('server');
            }}
          >
            В аккаунте
          </button>
          <button
            type="button"
            className={source === 'local' ? 'selected' : ''}
            aria-pressed={source === 'local'}
            onClick={() => {
              setSource('local');
              props.onSourceChange?.('local');
            }}
          >
            На устройстве
          </button>
        </div>
      )}
      {available && (props.accountLinked || source === 'server') && props.verifiedActorUserId ? (
        <ServerOverview
          key={JSON.stringify([
            props.verifiedActorUserId,
            props.displayScope,
            props.spaceName,
            activeDay,
          ])}
          {...props}
          currentDate={activeDay}
          actor={props.verifiedActorUserId}
        />
      ) : (
        <Overview {...props} />
      )}
    </>
  );
}
