import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, getMonthEvents, expectedMonthEvents } from '../finance.js';
import { projectPayPeriods, withPayPeriod } from '../src/domain/planner/pay-periods.mjs';
import { effective } from '../src/domain/planner/payday-rules.ts';
import { distribution } from '../src/react/distribution-model.ts';
import { funding } from '../src/react/payday-funding.ts';

const row = (id, date, amountCents, period, kind = 'expense') => ({
  id,
  title: id,
  kind,
  date,
  amountCents,
  note: withPayPeriod('', period),
  recurrence: 'monthly',
  payday: [],
});
const original = ['advance', '2027-03-30'],
  target = ['salary', '2027-04-15'];
const rule = {
  id: 'bill',
  date: '2027-04-22',
  kind: 'rule',
  active: true,
  revision: 1,
  target: original,
  method: 'pay',
  source: 'card',
  receiving: 'card',
  account: 'card',
};
const move = { ...rule, kind: 'move', revision: 2, original, target };
function scenario() {
  const p = emptyState();
  const advance = row('advance', original[1], 1200000, 'Аванс', 'income');
  const salary = row('salary', target[1], 2000000, 'Зарплата', 'income');
  const bill = row('bill', rule.date, 180000, 'Аванс');
  bill.payday.push(rule);
  p.entries = [advance, salary, bill];
  const month = (m) => projectPayPeriods(p, m, 'scope');
  const on = ([id, day]) => month(day.slice(0, 7)).find((x) => x.id === id && x.date === day);
  return { p, bill, advance, salary, month, on };
}
test('#386 explicit source, version intervals, exceptions and return survive repeated reads', () => {
  const { p, bill, on } = scenario();
  assert.equal(on(original).netCents, 1020000);
  bill.payday.push(move);
  assert.equal(on(original).netCents, 1200000);
  assert.equal(on(target).assignments[0].date, rule.date);
  assert.equal(on(['advance', '2027-04-30']).assignments[0].date, '2027-05-22');
  bill.payday.push({ ...move, date: '2027-06-22', target: ['salary', '2027-05-15'], revision: 3 });
  bill.payday.push({ ...move, active: false, revision: 4 });
  assert.equal(on(original).netCents, 1020000);
  bill.payday.push({ ...rule, target, revision: 5 });
  const state = structuredClone(p);
  assert.deepEqual(
    on(['salary', '2027-05-15']).assignments.map((x) => x.date),
    ['2027-05-22', '2027-06-22'],
  );
  assert.equal(on(['salary', '2027-06-15']).assignments.length, 0);
  assert.deepEqual(p, state);
  bill.payday.push({ ...rule, date: '2027-07-22', active: false, revision: 6 });
  assert.equal(effective(bill, 'rule', '2027-07-22'), undefined);
  assert.equal(effective(bill, 'rule', '2027-05-22').revision, 5);
});
test('#386 all protected amounts to the ruble and kopeck boundaries conserve every assigned cent', () => {
  const { bill, on } = scenario();
  for (const fixed of [...Array.from({ length: 1800 }, (_, i) => i * 100), 1, 99, 179999]) {
    bill.payday[1] = { ...move, fixed };
    const a = on(original),
      s = on(target);
    assert.equal(a.expenseCents, fixed);
    assert.equal(s.expenseCents, 180000 - fixed);
    assert.equal(a.netCents + s.netCents, 3020000);
    for (const x of [...a.assignments, ...s.assignments]) {
      assert.equal(x.date, rule.date);
      assert.equal(x.id, 'bill');
    }
  }
});
test('#385 multiple same-name sources, multi-month and annual anchors, end and missing income', () => {
  const { p, advance, bill, on, month } = scenario();
  p.entries.push({ ...advance, id: 'same' });
  for (const m of [
    '2027-12-30',
    '2028-01-30',
    '2028-02-29',
    '2028-03-30',
    '2029-02-28',
    '2029-03-30',
  ]) {
    const a = on(['advance', m]);
    assert.equal(a.assignments.length, 1);
    assert.equal(on(['same', m]).assignments.length, 0);
  }
  bill.recurrenceEvery = 3;
  assert.equal(on(['advance', '2027-04-30']).assignments.length, 0);
  assert.equal(on(['advance', '2027-06-30']).assignments.length, 1);
  bill.recurrence = 'yearly';
  bill.recurrenceEvery = 1;
  assert.equal(on(['advance', '2028-03-30']).assignments[0].date, '2028-04-22');
  advance.deletedAt = '2027-03-02';
  assert.equal(month('2027-04').find((x) => !x.id).assignments[0].attention, true);
});
test('#385 two source rules, zero facts next month, disabled interval and reactivation', () => {
  const { salary, advance, on, p } = scenario();
  for (const [x, amount] of [
    [salary, 300000],
    [advance, 150000],
  ]) {
    x.payday.push({
      ...rule,
      kind: 'contribution',
      goal: 'g',
      id: x.id,
      method: 'save',
      date: '2027-04-' + x.date.slice(-2),
      amount,
    });
  }
  const opts = {
    goals: [{ id: 'g', account: 'card' }],
    accounts: [{ id: 'card', available: 400000 }],
    events: [],
    configs: [],
    reserves: [],
  };
  const get = (id, date) =>
    distribution(on([id, date]), opts).rows.find((x) => x.source === 'goal');
  const shared = projectPayPeriods(p, '2027-04', 'scope', getMonthEvents(p, '2027-04'), {
    ...opts,
    goals: [{ ...opts.goals[0], left: 400000 }],
  });
  const allocations = shared.flatMap((x) => x.assignments.filter((r) => r.source === 'goal'));
  assert.deepEqual(
    allocations.map((x) => [x.plannedCents, x.attention]),
    [
      [300000, false],
      [150000, true],
    ],
  );
  assert.equal(get(...target).need, 300000);
  opts.configs.push({ ...get(...target).config, saved: 300000 });
  assert.equal(get(...target).need, 0);
  assert.equal(get('advance', '2027-04-30').need, 150000);
  assert.equal(get('salary', '2027-05-15').need, 300000);
  advance.payday.push({ ...advance.payday[0], active: false, date: '2027-05-30', revision: 3 });
  assert.equal(get('advance', '2027-05-30'), undefined);
  assert.equal(get('advance', '2027-04-30').need, 150000);
  advance.payday.push({ ...advance.payday[0], date: '2027-06-30', revision: 4 });
  assert.equal(get('advance', '2027-06-30').need, 150000);
});
test('#387 received once, actual vs planned, split sources, timing and protected account capacity', () => {
  const { p, salary, on } = scenario();
  const config = { ...rule, target, date: '2027-04-16' };
  for (const [id, n, d, method] of [
    ['rent', 980000, 16, 'pay'],
    ['save', 300000, 17, 'save'],
    ['phone', 120000, 19, 'transfer'],
    ['power', 200000, 21, 'transfer'],
  ]) {
    p.entries.push({
      ...row(id, '2027-04-' + d, n, 'Зарплата'),
      payday: [{ ...config, id, method, account: method === 'transfer' ? 'payment' : 'card' }],
    });
  }
  const view = { planner: p, ledger: { paymentLinks: [], postings: [] } };
  const o = {
    configs: [],
    goals: [],
    events: [],
    reserves: [],
    accounts: [
      { id: 'card', available: 1300000 },
      { id: 'payment', available: 9000000 },
    ],
  };
  const receive = (id, date, n) => {
    p.settlements.push({ entryId: salary.id, id, occurrence: '2027-04', date, amountCents: n });
    view.ledger.paymentLinks.push({ settlementId: id, transactionId: id });
    view.ledger.postings.push({ transactionId: id, accountId: 'card', signedMinor: n });
  };
  const gaps = () => funding([on(target)], view, o).get(on(target).key);
  receive('first', '2027-04-15', 1300000);
  assert.equal(on(target).netCents, 400000);
  assert.equal(gaps().missing, 300000);
  assert.deepEqual(
    gaps().rows.map((x) => [x.title, x.missing]),
    [
      ['rent', 0],
      ['save', 0],
      ['phone', 100000],
      ['power', 200000],
    ],
  );
  receive('second', '2027-04-20', 700000);
  assert.equal(gaps().missing, 300000);
  o.accounts[0].available = 2000000;
  assert.equal(gaps().missing, 0);
  assert.deepEqual(
    gaps()
      .rows.filter((x) => x.late)
      .map((x) => x.title),
    ['phone'],
  );
  salary.payday.push({
    kind: 'plan',
    active: true,
    date: target[1],
    expected: '2027-04-24',
    amount: 1300000,
    revision: 9,
  });
  assert.equal(on(target).netCents, -300000);
  assert.equal(on(target).receivedCents, 2000000);
  assert.equal(getMonthEvents(p, '2027-04').find((x) => x.id === 'salary').expected, '2027-04-24');
});

