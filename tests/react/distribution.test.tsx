import { it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { distribution, type Options, sum } from '../../src/react/distribution-model';
import { Distribution, type useDistribution } from '../../src/react/Distribution';
import type { Payday, paymentAccounts } from '../../src/react/payday-model';
import type { ReservesServerView } from '../../src/react/reserves-finance-gateway';
afterEach(cleanup);
function example() {
  const p: Payday = {
    id: 'a',
    key: 'advance',
    name: 'Аванс',
    date: '2026-12-30',
    expenseCents: 600000,
    netCents: 1400000,
    incomeCents: 2000000,
    receivedCents: 2000000,
    unpaidCents: 600000,
    assignments: [240000, 360000].map((n, i) => ({
      key: String(i),
      id: String(i),
      date: '2027-01-1' + i,
      title: 'Связь',
      category: '',
      source: 'entry',
      plannedCents: n,
      unpaidCents: n,
      settledCents: 0,
    })),
  };
  const o: Options = {
    version: 1,
    writable: true,
    revision: 1,
    etag: 'x',
    accounts: ['a', 'b', 'c'].map((id) => ({ id, name: id, available: 400000 })),
    events: [],
    goals: [],
    matches: [],
    configs: p.assignments.map((e) => ({
      id: e.id,
      date: e.date,
      method: 'transfer',
      source: 'a',
      account: 'b',
      payday: ['a', '2026-12-30'],
      receiving: 'a',
    })),
    reserves: [
      { id: 'one', amount: 120000, plan: '0', date: '2027-01-10' },
      { id: 'other', amount: 190000, plan: '0', date: '2027-02-10' },
    ],
  };
  return { p, o };
}
it('groups exact dates, spends capacity once and keeps payment and funding independent', () => {
  const { p, o } = example();
  expect(distribution(p, o).transfers).toMatchObject([{ amount: 480000, shortfall: 80000 }]);
  o.configs[1]!.account = 'c';
  expect(distribution(p, o).transfers.map((t) => t.available)).toEqual([400000, 280000]);
  o.configs[1]!.source = 'b';
  expect(distribution(p, o).transfers.map((t) => t.available)).toEqual([400000, 400000]);
  o.configs[0]!.method = 'pay';
  o.configs[1]!.source = 'a';
  o.configs[0]!.account = 'a';
  o.accounts[0]!.available = -1;
  expect(distribution(p, o).transfers).toMatchObject([{ shortfall: 360000 }]);
  o.configs[1]!.method = 'save';
  expect(distribution(p, o).transfers).toHaveLength(0);
});
it('separates excess from coverage after a plan correction without releasing funds', () => {
  const { p, o } = example();
  o.reserves[0]!.amount = 241001;
  const d = distribution(p, o);
  expect(d.rows[0]).toMatchObject({ prepared: 240000, excess: 1001, need: 0 });
  expect(d.transfers[0]!.amount).toBe(360000);
  expect(o.reserves[0]!.amount).toBe(241001);
});
it('never offers an additional transfer for a conflicting periodic schedule', () => {
  const { p, o } = example();
  o.reserves[0]!.target = 250000;
  expect(distribution(p, o).transfers[0]!.amount).toBe(360000);
  o.configs[0]!.reserve = 'one';
  o.reserves[0]!.date = '2027-01-11';
  const d = distribution(p, o);
  expect(d.rows[0]).toMatchObject({ prepared: 0, mismatch: true });
  expect(d.transfers[0]!.amount).toBe(360000);
});
it('conserves every kopeck across partial preparations and payments', () => {
  const { p, o } = example();
  for (let i = 0; i < 500; i++) {
    const r = p.assignments[0]!,
      funded = (i * 4901) % 240001,
      paid = (i * 137) % (funded + 1);
    o.reserves[0]!.amount = funded - paid;
    r.settledCents = paid;
    r.unpaidCents = r.plannedCents - paid;
    const d = distribution(p, o);
    expect(d.prepared + d.paid + d.left).toBe(p.expenseCents);
    expect(sum(d.transfers.map((g) => sum(g.parts.map((x) => x.need))))).toBe(d.left);
  }
  expect(() => sum([Number.MAX_SAFE_INTEGER, 1])).toThrow();
});
it('shows compact B+ progress from the verified view and masks it in privacy mode', () => {
  const { p, o } = example();
  const ui = (
    <Distribution
      p={p}
      view={{ revision: 1 } as ReservesServerView}
      day="2026-12-30"
      options={o}
      controller={{ openPayday: vi.fn() } as unknown as ReturnType<typeof useDistribution>}
      account={vi.fn() as ReturnType<typeof paymentAccounts>}
    />
  );
  const a = render(ui);
  expect(screen.getByRole('progressbar').getAttribute('value')).toBe('120000');
  expect(screen.getByRole('button').textContent).toMatch(/4\s?800/);
  a.unmount();
  document.body.dataset.privateMoney = 'true';
  try {
    render(ui);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('button').textContent).not.toContain('₽');
  } finally {
    delete document.body.dataset.privateMoney;
  }
});
