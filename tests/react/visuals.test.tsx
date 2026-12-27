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
  expect(container.querySelector('progress')?.value).toBe(1200);
  expect(container.querySelector('b')?.textContent).toMatch(/[-−]12/);
});
