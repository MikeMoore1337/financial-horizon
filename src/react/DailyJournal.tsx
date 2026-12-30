import { analyticsDirection } from '../domain/analytics/engine';
import { buildServerAnalyticsReport } from '../domain/analytics/server-report';
import { CategoryIcon } from './FinanceCharts';
import { exportBlocked } from './Privacy';
import { Bulk, Regular, type Context } from './Automation';
import { Fragment, useRef, useState, useMemo, useEffect } from 'react';
import { formatRubMinor, parseRubMinor } from './accounts-view-model';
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
  const applied = new Map<string, { title: string; day: string }>();
  for (const e of entities) {
    if (e.kind !== 'settlement') continue;
    const d = e.data as {
      expense_transaction_id?: string;
      voided_at: unknown;
      obligation_id: string;
      occurrence_on: string;
    };
    if (d.expense_transaction_id && d.voided_at === null)
      applied.set(d.expense_transaction_id, {
        title: (byId.get(d.obligation_id)?.data as { title: string })?.title,
        day: d.occurrence_on,
      });
  }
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
      const original =
        t.kind === 'reversal'
          ? (byId.get(t.reversed_transaction_id || '')?.data as Tx | undefined)
          : t;
      const direction =
        original?.postings?.length === 1
          ? analyticsDirection(original.kind, original.postings[0]!.signed_minor)
          : null;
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
        applied: applied.get(e.id),
        date: t.occurred_on,
        posted: t.posted_at,
        kind: labels[t.kind] || 'Операция',
        amount,
        direction,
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
export function categoryIncludes(row: Row, id: string, parts?: import('../domain/portions').Parts) {
  return (
    row.direction === 'expense' &&
    (parts?.[row.original ? row.related || row.id : row.id]?.some((p) => p.category === id) ??
      id === (row.categoryId || 'none'))
  );
}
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
export type JournalPosition = { scope: string; filters: Record<string, string>; index: number };
type JournalSnapshot = {
  actor: string;
  profileId: string;
  revision: number;
  serverAt: string | null;
  today: string;
};

function JournalTotals({
  snapshot,
  entities,
  parts,
  start,
  end,
}: {
  snapshot: JournalSnapshot;
  entities: Entities;
  parts: import('../domain/portions').Parts;
  start: string;
  end: string;
}) {
  const { actor, profileId, revision, serverAt, today } = snapshot;
  const from = start || today.slice(0, 7) + '-01',
    to = end || today;
  const totals = useMemo(() => {
    try {
      return buildServerAnalyticsReport({
        raw: {
          schema_version: 1,
          profile_id: profileId,
          currency: 'RUB',
          revision,
          entities,
          next_cursor: null,
          server_at: serverAt,
        },
        expectedProfileId: profileId,
        verifiedActorUserId: actor,
        from,
        to,
        parts,
      }).report.totals;
    } catch {
      return null;
    }
  }, [actor, profileId, revision, serverAt, entities, from, to, parts]);
  if (!totals?.hasActual) return null;
  const date = (day: string) => day.split('-').reverse().join('.');
  return (
    <section className="journal-totals" aria-label="Итоги периода">
      <small>
        {date(from)} – {date(to)}
      </small>
      <span>
        Поступило
        <strong className={totals.incomeMinor < 0 ? 'neg' : 'pos'}>
          {formatRubMinor(totals.incomeMinor)}
        </strong>
      </span>
      <span>
        Потрачено<strong>{formatRubMinor(totals.expenseMinor)}</strong>
      </span>
    </section>
  );
}

