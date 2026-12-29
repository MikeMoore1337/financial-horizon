import { afterEach, it, expect } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Situation } from '../../src/react/Situation';
import type { ComponentProps } from 'react';
afterEach(cleanup);
type Props = ComponentProps<typeof Situation>;
const base: Props = {
  day: '2026-12-23',
  received: '12:00',
  view: { accounts: [], availableMinor: 0, revision: 2 } as unknown as Props['view'],
  fallback: [],
  selected: [],
  incomplete: false,
};
it('summarises only unpaid, overdue amounts without repeating them in upcoming events', () => {
  const { container, rerender } = render(<Situation {...base} />);
  expect(container.querySelector('.overdue-payments')).toBeNull();
  const fallback = [
    { title: 'Аренда', date: '2026-12-20', plannedCents: 3000000, paidCents: 500000 },
    { title: 'Связь', date: '2026-12-21', plannedCents: 5012, paidCents: 25 },
    { title: 'Внесено', date: '2026-12-22', plannedCents: 100, paidCents: 100 },
    { title: 'Транспорт', date: base.day, plannedCents: 1000, paidCents: 0 },
  ];
  rerender(<Situation {...base} fallback={fallback} />);
  const details = container.querySelector<HTMLDetailsElement>('.overdue-payments')!;
  expect(details.open).toBe(false);
  expect(details.querySelector('.overdue-count')?.textContent).toBe('2');
  expect(details.querySelector('summary strong')?.textContent?.replace(/\s/g, '')).toBe(
    '25049,87₽',
  );
  expect(details.querySelectorAll('li')).toHaveLength(2);
  expect(details.querySelector('li')?.textContent).toContain('Аренда');
  expect(details.querySelector('li time')?.dateTime).toBe('2026-12-20');
  expect(details.querySelector('li strong')?.textContent?.replace(/\s/g, '')).toBe('25000₽');
  expect(container.querySelector('.fh-top')?.textContent).toContain('Транспорт');
  expect(container.querySelector('.fh-top')?.textContent).not.toContain('Аренда');
  expect(screen.queryByText(/хватит$/)).toBeNull();
  rerender(<Situation {...base} fallback={fallback.slice(0, 1)} />);
  expect(container.querySelector('.fh-top')).toBeNull();
  expect(details.querySelector('.overdue-count')?.textContent).toBe('1');
  expect(details.querySelector('[data-view="cashflow"]')).toBeTruthy();
  rerender(<Situation {...base} fallback={fallback.slice(2)} />);
  expect(container.querySelector('.overdue-payments')).toBeNull();
});
it('keeps the disclosure open on refresh and folds it when the budget changes', () => {
  const fallback = [{ title: 'Связь', date: '2026-12-21', plannedCents: 50000, paidCents: 0 }];
  const budget = (profileId: string, revision: number) => (
    <Situation {...base} fallback={fallback} view={{ ...base.view, profileId, revision }} />
  );
  const { container, rerender } = render(budget('personal', 1));
  const disclosure = () => container.querySelector<HTMLDetailsElement>('.overdue-payments')!;
  disclosure().open = true;
  rerender(budget('personal', 2));
  expect(disclosure().open).toBe(true);
  rerender(budget('family', 2));
  expect(disclosure().open).toBe(false);
});
it('respects a new focus during refresh and resets the event list for a different budget', () => {
  const rows = ['24', '25', '26', '27'].map((day) => ({
    id: day,
    title: 'Взнос ' + day,
    date: '2026-12-' + day,
    plannedCents: 50000,
    paidCents: 0,
  }));
  const budget = (profileId: string, refreshing = false) => (
    <>
      <button>Другое действие</button>
      <Situation
        {...base}
        fallback={refreshing ? [] : rows}
        refreshing={refreshing}
        view={{ ...base.view, profileId }}
      />
    </>
  );
  const { rerender } = render(budget('personal'));
  fireEvent.click(screen.getByRole('button', { name: 'Показать все (4)' }));
  screen.getByRole('button', { name: /Взнос 27/ }).focus();
  rerender(budget('personal', true));
  expect(screen.queryByText('Взнос 27')).toBeNull();
  const other = screen.getByRole('button', { name: 'Другое действие' });
  other.focus();
  rerender(budget('personal'));
  expect(screen.getByText('Взнос 27')).toBeTruthy();
  expect(document.activeElement).toBe(other);
  rerender(budget('family'));
  expect(screen.queryByText('Взнос 27')).toBeNull();
  expect(screen.getByRole('button', { name: 'Показать все (4)' })).toBeTruthy();
  expect(document.activeElement).toBe(other);
});
it('keeps deficit alerts and forecast access outside the folded forecast payments', () => {
  const projection = {
    scenarioBasis: { flows: [{ id: 'rent', title: 'Аренда' }], loans: [] },
    result: {
      days: [],
      endDate: '2027-01-31',
      occurrences: [
        { planId: 'rent', kind: 'expense', date: '2026-11-02', remainingCents: 15000 },
        { planId: 'rent', kind: 'expense', date: '2026-12-02', remainingCents: 10021 },
        { planId: 'paid', kind: 'expense', date: '2026-12-02', remainingCents: 0 },
        { planId: 'pay', kind: 'income', date: '2026-12-02', remainingCents: 60000 },
      ],
    },
  } as unknown as Props['projection'];
  const { container } = render(
    <Situation {...base} projection={projection} view={{ ...base.view, availableMinor: -100 }} />,
  );
  const status = screen.getByRole('status');
  expect(container.querySelector('.overdue-count')?.textContent).toBe('2');
  expect(status.querySelector('summary strong')?.textContent).toBe('250,21 ₽');
  expect(status.querySelectorAll('li time')).toHaveLength(2);
  expect(status.querySelector('p')?.textContent).toContain('Дефицит бюджета');
  expect(status.querySelector('details p')).toBeNull();
  expect(status.querySelectorAll('[data-view="cashflow"]')).toHaveLength(1);
  expect(status.querySelector(':scope > [data-view="cashflow"]')).toBeTruthy();
});
it('distinguishes reconciliation from server refresh', () => {
  render(<Situation {...base} review={{ revision: 1, reviewed_at: '2026-12-20T08:00:00Z' }} />);
  expect(screen.getByText(/С сервера/).textContent).toContain('данные изменились');
});
it('shows known deficit before generic unavailability', () => {
  render(<Situation {...base} view={{ ...base.view, availableMinor: -1 }} />);
  expect(screen.getByRole('status').className).toContain('red');
  expect(screen.getByText(/Дефицит бюджета/).textContent).toContain('0,01');
});
it('does not show limits for missing loan terms', () => {
  render(<Situation {...base} incomplete limit={{ margin: 10000 } as Props['limit']} />);
  expect(screen.getByText('Лимит недоступен')).toBeTruthy();
});
