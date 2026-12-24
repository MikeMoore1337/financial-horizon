import { it, expect } from 'vitest';
import { protectAmounts } from '../../src/react/Privacy';
it('masks dynamic amounts and accessible text without restoring stale values', async () => {
  const root = document.createElement('div');
  root.innerHTML = '<span title="−15 000 ₽">Баланс 1 250,50 ₽</span>';
  const stop = protectAmounts(root);
  expect(root.innerHTML).not.toContain('₽');
  const span = root.querySelector('span')!;
  span.textContent = '0,01 ₽';
  span.setAttribute('aria-label', '123 456 789,99 ₽');
  await Promise.resolve();
  expect(root.innerHTML).not.toContain('₽');
  stop();
  expect(span.textContent).toBe('0,01 ₽');
  expect(span.title).toBe('−15 000 ₽');
});

import { paymentPeriod } from '../../src/react/DailyPayments';
it('applies the month before the day in both payment views', () => {
  const rows = [{ date: '2026-12-24' }, { date: '2027-01-03' }];
  expect(paymentPeriod(rows, '2027-01', '')).toEqual([rows[1]]);
  expect(paymentPeriod(rows, '2027-01', '2026-12-24')).toEqual([]);
  expect(paymentPeriod(rows, '', '')).toEqual(rows);
});

import { render, fireEvent, cleanup } from '@testing-library/react';
import { vi } from 'vitest';
import { Workbook } from '../../src/react/Automation';
import { Privacy } from '../../src/react/Privacy';
it('blocks workbook export before fetching financial data and remembers masking', () => {
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const network = vi.spyOn(globalThis, 'fetch');
  try {
    const ui = render(
      <>
        <Privacy />
        <Workbook
          ctx={{ actor: 'a', profile: 'p', revision: 1 }}
          from="2026-01-01"
          to="2026-12-31"
        />
      </>,
    );
    fireEvent.click(ui.getByLabelText('Скрыть суммы'));
    fireEvent.click(ui.getByText('Скачать для редактирования'));
    expect(alert).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
    ui.unmount();
    const again = render(<Privacy />);
    expect(again.getByLabelText('Показать суммы').getAttribute('aria-pressed')).toBe('true');
  } finally {
    cleanup();
    localStorage.clear();
    alert.mockRestore();
    network.mockRestore();
  }
});
