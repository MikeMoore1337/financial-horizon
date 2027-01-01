import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getMonthEvents } from '../../finance.js';
import * as api from '../../src/react/Automation';
import { PaydayRules, type Panel } from '../../src/react/PaydayRules';
import { paydayPlan } from '../../src/react/payday-model';
import type { ReservesServerView } from '../../src/react/reserves-finance-gateway';
import type { Options } from '../../src/react/distribution-model';
import type { useDistribution } from '../../src/react/Distribution';

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(mode: Panel['mode'], stale = false) {
  function entry(
    id: string,
    title: string,
    kind: string,
    date: string,
    amountCents: number,
    period: string,
  ) {
    return {
      id,
      title,
      kind,
      date,
      amountCents,
      recurrence: 'monthly',
      category: '',
      note: 'Расчётный период: ' + period,
    };
  }
  const planner = {
    entries: [
      entry('salary', 'Работа', 'income', '2027-04-15', 2000000, 'Зарплата'),
      entry('advance', 'Аванс', 'income', '2027-04-30', 1000000, 'Аванс'),
      entry('bill', 'Страхование', 'expense', '2027-04-22', 1600000, 'Зарплата'),
    ],
    settlements: [],
    loans: [],
    loanPayments: [],
  };
  const view = {
    planner,
    ledger: { paymentLinks: [], postings: [] },
    profileId: 'p',
    revision: 4,
  } as unknown as ReservesServerView;
  const options: Options = {
    version: 1,
    paydayVersion: 4,
    revision: 4,
    etag: 'verified',
    writable: true,
    events: [],
    goals: [],
    reserves: [],
    matches: [],
    configs: [],
    accounts: ['a', 'b'].map((id) => ({ id, name: 'Дебетовая', available: 0 })),
  };
  const p = paydayPlan(
    view.planner,
    '2027-04',
    'p',
    getMonthEvents(view.planner, '2027-04'),
    false,
    options,
  )!.periods[0]!;
  const panel: Panel = { p, mode, row: p.assignments[0]!, revision: stale ? 3 : 4 };
  const send = vi.fn().mockResolvedValue(true);
  const close = vi.fn();
  const ctl = { send, reload: vi.fn() } as unknown as ReturnType<typeof useDistribution>;
  const preview = vi.spyOn(api, 'automate').mockImplementation(
    async (_ctx, draft) =>
      new Response(
        JSON.stringify({
          ...draft,
          revision: 5,
          preview: 'digest',
          late: true,
          remaining: 1600000,
          original: ['salary', p.date],
        }),
      ),
  );
  render(
    <PaydayRules
      {...{ panel, view, options, ctl, close }}
      actor="actor"
      day="2027-04-15"
      open={vi.fn()}
    />,
  );
  return { send, preview, close, ctl };
}

it('#386 requires explicit acknowledgment for a one-off late move and binds the preview', async () => {
  const { send, preview } = setup('move');
  const accept = await screen.findByLabelText(/Понимаю риск/);
  const confirm = screen.getByRole('button', { name: 'Подтвердить перенос' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(preview).toHaveBeenCalledWith(
    expect.objectContaining({ revision: 4 }),
    expect.objectContaining({
      action: 'paydayPreview',
      kind: 'move',
      date: '2027-04-22',
      target: ['advance', '2027-04-30'],
    }),
  );
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(accept);
  fireEvent.click(confirm);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![1]).toMatchObject({
    kind: 'move',
    action: 'paydayChange',
    acceptLate: true,
    preview: 'digest',
  });
});

it('#387 separates a partial receipt, the available balance and an unchanged plan', async () => {
  const { send } = setup('income');
  expect(screen.getAllByRole('option', { name: /Дебетовая · №/ })).toHaveLength(2);
  fireEvent.change(screen.getByLabelText('Счёт зачисления'), { target: { value: 'a' } });
  fireEvent.change(screen.getByLabelText(/Получено сейчас/), { target: { value: '13000' } });
  expect(screen.getByText(/Нехватка сейчас/).textContent).toMatch(/16\s?000.*3\s?000/);
  expect(screen.getByText(/Остаток по плану/).textContent).toMatch(/4\s?000/);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Подтвердить зачисление' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![1]).toMatchObject({
    kind: 'receipt',
    operation: 'record',
    amount: 1300000,
    account: 'a',
  });
});

it('#385 does not submit a stale revision', () => {
  const { send, preview, ctl, close } = setup('rule', true);
  expect(screen.getByRole('alert').textContent).toContain('Бюджет изменился');
  fireEvent.click(screen.getByRole('button', { name: 'Сверить данные' }));
  expect(ctl.reload).toHaveBeenCalled();
  expect(close).toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
