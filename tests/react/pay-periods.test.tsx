import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { emptyState, getMonthEvents } from '../../finance.js';
import {
  paydayPlan,
  relevantMonth,
  paymentAccounts,
  type PaydayNavigation,
} from '../../src/react/payday-model';
import { PaydayDashboard } from '../../src/react/PaydayDashboard';
import type { ReservesServerView } from '../../src/react/reserves-finance-gateway';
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

it('the detailed dashboard preserves the planned deficit across a partial payment and clears incomplete or unconfigured totals', () => {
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
  const summary = (state: unknown, month = '2026-12') => {
    const view = server(state);
    const plan = paydayPlan(
      view.planner,
      month,
      view.profileId,
      getMonthEvents(state, month),
      false,
    );
    return plan?.periods.length ? (
      <PaydayDashboard
        plan={plan}
        month={month}
        view={view}
        day="2026-12-30"
        desktop
        navigation={{}}
      />
    ) : null;
  };
  const { rerender } = render(summary(planner));
  const card = () => within(screen.getByRole('article'));
  expect(card().getByText(/−1\s?000 ₽/)).toBeTruthy();
  expect(card().getAllByText(/6\s?000 ₽/)).toHaveLength(2);
  const paid = {
    ...planner,
    settlements: [{ entryId: 'x', occurrence: '2027-01', date: '2026-12-31', amountCents: 90000 }],
  };
  rerender(summary(paid));
  expect(card().getByText(/−1\s?000 ₽/)).toBeTruthy();
  expect(card().getByText(/6\s?000 ₽/)).toBeTruthy();
  expect(card().getByText(/5\s?100 ₽/)).toBeTruthy();
  expect(card().getByText(/Ещё 1\s?500 ₽/)).toBeTruthy();
  rerender(summary(paid, '2027-01'));
  expect(card().getAllByText(/5\s?000 ₽/)).toHaveLength(2);
  expect(card().getAllByText(/^0 ₽$/)).toHaveLength(2);
  expect(card().getByText('На эту выплату ничего не назначено')).toBeTruthy();
  rerender(summary({ ...paid, missing: true }));
  expect(screen.queryByRole('region')).toBeNull();
  rerender(summary(emptyState()));
  expect(screen.queryByRole('region')).toBeNull();
});