test('#385 weekly payments retain their exact date on either side of payday', () => {
  const { bill, on } = scenario();
  bill.recurrence = 'weekly';
  bill.payday = [{ ...rule, target, weekly_lag: 0 }];
  assert.deepEqual(
    on(target).assignments.map((x) => x.date),
    ['2027-04-22', '2027-04-29', '2027-05-06', '2027-05-13'],
  );
  assert.deepEqual(
    on(['salary', '2027-05-15']).assignments.map((x) => x.date),
    ['2027-05-20', '2027-05-27', '2027-06-03', '2027-06-10'],
  );
});

test('#387 early credit across the year keeps one original anchor and the next payday intact', () => {
  const { p, salary, on } = scenario();
  salary.payday.push({
    kind: 'plan',
    active: true,
    date: '2028-01-15',
    expected: '2027-12-29',
    amount: 1300000,
    revision: 2,
  });
  const dates = (m) =>
    expectedMonthEvents(p, m)
      .filter((x) => x.id === salary.id)
      .map((x) => [x.date, x.anchor, x.paidCents]);
  p.settlements.push({
    entryId: salary.id,
    id: 'early',
    date: '2027-12-29',
    occurrence: '2028-01',
    amountCents: 500000,
  });
  assert.deepEqual(dates('2027-12'), [
    ['2027-12-15', undefined, 0],
    ['2027-12-29', '2028-01-15', 500000],
  ]);
  assert.deepEqual(dates('2028-01'), []);
  assert.deepEqual(dates('2028-02'), [['2028-02-15', undefined, 0]]);
  assert.equal(on(['salary', '2028-01-15']).receivedCents, 500000);
});

