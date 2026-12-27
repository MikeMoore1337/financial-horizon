import { CategoryBreakdown } from '../../src/react/MonthlyActivity';
import { buildAnalyticsReport } from '../../src/domain/analytics/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  BalanceTimeline,
  SpendingWheel,
  expenseSlices,
  timelinePoints,
} from '../../src/react/FinanceCharts';
import type { CashflowResult } from '../../src/domain/cashflow/types';
import type { AnalyticsReport, AnalyticsTransaction } from '../../src/domain/analytics/types';

afterEach(cleanup);

const until = '2026-03-05';
const report = {
  asOfDate: '2026-03-03',
  confirmedAsOfBalanceCents: 60000,
  confirmedAsOfReservedCents: 10000,
  days: [
    { date: '2026-03-01', confirmedBalanceCents: null, confirmedReservedCents: 0 },
    { date: '2026-03-02', confirmedBalanceCents: 70000, confirmedReservedCents: 10000 },
    { date: '2026-03-03', expectedAvailableCents: 41000, projectedIncomeCents: 0 },
    { date: '2026-03-04', expectedAvailableCents: 0, projectedIncomeCents: 0 },
    { date: until, expectedAvailableCents: 89999, projectedIncomeCents: 90000 },
    { date: '2026-03-06', expectedAvailableCents: 99999, projectedIncomeCents: 10000 },
  ],
} as CashflowResult;

