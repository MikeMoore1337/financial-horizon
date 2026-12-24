import { expect, it } from 'vitest';
import { formatSummaryMinor } from '../../src/react/accounts-view-model';

it.each([
  [0, '0 ₽'],
  [1, '0,01 ₽'],
  [10000, '100 ₽'],
  [125050, '1 250,50 ₽'],
  [-1500000, '−15 000 ₽'],
  [123456789, '1 234 567,89 ₽'],
  [12345678999, '123 456 789,99 ₽'],
] as const)('formats summary minor units %i without rounding', (value, label) => {
  expect(formatSummaryMinor(value).replaceAll('\u00a0', ' ')).toBe(label);
});
