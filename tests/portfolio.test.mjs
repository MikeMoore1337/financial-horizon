import { comparePortfolio, allocate } from '../src/domain/loans/portfolio.ts';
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
