import { Icon } from './Calendar';
import { metrics } from '../domain/metric-labels.mjs';
import { useMemo, useState, useRef, useEffect } from 'react';
import type { AddIntent } from './Toolbar';
import {
  getMonthEvents,
  getReminderMonthEvents,
  previewLoanPayment,
  loanLedger,
} from '../../finance.js';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { formatRubMinor, parseRubMinor, isValidLedgerDate } from './accounts-view-model';
import type { SyncState } from './OfflineSyncAccounts';
export function paymentPeriod<T extends { date: string }>(
  events: T[],
  period: string,
  day: string,
) {
  return events.filter(
    (e) => (!period || e.date.slice(0, 7) === period) && (!day || day === e.date),
  );
}
type Event = {
  id: string;
  title: string;
  date: string;
  plannedCents: number;
  paidCents: number;
  source: string;
};
export function DailyPayments({
  initialPeriod = '',
  target,
  profile,
  actor,
  revision,
  entities,
  today,
  disabled,
  canPlan,
  pay,
  submit,
}: {
  revision?: number;
  initialPeriod?: string;
  target?: AddIntent['payment'];
  profile?: string;
  actor?: string;
  entities: SyncState['cloud']['entities'];
  today: string;
  disabled: boolean;
  canPlan: boolean;
  submit?: (action: string, payload: Record<string, unknown>, ids: string[]) => Promise<boolean>;
  pay: (
    id: string,
    date: string,
    amount: string,
    launch?: {
      target: NonNullable<AddIntent['payment']>;
      reserve?: { id: string; account: string };
    },
  ) => void;
}) {
  const [period, setPeriod] = useState(initialPeriod);
  const month = period || today.slice(0, 7);
  const first = new Date(month + '-01T12:00:00');
  const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const [calendar, setCalendar] = useState(false);
  const [filter, setFilter] = useState('Все');
  const [day, setDay] = useState('');
  const [selected, choose] = useState<string[]>([]);
  const [confirming, confirm] = useState(false);
  const [loan, openLoan] = useState<Event | null>(null);
  const [date, setDate] = useState(today);
  const [value, setValue] = useState('');
  const [account, setAccount] = useState('');
  const [repeat, toggle] = useState(false);
  const [lastRevision, remember] = useState(revision);
  if (lastRevision !== revision) {
    remember(revision);
    choose([]);
    confirm(false);
    openLoan(null);
    setAccount('');
    setValue('');
  }
  // A deep link can point beyond the reminder window. Extend it only for that selection.
  const linkedMonth = period === initialPeriod ? initialPeriod : '';
  const result = useMemo(() => {
    try {
      const planner = projectServerPaymentPlanner(entities),
        loans = readServerBudgetLoanInputs(entities);
      const events: Event[] = getReminderMonthEvents(
        { ...planner, ...loans },
        today.slice(0, 7),
        true,
      );
      if (linkedMonth && !events.some((e) => e.date.startsWith(linkedMonth))) {
        events.push(
          ...getMonthEvents({ ...planner, ...loans }, linkedMonth).filter(
            (e) => e.kind === 'expense',
          ),
        );
      }
      return {
        missing: loans.missing,
        loans,
        all: events
          .map((e) =>
            e.source !== 'loan'
              ? e
              : { ...e, plannedCents: e.paidCents + instalmentLimit(loans, e, e.date) },
          )
          .filter((e) => e.plannedCents > 0),
        entries: planner.entries.filter((e) => !e.deletedAt && e.recurrence !== 'once'),
      };
    } catch {
      return null;
    }
  }, [entities, today, linkedMonth]);
  const paid = (e: Event) => e.paidCents >= e.plannedCents;
  const filtered = (result?.all ?? []).filter((e) => {
    switch (filter) {
      case 'Сегодня':
        return !paid(e) && e.date === today;
      case 'Просроченные':
        return !paid(e) && e.date < today;
      case 'Предстоящие':
        return !paid(e) && e.date > today;
      case 'Оплаченные':
        return paid(e);
      default:
        return true;
    }
  });
  const visible = paymentPeriod(filtered, period, day);
  const week = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(today + 'T12:00Z');
    date.setUTCDate(date.getUTCDate() + i);
    const key = date.toISOString().slice(0, 10);
    return { key, date, events: filtered.filter((e) => e.date === key).length };
  });
  const due = visible.reduce((sum, e) => sum + Math.max(0, e.plannedCents - e.paidCents), 0);
  const accounts = entities.filter(
    (x) => x.kind === 'account' && (x.data as { archived_at?: string | null }).archived_at === null,
  );
  const source = accounts.find((a) => a.id === account)?.data as
    { available_minor: number; balance_minor: number } | undefined;
  const reserved = (id: string) =>
    entities.some((x) => {
      const d = x.data as { obligation_id?: string; period_months?: number; archived_at?: string };
      return (
        x.kind === 'reserve' && d.obligation_id === id && d.period_months != null && !d.archived_at
      );
    });
  function startLoan(e: Event) {
    openLoan(e);
    setValue(((e.plannedCents - e.paidCents) / 100).toFixed(2));
    setDate(today.slice(0, 7) === e.date.slice(0, 7) ? today : e.date);
    setAccount('');
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('[aria-label="Подтверждение оплаты"] select')?.focus(),
    );
  }
  const launched = useRef(false);
  const [unavailable, report] = useState(false);
  useEffect(() => {
    if (!target || launched.current || disabled) return;
    launched.current = true;
    const event = visible.find(
      (e) => e.source === target.source && e.id === target.id && e.date === target.occurrence,
    );
    if (
      !event ||
      profile !== target.profile ||
      actor !== target.actor ||
      target.revision !== revision ||
      !result ||
      result.missing
    ) {
      report(true);
      return;
    }
    if (!submit || paid(event) || document.body.dataset.privateMoney === 'true') {
      document.querySelector<HTMLElement>('[data-linked-payment]')?.focus();
      return;
    }
    if (event.source === 'loan') {
      startLoan(event);
      return;
    }
    const matches = entities.flatMap((r) => {
      const d = r.data as {
        obligation_id: string;
        target_on: string;
        account_id: string;
        archived_at: string | null;
      };
      return r.kind === 'reserve' &&
        d.archived_at === null &&
        d.obligation_id === event.id &&
        d.target_on === event.date
        ? [{ id: r.id, account: d.account_id }]
        : [];
    });
    if (matches.length > 1) {
      report(true);
      return;
    }
    pay(event.id, event.date, ((event.plannedCents - event.paidCents) / 100).toFixed(2), {
      target,
      reserve: matches[0],
    });
  }, [target, disabled, visible, profile, actor, revision, result, submit, entities, pay]);
  const link = (e: Event) =>
    target &&
    target.revision === revision &&
    profile === target.profile &&
    actor === target.actor &&
    e.source === target.source &&
    e.id === target.id &&
    e.date === target.occurrence
      ? { 'data-linked-payment': true, tabIndex: -1 }
      : {};
  const chosen = visible
    .filter((e) => !paid(e))
    .filter((e) => e.source === 'entry' && selected.includes(e.id + e.date));
  const total = chosen.reduce((n, e) => n + e.plannedCents - e.paidCents, 0);
  let amount = total;
  if (loan) {
    try {
      amount = parseRubMinor(value);
    } catch {
      amount = 0;
    }
  }
  const valid =
    !!source &&
    isValidLedgerDate(date) &&
    amount > 0 &&
    Number.isSafeInteger(amount) &&
    amount <= source.available_minor &&
    (loan
      ? date.slice(0, 7) === loan.date.slice(0, 7) &&
        amount <= loan.plannedCents - loan.paidCents &&
        !!result &&
        amount <= instalmentLimit(result.loans, loan, date)
      : chosen.length >= 2 && chosen.length <= 25);
  async function send() {
    if (document.body.dataset.privateMoney === 'true') {
      window.alert('Для подтверждения платежа сначала покажите суммы.');
      return;
    }
    if (!valid || disabled || !submit) return;
    const shared = { account_id: account, paid_on: date };
    const ok = loan
      ? await submit(
          'loan.payment.record',
          { ...shared, loan_id: loan.id, amount_minor: amount, strategy: 'term' },
          [account, loan.id],
        )
      : await submit(
          'settlement.batch',
          {
            ...shared,
            items: chosen.map((e) => ({
              obligation_id: e.id,
              occurrence_on: e.date,
              amount_minor: e.plannedCents - e.paidCents,
            })),
          },
          [account, ...chosen.map((e) => e.id)],
        );
    if (ok) {
      choose([]);
      confirm(false);
      openLoan(null);
    }
  }
  return (
    <section className="daily surface" aria-label="Платежи">
      {unavailable && (
        <p role="alert">Платёж изменился или недоступен. Проверьте обновлённый план.</p>
      )}
      <div className="setting-actions">
        <button className="button-secondary" aria-pressed={!repeat} onClick={() => toggle(false)}>
          К оплате
        </button>

        <button className="button-secondary" aria-pressed={repeat} onClick={() => toggle(true)}>
          Регулярные
        </button>
      </div>
      {!result ? (
        <p role="alert">Не удалось сверить график. Обновите данные.</p>
      ) : repeat ? (
        <>
          <h3>Регулярные поступления и расходы</h3>
          {!result.entries.length && <p>Регулярных записей пока нет.</p>}
          {result.entries.map((e) => (
            <div key={e.id} className="daily-row">
              <span>
                {e.title}
                <small>
                  {e.kind === 'income' ? 'Доход' : 'Расход'} ·{' '}
                  {e.recurrence === 'weekly'
                    ? 'Недели'
                    : e.recurrence === 'monthly'
                      ? 'Месяцы'
                      : 'Годы'}{' '}
                  · шаг {e.recurrenceEvery}
                </small>
              </span>
              <strong>{formatRubMinor(e.amountCents)}</strong>
              {canPlan && <a href={'#plan-' + e.id}>К записи</a>}
            </div>
          ))}
        </>
      ) : (
        <>
          <div className="payments-overview">
            <h3>Ближайшие платежи</h3>
            <p>
              {day || (period ? period : 'До конца следующего месяца')}
              {filter !== 'Все' ? ' · ' + filter : ''}
            </p>
            <div>
              К оплате ·{' '}
              <strong key={due}>
                {Number.isSafeInteger(due) ? formatRubMinor(due) : 'Сумма вне диапазона'}
              </strong>
            </div>
          </div>
          {!calendar && !period && week.some((d) => d.events > 0) && (
            <div className="plan-week" role="group" aria-label="Ближайшие семь дней">
              {week.map(({ key, date, events }) => (
                <button
                  type="button"
                  key={key}
                  disabled={!events || confirming || !!loan || !!selected.length}
                  aria-pressed={day === key}
                  onClick={() => setDay(key === day ? '' : key)}
                >
                  <small>
                    {date.toLocaleDateString('ru-RU', { weekday: 'short', timeZone: 'UTC' })}
                  </small>
                  <b>{date.getUTCDate()}</b>
                  <span className="visually-hidden">
                    {' '}
                    ·{' '}
                    {date.toLocaleDateString('ru-RU', {
                      day: 'numeric',
                      month: 'long',
                      timeZone: 'UTC',
                    })}{' '}
                    · событий {events}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div className="setting-actions" role="group" aria-label="Вид платежей">
            {['Список', 'Календарь'].map((name, i) => (
              <button
                type="button"
                className={calendar === !!i ? 'button-primary' : 'button-secondary'}
                key={name}
                aria-pressed={calendar === !!i}
                onClick={() => setCalendar(!!i)}
              >
                {name}
              </button>
            ))}
            <select
              aria-label="Статус платежа"
              value={filter}
              disabled={confirming || !!loan || !!selected.length}
              onChange={(ev) => {
                setFilter(ev.target.value);
                setDay('');
              }}
            >
              {['Все', 'Предстоящие', 'Сегодня', 'Просроченные', 'Оплаченные'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
            {day && (
              <button
                type="button"
                disabled={confirming || !!loan || !!selected.length}
                className="button-text"
                onClick={() => setDay('')}
              >
                Все даты
              </button>
            )}
          </div>
          <label>
            Месяц платежей{' '}
            <select
              value={period}
              disabled={confirming || !!loan || !!selected.length}
              onChange={(ev) => {
                setPeriod(ev.target.value);
                setDay('');
              }}
            >
              <option value="">Все месяцы</option>
              {Array.from(
                new Set(
                  [
                    month,
                    initialPeriod,
                    today.slice(0, 7),
                    ...result.all.map((e) => e.date.slice(0, 7)),
                  ].filter(Boolean),
                ),
              )
                .sort()
                .map((m) => (
                  <option key={m} value={m}>
                    {new Date(m + '-01T12:00:00').toLocaleDateString('ru-RU', {
                      year: 'numeric',
                      month: 'long',
                    })}
                  </option>
                ))}
            </select>
          </label>
          {calendar && (
            <div>
              {!period && (
                <p>Сетка за текущий месяц. В списке — платежи до конца следующего месяца.</p>
              )}
              <div className="p2-month">
                {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((d) => (
                  <small key={d}>{d}</small>
                ))}
                {Array.from({ length: count }, (_, i) => {
                  const dateKey = month + '-' + String(i + 1).padStart(2, '0');
                  const has = filtered.some((e) => e.date === dateKey);
                  return (
                    <button
                      key={dateKey}
                      type="button"
                      style={
                        i === 0 ? { gridColumnStart: ((first.getDay() + 6) % 7) + 1 } : undefined
                      }
                      disabled={!has || confirming || !!loan || !!selected.length}
                      aria-label={dateKey}
                      aria-pressed={day === dateKey}
                      onClick={() => setDay(day === dateKey ? '' : dateKey)}
                    >
                      {i + 1}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {result.missing && <p>По части кредитов нет полного графика.</p>}
          {!result.missing && !visible.length && (
            <p>По выбранным условиям платежей нет. Измените фильтр или дату.</p>
          )}
          {!!selected.length && !loan && !confirming && (
            <div className="setting-actions">
              <strong>
                Выбрано · {chosen.length} на {formatRubMinor(total)}
              </strong>
              <button
                type="button"
                className="button-primary"
                disabled={disabled || chosen.length < 2 || chosen.length > 25}
                onClick={() => {
                  confirm(true);
                  requestAnimationFrame(() =>
                    document
                      .querySelector<HTMLElement>('[aria-label="Подтверждение оплаты"] select')
                      ?.focus(),
                  );
                  setDate(today);
                  setAccount('');
                }}
              >
                Проверить и оплатить
              </button>
              <button type="button" className="button-secondary" onClick={() => choose([])}>
                Снять выбор
              </button>
              <small>Выберите от 2 до 25 обязательств.</small>
            </div>
          )}
          {(confirming || loan) && (
            <section className="surface" aria-label="Подтверждение оплаты">
              <h3>{loan ? 'Оплата кредита' : 'Подтверждение оплаты'}</h3>
              {(loan ? [loan] : chosen).map((e) => (
                <p key={e.id + e.date}>
                  {e.title} · {e.date} · осталось {formatRubMinor(e.plannedCents - e.paidCents)}
                </p>
              ))}
              <div className="daily-filters">
                <label>
                  Счёт списания
                  <select value={account} onChange={(e) => setAccount(e.target.value)}>
                    <option value="">Выберите счёт</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {(a.data as { name: string }).name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Дата оплаты
                  <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                </label>
                {loan && (
                  <label>
                    Сумма взноса, ₽
                    <input
                      inputMode="decimal"
                      maxLength={22}
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </label>
                )}
              </div>
              {loan ? (
                <p>
                  Укажите дату в месяце взноса и сумму в пределах остатка. Досрочное погашение
                  доступно в кредитах.
                </p>
              ) : (
                <p>Платежи сохранятся отдельными записями. При ошибке не спишется ничего.</p>
              )}
              {source && (
                <p role="status">
                  {metrics.available} {formatRubMinor(source.available_minor)} · Остаток на счёте
                  после оплаты {formatRubMinor(source.balance_minor - amount)}{' '}
                  {amount > source.available_minor && (
                    <strong className="neg">
                      Не хватает {formatRubMinor(amount - source.available_minor)}
                    </strong>
                  )}
                </p>
              )}
              <div className="setting-actions">
                <button
                  type="button"
                  className="button-primary"
                  disabled={disabled || !valid}
                  onClick={() => void send()}
                >
                  Оплатить {formatRubMinor(amount)}
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => {
                    openLoan(null);
                    confirm(false);
                  }}
                >
                  Отмена
                </button>
              </div>
            </section>
          )}
          {!!visible.length && (
            <div className="payment-head" aria-hidden="true">
              <span>Платёж</span>
              <span>Срок</span>
              <span>Статус</span>
              <span>К оплате</span>
            </div>
          )}
          {visible.map((e) =>
            paid(e) ? (
              <div className="daily-row payment-line" {...link(e)} key={e.source + e.id + e.date}>
                <span>{e.title}</span>
                <time dateTime={e.date}>{e.date.split('-').reverse().join('.')}</time>
                <span>Оплачено</span>
                <strong>Внесено {formatRubMinor(e.paidCents)}</strong>
              </div>
            ) : (
              <div className="daily-row payment-line" {...link(e)} key={e.source + e.id + e.date}>
                <span>
                  {submit &&
                    e.source === 'entry' &&
                    (reserved(e.id) ? (
                      <small>Оплата через резерв</small>
                    ) : (
                      <input
                        type="checkbox"
                        className="batch-check"
                        aria-label={'Выбрать ' + e.title + ' ' + e.date}
                        checked={selected.includes(e.id + e.date)}
                        disabled={disabled || confirming || !!loan}
                        onChange={(ev) =>
                          choose(
                            ev.target.checked
                              ? [...selected, e.id + e.date]
                              : selected.filter((k) => k !== e.id + e.date),
                          )
                        }
                      />
                    ))}
                  <span className="payment-name">{e.title}</span>
                  {submit && canPlan && e.source === 'entry' && (
                    <button
                      type="button"
                      className="button-text"
                      disabled={disabled || confirming || !!loan || selected.length > 0}
                      data-action="edit-obligation"
                      aria-label={'Изменить запись · ' + e.title}
                      data-id={e.id}
                      data-date={e.date}
                    >
                      <Icon name="edit" />
                      <span>Изменить запись</span>
                    </button>
                  )}
                  {e.paidCents > 0 && <small>Внесено {formatRubMinor(e.paidCents)}</small>}
                </span>
                <time dateTime={e.date}>{e.date.split('-').reverse().join('.')}</time>
                <span className={e.date < today ? 'neg' : 'muted'}>
                  {e.date < today ? 'Просрочено' : e.date === today ? 'Сегодня' : 'Скоро'}
                </span>
                <strong>{formatRubMinor(e.plannedCents - e.paidCents)}</strong>
                {e.source === 'loan' ? (
                  submit ? (
                    <button
                      className="button-secondary"
                      disabled={disabled || confirming || !!loan}
                      onClick={() => {
                        startLoan(e);
                      }}
                    >
                      Оплатить кредит
                    </button>
                  ) : (
                    <button className="button-secondary" data-view="loans">
                      К кредитам
                    </button>
                  )
                ) : (
                  !disabled &&
                  !confirming &&
                  !loan && (
                    <button
                      className="button-secondary"
                      onClick={() =>
                        pay(e.id, e.date, ((e.plannedCents - e.paidCents) / 100).toFixed(2))
                      }
                    >
                      Внести оплату
                    </button>
                  )
                )}
              </div>
            ),
          )}
        </>
      )}
    </section>
  );
}

export function instalmentLimit(
  inputs: ReturnType<typeof readServerBudgetLoanInputs>,
  event: Event,
  date: string,
) {
  const credit = inputs.loans.find((x: { id: string }) => x.id === event.id);
  if (!credit) return 0;
  const payments = inputs.loanPayments;
  const outstanding = loanLedger(credit, payments);
  if (!outstanding.outstandingCents) return 0;
  const remaining = event.plannedCents - event.paidCents;
  if (remaining <= 0) return 0;
  const preview = previewLoanPayment(credit, payments, remaining, date);
  const applied = preview.principalPaidCents + preview.interestPaidCents;
  const cap =
    outstanding.outstandingCents +
    outstanding.unpaidInterestCents +
    Math.round((outstanding.outstandingCents * credit.apr) / 1200);
  const limit = Math.min(applied, cap, remaining);
  if (limit <= 0) return 0;
  const result = previewLoanPayment(credit, payments, limit, date);
  return result.canApply &&
    result.history.every(
      (row: { amountCents: number; interestPaidCents: number; principalPaidCents: number }) =>
        row.amountCents === row.interestPaidCents + row.principalPaidCents,
    )
    ? limit
    : 0;
}
