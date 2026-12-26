import test from 'node:test';
import assert from 'node:assert/strict';
import { isPayrollTemplate } from '../src/excel/wizard.mjs';

test('Recognize two paydays with variable row spacing and non-breaking spaces', () => {
  const rows = [];
  rows[0] = ['Кредитная нагрузка'];
  rows[1] = ['Банк\u00a0', 'Тип долга'];
  for (const [i, title] of [[0, 'Зарплата, 15 число'], [7, 'Аванс, 30 число']]) {
    rows[i] ??= [];
    rows[i + 1] ??= [];
    rows[i][8] = title;
    rows[i][9] = 'Сумма';
    rows[i][10] = 'Дата платежа';
    rows[i + 1][8] = '+';
    rows[i + 1][9] = 123;
  }
  assert.equal(isPayrollTemplate({ rows }), true);
  assert.equal(isPayrollTemplate({ rows, epoch1904: true }), false);
  assert.equal(isPayrollTemplate({ rows: rows.slice(0, 6) }), false);
  rows[7][8] = 'Аванс, 25 число';
  assert.equal(isPayrollTemplate({ rows }), false);
  assert.equal(isPayrollTemplate({ rows: [['Название', 'Сумма']] }), false);
});
