import { instalmentLimit } from '../../src/react/DailyPayments';
import { balanceMinor, missingFacts, reviewBalances } from '../../src/react/MonthReview';
import { describe, it, expect } from 'vitest';
import { journalCSV, journalRows } from '../../src/react/DailyJournal';
import { getReminderMonthEvents } from '../../finance.js';
describe('Daily finance', () => {
  it('shows one transfer and preserves compensation, excludes plans and escapes filtered CSV', () => {
    const tx = {
      kind: 'transfer',
      posted_at: '2026-12-01T10:00:00Z',
      occurred_on: '2026-12-01',
      postings: [
        { account_id: 'b', signed_minor: 1245 },
        { account_id: 'a', signed_minor: -1245 },
      ],
      note: '=1;"x"',
    };
    const rows = journalRows(
      [
        { id: 'plan', kind: 'obligation', data: {} },
        { id: 'a', kind: 'account', data: { name: 'A' } },
        { id: 'b', kind: 'account', data: { name: 'B' } },
        { id: 'one', kind: 'transaction', data: tx },
        {
          id: 'two',
          kind: 'transaction',
          data: {
            ...tx,
            kind: 'reversal',
            note: 'undo',
            reversed_transaction_id: 'one',
            postings: tx.postings.map((p) => ({ ...p, signed_minor: -p.signed_minor })),
          },
        },
      ].map((e) => ({ ...e, entity_revision: 1 })),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      amount: 1245,
      transfer: true,
      accounts: ['A', 'B'],
      related: 'two',
    });
    expect(rows[1]).toMatchObject({ accounts: ['B', 'A'], related: 'one' });
    const csv = journalCSV(rows.slice(0, 1));
    expect(csv).toContain('\'=1;""x""');
    expect(csv).not.toContain('undo');
  });
  it('keeps old one-time payments with partial settlements in the due list', () => {
    const events = getReminderMonthEvents(
      {
        entries: [
          {
            id: 'p',
            title: 'Rent',
            date: '2024-01-02',
            kind: 'expense',
            recurrence: 'once',
            amountCents: 10000,
          },
        ],
        loans: [],
        loanPayments: [],
        settlements: [{ entryId: 'p', occurrence: '2024-01', amountCents: 4000 }],
      },
      '2026-12',
      true,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ paidCents: 4000, plannedCents: 10000 });
  });
});

it('reconciles archived accounts, transfers, reversals and excludes future activity', () => {
  const rows = reviewBalances(
    [
      { id: 'a', kind: 'account', data: { name: 'A', opening_minor: 500, balance_minor: 399 } },
      {
        id: 'b',
        kind: 'account',
        data: { name: 'B', opening_minor: 0, balance_minor: 100, archived_at: '2026-02-01' },
      },
      ...[
        ['2025-12-31', -1],
        ['2026-01-01', -500],
        ['2026-01-31', 500],
        ['2026-02-01', -100],
      ].map(([occurred_on, signed_minor], k) => ({
        id: String(k),
        kind: 'transaction',
        data: {
          occurred_on,
          postings: [
            { account_id: 'a', signed_minor },
            ...(k === 3 ? [{ account_id: 'b', signed_minor: 100 }] : []),
          ],
        },
      })),
    ].map((x) => ({ ...x, entity_revision: 1 })),
    '2026-01-01',
    '2026-01-31',
  );
  expect(rows[0]).toMatchObject({ start: 499, end: 499, count: 2, complete: true });
  expect(rows[1]).toMatchObject({ start: 0, end: 0, count: 0, archived: true, complete: true });
});

it('caps a final loan instalment and excludes a debt fully paid this month', () => {
  const loan = {
    id: 'a',
    title: 'Кредит',
    openingCents: 50000,
    paymentCents: 500000,
    apr: 0,
    termMonths: 1,
    dueDay: 5,
    asOfDate: '2026-01-01',
  };
  const event = {
    id: 'a',
    title: loan.title,
    date: '2026-01-05',
    source: 'loan',
    plannedCents: 500000,
    paidCents: 0,
  };
  const payment = {
    id: 'f',
    loanId: 'a',
    date: event.date,
    amountCents: 50000,
    createdAt: '2026-01-05T00:00:00Z',
    strategy: 'term',
    voidedAt: null,
  };
  expect(
    instalmentLimit({ loans: [loan], loanPayments: [], missing: false }, event, event.date),
  ).toBe(50000);
  expect(
    instalmentLimit({ loans: [loan], loanPayments: [payment], missing: false }, event, event.date),
  ).toBe(0);
});

it('blocks missing loan and settlement postings without including future or voided facts', () => {
  const rows = ['settlement', 'loan_payment', 'settlement', 'loan_payment'].map((kind, i) => ({
    kind,
    id: String(i),
    entity_revision: 1,
    data: {
      paid_on: i === 2 ? '2026-02-01' : '2026-01-31',
      voided_at: i === 3 ? '2026-02-02' : null,
    },
  }));
  expect(missingFacts(rows, '2026-01-31').map((x) => x.id)).toEqual(['0', '1']);
  expect(balanceMinor('90071992547409,91')).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => balanceMinor('90071992547409,92')).toThrow();
});

it('сверка учитывает только импорт без проводки после зачёта, переноса и снятия', () => {
  const fact = (id: string, expense?: string, voided = false) => ({
    id,
    kind: 'settlement',
    entity_revision: voided ? 2 : 1,
    data: {
      paid_on: '2026-01-30',
      voided_at: voided ? '2026-02-01' : null,
      ...(expense ? { expense_transaction_id: expense } : {}),
    },
  });
  const historical = fact('import');
  const sameExpense = 'debit';
  for (const changes of [
    [fact('first', sameExpense)],
    [fact('first', sameExpense, true), fact('next', sameExpense)],
    [fact('first', sameExpense, true), fact('next', sameExpense, true)],
  ]) {
    for (const end of ['2026-01-31', '2026-02-28']) {
      expect(missingFacts([historical, ...changes], end)).toEqual([historical]);
    }
  }
});
