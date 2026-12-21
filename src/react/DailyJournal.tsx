import { useRef, useState, useMemo } from 'react';
import { formatRubMinor } from './accounts-view-model';
import type { SyncState } from './OfflineSyncAccounts';
import './daily.css';
type Entities = SyncState['cloud']['entities'];
type Tx = {
  kind: string;
  occurred_on: string;
  posted_at: string;
  note?: string;
  category?: string;
  reversed_transaction_id?: string;
  postings: { account_id: string; signed_minor: number }[];
  payment_link?: { settlement_id?: string; loan_payment_id?: string };
};
const labels: Record<string, string> = {
  transfer: 'Перевод',
  income: 'Доход',
  expense: 'Расход',
  reversal: 'Компенсация',
  payment: 'Оплата',
  adjustment: 'Корректировка',
  opening: 'Начальный остаток',
};
export function journalRows(entities: Entities) {
  const byId = new Map(entities.map((e) => [e.id, e]));
  const categories = new Map(
    entities
      .filter((e) => e.kind === 'budget_assignment')
      .map((e) => {
        const a = e.data as { transaction_id: string; category_id: string };
        return [a.transaction_id, a.category_id];
      }),
  );
  const reversed = new Map<string, string>();
  for (const e of entities)
    if (e.kind === 'transaction') {
      const id = (e.data as Tx).reversed_transaction_id;
      if (id) reversed.set(id, e.id);
    }
  return entities
    .filter((e) => e.kind === 'transaction')
    .map((e) => {
      const t = e.data as Tx;
      const parts = [...t.postings].sort((a, b) => a.signed_minor - b.signed_minor);
      const accounts = parts.map(
        (p) => (byId.get(p.account_id)?.data as { name?: string })?.name || 'Архивный счёт',
      );
      const fact = byId.get(t.payment_link?.settlement_id || t.payment_link?.loan_payment_id || '')
        ?.data as { obligation_id?: string; loan_id?: string } | undefined;
      const source = byId.get(fact?.obligation_id || fact?.loan_id || '');
      const record = source?.data as { title?: string; category?: string } | undefined;
      const transfer = parts.length === 2 && parts[0]!.signed_minor === -parts[1]!.signed_minor;
      const amount = transfer
        ? Math.abs(parts[0]!.signed_minor)
        : parts.reduce((s, p) => s + p.signed_minor, 0);
      return {
        id: e.id,
        date: t.occurred_on,
        posted: t.posted_at,
        kind: labels[t.kind] || 'Операция',
        amount,
        transfer,
        accounts,
        parts,
        categoryId: categories.get(t.reversed_transaction_id || e.id),
        category:
          (
            byId.get(categories.get(t.reversed_transaction_id || e.id) || '')?.data as {
              name?: string;
            }
          )?.name ||
          t.category ||
          record?.category ||
          'Без категории',
        note: t.note || '',
        title: record?.title || '',
        source,
        related: t.reversed_transaction_id || reversed.get(e.id),
        original: !!t.reversed_transaction_id,
      };
    })
    .sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        b.posted.localeCompare(a.posted) ||
        a.id.localeCompare(b.id),
    );
}
type Row = ReturnType<typeof journalRows>[number];
export function journalCSV(rows: Row[]) {
  const quote = (v: string | number) =>
    '"' +
    (typeof v === 'string' && /^[\s\u0000-\u001f]*[=+@-]/.test(v) ? "'" : '') +
    String(v).replaceAll('"', '""') +
    '"';
  return (
    '\ufeff' +
    [
      ['Дата', 'Вид', 'Счёт', 'Категория', 'Сумма в копейках', 'Примечание', 'Источник'],
      ...rows.map((r) => [
        r.date,
        r.kind,
        r.accounts.join(' → '),
        r.category,
        r.amount,
        r.note,
        r.title,
      ]),
    ]
      .map((row) => row.map(quote).join(';'))
      .join('\r\n')
  );
}
export function DailyJournal({
  initial,
  entities,
  authors,
  canReverse,
  canPlan,
  reverse,
}: {
  initial?: { start: string; end: string; categoryId: string };
  entities: Entities;
  authors: Record<string, string>;
  canPlan: boolean;
  canReverse: Set<string>;
  reverse?: (id: string) => void;
}) {
  const previous = useRef<HTMLButtonElement | null>(null);
  const detail = useRef<HTMLElement | null>(null);
  const all = useMemo(() => journalRows(entities), [entities]);
  const [filters, set] = useState({
    query: '',
    start: '',
    end: '',
    account: '',
    category: '',
    kind: '',
    order: '',
    ...initial,
  });
  const [index, move] = useState(0),
    [selected, select] = useState('');
  const update = (key: string, value: string) => {
    set({ ...filters, [key]: value });
    move(0);
    select('');
  };
  const q = filters.query.trim().toLocaleLowerCase('ru');
  const rows = all.filter(
    (r) =>
      (!initial || initial.categoryId === r.categoryId) &&
      (!filters.start || r.date >= filters.start) &&
      (!filters.end || r.date <= filters.end) &&
      (!filters.account || r.parts.some((p) => p.account_id === filters.account)) &&
      (!filters.category || filters.category === r.category) &&
      (!filters.kind || filters.kind === r.kind) &&
      [r.title, r.note, r.kind, r.category, ...r.accounts, authors[r.id]]
        .join(' ')
        .toLocaleLowerCase('ru')
        .includes(q),
  );
  if (filters.order === 'Сначала старые') rows.reverse();
  if (filters.order === 'По сумме') rows.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const start = Math.min(index, Math.max(0, Math.floor((rows.length - 1) / 25) * 25));
  const page = rows.slice(start, start + 25);
  const item = all.find((r) => r.id === selected) || page[0];
  function download() {
    const link = document.createElement('a');
    link.download = 'operations.csv';
    link.href = URL.createObjectURL(
      new Blob([journalCSV(rows)], { type: 'text/csv;charset=utf-8' }),
    );
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  const amount = (r: Row) => (r.transfer ? '⇄ ' : '') + formatRubMinor(r.amount);
  const field = (key: keyof typeof filters, label: string, values: string[]) => (
    <label>
      {label}
      <select value={filters[key]} onChange={(e) => update(key, e.target.value)}>
        <option value="">{key === 'order' ? 'Сначала новые' : 'Все'}</option>
        {[...new Set(values)].map((v) => (
          <option key={v}>{v}</option>
        ))}
      </select>
    </label>
  );
  return (
    <details className="daily">
      <summary>Журнал операций</summary>
      <p>Только подтверждённые движения. Перевод показан один раз.</p>
      <div className="daily-filters">
        <label>
          Поиск
          <input
            type="search"
            value={filters.query}
            onChange={(e) => update('query', e.target.value)}
          />
        </label>
        <label>
          С даты
          <input
            type="date"
            value={filters.start}
            onChange={(e) => update('start', e.target.value)}
          />
        </label>
        <label>
          По дату
          <input type="date" value={filters.end} onChange={(e) => update('end', e.target.value)} />
        </label>
        <label>
          По счёту
          <select value={filters.account} onChange={(e) => update('account', e.target.value)}>
            <option value="">Все</option>
            {entities
              .filter((e) => e.kind === 'account')
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {(e.data as { name: string }).name}
                </option>
              ))}
          </select>
        </label>
        {field(
          'category',
          'По категории',
          all.map((r) => r.category),
        )}
        {field(
          'kind',
          'По виду',
          all.map((r) => r.kind),
        )}
        {field('order', 'Порядок', ['Сначала старые', 'По сумме'])}
        <button className="button-secondary" disabled={!rows.length} onClick={download}>
          Скачать CSV ({rows.length})
        </button>
      </div>
      {!item ? (
        <p role="status">Нет подходящих операций</p>
      ) : (
        <div className={'daily-grid ' + (selected ? 'show-record' : '')}>
          <div>
            {page.map((r) => (
              <button
                type="button"
                className="button-secondary daily-row"
                aria-pressed={r.id === item.id}
                key={r.id}
                onClick={(e) => {
                  previous.current = e.currentTarget;
                  select(r.id);
                  requestAnimationFrame(() => detail.current?.focus());
                }}
              >
                <span>
                  {r.title || r.note || r.kind}
                  <small>
                    {r.date} · {r.accounts.join(' → ')}
                  </small>
                </span>
                <strong>{amount(r)}</strong>
              </button>
            ))}
            {rows.length > 25 && (
              <div>
                <button
                  disabled={!start}
                  onClick={() => {
                    move(start - 25);
                    select('');
                  }}
                >
                  Назад
                </button>{' '}
                {start + 1}–{start + page.length} из {rows.length}{' '}
                <button
                  disabled={start + 25 >= rows.length}
                  onClick={() => {
                    move(start + 25);
                    select('');
                  }}
                >
                  Далее
                </button>
              </div>
            )}
          </div>
          <article className="surface" tabIndex={-1} ref={detail}>
            {!rows.includes(item) && <p>Связанная операция за пределами фильтра</p>}
            {selected && (
              <button
                className="button-secondary"
                onClick={() => {
                  select('');
                  requestAnimationFrame(() => previous.current?.focus());
                }}
              >
                К списку
              </button>
            )}
            <h3>
              {item.kind} · {amount(item)}
            </h3>
            <p>
              {item.date} · {item.accounts.join(' → ')}
            </p>
            <p>
              {item.category} · {item.note}
            </p>
            {authors[item.id] && <p>Автор: {authors[item.id]}</p>}
            {item.source && (
              <details>
                <summary>{item.title}</summary>
                {item.source.kind === 'loan' ? 'Кредит' : 'Обязательство'} · {item.title}
                {canPlan && (
                  <a
                    href={'#plan-' + item.source.id}
                    onClick={(e) => {
                      const target = document.getElementById('plan-' + item.source?.id);
                      if (target) {
                        e.preventDefault();
                        target.scrollIntoView();
                        target.focus();
                      }
                    }}
                  >
                    К записи
                  </a>
                )}
                <button data-view={item.source.kind === 'loan' ? 'loans' : 'obligations'}>
                  Открыть раздел
                </button>
              </details>
            )}
            {item.related ? (
              <button className="button-secondary" onClick={() => select(item.related!)}>
                {item.original ? 'Исходная операция' : 'Показать компенсацию'}
              </button>
            ) : (
              reverse &&
              canReverse.has(item.id) && (
                <button className="button-secondary" onClick={() => reverse(item.id)}>
                  Перейти к отмене
                </button>
              )
            )}
          </article>
        </div>
      )}
    </details>
  );
}
