import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  DisplayOptions,
  preferenceKey,
  displayPrefs,
  saveDisplay,
} from '../../src/react/DisplayOptions';
afterEach(() => {
  cleanup();
  localStorage.clear();
});
it('keeps setup and overview independent per actor and space', () => {
  const scope = preferenceKey('a', 'personal');
  expect(saveDisplay(scope, { setup: 'done' })).toBe(true);
  render(<DisplayOptions scope={scope} />);
  fireEvent.click(screen.getByLabelText('Кредиты'));
  expect(displayPrefs(scope)).toEqual({ setup: 'done', hidden: ['loans'] });
  for (const key of [preferenceKey('b', 'personal'), preferenceKey('a', 'family'), ''])
    expect(displayPrefs(key)).toEqual({ setup: 'start', hidden: [] });
  fireEvent.click(screen.getByText('Вернуть стандартный вид'));
  expect(displayPrefs(scope)).toEqual({ setup: 'done', hidden: [] });
});
it('ignores malformed and unsupported preferences without hiding alerts', () => {
  const key = preferenceKey('a', 'b');
  localStorage.setItem(key, '{');
  expect(displayPrefs(key).hidden).toEqual([]);
  localStorage.setItem(key, JSON.stringify({ hidden: ['urgent', 'saving', 'loans'], setup: true }));
  expect(displayPrefs(key)).toEqual({ setup: 'start', hidden: ['loans'] });
  expect(saveDisplay('', { setup: 'done' })).toBe(false);
});
