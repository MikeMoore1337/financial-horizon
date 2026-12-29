import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dayInMonth, entryDueDate } from '../../finance.js';
import type { ReservesServerView } from './reserves-finance-gateway';
import type { CalendarEvent } from './Calendar';
import type { OverviewProps } from './Overview';

type Planner = Pick<ReservesServerView['planner'], 'entries' | 'settlements'> &
  Pick<NonNullable<ReservesServerView['loanPlanner']>, 'loanPayments' | 'loans'>;
type Payment = {
  id: string;
  title: string;
  due: string;
  date: string;
  amount: number;
  posted: boolean;
  settled: boolean;
  loan: boolean;
};

export function remainingPayments(events: readonly CalendarEvent[]) {
  return events.reduce(
    (sum, e) => sum + (e.kind === 'expense' ? Math.max(0, e.plannedCents - e.paidCents) : 0),
    0,
  );
}

// Match the two inputs of monthTotals. The linked ledger transaction is
// the same movement as its settlement and must never be added again.
export function paymentRecords(planner: Planner, events: readonly CalendarEvent[], month: string) {
  const entries = new Map(planner.entries.map((e) => [e.id, e]));
  const loans = new Map(planner.loans.map((l) => [l.id, l]));
  const due = new Map(
    events.filter((e) => e.kind === 'expense').map((e) => [e.id + ':' + e.date, e]),
  );
  const records: Payment[] = [];
  for (const fact of planner.settlements) {
    if (fact.voidedAt || (!fact.date.startsWith(month) && fact.occurrence !== month)) continue;
    const entry = entries.get(fact.entryId);
    if (entry?.kind !== 'expense') continue;
    const date = fact.exactDate ?? entryDueDate({ ...entry, deletedAt: null }, fact.occurrence);
    const posted = fact.date.startsWith(month);
    const settled = !!date && due.has(entry.id + ':' + date);
    if (posted || settled)
      records.push({
        id: fact.id,
        title: entry.title,
        due: date ?? fact.occurrence,
        date: fact.date,
        amount: fact.amountCents,
        posted,
        settled,
        loan: false,
      });
  }
  for (const fact of planner.loanPayments) {
    if (('voidedAt' in fact && fact.voidedAt) || !fact.date.startsWith(month)) continue;
    const loan = loans.get(fact.loanId);
    if (!loan) continue;
    const date = dayInMonth(month, loan.dueDay);
    records.push({
      id: fact.id,
      title: loan.title,
      due: date,
      date: fact.date,
      amount: fact.amountCents,
      posted: true,
      settled: due.has(loan.id + ':' + date),
      loan: true,
    });
  }
  return records.sort((a, b) => a.date.localeCompare(b.date) || a.due.localeCompare(b.due));
}

const months = [
  'январе',
  'феврале',
  'марте',
  'апреле',
  'мае',
  'июне',
  'июле',
  'августе',
  'сентябре',
  'октябре',
  'ноябре',
  'декабре',
];
const date = (value: string) => value.split('-').reverse().join('.');
type Basis = 'posted' | 'settled';
type PaymentAction = Basis | 'centre';

export function usePaymentDetails(refreshing = false) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [basis, choose] = useState<Basis>('posted');
  const buttons = useRef<Partial<Record<PaymentAction, HTMLButtonElement>>>({});
  const restore = useRef<PaymentAction | null>(null);
  const pending = useRef(false);
  // The totals change parents at the desktop breakpoint. Track each action
  // separately so a resize also preserves focus before the dialog is opened.
  const refs = useMemo(() => {
    const track = (action: PaymentAction) => (button: HTMLButtonElement | null) => {
      if (!button) return;
      buttons.current[action] = button;
      return () => {
        if (document.activeElement === button) restore.current = action;
        delete buttons.current[action];
      };
    };
    return { centre: track('centre'), posted: track('posted'), settled: track('settled') };
  }, []);
  // EventFeed first restores its own controls after a refresh. If the entire
  // feed disappeared, the payment centre also exists in the empty budget.
  useLayoutEffect(() => {
    const action = restore.current;
    const { centre } = buttons.current;
    if (!action && (!pending.current || (refreshing && centre))) return;
    restore.current = null;
    pending.current = false;
    if (document.activeElement === document.body) {
      (buttons.current[action ?? 'centre'] ?? centre)?.focus();
    }
  });
  return { dialog, buttons, refs, basis, choose, feedFallback: { pending, payments: refs.centre } };
}