test('#387 a recommended transfer never credits the destination or hides its shortfall', () => {
  const { p, salary, bill, on } = scenario();
  bill.amountCents = 1500000;
  bill.payday = [{ ...rule, target, method: 'transfer', account: 'destination' }];
  p.settlements.push({
    entryId: salary.id,
    id: 'income',
    occurrence: '2027-04',
    date: '2027-04-15',
    amountCents: 2000000,
  });
  const view = {
    planner: p,
    ledger: {
      paymentLinks: [{ settlementId: 'income', transactionId: 'credit' }],
      postings: [{ transactionId: 'credit', accountId: 'card', signedMinor: 2000000 }],
    },
  };
  const o = {
    configs: [],
    goals: [],
    events: [],
    reserves: [],
    accounts: [
      { id: 'card', available: 2000000 },
      { id: 'destination', available: 300000 },
    ],
  };
  const status = funding([on(target)], view, o).get(on(target).key);
  assert.equal(status.missing, 0);
  assert.equal(status.rows[0].account, 'destination');
  assert.equal(status.rows[0].accountGap, 1200000);
  o.accounts.pop();
  assert.equal(distribution(on(target), o).rows[0].attention, true);
  assert.equal(funding([on(target)], view, o).get(on(target).key).missing, 1500000);
});
