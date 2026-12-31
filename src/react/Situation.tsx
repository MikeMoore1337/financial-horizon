import { BalanceTimeline } from './FinanceCharts';
import { Icon } from './Calendar';
import { Horizon, Parts } from './Visuals';
import { Assistant } from './Assistant';
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { formatSummaryMinor as money } from './accounts-view-model';
import type { ReservesServerView } from './reserves-finance-gateway';
import type { projectAuthorizedCashflow } from '../domain/cashflow/server-projection';
import { source, type risk, type allowance } from '../domain/cashflow/planning';
import './situation.css';
export function Amount({
  label,
  value,
  children,
  target = 'cashflow',
}: {
  label: string;
  value: string;
  children: ReactNode;
  target?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" className="fh-amount" onClick={() => ref.current?.showModal()}>
        {label}
        <strong key={value}>{value}</strong>
      </button>
      <dialog className="fh-detail" ref={ref} aria-label={label}>
        <button type="button" className="button-text" onClick={() => ref.current?.close()}>
          Закрыть
        </button>
        <h2>{label}</h2>
        {children}
        <strong>{value}</strong>
        <p>
          <button
            className="button-text"
            type="button"
            data-view={target}
            onClick={() => ref.current?.close()}
          >
            Открыть источник
          </button>
        </p>
      </dialog>
    </>
  );
}
const date = (d: string) => d.split('-').reverse().join('.');
type Bill = { plan?: string; occurrence?: string };
export function billTarget(view: ReservesServerView | undefined, row: Bill) {
  if (
    !view ||
    !row.plan ||
    !row.occurrence ||
    !view.planner?.entries.some((e) => e.id === row.plan && e.kind === 'expense') ||
    view.reserves.some((r) => !r.archived && r.obligationId === row.plan)
  )
    return {};
  return {
    'data-plan': row.plan,
    'data-occurrence': row.occurrence,
    'data-profile': view.profileId,
    'data-revision': view.revision,
  };
}
export function OverduePayments({
  view,
  items,
  showForecast,
}: {
  view?: ReservesServerView;
  items: readonly (Bill & { title: string; date: string; remainingCents: number })[];
  showForecast: boolean;
}) {
  const total = items.reduce((sum, item) => sum + item.remainingCents, 0);
  return (
    <details className="overdue-payments">
      <summary>
        <span className="overdue-label">
          Просрочено <span className="overdue-count">{items.length}</span>
        </span>
        {Number.isSafeInteger(total) && <strong>{money(total)}</strong>}
        <Icon name="chevron" />
      </summary>
      <ul>
        {items.map((item, index) => (
          <li key={index}>
            <button
              type="button"
              className="button-text overdue-link"
              data-action="open-server-payments"
              data-month={item.date.slice(0, 7)}
              {...billTarget(view, item)}
            >
              <span>{item.title}</span>
              <time dateTime={item.date}>{date(item.date)}</time>
            </button>
            <strong>{money(item.remainingCents)}</strong>
          </li>
        ))}
      </ul>
      <div className="overdue-actions">
        <button type="button" className="button-text" data-action="open-server-payments">
          Все платежи
        </button>
        {showForecast && (
          <button type="button" className="button-text" data-view="cashflow">
            Проверить прогноз
          </button>
        )}
      </div>
    </details>
  );
}

type FeedRow = Bill & {
  key: string;
  date: string;
  title: string;
  income: boolean;
  cents: number;
  paid: number;
};
const previewSize = 3;

