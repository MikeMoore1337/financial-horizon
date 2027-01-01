import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { clearFinanceSpace, selectFinanceSpace } from '../../src/cloud/family-space.mjs';
import { FamilyActivity } from '../../src/react/FamilyActivity';
import { Privacy } from '../../src/react/Privacy';
import { validReport, type Report } from '../../src/react/family-report';

const ctx = { actor: 'a'.repeat(32), profile: '00000000-0000-4000-8000-000000000001', revision: 5 };
function sample(month = '2026-12'): Report {
  return {
    writable: true,
    revision: 5,
    etag: 'synthetic',
    pending: 0,
    purchases: [],
    members: [
      { id: ctx.actor, name: 'Вы' },
      { id: 'b'.repeat(32), name: 'Участник 2' },
    ],
    items: [
      {
        id: 'shop',
        day: month + '-01',
        author: 'Вы',
        kind: 'expense',
        reversed: false,
        amount: 400000,
        payerId: 'a',
        allocatedBy: 'Вы',
        allocations: { a: 200000, b: 200000 },
        note: 'Продукты',
      },
    ],
    totals: [
      { id: 'a', name: 'Вы', paid: 400000, part: 200000 },
      { id: 'b', name: 'Участник 2', paid: 0, part: 200000 },
    ],
    settlement: {
      month,
      profileId: ctx.profile,
      currency: 'RUB',
      itemCount: 1,
      state: 'ready',
      pairs: [{ payer: 'b', recipient: 'a', amount: 200000 }],
    },
  };
}

function pending(issue: 'unassigned' | 'linked' | 'payer' = 'unassigned') {
  const d = sample();
  for (let i = 0; i < 20; i++)
    d.items.push({
      id: String(i),
      day: '2026-12-01',
      kind: 'transfer',
      author: 'Вы',
      reversed: false,
    });
  d.items.push({
    id: 'missing',
    author: 'Участник 2',
    day: '2026-12-01',
    amount: 12345,
    kind: 'expense',
    note: 'Доставка',
    issue,
    reversed: false,
  });
  d.settlement = { ...d.settlement, state: 'incomplete', pairs: [], itemCount: d.items.length };
  d.pending = 12345;
  return d;
}