function server(planner: unknown, profileId = 'profile') {
  return {
    planner,
    profileId,
    revision: 16,
    accounts: [],
    reserves: [],
    ledger: { paymentLinks: [], postings: [] },
  } as unknown as ReservesServerView;
}
const income = {
  id: 'dec',
  title: 'Аванс',
  kind: 'income',
  recurrence: 'monthly',
  date: '2026-12-30',
  amountCents: 2000000,
  note,
};
const bill = {
  id: 'a',
  title: 'Связь',
  category: 'Связь',
  kind: 'expense',
  recurrence: 'once',
  date: '2027-01-10',
  amountCents: 240000,
  note,
};
it('selects the preceding payday, keeps the exact manual choice on refresh and scopes it to one profile', () => {
  const planner = {
    ...emptyState(),
    entries: [
      {
        ...income,
        id: 'salary',
        title: 'Зарплата',
        date: '2026-12-15',
        note: 'Расчётный период: Зарплата',
      },
      income,
      bill,
      { ...bill, id: 'b', date: '2027-01-11' },
    ],
  };
  const navigation: PaydayNavigation = {};
  const dashboard = (id: string) => {
    const view = server(planner, id);
    const month = relevantMonth(view.planner, '2027-01-05');
    expect(month).toBe('2026-12');
    expect(relevantMonth(view.planner, '2027-01-15')).toBe('2027-01');
    const plan = paydayPlan(view.planner, month, id, getMonthEvents(planner, month), false)!;
    return (
      <PaydayDashboard
        key={id}
        {...{ view, month, navigation, plan }}
        day="2027-01-05"
        desktop={false}
      />
    );
  };
  const { rerender } = render(dashboard('one'));
  const row = (date: string) =>
    screen.getByRole('button', { name: new RegExp('Связь.*Срок ' + date) });
  expect(row('10.01.2027').dataset.plan).toBe('a');
  expect(row('11.01.2027').dataset.plan).toBe('b');
  expect(row('11.01.2027').dataset.occurrence).toBe('2027-01-11');
  fireEvent.click(screen.getByRole('button', { name: /Зарплата · 15 декабря/ }));
  rerender(dashboard('one'));
  expect(screen.getByRole('article').getAttribute('aria-label')).toMatch(/Зарплата/);
  rerender(dashboard('two'));
  expect(row('10.01.2027').dataset.profile).toBe('two');
  expect(screen.getByText('Получение не подтверждено')).toBeTruthy();
});
it('keeps same-type paydays distinct, excludes unassigned extra income and distinguishes missing data', () => {
  const state = {
    ...emptyState(),
    entries: [
      income,
      { ...income, id: 'second', date: '2026-12-31', title: 'Проект' },
      { ...income, id: 'bonus', note: '', title: 'Премия' },
      bill,
    ],
  };
  const view = server(state);
  const events = getMonthEvents(state, '2026-12');
  const plan = paydayPlan(view.planner, '2026-12', 'profile', events, false)!;
  expect(plan.periods).toHaveLength(2);
  expect(plan.extras.map((e) => e.title)).toEqual(['Премия']);
  expect(paydayPlan(view.planner, '2026-12', 'profile', events, true)).toBeNull();
  expect(
    paydayPlan(server(emptyState()).planner, '2026-12', 'profile', [], false)?.periods,
  ).toEqual([]);
  render(
    <PaydayDashboard
      plan={plan}
      month="2026-12"
      view={view}
      day="2026-12-30"
      desktop={false}
      navigation={{}}
    />,
  );
  const picker = screen.getByRole('combobox');
  expect(within(picker).getAllByRole('option')).toHaveLength(3);
  fireEvent.change(picker, { target: { value: 'all' } });
  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(screen.getByText(/Премия/)).toBeTruthy();
  expect(screen.getByText('Ожидается', { selector: '.pay-income span' })).toBeTruthy();
});
it('keeps upcoming expenses in the feed until a payday dashboard exists', () => {
  const state = {
    ...emptyState(),
    entries: [{ ...bill, note: note + '\nРасчётный период: Зарплата' }],
  };
  const events = getMonthEvents(state, '2027-01');
  const plan = paydayPlan(server(state).planner, '2027-01', 'profile', events, false)!;
  expect(plan.configured).toBe(false);
  expect(plan.other?.assignments).toHaveLength(1);
  expect(plan.assigned.size).toBe(0);
});

it('never reuses a known account or reserve from a different weekly occurrence', () => {
  const view = server({
    ...emptyState(),
    settlements: [{ id: 'p', entryId: 'a', exactDate: '2027-01-10', occurrence: '2027-01' }],
  });
  const account = paymentAccounts({
    ...view,
    accounts: [
      { id: '1', name: 'Карта' },
      { id: '2', name: 'Вторая' },
    ],
    ledger: {
      postings: [{ transactionId: 't', signedMinor: -200, accountId: '1' }],
      paymentLinks: [{ transactionId: 't', settlementId: 'p' }],
    },
    reserves: [
      { obligationId: 'a', id: 'r', accountId: '2', source: { currentDueDate: '2027-01-17' } },
    ],
  } as unknown as ReservesServerView);
  const event = {
    ...bill,
    source: 'entry',
    key: 'k',
    plannedCents: 500,
    settledCents: 200,
    unpaidCents: 300,
  };
  expect(account(event).label).toBe('Карта');
  expect(account(event).account).toBe('1');
  expect(account({ ...event, date: '2027-01-17' }).account).toBe('2');
  expect(account({ ...event, date: '2027-01-24' }).account).toBeUndefined();
  expect(account({ ...event, date: '2027-01-17' }).reserve?.id).toBe('r');
  expect(account({ ...event, date: '2027-01-24' }).label).toBe('Счёт не указан');
});