export function DailyJournal({
  snapshot,
  canExport = true,
  filterScope,
  position,
  initial,
  fixedPeriod = false,
  parts = {},
  automation,
  categories = [],
  dismissed = [],
  corrections = {},
  correct,
  entities,
  authors,
  canReverse,
  canPlan,
  reverse,
}: {
  parts?: import('../domain/portions').Parts;
  automation?: Context;
  categories?: { id: string; name: string }[];
  dismissed?: string[];
  corrections?: Record<string, string>;
  correct?: (id: string, account: string, amount: number) => void;
  initial?: { start: string; end: string; categoryId: string };
  fixedPeriod?: boolean;
  snapshot?: JournalSnapshot;
  filterScope?: string;
  canExport?: boolean;
  position?: React.RefObject<JournalPosition | null>;
  entities: Entities;
  authors: Record<string, string>;
  canPlan: boolean;
  canReverse: Set<string>;
  reverse?: (id: string) => void;
}) {
  const previous = useRef<HTMLButtonElement | null>(null);
  const detail = useRef<HTMLElement | null>(null);
  const all = useMemo(() => journalRows(entities), [entities]);
  const [editing, edit] = useState('');
  const [value, change] = useState('');
  const defaults = {
    exact: '',
    min: '',
    max: '',
    author: '',
    history: '',
    query: '',
    start: '',
    end: '',
    account: '',
    category: '',
    kind: '',
    order: '',
    ...initial,
  };
  const [filters, set] = useState(() => ({
    ...defaults,
    ...(filterScope && position?.current?.scope === filterScope ? position.current.filters : {}),
  }));
  const [index, move] = useState(() =>
    filterScope && position?.current?.scope === filterScope ? position.current.index : 0,
  );
  useEffect(() => {
    if (filterScope && position) position.current = { scope: filterScope, filters, index };
  }, [filters, index, filterScope, position]);
  const filtered = Object.entries(defaults).some(
    ([key, value]) => filters[key as keyof typeof filters] !== value,
  );
  const [selected, select] = useState('');
  const update = (key: string, value: string) => {
    set({ ...filters, [key]: value });
    move(0);
    select('');
  };
  const [privateMode, mask] = useState(() => document.body.dataset.privateMoney === 'true');
  const [replacement, replaced] = useState('');
  const [excluded, explain] = useState(false);
  useEffect(() => {
    const observer = new MutationObserver(() =>
      mask(document.body.dataset.privateMoney === 'true'),
    );
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-private-money'] });
    const after = (event: Event) => {
      const { source, target } = (event as CustomEvent).detail;
      if (source === selected || (!selected && all.some((row) => row.id === source))) {
        replaced(target);
        explain(false);
      }
    };
    window.addEventListener('fh-quick-edited', after);
    return () => {
      observer.disconnect();
      window.removeEventListener('fh-quick-edited', after);
    };
  }, [selected, all]);
  const q = filters.query.trim().toLocaleLowerCase('ru');
  const exact = privateMode ? null : minor(filters.exact),
    min = privateMode ? null : minor(filters.min),
    max = privateMode ? null : minor(filters.max);
  const invalid =
    [exact, min, max].some(Number.isNaN) ||
    (min !== null && max !== null && min > max) ||
    !!(filters.start && filters.end && filters.start > filters.end);
  const links = new Map<string, string>();
  for (const [old, next] of Object.entries(corrections)) {
    links.set(next, old);
  }
  function period(days: number) {
    const now = new Date(),
      start = new Date(now);
    if (days === 7) start.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    if (days === 31) start.setDate(1);
    const iso = (d: Date) =>
      [
        d.getFullYear(),
        String(d.getMonth() + 1).padStart(2, '0'),
        String(d.getDate()).padStart(2, '0'),
      ].join('-');
    set({ ...filters, start: iso(start), end: iso(now) });
    move(0);
    select('');
  }
  const categoryNames = new Map(categories.map((c) => [c.id, c.name]));
  const labelsFor = (r: Row) =>
    parts[r.original ? r.related || r.id : r.id]?.map(
      (p) => categoryNames.get(p.category) || 'Архив',
    ) || [r.category];
  const rows = all.filter(
    (r) =>
      !invalid &&
      (exact === null || Math.abs(r.amount) === exact) &&
      (min === null || Math.abs(r.amount) >= min) &&
      (max === null || Math.abs(r.amount) <= max) &&
      (!filters.author || authors[r.id] === filters.author) &&
      (!filters.history ||
        corrections[r.id] ||
        links.has(r.id) ||
        (r.original && corrections[r.related || ''])) &&
      (!initial || categoryIncludes(r, initial.categoryId, parts)) &&
      (!filters.start || r.date >= filters.start) &&
      (!filters.end || r.date <= filters.end) &&
      (!filters.account || r.parts.some((p) => p.account_id === filters.account)) &&
      (!filters.category || labelsFor(r).includes(filters.category)) &&
      (!filters.kind || filters.kind === r.kind) &&
      [
        r.title,
        r.date,
        ...(privateMode
          ? []
          : [String(Math.abs(r.amount) / 100), String(Math.abs(r.amount) / 100).replace('.', ',')]),
        r.note,
        r.kind,
        ...labelsFor(r),
        ...r.accounts,
        authors[r.id],
      ]
        .join(' ')
        .toLocaleLowerCase('ru')
        .includes(q),
  );
  if (filters.order === 'Сначала старые') rows.reverse();
  if (filters.order === 'По сумме') rows.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const start = Math.min(index, Math.max(0, Math.floor((rows.length - 1) / 25) * 25));
  const page = rows.slice(start, start + 25);
  useEffect(() => {
    if (!replacement || !all.some((r) => r.id === replacement)) return;
    const found = rows.findIndex((r) => r.id === replacement);
    select(found < 0 ? '' : replacement);
    if (found >= 0) move(Math.floor(found / 25) * 25);
    explain(found < 0);
    replaced('');
  }, [replacement, all, rows]);
  const item = all.find((r) => r.id === selected) || page[0];
  const proposed = minor(value);
  function download() {
    if (!canExport || exportBlocked()) return;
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
    <details
      className="daily"
      id={initial ? undefined : 'account-journal'}
      open={initial || filterScope ? true : undefined}
    >
      <summary>Журнал операций</summary>
      {snapshot &&
        !initial &&
        !invalid &&
        !!filters.start === !!filters.end &&
        ![
          filters.account,
          filters.category,
          filters.query,
          filters.author,
          filters.history,
          filters.kind,
          filters.min,
          filters.max,
          filters.exact,
        ].some(Boolean) && (
          <JournalTotals
            snapshot={snapshot}
            entities={entities}
            parts={parts}
            start={filters.start}
            end={filters.end}
          />
        )}

      {excluded && <p role="status">Изменённая запись больше не соответствует фильтру.</p>}
      {(!fixedPeriod || filtered) && (
        <div className="setting-actions journal-dates" data-filtered={filtered}>
          {!fixedPeriod &&
            ['Сегодня', 'Неделя', 'Месяц'].map((t, k) => (
              <button
                type="button"
                className="button-secondary"
                key={t}
                onClick={() => period([1, 7, 31][k]!)}
              >
                {t}
              </button>
            ))}
          <button
            type="button"
            className="button-secondary"
            onClick={() => {
              explain(false);
              set(defaults);
              move(0);
              select('');
              edit('');
            }}
          >
            Сбросить фильтры
          </button>
        </div>
      )}
      {invalid && (
        <p role="alert">Проверьте суммы и даты. Нижняя граница не должна превышать верхнюю.</p>
      )}
      <label className="journal-search">
        <span>Поиск</span>
        <input
          type="search"
          placeholder="Поиск операций"
          value={filters.query}
          onChange={(e) => update('query', e.target.value)}
        />
      </label>
      <details className="quick-filters">
        <summary>{canExport ? 'Фильтры и экспорт' : 'Фильтры'}</summary>
        <p>Только подтверждённые движения. Перевод показан один раз.</p>
        <div className="daily-filters">
          {!privateMode &&
            (['exact', 'min', 'max'] as const).map((k, n) => (
              <label key={k}>
                {['Точная сумма, ₽', 'От, ₽', 'До, ₽'][n]}
                <input
                  maxLength={22}
                  inputMode="decimal"
                  value={filters[k]}
                  onChange={(e) => update(k, e.target.value)}
                />
              </label>
            ))}
          {Object.keys(authors).length > 0 && field('author', 'Участник', Object.values(authors))}
          {field('history', 'История', ['Исправленные'])}

          {!fixedPeriod && (
            <>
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
                <input
                  type="date"
                  value={filters.end}
                  onChange={(e) => update('end', e.target.value)}
                />
              </label>
            </>
          )}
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
          {field('category', 'По категории', all.flatMap(labelsFor))}
          {field(
            'kind',
            'По виду',
            all.map((r) => r.kind),
          )}
          {field('order', 'Порядок', ['Сначала старые', 'По сумме'])}
          {canExport && (
            <button
              className="button-secondary"
              disabled={!rows.length || privateMode}
              onClick={download}
            >
              Скачать CSV ({rows.length})
            </button>
          )}
        </div>
      </details>
      {!initial && (
        <div className="journal-kinds" role="group" aria-label="Тип операции">
          {['', 'Расход', 'Доход', 'Перевод'].map((k, i) => (
            <button
              type="button"
              aria-pressed={filters.kind === k}
              key={k}
              onClick={() => update('kind', k)}
            >
              {['Все', 'Расходы', 'Доходы', 'Переводы'][i]}
            </button>
          ))}
        </div>
      )}
      {!item ? (
        <p role="status">Нет подходящих операций</p>
      ) : (
        <div className={'daily-grid ' + (selected ? 'show-record' : '')}>
          <div>
            {page.map((r, i) => (
              <Fragment key={r.id}>
                {filters.order !== 'По сумме' && page[i - 1]?.date !== r.date && (
                  <time className="day-label" dateTime={r.date}>
                    {new Date(r.date + 'T12:00Z').toLocaleDateString('ru-RU', {
                      day: 'numeric',
                      month: 'long',
                      year: 'numeric',
                      timeZone: 'UTC',
                    })}
                  </time>
                )}
                <button
                  type="button"
                  className="button-secondary daily-row"
                  aria-pressed={r.id === item.id}
                  onClick={(e) => {
                    previous.current = e.currentTarget;
                    select(r.id);
                    requestAnimationFrame(() => detail.current?.focus());
                  }}
                >
                  <span>
                    <CategoryIcon name={r.transfer ? r.kind : r.category} />
                    {r.title ||
                      r.note ||
                      (r.categoryId && !parts[r.original ? r.related || r.id : r.id]
                        ? r.category
                        : r.kind)}
                    <small>
                      {filters.order === 'По сумме' && r.date + ' · '}
                      {r.accounts.join(' → ')}
                      {(r.title || r.note) &&
                      r.categoryId &&
                      !parts[r.original ? r.related || r.id : r.id]
                        ? ' · ' + r.category
                        : ''}
                      {parts[r.original ? r.related || r.id : r.id]?.map((p) => (
                        <span key={p.category}>
                          {' '}
                          · {categories.find((c) => c.id === p.category)?.name || 'Архив'}{' '}
                          {formatRubMinor(p.amount)}
                        </span>
                      ))}
                    </small>
                  </span>
                  <strong className={!r.transfer && r.amount > 0 ? 'pos' : undefined}>
                    {amount(r)}
                  </strong>
                </button>
              </Fragment>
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
            <p>{[item.category, item.note].filter(Boolean).join(' · ')}</p>
            {item.applied && (
              <p>
                Зачтено в платёж «{item.applied.title}» ·{' '}
                {item.applied.day.split('-').reverse().join('.')}
              </p>
            )}
            {automation &&
              correct &&
              !item.related &&
              item.kind === 'Расход' &&
              !parts[item.id] &&
              (item.applied || canReverse.has(item.id)) &&
              !privateMode && (
                <button
                  type="button"
                  className="button-secondary"
                  data-action="expense-details"
                  data-profile={automation.profile}
                  data-revision={automation.revision}
                  data-transaction={item.id}
                >
                  {item.applied ? 'Изменить связь' : 'Зачесть в платёж'}
                </button>
              )}
            {automation &&
              !item.applied &&
              correct &&
              !item.related &&
              !item.source &&
              ['Расход', 'Доход'].includes(item.kind) &&
              canReverse.has(item.id) && (
                <div className="setting-actions">
                  {['Повторить', 'Изменить', 'В избранное'].map((title, i) => (
                    <button
                      type="button"
                      className="button-secondary"
                      key={title}
                      onClick={() =>
                        window.dispatchEvent(
                          new CustomEvent('fh-quick', {
                            detail: {
                              source: item.id,
                              revision: automation.revision,
                              edit: i === 1,
                              favorite: i === 2,
                            },
                          }),
                        )
                      }
                    >
                      {title}
                    </button>
                  ))}
                </div>
              )}
            {authors[item.id] && <p>Автор: {authors[item.id]}</p>}
            {item.source && (
              <details>
                <summary>{item.title}</summary>
                {item.source.kind === 'loan' ? 'Кредит' : 'Обязательство'} · {item.title}
                {canPlan && (
                  <button
                    type="button"
                    className="button-text"
                    data-action="show-record"
                    data-kind={item.source.kind}
                    data-id={item.source.id}
                  >
                    К записи
                  </button>
                )}
                <button data-view={item.source.kind === 'loan' ? 'loans' : 'obligations'}>
                  Открыть раздел
                </button>
              </details>
            )}
            {corrections[item.id] && (
              <button
                type="button"
                className="button-secondary"
                onClick={() => select(corrections[item.id]!)}
              >
                История · замена
              </button>
            )}
            {links.has(item.id) && (
              <button
                type="button"
                className="button-secondary"
                onClick={() => select(links.get(item.id)!)}
              >
                История · оригинал
              </button>
            )}
            {correct &&
              !item.applied &&
              !parts[item.id] &&
              canReverse.has(item.id) &&
              !item.related &&
              item.parts.length === 1 &&
              ['Расход', 'Доход'].includes(item.kind) &&
              (editing !== item.id ? (
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => {
                    edit(item.id);
                    change('');
                  }}
                >
                  Исправить
                </button>
              ) : (
                <div className="daily-filters">
                  <label>
                    Новая сумма, ₽
                    <input
                      inputMode="decimal"
                      maxLength={22}
                      value={value}
                      onChange={(e) => change(e.target.value)}
                    />
                  </label>
                  {proposed && proposed > 0 && proposed !== Math.abs(item.amount) ? (
                    <>
                      <p>
                        {amount(item)} → {formatRubMinor(Math.sign(item.amount) * proposed)} ·
                        Изменение баланса{' '}
                        {formatRubMinor(Math.sign(item.amount) * proposed - item.amount)}. Оригинал
                        сохранится вместе с компенсацией и заменой.
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          correct(item.id, item.parts[0]!.account_id, proposed);
                          edit('');
                        }}
                      >
                        Подтвердить исправление
                      </button>
                    </>
                  ) : (
                    <span>Введите другую положительную сумму</span>
                  )}
                  <button type="button" className="button-secondary" onClick={() => edit('')}>
                    Отмена
                  </button>
                </div>
              ))}
            {item.related ? (
              <button className="button-secondary" onClick={() => select(item.related!)}>
                {item.original ? 'Исходная операция' : 'Показать компенсацию'}
              </button>
            ) : (
              reverse &&
              !item.applied &&
              canReverse.has(item.id) && (
                <button className="button-secondary" onClick={() => reverse(item.id)}>
                  Перейти к отмене
                </button>
              )
            )}
          </article>
        </div>
      )}
      {automation && (
        <>
          <Regular
            key={automation.revision}
            ctx={automation}
            rows={all}
            entities={entities}
            dismissed={dismissed}
          />
          <Bulk
            key={JSON.stringify([filters, automation.revision])}
            ctx={automation}
            rows={rows}
            page={page}
            categories={categories}
            parts={parts}
          />
        </>
      )}
    </details>
  );
}

function minor(value: string) {
  if (!value.trim()) return null;
  try {
    return parseRubMinor(value);
  } catch {
    return NaN;
  }
}