export function EventFeed({
  view,
  events,
  day,
  end,
  refreshing = false,
  pendingFallback,
}: {
  view?: ReservesServerView;
  events: FeedRow[];
  day: string;
  end?: string;
  refreshing?: boolean;
  pendingFallback?: RefObject<boolean>;
}) {
  const [expanded, setExpanded] = useState(false);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef<string | null>(null);
  const trackButton = useCallback(
    (button: HTMLButtonElement | null) => {
      const target = button?.dataset.feedTarget;
      if (!button || !target) return;
      buttons.current.set(target, button);
      return () => {
        if (button === document.activeElement) {
          restoreFocus.current = target;
          if (pendingFallback) pendingFallback.current = true;
        }
        buttons.current.delete(target);
      };
    },
    [pendingFallback],
  );
  useLayoutEffect(() => {
    const target = restoreFocus.current;
    if (!target || refreshing) return;
    if (pendingFallback && buttons.current.size) pendingFallback.current = false;
    // An earlier event may have pushed the focused payment below the preview.
    // Reveal it, then use its newly mounted button in the next layout pass.
    if (
      !expanded &&
      document.activeElement === document.body &&
      !buttons.current.has(target) &&
      events.some((event) => !event.income && 'event:' + event.key === target)
    ) {
      setExpanded(true);
      return;
    }
    restoreFocus.current = null;
    // Keep the same action even if rows moved. Use Plans only when that action
    // disappeared and the user hasn't already moved focus elsewhere.
    if (document.activeElement === document.body) {
      (buttons.current.get(target) ?? buttons.current.get('plans'))?.focus();
    }
  });
  // A new revision can temporarily leave no rows while forecast rules reload.
  // Keep the disclosure state mounted without displaying stale amounts.
  if (!events.length && !end) return null;
  return (
    <div className="surface fh-top">
      <header>
        <h2>Ближайшие события</h2>
        <span className="feed-actions">
          {events.length > previewSize && (
            <button
              type="button"
              ref={trackButton}
              data-feed-target="toggle"
              className="button-text"
              aria-expanded={expanded}
              onClick={(event) => {
                // Pointer activation in WebKit can leave focus on a row being hidden.
                event.currentTarget.focus({ preventScroll: true });
                setExpanded(!expanded);
              }}
            >
              {expanded ? 'Свернуть' : `Показать все (${events.length})`}
            </button>
          )}
          <button
            ref={trackButton}
            data-feed-target="plans"
            className="button-text"
            type="button"
            data-view="obligations"
          >
            Планы <Icon name="chevron" />
          </button>
        </span>
      </header>
      <div>
        {(expanded ? events : events.slice(0, previewSize)).map((event) => {
          const content = (
            <>
              <span className="due-date" aria-hidden="true">
                <b>{event.date.slice(8)}</b>
                {new Date(event.date + 'T12:00Z')
                  .toLocaleDateString('ru-RU', { month: 'short', timeZone: 'UTC' })
                  .replace('.', '')}
              </span>
              <span>
                <span>{event.title}</span>
                <small>
                  {event.date === day ? 'Сегодня' : date(event.date)}
                  {event.paid > 0
                    ? ' · ' +
                      (event.income ? 'Получено ' : 'Оплачено ') +
                      money(event.paid).replace(' ₽', '\u00a0₽')
                    : ''}
                </small>
              </span>
              <strong className={event.income ? 'pos' : undefined}>
                {event.income ? '+' : '−'}
                {money(event.cents)}
              </strong>
            </>
          );
          return event.income ? (
            <p key={event.key}>{content}</p>
          ) : (
            <button
              ref={trackButton}
              data-feed-target={'event:' + event.key}
              type="button"
              className="button-text"
              data-action="open-server-payments"
              data-month={event.date.slice(0, 7)}
              {...billTarget(view, event)}
              key={event.key}
            >
              {content}
            </button>
          );
        })}
        {end && !events.length && <p>Нет событий до {date(end)}</p>}
      </div>
    </div>
  );
}
type PlannedEvent = {
  id?: string;
  source?: string;
  kind?: string;
  date: string;
  title: string;
  plannedCents: number;
  paidCents: number;
};
// Identify a payment by its original series and due date across the calendar
// and forecast. A rescheduled date only changes its position in the feed.
const feedKey = (series: string, occurrence: string) => JSON.stringify([series, occurrence]);

type Assigned = import('./payday-model').PaydayPlan['assigned'];
function amountDue(assigned: Assigned | undefined, series: string, due: string, remaining: number) {
  const row = assigned?.get(feedKey(series, due));
  return row?.capped ? row.unpaidCents : remaining;
}

export function calendarFeed(items: readonly PlannedEvent[], day: string, assigned?: Assigned) {
  const unpaid = items.filter((e) => e.plannedCents > e.paidCents);
  return {
    events: unpaid
      .filter((e) => e.date >= day)
      .map((e) => ({
        key: feedKey((e.source === 'loan' ? 'loan:' : '') + (e.id ?? e.title), e.date),
        title: e.title,
        plan: e.source === 'entry' ? e.id : undefined,
        occurrence: e.date,
        date: e.date,
        income: e.kind === 'income',
        cents: e.plannedCents - e.paidCents,
        paid: e.paidCents,
      })),
    overdue: unpaid
      .filter((e) => e.kind !== 'income' && e.date < day)
      .map((e) => ({
        plan: e.source === 'entry' ? e.id : undefined,
        occurrence: e.date,
        title: e.title,
        date: e.date,
        remainingCents: amountDue(
          assigned,
          (e.source === 'loan' ? 'loan:' : '') + e.id,
          e.date,
          e.plannedCents - e.paidCents,
        ),
      }))
      .filter((e) => e.remainingCents > 0),
  };
}

