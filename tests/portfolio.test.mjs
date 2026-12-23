import { comparePortfolio, allocate, compareResponsive } from '../src/domain/loans/portfolio.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
const loans = [50000000, 15000000, 8000000].map((principalCents, i) => ({
  name: 'ABC'[i],
  id: 'ABC'[i],
  events: [],
  terms: {
    principalCents,
    paymentCents: [2700000, 800000, 400000][i],
    annualRateMicroPercent: [24, 16, 12][i] * 1e6,
    startDate: '2026-12-15',
    firstDueDate: '2027-01-15',
    termMonths: [24, 22, 23][i],
    dayCount: '30E/360',
    rounding: 'HALF_UP',
    scheduleType: 'annuity',
    maxExtensionMonths: 0,
  },
}));
const o = {
  today: '2026-12-15',
  start: '2027-01-15',
  once: false,
  reuse: true,
  manual: [1000000, 1000000, 1000000],
  extra: 3000000,
};
test('P4 independent Decimal reference, no writes', () => {
  const before = structuredClone(loans);
  const rows = comparePortfolio(loans, o);
  assert.deepEqual(
    rows.map((x) => x.interest),
    [16430428, 8010432, 9151476, 8484259, 8907233],
  );
  assert.deepEqual(
    rows.map((x) => x.history[0].payments),
    [[0, 0, 0], [3000000, 0, 0], [0, 0, 3000000], [2058823, 613811, 327366], o.manual],
  );
  assert.deepEqual(
    rows.map((x) => x.last),
    ['2028-12-15', ...Array(4).fill('2027-12-15')],
  );
  assert.deepEqual(loans, before);
});
test('P4 validation, zero and excessive budget', () => {
  assert.throws(() => comparePortfolio([], o));
  assert.throws(() => comparePortfolio(loans, { ...o, extra: 1 }));
  const rows = comparePortfolio(loans, { ...o, reuse: false, manual: [0, 0, 0], extra: 0 });
  assert.ok(rows.every((x) => x.total === rows[0].total));
  assert.equal(
    comparePortfolio(loans, { ...o, extra: 100000000, once: true })[1].history.length,
    1,
  );
});
test('stable ties and proportional remainder', () => {
  const items = ['c', 'a', 'b'].map((id) => ({ id, rate: 0, balance: 3, cap: 3 }));
  for (const m of [1, 2, 3]) assert.deepEqual(allocate(m, items, 1, 0, []), [0, 1, 0]);
});

test('P4 partial first month does not reuse an instalment already paid', async () => {
  const input = [5, 25].map((day, i) => ({
    name: 'AB'[i],
    id: 'AB'[i],
    terms: {
      ...loans[0].terms,
      startDate: '2026-12-01',
      firstDueDate: i ? '2027-01-25' : '2027-01-05',
      annualRateMicroPercent: 0,
      paymentCents: 10000,
      principalCents: 100000,
      termMonths: 10,
    },
    events: i
      ? []
      : [
          {
            type: 'payment',
            id: 'paid',
            paymentKind: 'regular',
            date: '2027-01-05',
            amountCents: 10000,
          },
        ],
  }));
  const options = { ...o, today: '2027-01-15', start: '2027-01-25', extra: 0, manual: [0, 0] };
  const results = comparePortfolio(input, options);
  for (const r of results) {
    assert.equal(r.history[0].out, 10000);
    assert.equal(r.history[0].released, 0);
    assert.notEqual(r.drop, options.start);
  }
  const ctrl = new AbortController();
  assert.deepEqual(await compareResponsive(input, options, ctrl.signal), results);
  ctrl.abort();
  assert.equal(await compareResponsive(input, options, ctrl.signal), null);
});
test('P4 one loan, early settlement, interest-free, unchanged plan', () => {
  const input = [
    {
      ...loans[0],
      terms: {
        ...loans[0].terms,
        annualRateMicroPercent: 0,
        principalCents: 10001,
        paymentCents: 5000,
      },
    },
  ];
  const rows = comparePortfolio(input, {
    ...o,
    extra: 5001,
    manual: [5001],
    once: true,
    reuse: false,
  });
  assert.equal(rows[0].history.at(-1).out, 1);
  for (const r of rows.slice(1)) {
    assert.equal(r.total, 10001);
    assert.equal(r.interest, 0);
    assert.equal(r.history.length, 1);
  }
});
