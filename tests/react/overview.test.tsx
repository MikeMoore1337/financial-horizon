import { getMonthEvents, monthTotals } from '../../finance.js';
import {
  paymentPanels,
  paymentRecords,
  remainingPayments,
  usePaymentDetails,
} from '../../src/react/PaymentTotals';
import { createGoal } from '../../src/domain/goals/engine';
import { saveDisplay } from '../../src/react/DisplayOptions';
import type { ReservesServerView } from '../../src/react/reserves-finance-gateway';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { ConfirmedBalances, Overview, type OverviewProps } from '../../src/react/Overview';
import { createScreenRoot } from '../../src/react/ScreenRoot';

function PaymentTotals(props: Parameters<typeof paymentPanels>[0]) {
  const { totals, detail } = paymentPanels(props, usePaymentDetails());
  return (
    <>
      {totals}
      {detail}
    </>
  );
}

const empty: OverviewProps = {
  currentDate: '2026-11-07',
  monthTitle: 'ноябрь 2026',
  hasData: false,
  totals: {
    netPlanCents: 0,
    incomeCents: 0,
    incomePaidCents: 0,
    expenseCents: 0,
    expensePaidCents: 0,
  },
  categories: [],
  upcoming: [],
  loan: null,
  formatDate: (date) => date,
  rubles: (cents) => (cents / 100).toFixed(2),
};
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});
describe('React Overview screen', () => {
  it('presents authoritative account totals separately and does not invent a balance', () => {
    const view = {
      accounts: [
        {
          id: 'synthetic',
          name: 'Основной',
          kind: 'bank' as const,
          entityRevision: 1,
          archived: false,
          balanceMinor: 9450000,
          reservedMinor: 2450000,
          availableMinor: 7000000,
        },
      ],
      totalMinor: 9450000,
      reservedMinor: 2450000,
      availableMinor: 7000000,
    };
    const { rerender } = render(<ConfirmedBalances view={view} rubles={empty.rubles} />);
    expect(screen.getByText('Доступно сейчас').parentElement?.textContent).toContain('70000.00');
    expect(screen.getByText('Остаток на счетах').parentElement?.textContent).toContain('94500.00');
    expect(screen.getByText('Зарезервировано').parentElement?.textContent).toContain('24500.00');
    expect(screen.getByText('94500.00')).toBeTruthy();
    expect(screen.getByText('24500.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Счета и операции' }).getAttribute('data-view')).toBe(
      'accounts-connected',
    );
    rerender(<ConfirmedBalances view={{ ...view, accounts: [] }} rubles={empty.rubles} />);
    expect(screen.queryByText('70000.00')).toBeNull();
    expect(screen.getByText(/Пока нет действующих счетов/)).toBeTruthy();
  });
  it('shows remaining server payments, not their original planned amounts', () => {
    const row = {
      kind: 'expense' as const,
      source: 'entry',
      category: 'Связь',
      plannedCents: 50000,
      paidCents: 20000,
    };
    const rows = [
      { ...row, id: 'overdue', title: 'Платёж 1', date: '2026-11-06' },
      { ...row, id: 'today', title: 'Платёж 2', date: '2026-11-07' },
      { ...row, id: 'soon', title: 'Платёж 3', date: '2026-11-08' },
    ];
    render(
      <Overview
        {...empty}
        hasData
        serverView
        upcoming={rows}
        monthPayments={
          <PaymentTotals
            month="2026-11"
            posted={0}
            settled={0}
            records={[]}
            remaining={remainingPayments(rows)}
            rubles={empty.rubles}
          />
        }
      />,
    );
    expect(screen.getByText('900.00')).toBeTruthy();
    expect(document.querySelectorAll('.overdue-payments li')).toHaveLength(1);
    expect(document.querySelectorAll('.fh-top>div strong')).toHaveLength(2);
    expect(screen.getAllByText(/Просрочено/)).toHaveLength(1);
    expect(screen.getByText(/Сегодня/)).toBeTruthy();
    expect(screen.getByText(/08.11.2026/)).toBeTruthy();
    expect(
      [...document.querySelectorAll('.overdue-payments li strong,.fh-top>div strong')].map((e) =>
        e.textContent?.replace(/[−\s]/g, ''),
      ),
    ).toEqual(['300₽', '300₽', '300₽']);
  });

  it('restores focus after the last calendar row disappears only within the same budget', () => {
    function Budget({ active = false, refreshing = false }) {
      const { feedFallback } = usePaymentDetails(refreshing);
      return (
        <Overview
          {...empty}
          serverView
          hasData={active}
          feedFallback={feedFallback}
          upcoming={
            active
              ? [
                  {
                    id: 'bill',
                    kind: 'expense',
                    source: 'entry',
                    title: 'Взнос',
                    date: empty.currentDate,
                    category: 'Связь',
                    plannedCents: 50000,
                    paidCents: 0,
                  },
                ]
              : []
          }
        />
      );
    }
    const { rerender } = render(<Budget key="personal" active />);
    const bill = () => screen.getByRole('button', { name: /Взнос/ });
    const centre = () => screen.getByRole('button', { name: 'Открыть центр оплат' });
    bill().focus();
    rerender(<Budget key="personal" refreshing />);
    expect(document.activeElement).not.toBe(centre());
    rerender(<Budget key="personal" />);
    expect(document.activeElement).toBe(centre());
    rerender(<Budget key="personal" active />);
    bill().focus();
    rerender(<Budget key="personal" refreshing />);
    rerender(<Budget key="family" />);
    expect(document.activeElement).not.toBe(centre());
  });

  it('keeps empty guest calls-to-action delegated once in StrictMode', () => {
    const actions: string[] = [];
    const listener = (event: MouseEvent) => {
      const target = (event.target as Element).closest('[data-action]');
      if (target) actions.push(target.getAttribute('data-action')!);
    };
    document.addEventListener('click', listener);
    try {
      render(
        <StrictMode>
          <Overview {...empty} />
        </StrictMode>,
      );
      expect(screen.getByRole('heading', { name: 'Обзор месяца' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Показать пример' }));
      expect(actions).toEqual(['sample']);
      expect(screen.getByRole('button', { name: 'Добавить доход' }).getAttribute('data-kind')).toBe(
        'income',
      );
    } finally {
      document.removeEventListener('click', listener);
    }
  });
  it('shows readonly cents, loan, category and upcoming actions without HTML injection', () => {
    const data: OverviewProps = {
      ...empty,
      hasData: true,
      totals: {
        netPlanCents: 12345,
        incomeCents: 50000,
        incomePaidCents: 25000,
        expenseCents: 37655,
        expensePaidCents: 17000,
      },
      categories: [{ name: '<img src=x onerror=alert(1)>', amountCents: 37655, percent: 100 }],
      upcoming: [
        {
          id: 'item',
          kind: 'expense',
          title: 'Интернет',
          date: '2026-11-15',
          source: 'entry',
          category: 'Связь',
          plannedCents: 995,
          paidCents: 0,
        },
      ],
      loan: {
        id: 'loan',
        title: 'Ипотека',
        outstandingCents: 10000000,
        monthlyCents: 300000,
        months: 120,
        percent: 35,
      },
    };
    const snapshot = structuredClone(data.totals);
    render(<Overview {...data} />);
    expect(screen.getByText('123.45')).toBeTruthy();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Отметить оплату: Интернет' }).getAttribute('data-id'),
    ).toBe('item');
    expect(screen.getByRole('button', { name: /Внести платёж/ }).getAttribute('data-id')).toBe(
      'loan',
    );
    expect(data.totals).toEqual(snapshot);
  });
  it('reuses one React root when switching between migrated screens', () => {
    const host = document.createElement('main');
    document.body.append(host);
    const root = createScreenRoot(host);
    const calendar = {
      events: [],
      month: '2026-11',
      selectedDate: '2026-11-15',
      currentDate: '2026-11-07',
      monthTitle: 'ноябрь 2026',
      netPlanCents: 0,
      netFactCents: 0,
      formatDate: empty.formatDate,
      rubles: empty.rubles,
    };
    root.render({ view: 'overview', props: empty });
    expect(host.querySelectorAll('h1').length).toBe(1);
    root.render({ view: 'calendar', props: calendar });
    expect(host.querySelectorAll('h1').length).toBe(1);
    expect(host.querySelector('h1')?.textContent).toBe('Календарь платежей');
    root.render({ view: 'overview', props: empty });
    expect(host.querySelectorAll('h1').length).toBe(1);
    root.unmount();
    expect(host.childElementCount).toBe(0);
  });
});

it('offers the forecast only when enabled and never substitutes an unconfirmed value', () => {
  const { rerender } = render(<Overview {...empty} hasData serverView cashflowEnabled />);
  const region = screen.getByRole('region', { name: 'Прогноз' });
  expect(region.textContent).toContain('Прогноз пока недоступен');
  expect(region.querySelector('button')?.dataset.view).toBe('cashflow');
  rerender(<Overview {...empty} hasData serverView />);
  expect(screen.queryByRole('region', { name: 'Прогноз' })).toBeNull();
});

it('keeps goal-only budgets and reserve risks visible without a planner', () => {
  const goal = createGoal({
    id: 'goal',
    eventId: 'created',
    on: '2026-10-01',
    title: 'Отпуск',
    targetCents: 10000,
    targetDate: '2027-01-01',
    openingCents: 1000,
    monthlyCents: 0,
  });
  const reserves = Array.from({ length: 8 }, (_, i) => ({
    id: String(i),
    archived: false,
    source: { definition: { title: 'Резерв ' + i } },
    projection: {
      overdue: i === 6,
      projectedShortfallCents: i === 7 ? 2500 : 0,
      dueDate: '2026-11-30',
    },
  }));
  const view = {
    accounts: [{ archived: false }],
    availableMinor: 1000,
    totalMinor: 1000,
    reservedMinor: 0,
    goals: [{ record: goal }],
    reserves,
  } as unknown as ReservesServerView;
  saveDisplay('display-test', { hidden: ['reserves'] });
  render(
    <Overview
      {...empty}
      serverView
      accountLinked
      displayScope="display-test"
      verifiedActorUserId="synthetic"
      financeEnabled
      goalsEnabled
      serverReserveView={view}
    />,
  );
  expect(screen.getByText(/Отпуск/)).toBeTruthy();
  expect(screen.getByText(/Резерв 6.*Просрочено/)).toBeTruthy();
  expect(screen.getByText(/Резерв 7.*Не хватит/)).toBeTruthy();
  expect(screen.queryByText(/Резерв 0/)).toBeNull();
  fireEvent.click(screen.getByLabelText('Финансовые цели'));
  expect(screen.queryByText(/Отпуск/)).toBeNull();
  localStorage.removeItem('display-test');
});
it('keeps the expanded monthly plan above the overview columns', () => {
  const { container } = render(<Overview {...empty} hasData serverView />);
  const plan = screen.getByRole('region', { name: 'План месяца и доходы' });
  expect(plan.nextElementSibling).toBe(container.querySelector('.overview-grid'));
  expect(plan.querySelector('details')).toBeNull();
  expect(plan.closest('details')).toBeNull();
  expect(plan.querySelectorAll('.surface')).toHaveLength(3);
  expect(screen.getAllByText('Плановые доходы')).toHaveLength(1);
});

describe('Payment details use the two existing month boundaries', () => {
  const entry = {
    id: 'a',
    kind: 'expense' as const,
    title: 'ЖКХ',
    date: '2026-12-25',
    recurrence: 'once' as const,
    recurrenceEvery: 1,
    category: 'Жильё',
    amountCents: 500000,
    deletedAt: null,
  };
  const fact = {
    id: 's',
    entryId: 'a',
    occurrence: '2026-12',
    amountCents: 500000,
    date: '2027-01-02',
    voidedAt: null,
  };
  const planner = { entries: [entry], settlements: [fact], loans: [], loanPayments: [] };
  it.each([
    ['2026-12', 0, 500000, 'декабре', 'декабрь'],
    ['2027-01', 500000, 0, 'январе', 'январь'],
  ] as const)('explains a single movement in %s', (month, posted, settled, when, forMonth) => {
    const events = getMonthEvents(planner, month);
    const actual = monthTotals(events, planner, month).expensePaidCents;
    const paid = monthTotals(events).expensePaidCents;
    expect([actual, paid]).toEqual([posted, settled]);
    const rows = paymentRecords(planner, events, month);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      posted: !!posted,
      settled: !!settled,
      due: '2026-12-25',
      date: '2027-01-02',
    });
    const { container } = render(
      <PaymentTotals
        month={month}
        posted={actual}
        settled={paid}
        remaining={0}
        rubles={empty.rubles}
        records={rows}
      />,
    );
    const dialog = container.querySelector('dialog')!;
    dialog.showModal = () => {
      dialog.open = true;
    };
    for (const [label, total] of [
      ['Списано в ' + when, posted],
      ['Оплачено за ' + forMonth, settled],
    ] as const) {
      const button = screen.getByRole('button', { name: new RegExp(label) });
      expect(button.textContent).toContain(empty.rubles(total));
      fireEvent.click(button);
      expect(dialog.querySelector('h2')?.textContent).toBe(label);
      expect(dialog.querySelectorAll('li')).toHaveLength(1);
      expect(dialog.textContent).toContain('25.12.2026');
      expect(dialog.textContent).toContain('02.01.2027');
      expect(dialog.textContent).toContain(empty.rubles(500000));
      expect(dialog.textContent?.includes('Не вошли в итог')).toBe(!total);
      dialog.open = false;
    }
  });
  it('keeps early and partial charges, weekly dates, and a loan payment but excludes reversals and income', () => {
    const state = {
      entries: [
        entry,
        { ...entry, id: 'w', date: '2026-12-01', recurrence: 'weekly' as const },
        { ...entry, id: 'i', kind: 'income' as const },
      ],
      settlements: [
        { ...fact, amountCents: 12001, date: '2026-11-29' },
        { ...fact, id: 'b', amountCents: 37000, date: '2026-12-28' },
        { ...fact, id: 'void', date: '2026-12-25', voidedAt: '2026-12-26' },
        {
          ...fact,
          id: 'wi',
          entryId: 'w',
          date: '2026-12-09',
          exactDate: '2026-12-08',
          amountCents: 300,
        },
        { ...fact, entryId: 'i', id: 'inc', date: '2026-12-19' },
      ],
      loans: [
        {
          id: 'l',
          title: 'Кредит',
          dueDay: 15,
          asOfDate: '2026-12-01',
          openingCents: 100000,
          paymentCents: 10000,
          apr: 0,
          termMonths: 10,
        },
      ],
      loanPayments: [
        {
          id: 'lp',
          loanId: 'l',
          amountCents: 10000,
          date: '2026-12-14',
          strategy: 'term',
          createdAt: '2026-12-14T00:00:00Z',
        },
        {
          id: 'cancel',
          loanId: 'l',
          amountCents: 10000,
          date: '2026-12-15',
          voidedAt: '2026-12-16',
        },
      ],
    };
    const month = '2026-12';
    const events = getMonthEvents(state, month);
    const rows = paymentRecords(state, events, month);
    expect(rows.map((r) => r.id)).toEqual(['s', 'wi', 'lp', 'b']);
    expect(rows[1]?.due).toBe('2026-12-08');
    expect(rows[2]?.due).toBe('2026-12-15');
    const total = (key: 'posted' | 'settled') =>
      rows.reduce((sum, r) => sum + (r[key] ? r.amount : 0), 0);
    expect(total('posted')).toBe(47300);
    expect(total('settled')).toBe(59301);
    expect(total('posted')).toBe(monthTotals(events, state, month).expensePaidCents);
    expect(total('settled')).toBe(monthTotals(events).expensePaidCents);
  });
});
