import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { BankImport, type BankImportProps } from '../../src/importers/bank-statements/BankImport';
import { normalizeBankStatement } from '../../src/importers/bank-statements/index.ts';

const ACCOUNT = vi.hoisted(() => '11111111-1111-4111-8111-111111111111');
const PLAN = vi.hoisted(() => '22222222-2222-4222-8222-222222222222');

const daily = vi.hoisted(() => ({
  categories: [],
  obligations: [
    {
      id: PLAN,
      title: 'Тренировка',
      direction: 'expense',
      starts_on: '2026-12-01',
      recurrence_unit: 'week',
      recurrence_every: 1,
      amount_minor: 150000,
    },
  ],
  payments: [] as { obligation_id: string; occurrence_on: string; amount_minor: number }[],
}));
vi.mock('../../src/react/DailyTemplates', () => ({ useDaily: () => ({ value: daily }) }));

vi.mock('../../src/importers/bank-statements/server.ts', () => ({
  loadSignedBankSnapshot: vi.fn(async () => ({
    revision: 101,
    etag: '"synthetic-strong-etag"',
    plannerEntities: [
      ...daily.obligations.map(({ id, ...data }) => ({
        kind: 'obligation',
        id,
        entity_revision: 1,
        data,
      })),
      ...daily.payments.map((payment, i) => ({
        kind: 'settlement',
        id: '44444444-4444-4444-8444-44444444444' + i,
        entity_revision: 1,
        data: { ...payment, paid_on: payment.occurrence_on, voided_at: null },
      })),
    ],
    accounts: [{ id: ACCOUNT, name: 'Основной', entityRevision: 1, balanceMinor: 100000 }],
    movements: [],
    batches: [],
    historyNextCursor: 2,
  })),
  loadOlderSignedBankHistory: vi.fn(async () => ({
    batches: [
      {
        batch_id: '33333333-3333-4333-8333-333333333333',
        batch_key: 'c'.repeat(64),
        status: 'cancelled',
        operation_count: 1,
        committed_revision: 1,
        cancelled_revision: 100,
        committed_at: '2026-11-07T12:00:00+00:00',
      },
    ],
    historyNextCursor: null,
  })),
}));

vi.mock('../../src/importers/bank-statements/index.ts', () => ({
  readBankStatementFile: vi.fn(async () => ({
    format: 'csv',
    filename: 'synthetic.csv',
    fileDigest: 'd'.repeat(64),
    headers: ['Дата'],
    headerRowNumber: 1,
    rows: [{ rowNumber: 2, cells: ['2026-11-07'] }],
    warnings: [],
  })),
  suggestColumnMapping: vi.fn(() => ({
    mapping: { date: 0 },
    warnings: [],
  })),
  normalizeBankStatement: vi.fn(async () => ({
    rows: [
      {
        rowNumber: 2,
        warnings: [],
        operation: {
          sourceRow: 2,
          sourceKey: 'a'.repeat(64),
          fingerprint: 'b'.repeat(64),
          accountId: ACCOUNT,
          targetAccountId: null,
          date: '2026-12-08',
          amountCents: 100000,
          kind: 'expense',
          description: 'Synthetic sample',
          category: null,
          externalId: null,
          currency: 'RUB',
        },
      },
    ],
    accepted: 1,
    rejected: 0,
    warnings: [],
  })),
  reconcileBankStatement: vi.fn((preview) => ({
    rows: preview.rows.map((row) => ({
      ...row,
      status: 'ready',
      existingIds: [],
    })),
    ready: 1,
    duplicates: 0,
    possibleDuplicates: 0,
    invalid: 0,
  })),
  draftBankImportBatch: vi.fn(),
}));

vi.mock('../../src/importers/bank-statements/save.ts', () => ({
  buildBankCommitRequest: vi.fn(),
  buildBankUndoRequest: vi.fn(),
  commitConfirmedBankBatch: vi.fn(),
  undoConfirmedBankBatch: vi.fn(),
}));