export function paymentPanels(
  {
    month,
    posted,
    settled,
    remaining,
    records,
    rubles,
  }: {
    month: string;
    posted: number;
    settled?: number;
    remaining: number;
    records: Payment[];
    rubles: OverviewProps['rubles'];
  },
  { dialog, buttons, refs, basis, choose }: ReturnType<typeof usePaymentDetails>,
) {
  const name = new Date(month + '-01T12:00Z').toLocaleDateString('ru-RU', {
    month: 'long',
    timeZone: 'UTC',
  });
  const labels = {
    posted: {
      title: 'Списано в ' + months[Number(month.slice(5)) - 1],
      reason: 'По дате оплаты',
      value: posted,
    },
    settled: { title: 'Оплачено за ' + name, reason: 'По сроку платежа', value: settled },
  };
  const info = labels[basis];
  const included = records.filter((row) => row[basis]);
  const renderRow = (row: Payment) => (
    <li key={row.id}>
      <div>
        <strong>{row.title}</strong>
        <b>{rubles(row.amount)}</b>
      </div>
      <span>
        Срок · {date(row.due)} · Оплата · {date(row.date)}
      </span>
      {row.loan && <small>Кредит учитывается в месяце оплаты.</small>}
      {!row[basis] && (
        <small>
          {basis === 'posted'
            ? 'Списание в другом месяце.'
            : row.due.startsWith(month)
              ? 'Нет обязательства в плане этого месяца.'
              : 'Срок платежа в другом месяце.'}
        </small>
      )}
    </li>
  );
  const excluded = records.filter((row) => !row[basis]);
  const totals = (
    <section className="surface month-payments" aria-label={'Платежи за ' + name}>
      <header className="section-title">
        <h2>Платежи за {name}</h2>
        <button
          ref={refs.centre}
          className="button-text"
          type="button"
          data-action="open-server-payments"
          data-month={month}
        >
          Все платежи
        </button>
      </header>
      <div className="payment-totals">
        {(['posted', 'settled'] as const).map((key) => {
          const item = labels[key];
          return (
            <button
              key={key}
              ref={refs[key]}
              type="button"
              disabled={item.value === undefined}
              aria-haspopup="dialog"
              onClick={() => {
                choose(key);
                dialog.current?.showModal();
              }}
            >
              <span>
                {item.title}
                <small>{item.reason}</small>
              </span>
              <strong>{item.value === undefined ? 'Нет данных' : rubles(item.value)}</strong>
            </button>
          );
        })}
        <div className="remaining">
          <span>Осталось оплатить</span>
          <strong>{rubles(remaining)}</strong>
        </div>
      </div>
    </section>
  );
  // The card can change parents at the desktop breakpoint. Keep the dialog
  // outside that layout and restore focus to the current copy of its button.
  const detail = (
    <dialog
      key={month}
      className="fh-detail payment-detail"
      ref={dialog}
      aria-labelledby="payment-title"
      onClose={({ currentTarget }) => {
        const active = document.activeElement;
        if (!currentTarget.open && (active === document.body || currentTarget.contains(active))) {
          buttons.current[basis]?.focus();
        }
      }}
    >
      <header>
        <h2 id="payment-title">{info.title}</h2>
        <button className="button-text" type="button" onClick={() => dialog.current?.close()}>
          Закрыть
        </button>
      </header>
      <p>
        {info.reason} · {name} {month.slice(0, 4)}
      </p>
      <strong>{info.value === undefined ? 'Нет данных' : rubles(info.value)}</strong>
      <p>
        {basis === 'posted'
          ? 'Здесь учтены деньги, списанные по обязательствам и кредитам в этом месяце.'
          : 'Здесь учтены оплаты обязательств со сроком в этом месяце, даже если деньги списали раньше или позже.'}
      </p>
      {included.length ? <ul>{included.map(renderRow)}</ul> : <p>В этом итоге нет оплат.</p>}
      {!!excluded.length && (
        <>
          <h3>Не вошли в итог</h3>
          <ul>{excluded.map(renderRow)}</ul>
        </>
      )}
      <p className="small-hint">Одна оплата может войти в оба итога. Повторного списания нет.</p>
    </dialog>
  );
  return { totals, detail };
}