async function start(role = 'owner') {
  selectFinanceSpace(ctx.actor, { profile_id: ctx.profile, role, type: 'family' });
  const view = render(
    <>
      <Privacy />
      <FamilyActivity ctx={ctx} today="2026-12-20" />
    </>,
  );
  fireEvent.click(screen.getByText('Участники и общие расходы'));
  fireEvent.click(await screen.findByText('Показать расходы и историю'));
  return view;
}
afterEach(() => {
  cleanup();
  clearFinanceSpace();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('rejects invalid totals, IDs, periods, rows and inconsistent settlements', () => {
  expect(validReport(sample(), ctx, '2026-12')).toBe(true);
  for (const breakIt of [
    (d: Report) => d.settlement.pairs.pop(),
    (d: Report) => d.settlement.pairs.push(d.settlement.pairs[0]!),
    (d: Report) => d.settlement.pairs[0]!.amount--,
    (d: Report) => (d.settlement.pairs[0]!.recipient = 'b'),
    (d: Report) => (d.settlement.currency = 'USD'),
    (d: Report) => (d.settlement.profileId = 'other'),
    (d: Report) => (d.items[0]!.allocations = { a: 1 }),
    (d: Report) => (d.items[0]!.amount = 1.5),
    (d: Report) => (d.items[0]!.amount = 2 ** 53),
    (d: Report) => (d.items[0]!.payerId = ''),
    (d: Report) => (d.items[0]!.day = '2026-11-30'),
    (d: Report) => d.items.push(d.items[0]!),
    (d: Report) => (d.totals[1]!.id = 'a'),
    (d: Report) => (d.totals[1]!.name = 'Вы'),
    (d: Report) => d.totals[0]!.part++,
    (d: Report) => d.revision--,
    (d: Report) => d.pending++,
  ]) {
    const d = sample();
    breakIt(d);
    expect(validReport(d, ctx, '2026-12')).toBe(false);
  }
});

it('drops late months, masks the entire DOM, reloads on unmask and clears on logout', async () => {
  let finish!: (r: Response) => void;
  const fetcher = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<Response>((r) => {
        finish = r;
      }),
    )
    .mockImplementation(() => Promise.resolve(Response.json(sample('2026-11'))));
  vi.stubGlobal('fetch', fetcher);
  const view = await start();
  expect(screen.getByText('Загружаем расчёт…')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Месяц'), { target: { value: '11' } });
  fireEvent.click(await screen.findByText('Как рассчитано'));
  await act(async () => finish(Response.json(pending())));
  expect(screen.queryByText('Не все расходы распределены')).toBeNull();
  expect(screen.getByText('Вклад участников')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Скрыть суммы'));
  expect(view.container.innerHTML).not.toMatch(/Участник 2|₽|Продукты|<progress|Плательщик/);
  fireEvent.click(screen.getByLabelText('Показать суммы'));
  await screen.findByText('Как рассчитано');
  expect(fetcher).toHaveBeenCalledTimes(3);
  act(() => clearFinanceSpace());
  expect(view.container.innerHTML).not.toMatch(/Участник 2|₽|Продукты/);
});

it('fails closed on HTTP errors, conflicts and incomplete data, then retries', async () => {
  const fetcher = vi.fn();
  for (const response of [
    Response.json(sample()),
    new Response(null, { status: 500 }),
    new Response(null, { status: 409 }),
    Response.json({ ...sample(), settlement: null }),
    Response.json(sample()),
    new Response(null, { status: 403 }),
  ])
    fetcher.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', fetcher);
  const ui = await start();
  await screen.findByText('Как рассчитано');
  for (const message of [
    /Не удалось загрузить расчёт/,
    /Бюджет изменился/,
    /Недостаточно данных/,
  ]) {
    fireEvent.click(screen.getByText(/^(Обновить|Повторить)$/));
    await screen.findByText(message);
    expect(ui.container.innerHTML).not.toMatch(/Участник 2|₽|Продукты/);
  }
  fireEvent.click(screen.getByText('Повторить'));
  await screen.findByText('Как рассчитано');
  fireEvent.click(screen.getByText('Обновить'));
  await screen.findByText('Семейный бюджет недоступен.');
  expect(ui.container.innerHTML).not.toMatch(/Участник 2|₽|Продукты/);
});

it('surfaces incomplete records before confirmed totals and navigates to the right unfiltered page without saving', async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json(pending()));
  vi.stubGlobal('fetch', fetcher);
  await start();
  await screen.findByText('Не все расходы распределены');
  fireEvent.change(screen.getByLabelText('Автор'), { target: { value: 'Вы' } });
  fireEvent.click(screen.getByText('Проверить расходы'));
  expect(screen.queryByText('К получению')).toBeNull();
  expect(screen.getByText('Предыдущие')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByLabelText('Кто оплатил'));
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each([
  ['owner', 'linked'],
  ['viewer', 'unassigned'],
  ['owner', 'payer'],
] as const)('limits %s on %s to history', async (role, issue) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(pending(issue))));
  await start(role);
  if (issue === 'payer') await screen.findByText('Уточните, кто оплатил расход');
  fireEvent.click(await screen.findByText('Показать в истории'));
  await waitFor(() => expect(document.activeElement?.id).toBe('family-row-missing'));
  expect(screen.queryByText('Распределить')).toBeNull();
  expect(screen.queryByText('Компенсация не нужна')).toBeNull();
});

it('preserves the sign of a later refund and does not present an actual transfer', async () => {
  const d = sample();
  Object.assign(d.items[0]!, {
    kind: 'refund',
    amount: -120000,
    allocations: { a: -60000, b: -60000 },
  });
  d.totals[0]!.paid = -120000;
  d.totals.forEach((t) => {
    t.part = -60000;
  });
  d.settlement.pairs = [{ payer: 'a', recipient: 'b', amount: 60000 }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(d)));
  await start();
  await screen.findByText(/Возвраты учтены в месяце зачисления/);
  expect(screen.getByRole('listitem').textContent).toMatch(
    /Плательщик Вы → Получатель Участник 2 Сумма 600 ₽/,
  );
  expect(screen.getByText(/Деньги автоматически не переводятся/)).toBeTruthy();
});

