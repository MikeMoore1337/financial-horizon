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
