import { it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { DayDial, Parts, Horizon, Comparisons, Ring } from '../../src/react/Visuals';
afterEach(cleanup);
it('draws remaining money, not spent, and preserves exact overspend', () => {
  const { container, rerender } = render(<DayDial start={300000} left={180000} />);
  expect(screen.getByText('60% лимита')).toBeTruthy();
  expect(container.querySelector('path[stroke-dasharray]')?.getAttribute('stroke-dasharray')).toBe(
    '60 100',
  );
  rerender(<DayDial start={100} left={29} />);
  expect(screen.getByText('29% лимита')).toBeTruthy();
  rerender(<DayDial start={0} left={-1} />);
  expect(container.textContent).toContain('Перерасход');
  expect(container.textContent).toContain('0,01');
  expect(container.querySelector('path[stroke-dasharray]')).toBeNull();
});
it('does not invent a distribution for deficits or empty data', () => {
  const { container, rerender } = render(<Parts values={[0, 0]} />);
  expect(container.querySelector('svg')).toBeNull();
  rerender(<Parts values={[110, -10]} />);
  expect(container.querySelector('svg')).toBeNull();
  rerender(<Parts values={[60, 30, 10]} />);
  expect(Array.from(container.querySelectorAll('rect'), (n) => n.getAttribute('width'))).toEqual([
    '60',
    '30',
    '10',
  ]);
});
it('keeps negative and zero values readable independently of the chart', () => {
  const { container } = render(
    <Horizon
      days={[
        { date: '2026-12-31', expectedAvailableCents: -100 },
        { date: '2027-01-01', expectedAvailableCents: 0 },
      ]}
    />,
  );
  expect(container.querySelectorAll('details p')).toHaveLength(2);
  expect(container.textContent).toContain('31.12');
  expect(container.textContent).toContain('01.01');
  expect(container.innerHTML).not.toContain('NaN');
});
it('bounds goal arcs and compares magnitudes without losing the sign', () => {
  const { container } = render(
    <>
      <Ring percent={120} />
      <Comparisons
        rows={[
          ['Нетто', -1200],
          ['Доход', 0],
        ]}
      />
    </>,
  );
  expect(
    container.querySelector('circle[stroke-dasharray]')?.getAttribute('stroke-dasharray'),
  ).toBe('100 100');
  expect(screen.getByText('120%')).toBeTruthy();
  expect(container.querySelector('progress')?.value).toBe(1200);
  expect(container.querySelector('b')?.textContent).toMatch(/[-−]12/);
});

import { Situation } from '../../src/react/Situation';
import type { ComponentProps } from 'react';
it('keeps both debits before salary and exposes a readable forecast', () => {
  let day = '2026-12-26',
    next = '2027-01-05';
  const occurrences = ['2026-12-27', '2026-12-29', next].map((date, i) => ({
    planId: String(i),
    date,
    occurrenceDate: date,
    settledCents: 0,
    amountCents: [4500000, 500000, 8000000][i],
    remainingCents: [4500000, 500000, 8000000][i],
    kind: i === 2 ? 'income' : 'expense',
  }));
  let days = Array.from({ length: 11 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, 26 + i)).toISOString().slice(0, 10),
    expectedAvailableCents: [838, 388, 388, 338, 338, 338, 338, 338, 338, 338, 1138][i] * 10000,
    projectedIncomeCents: i === 10 ? 8000000 : 0,
    projectedExpenseCents: i === 1 ? 4500000 : i === 3 ? 500000 : 0,
    projectedReserveDeltaCents: 0,
  }));

  const data = {
    day,
    received: '17:10',
    selected: ['2'],
    fallback: [],
    incomplete: false,
    view: {
      accounts: [
        {
          id: 'a',
          name: 'Карта',
          availableMinor: 8380000,
          balanceMinor: 8380000,
          reservedMinor: 0,
        },
      ],
      totalMinor: 8380000,
      availableMinor: 8380000,
      reservedMinor: 0,
    },
    check: { rows: [], unknown: [] },
    projection: {
      result: {
        asOfDate: day,
        endDate: next,
        days,
        occurrences,
        confirmedAsOfBalanceCents: 8380000,
        confirmedAsOfReservedCents: 0,
      },
      scenarioBasis: {
        cashflow: { actuals: [{ date: day, kind: 'expense', amountCents: 120000 }] },
        flows: ['Квартира', 'Связь', 'Зарплата'].map((title, i) => ({ title, id: String(i) })),
        loans: [],
      },
    },
    limit: {
      margin: 2880000,
      days: 10,
      current: 8380000,
      daily: 288000,
      next,
      at: '2026-12-29',
      floor: 500000,
      minimum: 3380000,
    },
  } as unknown as ComponentProps<typeof Situation>;
  const { container } = render(<Situation {...data} />);
  expect(container.querySelector('.fh-top')?.textContent).toMatch(/Квартира.*Связь.*Зарплата/);
  expect(container.querySelectorAll('.atlas-forecast details p')).toHaveLength(11);
  expect(container.querySelectorAll('.atlas-funds rect')).toHaveLength(3);
});