it('refreshes changed membership while open and discards late results after hiding', async () => {
  const d = sample();
  const name = 'Бывший участник ' + 'А'.repeat(70);
  const max = Number.MAX_SAFE_INTEGER;
  Object.assign(d.items[0]!, { amount: max, allocations: { b: max } });
  Object.assign(d.totals[0]!, { paid: max, part: 0 });
  Object.assign(d.totals[1]!, { name, part: max });
  d.settlement.pairs[0]!.amount = max;
  d.members.pop();
  let end!: (r: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(sample()))
      .mockResolvedValueOnce(Response.json(d))
      .mockReturnValueOnce(
        new Promise<Response>((r) => {
          end = r;
        }),
      ),
  );
  const ui = await start();
  await screen.findByText('Как рассчитано');
  fireEvent(window, new Event('fh-family-members-changed'));
  await waitFor(() => expect(screen.getByRole('listitem').textContent).toContain(name));
  expect(screen.getByRole('listitem').textContent).toMatch(/90\s071\s992\s547\s409,91 ₽/);
  fireEvent.click(screen.getByText('Обновить'));
  fireEvent.click(screen.getByLabelText('Скрыть суммы'));
  await act(async () => end(Response.json(sample())));
  expect(ui.container.innerHTML).not.toMatch(/Участник 2|₽|Продукты|Бывший участник/);
});

it('keeps unsaved payer and shares on identical focus revalidation but clears them on rejection', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(pending()))
    .mockResolvedValueOnce(Response.json(pending()))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  await start();
  fireEvent.click(await screen.findByText('Проверить расходы'));
  const payer = screen.getByLabelText('Кто оплатил') as HTMLSelectElement;
  fireEvent.change(payer, { target: { value: ctx.actor } });
  const share = document.querySelector<HTMLInputElement>('input[name="' + ctx.actor + '"]')!;
  fireEvent.click(share);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(payer.isConnected && payer.value === ctx.actor && share.checked).toBe(true);
  fireEvent(window, new Event('focus'));
  await screen.findByText('Семейный бюджет недоступен.');
  expect(payer.isConnected).toBe(false);
});

it.each([false, true])(
  'explains only confirmed refunds in an incomplete report (mixed %s)',
  async (mixed) => {
    const d = sample();
    const bad = {
      id: 'bad',
      day: '2026-12-03',
      author: 'Вы',
      kind: 'refund',
      amount: -1000,
      reversed: false,
      issue: 'refund' as const,
    };
    d.items = [bad];
    if (mixed) {
      d.items.push({
        id: 'good',
        day: '2026-12-04',
        author: 'Вы',
        kind: 'refund',
        amount: -2000,
        reversed: false,
        payerId: 'a',
        allocatedBy: 'Вы',
        allocations: { a: -1000, b: -1000 },
      });
      d.totals[0]!.paid = -2000;
      d.totals.forEach((t) => {
        t.part = -1000;
      });
    } else d.totals = [];
    d.settlement = { ...d.settlement, state: 'incomplete', pairs: [], itemCount: d.items.length };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(d)));
    await start();
    await screen.findByText('Не удалось сверить возврат с покупкой');
    expect(screen.queryByText(/^Возвраты учтены/)).toBeNull();
    expect(!!screen.queryByText(/Подтверждённые возвраты учтены/)).toBe(mixed);
  },
);

it('retains the legacy contributions, history and authorised editor without deriving settlement IDs', async () => {
  const d = pending();
  const legacy = {
    ...d,
    settlement: undefined,
    totals: d.totals.map(({ name, paid, part }) => ({ name, paid, part })),
    items: d.items.map(({ allocations, payerId, issue, ...row }) =>
      allocations ? { ...row, payer: 'Вы', parts: { Вы: 200000, 'Участник 2': 200000 } } : row,
    ),
  };
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(legacy))
      .mockResolvedValueOnce(Response.json({ ...legacy, profileId: 'wrong' })),
  );
  await start();
  await screen.findByText('Взаиморасчёты пока недоступны');
  expect(screen.getByText('Вклад участников')).toBeTruthy();
  expect(screen.getByText('Продукты')).toBeTruthy();
  expect(screen.queryByText('Как рассчитано')).toBeNull();
  expect(screen.queryByRole('listitem')).toBeNull();
  fireEvent.click(screen.getByText('Следующие'));
  fireEvent.click(screen.getByText('Распределить'));
  expect(screen.getByLabelText('Кто оплатил')).toBeTruthy();
  fireEvent.click(screen.getByText('Обновить'));
  await screen.findByText(/Недостаточно данных/);
  expect(screen.queryByText('Вклад участников')).toBeNull();
});
