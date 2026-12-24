import { it, expect } from 'vitest';
import { calculate } from '../../src/react/quick-money';
it('rounds once with exact rational arithmetic', () => {
  for (const [s, n] of Object.entries({
    '350+120+89': 55900,
    '1500-350': 115000,
    '125*3': 37500,
    '1000/4': 25000,
    '(250+350)*2': 120000,
    '99,90 + 50.10': 15000,
    '1/8': 13,
    '1/3*3': 100,
    '(0-1)/(0-2)': 50,
    '10000000000': 1000000000000,
  }))
    expect(calculate(s)).toBe(n);
});
it('rejects invalid pasted amounts and resource exhaustion', () => {
  for (const s of [
    '0',
    '-1',
    '1-2',
    '1.005',
    '3/0',
    '1/(2-2)',
    '0.01/3',
    '5++9',
    '(2',
    '1 00',
    '0x10',
    '1e4',
    '1,2.4',
    'alert(1)',
    '10000000000.01',
    '1'.repeat(97),
    '('.repeat(9) + '1' + ')'.repeat(9),
  ])
    expect(() => calculate(s)).toThrow();
});
