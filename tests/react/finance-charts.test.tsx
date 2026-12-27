import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  BalanceTimeline,
  SpendingWheel,
  expenseSlices,
  timelinePoints,
} from '../../src/react/FinanceCharts';
import type { CashflowResult } from '../../src/domain/cashflow/types';
import type { AnalyticsReport } from '../../src/domain/analytics/types';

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