export function Situation({
  caption,
  activity,
  monthly,
  payday,
  setupLast = false,
  assigned,
  refreshing,
  pendingFallback,
  fallback,
  links = {},
  review,
  view,
  day,
  received,
  opening,
  selected,
  projection,
  check,
  limit,
  defaultFloor = 0,
  incomplete,
  space,
}: {
  caption?: ReactNode;
  activity?: ReactNode;
  monthly?: ReactNode;
  payday?: ReactNode;
  setupLast?: boolean;
  assigned?: Assigned;
  refreshing?: boolean;
  pendingFallback?: RefObject<boolean>;
  fallback: readonly PlannedEvent[];
  links?: Record<string, string>;
  review?: { reviewed_at: string; revision: number };
  view: ReservesServerView;
  day: string;
  received: string;
  opening?: string | null;
  selected: string[];
  projection?: ReturnType<typeof projectAuthorizedCashflow>;
  check?: ReturnType<typeof risk>;
  limit?: ReturnType<typeof allowance>;
  defaultFloor?: number;
  incomplete: boolean;
  space?: string;
}) {
  const a = incomplete ? null : limit;
  const r = projection?.result;
  const until = a?.next ?? r?.endDate ?? day;
  const accounts = view.accounts.filter((w) => !w.archived);
  const pending = (r?.occurrences ?? [])
    .filter((o) => o.remainingCents > 0)
    .sort((x, y) => x.date.localeCompare(y.date) || y.remainingCents - x.remainingCents);
  const bills = pending.filter((o) => o.kind !== 'income');

  const title = (id: string) =>
    projection?.scenarioBasis.flows.find((f) => f.id === id)?.title ??
    projection?.scenarioBasis.loans.find((l) => l.planIds.includes(id))?.title ??
    'Платёж';
  // Use effective dates in the forecast, then the calendar beyond its horizon.
  const events: FeedRow[] = pending
    .filter((o) => o.date >= day)
    .map((o) => ({
      key: feedKey(source(o.planId), o.occurrenceDate),
      plan: source(o.planId),
      occurrence: o.occurrenceDate,
      title: title(o.planId),
      date: o.date,
      income: o.kind === 'income',
      cents: o.remainingCents,
      paid: o.settledCents,
    }));
  const calendar = calendarFeed(fallback, day, assigned);
  events.push(...calendar.events.filter((e) => !r || e.date > r.endDate));
  const overdue = projection
    ? bills
        .filter((o) => o.date < day)
        .map((o) => ({
          plan: source(o.planId),
          occurrence: o.occurrenceDate,
          title: title(o.planId),
          date: o.date,
          remainingCents: amountDue(assigned, source(o.planId), o.occurrenceDate, o.remainingCents),
        }))
        .filter((o) => o.remainingCents > 0)
    : calendar.overdue;
  const risks = (check?.rows ?? [])
    .filter((w) => w.first && w.first <= until)
    .sort((x, y) => x.first.localeCompare(y.first));
  const gap = r?.days.find(
    (d) =>
      d.date >= day && d.date <= until && d.expectedAvailableCents - d.projectedIncomeCents < 0,
  );
  const missing = !accounts.length
    ? 'Добавьте счёт'
    : incomplete
      ? 'Сверьте условия кредита'
      : !opening
        ? 'Сверить остатки для прогноза'
        : !selected.length
          ? 'Выберите источник дохода'
          : !r
            ? 'Проверьте исходные данные прогноза'
            : pending.some(
                  (o) =>
                    o.kind === 'income' && o.date === day && selected.includes(source(o.planId)),
                )
              ? 'Подтвердите или перенесите доход за сегодня'
              : 'Укажите дату следующего дохода';
  const basics = (
    <div className="complete-basics">
      <strong>
        {!accounts.length && !incomplete
          ? 'Для расчёта лимита нужен остаток на счёте.'
          : 'Лимит недоступен'}
      </strong>
      <button
        className="button-text"
        type="button"
        data-view={accounts.length ? 'cashflow' : 'accounts-connected'}
      >
        {missing}
        <Icon name="chevron" />
      </button>
    </div>
  );
  const danger = view.availableMinor < 0 || !!gap;
  const attention = overdue.length || risks.length || check?.unknown.length;
  const warning = a && a.margin < 0;
  const otherWarning = danger || !!risks.length || !!check?.unknown.length || !!warning;
  const tone = danger ? 'red' : attention ? 'orange' : warning ? 'yellow' : a ? 'green' : 'neutral';
  const records = (items: typeof pending) =>
    items.map((o) => (
      <details key={o.planId + o.occurrenceDate}>
        <summary>
          {date(o.date)} · {title(o.planId)} · {o.kind === 'income' ? '+' : '−'}
          {money(o.remainingCents)}
        </summary>
        <p>
          По плану {money(o.amountCents)} · Учтено {money(o.settledCents)} · Осталось{' '}
          {money(o.remainingCents)}
        </p>
        <button
          type="button"
          className="button-text"
          data-action="overview-day"
          data-date={o.date}
          onClick={(e) => e.currentTarget.closest('dialog')?.close()}
        >
          В календарь на {date(o.date)}
        </button>
      </details>
    ));
  const breakdown = a && (
    <>
      <p>
        {date(day)} · Доступно сейчас {money(a.current)}
      </p>
      {r?.days
        .filter((d) => d.date >= day && d.date <= a.at)
        .map((d) => (
          <div key={d.date}>
            {d.projectedExpenseCents > 0 && (
              <>
                <p>
                  {date(d.date)} · Расходы {money(-d.projectedExpenseCents)}
                </p>
                {records(bills.filter((o) => o.date === d.date || (d.date === day && o.overdue)))}
              </>
            )}
            {d.projectedReserveDeltaCents !== 0 && (
              <p>
                {date(d.date)} · Изменение резервов {money(-d.projectedReserveDeltaCents)}
              </p>
            )}
            {d.date < a.at && d.projectedIncomeCents > 0 && (
              <>
                <p>
                  {date(d.date)} · Доход +{money(d.projectedIncomeCents)}
                </p>
                {records(pending.filter((o) => o.kind === 'income' && o.date === d.date))}
              </>
            )}
          </div>
        ))}
      <p>
        Минимум до зачисления · {date(a.at)} · {money(a.minimum)}
      </p>
      <p>Страховой остаток −{money(a.floor)}</p>
    </>
  );
  const forecastTools = (
    <>
      {!incomplete && projection && check && (
        <Assistant
          key={view.profileId + day + view.revision}
          p={projection}
          cap={a ?? null}
          defaultFloor={defaultFloor}
          check={check}
          selected={selected}
          title={title}
          links={links}
          linked={new Set(view.ledger?.paymentLinks?.map((l) => l.transactionId))}
        />
      )}

      {a ? (
        <div className="until-income">
          <Amount label={'До дохода ' + date(a.next).slice(0, 5)} value={money(a.minimum)}>
            {breakdown}
            <p>
              {warning ? 'Не хватает до страхового остатка' : 'Можно потратить до дохода'} ·{' '}
              {money(Math.abs(a.margin))}
            </p>
            <p>
              В день · {money(a.daily)} на {a.days} дн. Округление вниз до копейки.
            </p>
          </Amount>
          <small>Минимум до зачисления</small>
        </div>
      ) : (
        accounts.length > 0 && basics
      )}
    </>
  );
  const overdueNotice = overdue.length > 0 && (
    <OverduePayments
      view={view}
      key={view.profileId}
      items={overdue}
      showForecast={!otherWarning}
    />
  );
  const hero = (
    <div className="situation-hero">
      <div className="situation-numbers">
        {accounts.length > 0 ? (
          <div className="current-funds">
            <Amount
              label="Доступно сейчас"
              value={money(view.availableMinor)}
              target="accounts-connected"
            >
              <p>
                {space || 'Личный бюджет'} · {date(day)}
              </p>
              <p>
                Остаток на счетах {money(view.totalMinor)} − резервы {money(view.reservedMinor)}
              </p>
              {accounts.map((w) => (
                <p key={w.id}>
                  {w.name} · {money(w.availableMinor)}
                </p>
              ))}
            </Amount>
          </div>
        ) : (
          <div className="setup-funds">
            <h2>Начните с первого счёта</h2>
            {!a && basics}
          </div>
        )}
        {payday ? (
          <>
            <div className="pay-accounts">
              {accounts.map((w) => (
                <button type="button" data-view="accounts-connected" key={w.id}>
                  <Icon name="vf-card" />
                  <span>
                    {w.name}
                    <strong>{money(w.balanceMinor)}</strong>
                  </span>
                </button>
              ))}
            </div>
            <button type="button" className="button-text pay-forecast" data-view="cashflow">
              <Icon name="vf-trend" />
              Прогноз <Icon name="chevron" />
            </button>
          </>
        ) : (
          forecastTools
        )}
        <div className={'fh-signal ' + tone} role="status">
          {danger && (
            <p>
              Дефицит бюджета ·{' '}
              {view.availableMinor < 0
                ? date(day) + ' · ' + money(-view.availableMinor)
                : gap &&
                  date(gap.date) +
                    ' · ' +
                    money(gap.projectedIncomeCents - gap.expectedAvailableCents)}
            </p>
          )}
          {!setupLast && overdueNotice}
          {risks.map((w) => (
            <p key={w.id}>
              Пополните счёт «{w.name}» к {date(w.first)} на{' '}
              {money(-(w.lows.get(w.first) ?? w.available))}
            </p>
          ))}
          {!!check?.unknown.length && <p>Уточните счета списания в прогнозе</p>}
          {warning && (
            <p>
              До страхового остатка на {date(a.at)} не хватает {money(-a.margin)}
            </p>
          )}
          {tone === 'green' && (
            <button type="button" className="button-text" data-view="cashflow">
              На платежи до {date(until).slice(0, 5)} хватит <Icon name="chevron" />
            </button>
          )}

          {otherWarning && (
            <button type="button" className="button-text" data-view="cashflow">
              Проверить прогноз
            </button>
          )}
        </div>
      </div>
      {!payday && a && r && (
        <BalanceTimeline key={day + a.next + view.revision} report={r} until={a.next} />
      )}
    </div>
  );
  return (
    <section
      className={payday ? 'fh-situation with-payday' : 'fh-situation'}
      aria-label="Финансовая ситуация"
    >
      {setupLast ? (
        <div className={'fh-signal ' + tone} role="status">
          {overdueNotice}
        </div>
      ) : (
        hero
      )}
      {payday}
      <div className="situation-pair">
        <EventFeed
          view={view}
          key={view.profileId}
          events={events.filter((e) => !assigned?.has(e.key))}
          day={day}
          end={payday || overdue.length ? undefined : r?.endDate}
          refreshing={refreshing}
          pendingFallback={pendingFallback}
        />
        {monthly}
        {monthly && activity ? <div className="activity-stack">{activity}</div> : activity}
      </div>
      {payday && !!accounts.length && (
        <div className="pay-forecast-tools">
          {forecastTools}
          {a && r && (
            <BalanceTimeline key={day + a.next + view.revision} report={r} until={a.next} />
          )}
        </div>
      )}
      <div className="situation-notes">
        {a && r && (
          <details className="atlas-forecast">
            <summary>Прогноз до дохода · {date(a.next)}</summary>
            <Horizon days={r.days.filter((d) => d.date >= day && d.date <= a.next)} />
            <button type="button" className="button-text" data-view="cashflow">
              Прогноз и сценарии
            </button>
          </details>
        )}
        {!!accounts.length && (
          <details className="atlas-funds">
            <summary>Из чего сложилась сумма</summary>
            {a &&
              a.margin >= 0 &&
              a.current > 0 &&
              a.current >= a.minimum &&
              a.margin + a.floor === a.minimum && (
                <>
                  <Parts values={[a.margin, a.current - a.minimum, a.floor]} />
                  <div className="atlas-key">
                    <span>Можно потратить · {money(a.margin)}</span>
                    <span>До минимума · {money(a.current - a.minimum)}</span>
                    <span>Страховой остаток · {money(a.floor)}</span>
                  </div>
                </>
              )}
            <div className="fh-funds">
              {(['balanceMinor', 'reservedMinor', 'availableMinor'] as const).map((field, i) => (
                <Amount
                  key={field}
                  label={['Остаток на счетах', 'Зарезервировано', 'Доступно сейчас'][i]!}
                  value={money([view.totalMinor, view.reservedMinor, view.availableMinor][i]!)}
                  target="accounts-connected"
                >
                  {accounts.map((w) => (
                    <p key={w.id}>
                      {w.name} · {money(w[field])}
                    </p>
                  ))}
                  {i === 2 && (
                    <p>
                      {money(view.totalMinor)} − {money(view.reservedMinor)}
                    </p>
                  )}
                </Amount>
              ))}
            </div>
          </details>
        )}
        {review && review.revision !== view.revision && (
          <p role="status">После сверки данные изменились. Проверьте остатки.</p>
        )}
        <details className="atlas-source">
          <summary>Источник и сверка</summary>
          <p>
            С сервера · {received} ·{' '}
            {review
              ? 'Сверка ' +
                new Date(review.reviewed_at).toLocaleString('ru-RU') +
                (review.revision !== view.revision ? ' (данные изменились)' : '')
              : 'Нет подтверждённой сверки'}{' '}
            · {opening ? 'Начальные остатки на ' + date(opening) : 'Нет начальных остатков'} ·{' '}
            {a ? 'Прогноз рассчитан' : 'Лимит недоступен'}
          </p>
        </details>
        {caption}
      </div>
      {setupLast && hero}
    </section>
  );
}