afterEach(() => {
  daily.payments = [];
  cleanup();
});

const props: BankImportProps = {
  mode: 'account',
  verifiedActorUserId: 'f'.repeat(32),
  guestLedger: null,
  guestRevision: 0,
  onBack: vi.fn(),
  onOpenAccounts: vi.fn(),
  onGuestAddAccount: vi.fn(async () => undefined),
  onGuestCommit: vi.fn(async () => undefined),
  onGuestUndo: vi.fn(async () => undefined),
};

it('#38: old history pagination cannot restore explicitly excluded bank operations', async () => {
  render(
    <StrictMode>
      <BankImport {...props} />
    </StrictMode>,
  );
  const more = await screen.findByRole('button', { name: 'Загрузить более ранние партии' });
  const upload = document.querySelector<HTMLInputElement>('.fh-bank-file input[type=file]');
  expect(upload).toBeTruthy();
  fireEvent.change(upload!, {
    target: {
      files: [
        {
          name: 'synthetic.csv',
          size: 50,
          arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        },
      ],
    },
  });
  const decision = await screen.findByRole('combobox', { name: 'Решение строки 2' });
  await waitFor(() => {
    expect((decision as HTMLSelectElement).value).toBe('include');
  });
  fireEvent.change(decision, { target: { value: 'skip' } });
  expect((decision as HTMLSelectElement).value).toBe('skip');
  const save = screen.getByRole('button', { name: /Подтвердить импорт 0 операций/ });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(more);
  await waitFor(() => {
    expect(document.querySelectorAll('.fh-bank-history')).toHaveLength(1);
  });
  expect((decision as HTMLSelectElement).value).toBe('skip');
  expect((save as HTMLButtonElement).disabled).toBe(true);
});

it.each([0, 150000])(
  '#355 offers 8 December separately when paid on 1 December = %i',
  async (paid) => {
    daily.payments = [
      ...(paid ? [{ obligation_id: PLAN, occurrence_on: '2026-12-01', amount_minor: paid }] : []),
      { obligation_id: PLAN, occurrence_on: '2026-12-08', amount_minor: 50000 },
    ];
    render(<BankImport {...props} />);
    await screen.findByRole('button', { name: 'Загрузить более ранние партии' });
    fireEvent.change(document.querySelector('.fh-bank-file input')!, {
      target: {
        files: [{ name: 'synthetic.csv', size: 1, arrayBuffer: async () => new ArrayBuffer(1) }],
      },
    });
    const choice = (await screen.findByLabelText('Связать строку 2')) as HTMLSelectElement;
    expect(choice.value).toBe('');
    expect(choice.options[1]?.value).toBe(PLAN + '|2026-12-08');
    expect(choice.options[1]?.text).toMatch(/1\s?000/);
    expect(Array.from(choice.options).some((o) => o.value === PLAN + '|2026-12-01')).toBe(!paid);
    fireEvent.change(choice, { target: { value: PLAN + '|2026-12-08' } });
    expect(
      screen.getByText('08.12.2026 · 1 000 ₽ · Тренировка', { selector: 'small' }),
    ).toBeTruthy();
    daily.payments.push({ obligation_id: PLAN, occurrence_on: '2026-12-08', amount_minor: 100000 });
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    const stale = (await screen.findByLabelText('Связать строку 2')) as HTMLSelectElement;
    expect(
      vi
        .mocked(normalizeBankStatement)
        .mock.calls.map(([, options]) => options.accounts.map((account) => account.id)),
    ).toEqual([[ACCOUNT], [ACCOUNT]]);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Сумма строк больше остатка платежа');
    expect(
      (screen.getByRole('button', { name: /Подтвердить импорт/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(stale.value).toBe(PLAN + '|2026-12-08');
    expect(stale.selectedOptions[0]?.disabled).toBe(true);
    fireEvent.change(stale, { target: { value: PLAN + '|2026-12-15' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      (screen.getByRole('button', { name: /Подтвердить импорт/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  },
);
