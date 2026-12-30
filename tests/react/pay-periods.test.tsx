import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { emptyState } from '../../finance.js';
import { payPeriodSummary, projectPayPeriods } from '../../src/domain/planner/pay-periods.mjs';
import { PeriodBudget } from '../../src/react/Overview';
import { formatSummaryMinor } from '../../src/react/accounts-view-model';
import { PlannerRecords } from '../../src/react/PlannerRecords';

afterEach(cleanup);

const note = 'Расчётный период: Аванс\nКомментарий: оставить без изменений';
const expense = {
  id: 'item',
  kind: 'obligation',
  entity_revision: 3,
  data: {
    direction: 'expense',
    title: 'Проверка',
    amount_minor: 240000,
    starts_on: '2027-01-10',
    timezone: 'UTC',
    recurrence_unit: 'none',
    recurrence_every: 1,
    deleted_at: null,
    category: null,
    note,
  },
};

it.each([
  note,
  'Комментарий: тест\r\nРасчётный период: Аванс\r\n',
  note + '\nРасчётный период: Зарплата',
])('amount-only edits preserve the original note and revision (%s)', async (text) => {
  const onCommand = vi.fn().mockResolvedValue(undefined);
  render(
    <PlannerRecords
      profileId="A"
      revision={7}
      currentDate="2026-12-30"
      writable
      accountOnly
      entities={[{ ...expense, data: { ...expense.data, note: text } }]}
      onCommand={onCommand}
    />,
  );
  fireEvent.click(screen.getByText('Изменить запись'));
  const form = within(screen.getByRole('form', { name: 'Редактор планировщика' }));
  expect((form.getByLabelText('Расчётный период') as HTMLSelectElement).value).toBe(
    text.includes('Зарплата') ? '' : 'Аванс',
  );
  fireEvent.change(form.getByLabelText('Сумма, ₽'), { target: { value: '2700' } });
  fireEvent.click(form.getByRole('button', { name: 'Сохранить' }));
  await screen.findByText('Изменить запись');
  expect(onCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      base_revision: 7,
      expected_entity_revisions: { item: 3 },
      payload: expect.objectContaining({
        id: 'item',
        note: text,
        starts_on: '2027-01-10',
        amount_minor: 270000,
      }),
    }),
  );
});

it('a changed revision or read-only profile cannot save an old assignment', () => {
  const onCommand = vi.fn();
  const props = {
    profileId: 'A',
    revision: 7,
    currentDate: '2026-12-30',
    writable: true,
    accountOnly: true,
    entities: [expense],
    onCommand,
  };
  const { rerender } = render(<PlannerRecords {...props} />);
  fireEvent.click(screen.getByText('Изменить запись'));
  rerender(<PlannerRecords {...props} revision={8} />);
  fireEvent.submit(screen.getByRole('form'));
  rerender(<PlannerRecords {...props} writable={false} profileId="B" entities={[]} />);
  expect(screen.queryByText('Изменить запись')).toBeNull();
  expect(onCommand).not.toHaveBeenCalled();
});

it('summary preserves the planned deficit across a partial payment and clears incomplete or unconfigured totals', () => {
  const planner = {
    ...emptyState(),
    entries: [
      {
        id: 'in',
        title: 'Доход',
        kind: 'income',
        recurrence: 'monthly',
        date: '2026-12-30',
        amountCents: 500000,
        note,
      },
      {
        id: 'x',
        title: 'Первый',
        kind: 'expense',
        recurrence: 'once',
        date: '2027-01-10',
        amountCents: 240000,
        note,
      },
      {
        id: 'y',
        title: 'Второй',
        kind: 'expense',
        recurrence: 'once',
        date: '2027-01-11',
        amountCents: 360000,
        note,
      },
    ],
  };
  const summary = (state: unknown, month = '2026-12') => (
    <PeriodBudget
      rubles={formatSummaryMinor}
      payPeriods={payPeriodSummary(projectPayPeriods(state, month, 'profile'))}
    />
  );
  const { rerender } = render(summary(planner));
  const text = () => screen.getByRole('region', { name: 'Бюджет по поступлениям' }).textContent;
  expect(text()).toMatch(/Аванс[−-]1\s?000 ₽.*План:\s*6\s?000 ₽/);
  const before = text();
  const paid = {
    ...planner,
    settlements: [{ entryId: 'x', occurrence: '2027-01', date: '2026-12-31', amountCents: 90000 }],
  };
  rerender(summary(paid));
  expect(text()).toBe(before);
  rerender(summary(paid, '2027-01'));
  expect(text()).toMatch(/Аванс5\s?000 ₽.*План:\s*0 ₽/);
  rerender(summary({ ...paid, missing: true }));
  expect(screen.queryByRole('region')).toBeNull();
  rerender(summary(emptyState()));
  expect(screen.queryByRole('region')).toBeNull();
});
