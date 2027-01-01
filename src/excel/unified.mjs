import { readXlsxRows } from '../../excel-import.js';
import { isPayrollTemplate } from './wizard.mjs';
import { readBankCsv } from '../importers/bank-statements/csv.ts';
import { readBankXlsx } from '../importers/bank-statements/xlsx.ts';

const statementSheets = new WeakMap();
export const statementSheet = (file) => statementSheets.get(file);
export async function detect(file, profile) {
  const csv = /\.csv$/i.test(file.name);
  if (!file.size || file.size > (csv ? 4000000 : 10485760) || (!csv && !/\.xlsx$/i.test(file.name)))
    throw Error('Выберите CSV до 4 МБ или XLSX до 10 МБ');
  const bytes = await file.arrayBuffer();
  if (csv) {
    readBankCsv(bytes);
    return 'bank';
  }
  const info = await readXlsxRows(bytes, null, true, 10485760);
  if (info.sheets.includes('_FH')) {
    const { rows } = await readXlsxRows(bytes, info.sheets.indexOf('_FH'), false, 10485760);
    const value = (k) => rows[1]?.[rows[0]?.indexOf(k)];
    if (value('format') !== 'FH/2') throw Error('Версия книги не поддерживается');
    if (!profile || value('space') !== profile)
      throw Error('Книга другого профиля. Перейдите в нужный профиль.');
    return 'update';
  }
  if (file.size > 4000000) {
    await readBankXlsx(bytes);
    return 'bank';
  }

  if (info.sheets.length > 12) return 'ask';
  const kinds = new Set();
  const rememberBank = (index) => {
    if (!statementSheets.has(file)) statementSheets.set(file, info.sheets[index]);
    kinds.add('bank');
  };
  for (const index of info.sheets.keys()) {
    let data;
    try {
      data = await readXlsxRows(bytes, index);
    } catch {
      await readBankXlsx(bytes, { sheetName: info.sheets[index] });
      rememberBank(index);
      continue;
    }
    if (isPayrollTemplate(data)) {
      kinds.add('budget');
      continue;
    }
    const h = (data.rows[0] || []).join('|').toLowerCase();
    const bank =
      (/дата/.test(h) && /сумма/.test(h) && /описание/.test(h)) ||
      /дата операции|дата транзакции|банковский id|номер карты|списание|зачисление|transaction|описание операции/.test(
        h,
      );
    const plan = /направление|повтор|план|периодичность|дата платежа/.test(h);
    if (bank) rememberBank(index);
    if (plan) kinds.add('budget');
    if (!plan && !bank && data.rows.length > 1) kinds.add('ask');
  }
  return kinds.size === 1 ? [...kinds][0] : 'ask';
}
export function askKind(signal) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'p3-dialog';
    const h = document.createElement('h2');
    h.textContent = 'Что в таблице?';
    d.append(h);
    for (const [label, key] of [
      ['Бюджет', 'budget'],
      ['Выписка', 'bank'],
      ['Отменить', ''],
    ]) {
      const b = document.createElement('button');
      b.className = 'button-secondary';
      b.textContent = label;
      b.onclick = () => d.close(key);
      d.append(b);
    }
    const cancel = () => d.close('');
    d.onclose = () => {
      signal.removeEventListener('abort', cancel);
      d.remove();
      resolve(d.returnValue);
    };
    document.body.append(d);
    d.showModal();
    signal.addEventListener('abort', cancel, { once: true });
  });
}
let pending;
export function stage(kind, file, actor, profile, signal) {
  const item = { kind, file, actor, profile, signal };
  pending = item;
  setTimeout(() => {
    if (pending === item) pending = undefined;
  }, 30000);
}
export function take(kind, actor, profile) {
  if (!pending || pending.kind !== kind) return;
  const item = pending;
  pending = undefined;
  if (!item.signal.aborted && actor === item.actor && profile === item.profile) return item.file;
}
