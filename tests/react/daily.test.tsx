import { reviewBalances } from '../../src/react/MonthReview';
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
