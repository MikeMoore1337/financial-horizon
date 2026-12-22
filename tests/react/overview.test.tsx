import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { ConfirmedBalances, Overview, type OverviewProps } from '../../src/react/Overview';
import { createScreenRoot } from '../../src/react/ScreenRoot';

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
    expect(screen.getByText('70000.00')).toBeTruthy();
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
    render(
      <Overview
        {...empty}
        hasData
        serverView
        upcoming={[
          { ...row, id: 'overdue', title: 'Платёж 1', date: '2026-11-06' },
          { ...row, id: 'today', title: 'Платёж 2', date: '2026-11-07' },
          { ...row, id: 'soon', title: 'Платёж 3', date: '2026-11-08' },
        ]}
      />,
    );
    expect(screen.getByText('900.00')).toBeTruthy();
    expect(screen.getAllByText('300.00')).toHaveLength(3);
    expect(screen.getAllByText(/Просрочено/)).toHaveLength(2);
    expect(screen.getByText(/Сегодня/)).toBeTruthy();
    expect(screen.getByText(/Скоро/)).toBeTruthy();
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
