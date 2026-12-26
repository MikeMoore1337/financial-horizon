import { fields, mapPlan } from './mapping.mjs';
import { readXlsxRows } from '../../excel-import.js';
function el(tag, label = '') {
  const e = document.createElement(tag);
  e.textContent = label;
  return e;
}
function select(label, values) {
  const s = el('select');
  s.setAttribute('aria-label', label);
  for (const [i, name] of values.entries()) s.add(new Option(name, String(i)));
  return s;
}
function field(name, input) {
  const l = el('label', name);
  l.className = 'field';
  l.append(input);
  return l;
}
function action(label, fn) {
  const b = el('button', label);
  b.type = 'button';
  b.className = label === 'Сверить с бюджетом' ? 'button-primary' : 'button-secondary';
  b.onclick = fn;
  return b;
}
export function isPayrollTemplate({ rows, epoch1904 }) {
  if (epoch1904) return false;
  const cell = (row, col) => String(rows[row]?.[col] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (cell(0, 0) !== 'кредитная нагрузка' || cell(1, 0) !== 'банк' || cell(1, 1) !== 'тип долга')
    return false;
  const sections = rows.flatMap((_, i) => /^(зарплата|аванс)(?:[\s,]|$)/.test(cell(i, 8)) ? [i] : []);
  if (sections.length !== 2 || sections[0] !== 0 || sections[1] < 2) return false;
  return sections.every((i, n) =>
    cell(i, 8) === (n ? 'аванс, 30 число' : 'зарплата, 15 число') &&
    cell(i, 9) === 'сумма' && cell(i, 10) === 'дата платежа' &&
    cell(i + 1, 8) === '+' && Number(cell(i + 1, 9)) > 0);
}

export async function choosePlan(file, signal, scope, done, identity) {
  const bytes = await file.arrayBuffer();
  const info = await readXlsxRows(bytes, null, true);
  if (signal.aborted) return;
  if (info.sheets.length === 1) {
    const data = await readXlsxRows(bytes, info.index);
    if (signal.aborted) return;
    if (isPayrollTemplate(data)) return done({ index: info.index });
  }
  const d = el('dialog');
  d.setAttribute('aria-label', 'Импорт из Excel');
  d.className = 'p3-dialog';
  const body = el('section'),
    err = el('p');
  err.role = 'alert';
  const sheet = select('Лист', info.sheets);
  sheet.value = String(info.index);
  const mode = select('Способ', ['Сопоставить колонки', 'Шаблон с зарплатой и авансом']);
  const cancel = () => d.close();
  const header = el('input');
  header.type = 'number';
  header.min = '1';
  header.max = '499';
  header.value = '1';
  let version = 0;
  function clear() {
    version++;
    body.replaceChildren();
    err.textContent = '';
  }
  sheet.onchange = mode.onchange = header.oninput = clear;
  const next = action('Продолжить', async () => {
    clear();
    const token = version;
    try {
      const index = Number(sheet.value);
      if (mode.value === '1') {
        cancel();
        await done({ index });
        return;
      }
      const data = await readXlsxRows(bytes, index);
      if (token !== version || !d.open) return;
      const start = Number(header.value),
        titles = data.rows[start - 1];
      if (!Number.isInteger(start) || start < 1 || !titles?.length)
        throw Error('Укажите строку заголовков');
      const width = Math.max(...data.rows.map((x) => x?.length || 0).filter(Boolean));
      const cols = [
        'Не выбрано',
        ...Array.from({ length: width }, (_, i) => i + 1 + ' · ' + (titles[i] ?? 'Без названия')),
      ];
      const normalized = titles.map(v=>String(v??'').trim().toLowerCase());
      const key = identity && globalThis.crypto?.subtle ? 'fh:excel-map:v1:'+Array.from(new Uint8Array(
        await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([identity,normalized,width,data.epoch1904]))))).join('.') : '';
      if(token!==version || !d.open)return;
      let saved;
      try {saved=key&&JSON.parse(localStorage.getItem(key));}catch {saved=null;}
      const aliases={title:['описание','назначение','название'],amount:['сумма','сумма, ₽','amount'],kind:['тип','направление'],date:['дата','date','дата начала'],category:['категория','category']};
      const mapping = {},
        grid = el('div'),
        review = el('div');
      grid.className = 'p3-grid';
      for (const [key, name] of Object.entries(fields)) {
        const s = select(name, cols);
        const matches=normalized.flatMap((v,i)=>[name.toLowerCase(),...(aliases[key]??[])].includes(v)?[i+1]:[]);
        const col=saved?.[key]??(matches.length===1?matches[0]:0);
        if(Number.isInteger(col)&&col>=0&&col<=width)s.selectedIndex=col;
        mapping[key] = s;
        s.onchange = () => review.replaceChildren();
        grid.append(field(name, s));
      }
      body.append(
        grid,
        action('Проверить строки', () => {
          err.textContent = '';
          review.replaceChildren();
          const used = Object.values(mapping)
            .map((s) => +s.value)
            .filter(Boolean);
          if (!used.length || new Set(used).size !== used.length) {
            err.textContent = 'Выберите разные колонки';
            return;
          }
          const rows = [];
          data.rows.forEach((cells, i) => {
            if (i < start || !cells.length) return;
            const row = Object.fromEntries(
              Object.entries(mapping).map(([k, s]) => [k, cells[+s.value - 1] ?? '']),
            );
            const box = el('details'),
              head = el('summary'),
              status = el('p'),
              skip = el('input');
            skip.type = 'checkbox';
            const credit = el('details'),
              creditFields = el('div');
            credit.className = 'p3-credit';
            creditFields.className = 'p3-grid';
            credit.append(el('summary', 'Условия кредита'), creditFields);
            credit.open =
              ['кредит', 'loan'].includes(String(row.kind).toLowerCase()) ||
              ['principal', 'payment', 'months', 'rate', 'day'].some((k) => row[k] !== '');
            const inputs = el('div');
            inputs.className = 'p3-grid';
            const item = { skip, box, update };
            const dateError = el('small');
            dateError.id = 'p3-date-' + i;
            dateError.className = 'p3-warning';
            let dateInput;
            rows.push(item);
            function update() {
              head.textContent = 'Строка ' + (i + 1) + ' · ' + (row.title || 'Без названия');
              item.record = null;
              dateError.textContent = '';
              dateInput.removeAttribute('aria-invalid');
              dateInput.removeAttribute('aria-describedby');
              status.className = '';
              if (['кредит', 'loan'].includes(String(row.kind).toLowerCase())) credit.open = true;
              try {
                if (skip.checked) {
                  status.textContent = 'Исключена';
                  return;
                }
                item.record = mapPlan(row, i + 1, data.epoch1904);
                status.textContent =
                  'Готово · ' +
                  row.kind +
                  ' · ' +
                  (row.amount || row.principal) +
                  ' ₽ · ' +
                  (item.record.date || item.record.asOfDate);
              } catch (e) {
                status.className = 'p3-warning';
                if (e.message.startsWith('Уточните дату')) {
                  dateInput.setAttribute('aria-invalid', 'true');
                  dateInput.setAttribute('aria-describedby', dateError.id);
                  dateError.textContent = e.message;
                  status.textContent = 'Требуется проверка';
                } else status.textContent = e.message;
              }
            }
            skip.onchange = update;
            for (const [k, name] of Object.entries(fields)) {
              const input = el('input');
              input.value = String(row[k]);
              input.oninput = () => {
                row[k] = input.value;
                update();
              };
              if (['principal', 'payment', 'months', 'rate', 'day'].includes(k))
                creditFields.append(field(name, input));
              else if (k === 'date') {
                dateInput = input;
                const label = field(name, input);
                const holder = el('div');
                inputs.append(holder);
                holder.append(label, dateError);
              } else inputs.append(field(name, input));
            }
            update();
            box.open = !item.record;
            box.append(head, status, field('Пропустить строку', skip), inputs, credit);
            review.append(box);
          });
          review.append(
            action('Сверить с бюджетом', async () => {
              const invalid = rows.find((x) => !x.skip.checked && !x.record);
              if (invalid) {
                invalid.box.open = true;
                invalid.box.querySelector('summary').focus();
                err.textContent = 'Исправьте или пропустите строку';
                return;
              }
              const records = rows.map((x) => x.record).filter(Boolean);
              if (!records.length) {
                err.textContent = 'Нет выбранных строк';
                return;
              }
              cancel();
              const columns=Object.fromEntries(Object.entries(mapping).map(([field,input])=>[field,+input.value]));
              await done({ index, records, skipped: rows.length - records.length,remember(){
                if(key)try{localStorage.setItem(key,JSON.stringify(columns));}catch{return false;}
                return true;
              }});
            }),
          );
        }),
        review,
      );
    } catch (e) {
      err.textContent = e.message;
    }
  });
  d.append(
    el('h2', 'Импорт из Excel'),
    el('p', scope + ' · ' + file.name),
    field('Лист', sheet),
    field('Способ', mode),
    field('Строка заголовков для сопоставления', header),
    next,
    action('Отмена', cancel),
    body,
    err,
  );
  d.onclose = () => {
    signal.removeEventListener('abort', cancel);
    d.remove();
  };
  signal.addEventListener('abort', cancel, { once: true });
  document.body.append(d);
  d.showModal();
}
