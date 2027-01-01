import { useEffect, useMemo, useState } from 'react';
import { snapshotErrorCode, snapshotMessage } from '../cloud/complete-snapshot.mjs';
import { expectedMonthEvents, monthTotals } from '../../finance.js';
import { Calendar, type CalendarProps } from './Calendar';
import { ReservesFinanceGateway, type ReservesServerView } from './reserves-finance-gateway';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';

function ServerCalendar(props: CalendarProps & { actor: string }) {
  const gateway = useMemo(() => new ReservesFinanceGateway(), [props.actor]);
  const [view, setView] = useState<ReservesServerView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let ready = false;
    let loading = false;
    const load = async () => {
      if (loading || controller.signal.aborted) return;
      loading = true;
      try {
        const next = ready
          ? await gateway.refresh(props.actor, props.currentDate, controller.signal)
          : await gateway.open(props.actor, props.currentDate, controller.signal);
        if (!controller.signal.aborted) {
          ready = true;
          setView(next);
          setError('');
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          if (snapshotErrorCode(reason) === 'locked') controller.abort();
          setView(null);
          setError(snapshotMessage(reason));
        }
      } finally {
        loading = false;
      }
    };
    const refresh = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) void load();
    };
    void load();
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refresh);
    return () => {
      controller.abort();
      gateway.invalidate();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, refresh);
    };
  }, [gateway, props.actor, props.currentDate]);
  if (error) return <p role="alert">{error}</p>;
  if (!view) return <p role="status">Загрузка календаря аккаунта…</p>;
  try {
    const planner =
      props.accountLinked && view.loanPlanner
        ? { ...view.planner, ...view.loanPlanner }
        : view.planner;
    const events = expectedMonthEvents(planner, props.month);
    const totals = monthTotals(events, planner, props.month);
    return (
      <>
        <p className="small-hint">
          {props.accountLinked
            ? props.spaceName
              ? 'Обязательства и оплаты из семейного бюджета.'
              : 'Обязательства и оплаты из бюджета аккаунта.'
            : 'Обязательства и оплаты из аккаунта. Локальные записи доступны отдельно.'}
        </p>
        {!props.accountLinked && view.planner.serverLoanCount > 0 && (
          <p className="small-hint">Серверные кредиты пока не показаны в календаре.</p>
        )}
        {props.accountLinked && view.loanPlanner?.missing && (
          <p className="small-hint">Часть кредитных расчётов недоступна без сверки условий.</p>
        )}
        <Calendar
          {...props}
          events={events}
          netPlanCents={totals.netPlanCents}
          netFactCents={totals.netFactCents}
          financeEnabled
          serverReserveView={view}
          serverView
        />
      </>
    );
  } catch {
    return <p role="alert">Не удалось рассчитать календарь аккаунта.</p>;
  }
}

export function ConnectedCalendar(props: CalendarProps) {
  const available = Boolean(props.financeEnabled && props.verifiedActorUserId);
  const [source, setSource] = useState<'server' | 'local'>(available ? 'server' : 'local');
  useEffect(() => {
    setSource(available ? 'server' : 'local');
  }, [available, props.verifiedActorUserId]);
  return (
    <>
      {available && !props.accountLinked && (
        <div className="fh-reserve-tabs" role="group" aria-label="Источник календаря">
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
        <ServerCalendar
          key={props.verifiedActorUserId}
          {...props}
          actor={props.verifiedActorUserId}
        />
      ) : (
        <Calendar {...props} />
      )}
    </>
  );
}