describe('Visual Finance', () => {
  it('excludes missing history, reserves, the future salary and dates beyond the horizon', () => {
    expect(timelinePoints(report, until)).toEqual([
      { date: '2026-03-02', amount: 60000, fact: true },
      { date: '2026-03-03', amount: 50000, fact: true },
      { date: '2026-03-03', amount: 41000, fact: false },
      { date: '2026-03-04', amount: 0, fact: false },
      { date: until, amount: -1, fact: false },
    ]);
  });
  it('announces the sign and exact cents for the selected day', () => {
    render(<BalanceTimeline report={report} until={until} />);
    const slider = screen.getByRole('slider', { name: 'Доступно по дням' });
    expect(slider.getAttribute('aria-valuetext')).toMatch(/Сегодня · факт · 500/);
    fireEvent.change(slider, { target: { value: '4' } });
    expect(slider.getAttribute('aria-valuetext')).toMatch(/до зачисления · [−-]0,01/);
    expect(screen.getByText('Значения графика').parentElement?.textContent).toMatch(
      /До зачисления · [−-]0,01/,
    );
  });
  it('never draws an unsafe or fabricated series', () => {
    const { container, rerender } = render(
      <BalanceTimeline report={{ ...report, days: [] }} until={until} />,
    );
    expect(container.childElementCount).toBe(0);
    rerender(
      <BalanceTimeline report={{ ...report, confirmedAsOfBalanceCents: NaN }} until={until} />,
    );
    expect(container.childElementCount).toBe(0);
  });
  it('keeps negative net categories and planned amounts out of positive shares', () => {
    const data = {
      categories: [
        { categoryId: 'a', name: 'Кафе', expenseMinor: -10, hasActual: true },
        { categoryId: 'b', name: 'Дом', expenseMinor: 200, hasActual: false },
        { categoryId: null, name: 'Без категории', expenseMinor: 100, hasActual: true },
      ],
    } as AnalyticsReport;
    const onSelect = vi.fn();
    render(<SpendingWheel rows={expenseSlices(data)} onSelect={onSelect} refunds />);
    const items = screen.getAllByRole('button');
    expect(items).toHaveLength(1);
    fireEvent.click(items[0]!);
    expect(onSelect).toHaveBeenCalledWith('none');
  });
  it('preserves all amounts in the remainder without navigating to uncategorized operations', () => {
    const onSelect = vi.fn();
    const rows = Array.from({ length: 7 }, (_, i) => ({
      id: String(i),
      name: 'Группа ' + i,
      value: i === 0 ? 600 : 100,
    }));
    const { container } = render(<SpendingWheel rows={rows} onSelect={onSelect} />);
    expect(container.querySelectorAll('circle')).toHaveLength(6);
    expect(container.querySelector('circle')?.getAttribute('stroke-dasharray')).toBe('50 50');
    fireEvent.click(screen.getByRole('button', { name: /Другие категории/ }));
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.focus(screen.getByRole('button', { name: /Группа 0/ }));
    expect(screen.getByText('50%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Группа 0/ }));
    expect(onSelect).toHaveBeenCalledWith('0');
  });
});

describe('Category details use the same source postings as the report', () => {
  function breakdown(transactions: AnalyticsTransaction[]) {
    const report = buildAnalyticsReport({ from: '2025-03-01', to: '2025-03-31', transactions });
    const entities = transactions.map((t) => ({
      id: t.id,
      entity_revision: 1,
      kind: 'transaction',
      data: {
        kind: t.kind,
        note: t.id,
        occurred_on: t.date,
        posted_at: t.date + 'T12:00:00Z',
        reversed_transaction_id: t.reversedTransactionId,
        postings: [{ account_id: 'cash', signed_minor: t.signedMinor }],
      },
    }));
    const { container } = render(
      <CategoryBreakdown report={report} categories={[]} entities={entities} />,
    );
    const dialog = container.querySelector('dialog')!;
    dialog.showModal = () => {
      dialog.open = true;
    };
    fireEvent.click(screen.getByRole('button', { name: /Без категории/ }));
    return { dialog, report };
  }
  const date = '2025-03-15';
  const purchase: AnalyticsTransaction = {
    id: 'purchase',
    kind: 'expense',
    date,
    signedMinor: -20000,
  };
  it('keeps expense and payment cancellations but excludes corrections, income and returned income from the list and CSV', async () => {
    const originals: AnalyticsTransaction[] = [
      { id: 'adjust', kind: 'adjustment', date, signedMinor: -5000 },
      { id: 'cash-in', kind: 'income', date, signedMinor: 4500 },
      { id: 'returned', kind: 'expense', date, signedMinor: -950 },
      { id: 'bill', kind: 'payment', date, signedMinor: -5500 },
      { id: 'incoming', kind: 'payment', date, signedMinor: 11000 },
    ];
    const reversals: AnalyticsTransaction[] = originals.map((t) => ({
      id: 'undo-' + t.id,
      kind: 'reversal',
      date,
      reversedTransactionId: t.id,
      signedMinor: -t.signedMinor,
    }));
    const { dialog, report } = breakdown([purchase, ...originals, ...reversals]);
    expect(report.totals.expenseMinor).toBe(20000);
    const rows = [...dialog.querySelectorAll('.daily-row')].map((e) => e.textContent);
    expect(rows).toHaveLength(5);
    expect(rows.join(' ')).not.toMatch(/adjust|cash-in|incoming/);
    for (const id of ['purchase', 'returned', 'undo-returned', 'bill', 'undo-bill'])
      expect(rows.some((label) => label?.startsWith(id))).toBe(true);
    const download = screen.getByText('Скачать CSV (5)');
    const create = vi.fn((_blob: Blob) => 'blob:report');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = create;
          static revokeObjectURL = vi.fn();
        },
      );
      fireEvent.click(download);
      vi.advanceTimersByTime(1000);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
    const csv = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(create.mock.calls[0]![0]);
    });
    expect(csv.trim().split(/\r?\n/)).toHaveLength(6);
    expect(csv).not.toMatch(/adjust|cash-in|incoming/);
    expect(csv).toContain('undo-bill');
    expect(csv).toContain('undo-returned');
  });
  it('keeps dates pinned to the chart when filtering or resetting, including a refund for an earlier expense', () => {
    const { dialog, report } = breakdown([
      purchase,
      { id: 'february', kind: 'expense', date: '2025-02-25', signedMinor: -8300 },
      {
        id: 'refund',
        kind: 'reversal',
        date,
        reversedTransactionId: 'february',
        signedMinor: 8300,
      },
    ]);
    expect(report.totals.expenseMinor).toBe(11700);
    expect(dialog.textContent).toContain('2025-03-01 — 2025-03-31');
    expect(dialog.querySelector('input[type=date]')).toBeNull();
    expect(dialog.textContent).not.toContain('Сегодня');
    const search = dialog.querySelector('input[type=search]')!;
    fireEvent.change(search, { target: { value: 'refund' } });
    expect(dialog.textContent).toContain('Скачать CSV (1)');
    fireEvent.click(screen.getByText('Сбросить фильтры'));
    expect(dialog.textContent).toContain('Скачать CSV (2)');
    expect(dialog.textContent).not.toContain('february');
  });
});
