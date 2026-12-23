import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contributions,
  capitalSeries,
  forecastData,
  limitOutlook,
  monthEnd,
} from '../src/domain/analytics/insights.ts';
import { distribute } from '../src/domain/portions.ts';
import { buildAnalyticsReport } from '../src/domain/analytics/engine.ts';
function report(values) {
  return {
    totals: { expenseMinor: values.reduce((n, x) => n + x, 0) },
    categories: values.map((expenseMinor, i) => ({
      categoryId: i ? String(i) : null,
      name: String(i),
      expenseMinor,
      hasActual: !!expenseMinor,
    })),
  };
}
test('P4 exact positive, negative, zero and absent bases', () => {
  const a = report([3000000, 0, 1000000, 1000000, 5000000]),
    b = report([3800000, 700000, 1500000, 850000, 5000000]);
  assert.equal(contributions(a, b).delta, 1850000);
  assert.equal(contributions(b, a).delta, -1850000);
  assert.equal(contributions(a, a).delta, 0);
  assert.equal(contributions(report([]), b).delta, 11850000);
  assert.equal(contributions(a, b).rows[1].state, 'Новая');
  assert.equal(contributions(b, a).rows[1].state, 'Исчезла');
  assert.throws(() => contributions(a, { ...b, totals: { expenseMinor: 1 } }));
});
test('P4 split and cross-month compensation preserve totals and archived categories', () => {
  const transactions = distribute(
    [
      { id: 't', kind: 'expense', date: '2024-02-29', signedMinor: -200 },
      {
        id: 'r',
        kind: 'reversal',
        date: '2024-03-01',
        signedMinor: 200,
        reversedTransactionId: 't',
      },
      { id: 'x', kind: 'transfer', date: '2024-03-01', signedMinor: 0 },
    ],
    {
      t: [
        { category: 'a', amount: 150 },
        { category: 'b', amount: 50 },
      ],
    },
  );
  const run = (from, name) =>
    buildAnalyticsReport({
      from,
      to: from,
      transactions,
      categories: [
        { id: 'a', name, archived: true },
        { id: 'b', name: 'B' },
      ],
    });
  const r = contributions(run('2024-02-29', 'A'), run('2024-03-01', 'N'));
  assert.deepEqual(
    r.rows.map((x) => x.change),
    [-300, -100],
  );
  assert.equal(r.rows[0].name, 'N');
  assert.equal(r.delta, -400);
});
test('P4 outlook, boundaries, risk and partial obligations', () => {
  const calc = (l, f, k, s, d = 16) => limitOutlook(f, k, l, s, d);
  const r = calc(3000000, 2100000, 350000, [900000, 1200000, 1500000]);
  assert.equal(r.projected, 3650000);
  assert.equal(r.over, 650000);
  assert.equal(calc(9000, 5000, 0, [1000, 3500, 5000]).status, 'Есть риск превышения');
  assert.equal(calc(null, 0, 0, []).over, null);
  assert.equal(calc(0, 0, 0, [], 0).over, 0);
  assert.equal(calc(0, 1, 0, []).over, 1);
  assert.equal(calc(100, 50, 50, [], 0).over, 0);
  assert.equal(calc(50, 50, 1, []).over, 1);
  assert.equal(calc(50, 50, 0, [100]).projected, null);
  assert.equal(calc(50, 50, 0, [0, 0, 0]).status, 'Ровно в пределах лимита');
  assert.equal(monthEnd('2024-02'), '2024-02-29');
  assert.equal(monthEnd('2025-02'), '2025-02-28');
});
test('P4 variable remainder excludes payments and exceptional current spending', () => {
  const make = (occurredOn, n, kind = 'expense') => ({
    occurredOn,
    kind,
    id: occurredOn,
    categoryId: 'a',
    signedMinor: -n,
    status: 'confirmed',
  });
  const rows = [
    make('2023-08-15', 1),
    make('2023-10-25', 1600),
    make('2023-11-25', 1500),
    make('2023-12-25', 1600),
    make('2023-12-30', 50000, 'payment'),
    make('2024-01-03', 1000000),
  ];
  const data = forecastData(rows, '2024-01-15').get('a');
  assert.deepEqual(data, { samples: [1600, 1600, 1600], fact: 1000000 });
  assert.equal(forecastData(rows, '2024-01-31').days, 0);
});
test('P4 capital uses only dated cash, archived accounts, no artificial historical opening', () => {
  const a = [
    { id: 'a', openingMinor: 40000000, name: 'A' },
    { id: 'b', openingMinor: 0, name: 'B', archived: true },
  ];
  const p = (date, signedMinor, accountId = 'a') => ({ accountId, date, signedMinor });
  const history = capitalSeries(
    a,
    [
      p('2026-10-10', -100),
      p('2026-10-10', 100, 'b'),
      p('2026-11-15', 5000000),
      p('2026-12-01', 5000000),
      p('2026-12-30', -500000),
    ],
    '2026-12-15',
    4,
  );
  assert.deepEqual(
    history.map((x) => x.assets),
    [null, 40000000, 45000000, 50000000],
  );
  assert.deepEqual(
    history.slice(1).map((x, i) => x.assets - [70000000, 65000000, 60000000][i]),
    [-30000000, -20000000, -10000000],
  );
  assert.equal(45000000 - 55000000, 50000000 - 60000000);
  assert.equal(44500000 - 55000000, -10500000);
});
test('P4 multi-year 12000 postings stay exact', () => {
  const rows = Array.from({ length: 12000 }, (_, i) => ({
    date: new Date(Date.UTC(2022, 0, 1 + (i % 1000))).toISOString().slice(0, 10),
    accountId: 'a',
    signedMinor: 1,
  }));
  assert.equal(
    capitalSeries([{ id: 'a', name: 'a', openingMinor: 0 }], rows, '2026-12-23', 60).at(-1).assets,
    12000,
  );
});

test('P4 old transfers and unrelated categories do not establish history', () => {
  const rows = [
    { id: 'a', kind: 'transfer', occurredOn: '2023-01-01', signedMinor: 0, status: 'confirmed' },
    {
      id: 'b',
      kind: 'expense',
      occurredOn: '2026-12-04',
      categoryId: 'food',
      signedMinor: -200,
      status: 'confirmed',
    },
  ];
  assert.deepEqual(forecastData(rows, '2026-12-15').get('food').samples, []);
});
