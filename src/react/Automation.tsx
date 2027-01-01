import { UploadHistory } from './UploadHistory';
import { exportBlocked } from './Privacy';
import { detect, take } from '../excel/unified.mjs';
import { useEffect, useState } from 'react';
import { captureFinanceSpace, scopeFinanceTransport } from '../cloud/family-space.mjs';
import { formatRubMinor as money, parseRubMinor } from './accounts-view-model';
import type { journalRows } from './DailyJournal';
import type { Parts } from '../domain/portions';
import './automation.css';

export type Context = { actor: string; profile: string; revision: number };
export async function automate(c: Context, data: Record<string, unknown>) {
  const space = captureFinanceSpace();
  if (space && (space.profileId !== c.profile || space.actor !== c.actor))
    throw Error('Бюджет изменился');
  const read = data.action === 'distributionOptions' || data.action === 'paydayPreview';
  const response = await scopeFinanceTransport(fetch, space)(
    '/api/finance/v2/automation' + (read ? '?read=payday' : ''),
    {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        ...(typeof data.etag === 'string' ? { 'If-Match': data.etag } : {}),
        'X-FH-Expected-Actor': c.actor,
        'X-FH-Expected-Profile': c.profile,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ revision: c.revision, ...data }),
    },
  );
  if (space?.signal.aborted) throw Error('Бюджет изменился');
  if (!response.ok) {
    const failure = Error(
      response.status === 409 && !data.etag
        ? 'Бюджет изменился. Обновите данные.'
        : (await response.json().catch(() => ({}))).detail ||
            'Не удалось сохранить. Проверьте сеть и повторите запрос.',
    );
    if (response.status >= 400 && response.status < 500) failure.name = 'Rejected';
    if (response.status === 409 || response.status === 412) failure.name = 'Conflict';
    throw failure;
  }
  return response;
}
const names = {
  same: 'Без изменений',
  new: 'Новые',
  edit: 'Изменённые',
  duplicate: 'Возможный дубль',
  conflict: 'Конфликт',
  error: 'Ошибка',
};
type Change = {
  group?: string;
  sheet: string;
  line: number;
  status: keyof typeof names;
  values: (string | number)[];
  before: (string | number)[];
  now: (string | number)[];
  reason?: string;
  matched?: boolean;
};
type Preview = {
  accounts: [string, number, number, number, number][];
  preview: string;
  revision: number;
  changes: Change[];
  legacy?: boolean;
};
function describe(row: Change, values: Change['values']) {
  const moneyColumns: Record<string, number[]> = {
    Операции: [3],
    Бюджеты: [0],
    План: [1],
    Распределение: [1],
    Кредиты: [1, 2],
    Цели: [1, 2],
    Резервы: [1, 2],
    'Счета и остатки': [1, 2, 3, 4],
  };
  const amounts = moneyColumns[row.sheet] ?? [];
  return values
    .map((v, i) => (amounts.includes(i) && typeof v === 'number' ? money(v) : v))
    .filter(Boolean)
    .join(' · ');
}
function reserveConflict(review: Preview, selected: Set<number>) {
  const amounts = new Map<string, number>();
  const floors = new Map(review.accounts?.filter((a) => a[3] > 0).map((a) => [a[0], a[3] - a[2]]));
  for (const i of selected) {
    const row = review.changes[i];
    if (row?.sheet !== 'Операции') continue;
    if (row.now.length && [0, 1, 2, 3, 5, 6].every((j) => row.now[j] === row.values[j])) continue;
    for (const [v, sign] of [
      [row.now, -1],
      [row.values, 1],
    ] as const)
      if (v.length) {
        const k = String(v[2]);
        const delta = (amounts.get(k) ?? 0) + sign * Number(v[3]);
        if (delta < (floors.get(k) ?? -Infinity)) return true;
        amounts.set(k, delta);
      }
  }
  return false;
}
function Impact({ review, selected }: { review: Preview; selected: Set<number> }) {
  const changes = new Map<string, number>();
  let count = 0,
    income = 0,
    expense = 0,
    plans = 0;
  for (const i of selected) {
    const c = review.changes[i];
    if (!c) continue;
    if (c.sheet === 'План') plans++;
    if (c.sheet !== 'Операции') continue;
    if (!c.now.length) count++;
    for (const [v, sign] of [
      [c.now, -1],
      [c.values, 1],
    ] as const) {
      if (!v.length) continue;
      const k = String(v[2]),
        n = Number(v[3]);
      changes.set(k, (changes.get(k) ?? 0) + sign * n);
      if (n > 0) income += sign * n;
      else expense -= sign * n;
    }
  }
  return (
    <section>
      <h3>Влияние выбранных строк</h3>
      <p>
        Новых операций {count} · Изменение доходов {money(income)} · Изменение расходов{' '}
        {money(expense)}
      </p>
      {plans > 0 && <p>Изменения плана · {plans}. Они не меняют текущий остаток.</p>}
      {review.accounts
        ?.filter(([name]) => changes.has(name))
        .map(([name, , balance, reserved, available], i) => {
          const delta = changes.get(name) ?? 0;
          return (
            <article key={i}>
              <b>
                {name} · {money(delta)}
              </b>
              <p>
                Остаток {money(balance)} → {money(balance + delta)}
              </p>
              {balance > 0 && balance + delta >= 0 && delta < 0 && (
                <progress
                  aria-label="Доля остатка после списания"
                  max={balance}
                  value={balance + delta}
                />
              )}
              <p>
                Доступно {money(available)} → {money(available + delta)} · Резерв {money(reserved)}
              </p>
            </article>
          );
        })}
    </section>
  );
}
export function Workbook({
  ctx,
  from,
  to,
  onChanged,
}: {
  onChanged?: (() => Promise<void>) | undefined;
  ctx: Context;
  from: string;
  to: string;
}) {
  const [filename, filenameSet] = useState('');
  const [review, set] = useState<Preview>(),
    [file, save] = useState(''),
    [busy, lock] = useState(false),
    [message, say] = useState(''),
    [selected, pick] = useState(new Set<number>()),
    [confirm, ask] = useState(false),
    [unchanged, showAll] = useState(false),
    [problems, filter] = useState(false),
    [page, move] = useState(0);
  useEffect(() => {
    const f = take('update', ctx.actor, ctx.profile);
    if (f) {
      document
        .querySelector('.fh-auto input[aria-label="Загрузить обратно"]')
        ?.scrollIntoView({ block: 'center' });
      void send('preview', f);
    }
  }, [ctx.actor, ctx.profile]);
  async function send(action: string, input?: File) {
    lock(true);
    say('');
    try {
      if (action === 'export') {
        if (exportBlocked()) return;
        const file = await (await automate(ctx, { action, from, to })).blob();
        if (exportBlocked()) return;
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'Financial-Horizon-' + from + '.xlsx';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return;
      }
      if (input) {
        set(undefined);
        ask(false);
        move(0);
        filter(false);
        showAll(false);
        if (input.size > 10485760) throw Error('Файл больше 10 МБ');
        if ((await detect(input, ctx.profile)) !== 'update')
          throw Error('Для этой таблицы используйте «Загрузить файл».');
        const bytes = new Uint8Array(await input.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 16384)
          binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
        const encoded = btoa(binary);
        const r: Preview = await (await automate(ctx, { action, file: encoded })).json();
        if (r.legacy) {
          say(
            'Книга без версии FH/2. Выберите «Загрузить файл» для сопоставления колонок без перезаписи.',
          );
          return;
        }
        set(r);
        save(encoded);
        filenameSet(input.name);
        pick(new Set(r.changes.flatMap((c, i) => (['new', 'edit'].includes(c.status) ? [i] : []))));
      } else if (review) {
        const result = await (
          await automate(ctx, {
            action,
            file,
            name: filename,
            revision: review.revision,
            preview: review.preview,
            selected: [...selected],
          })
        ).json();
        say('Применено изменений: ' + result.applied + '.');
        await onChanged?.();
        set(undefined);
        save('');
        ask(false);
      }
    } catch (e) {
      say((e as Error).message);
    } finally {
      lock(false);
    }
  }
  const rows =
    review?.changes
      .map((c, i) => ({ c, i }))
      .filter(
        ({ c }) =>
          (c.status !== 'same' || unchanged) &&
          (!problems || ['error', 'conflict', 'duplicate'].includes(c.status)),
      ) || [];
  return (
    <>
      <fieldset className="fh-auto" disabled={busy}>
        <legend>Редактируемый бюджет · Excel</legend>
        <p>
          Период {from} - {to}. Голубые поля можно менять. Пропущенные строки останутся в бюджете.
        </p>
        <button className="fh-primary" onClick={() => send('export')}>
          Скачать для редактирования
        </button>
        <label className="fh-upload">
          Обновить данные из Excel
          <input
            aria-label="Загрузить обратно"
            type="file"
            accept=".xlsx"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void send('preview', f);
            }}
          />
        </label>
        <p role="status">{busy ? 'Проверяем данные…' : message}</p>
        {review && (
          <>
            <h3>{confirm ? 'Подтверждение импорта' : 'Что изменилось · FH/2'}</h3>
            <div className="fh-stats">
              <span>Всего строк {review.changes.length}</span>
              {review.changes.some((c) => c.matched) && (
                <span>Точные повторы {review.changes.filter((c) => c.matched).length}</span>
              )}
              {Object.entries(names).map(([k, v]) => {
                const count = review.changes.filter((c) => c.status === k && !c.matched).length;
                return count ? (
                  <span key={k}>
                    <strong>{count}</strong>
                    {v}
                    <progress aria-label={v} max={review.changes.length} value={count} />
                  </span>
                ) : null;
              })}
            </div>
            <details>
              <summary>Полная сверка</summary>
              <p>Точные повторы · {review.changes.filter((c) => c.matched).length}</p>
              {Object.entries(names).map(([k, v]) => (
                <p key={k}>
                  {v} · {review.changes.filter((c) => c.status === k && !c.matched).length}
                </p>
              ))}
            </details>
            {reserveConflict(review, selected) && (
              <p role="alert">Расход затронет зарезервированные средства. Измените выбор.</p>
            )}
            <Impact review={review} selected={selected} />
            {!confirm ? (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={problems}
                    onChange={() => {
                      filter(!problems);
                      move(0);
                    }}
                  />{' '}
                  Только проблемные
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={unchanged && !problems}
                    disabled={problems}
                    onChange={() => {
                      showAll(!unchanged);
                      move(0);
                    }}
                  />
                  Показать строки без изменений
                </label>
                {rows.slice(page, page + 25).map(({ c, i }) => (
                  <article key={i}>
                    <b>
                      {c.sheet} · строка {c.line} · {c.matched ? 'Уже загружено' : names[c.status]}
                    </b>
                    {c.status !== 'same' && c.before.length > 0 && (
                      <p>При выгрузке · {describe(c, c.before)}</p>
                    )}
                    {c.status !== 'same' && c.now.length > 0 && (
                      <p>Сейчас · {describe(c, c.now)}</p>
                    )}
                    <p>Excel · {describe(c, c.values)}</p>
                    {c.status === 'conflict'
                      ? 'Изменено в бюджете. Перенесите правку в новую выгрузку.'
                      : c.status === 'same'
                        ? null
                        : c.reason || (
                            <label>
                              <input
                                type="checkbox"
                                checked={selected.has(i)}
                                onChange={() => {
                                  const s = new Set(selected);
                                  const on = !s.has(i);
                                  review.changes.forEach((v, j) => {
                                    if (j === i || (c.group && v.group === c.group)) {
                                      if (on) s.add(j);
                                      else s.delete(j);
                                    }
                                  });
                                  pick(s);
                                }}
                              />
                              {c.status === 'duplicate'
                                ? 'Это отдельная запись'
                                : 'Принять из Excel'}
                            </label>
                          )}
                  </article>
                ))}
                {page > 0 && <button onClick={() => move(page - 25)}>Предыдущие</button>}
                {rows.length > page + 25 && (
                  <button onClick={() => move(page + 25)}>Следующие</button>
                )}
                <button
                  className="fh-primary"
                  disabled={!selected.size || reserveConflict(review, selected)}
                  onClick={() => ask(true)}
                >
                  Проверить выбор · {selected.size}
                </button>
              </>
            ) : (
              <>
                <p>
                  Выбрано {selected.size}. Пропущено {review.changes.length - selected.size}.
                  Удалений нет.
                </p>
                <button className="fh-primary" onClick={() => send('apply')}>
                  Применить выбранные
                </button>
                <button onClick={() => ask(false)}>Назад</button>
              </>
            )}
            <button
              onClick={() => {
                set(undefined);
                save('');
                ask(false);
              }}
            >
              Отменить
            </button>
          </>
        )}
      </fieldset>
      <UploadHistory onChanged={onChanged} ctx={ctx} request={automate} />
    </>
  );
}

type Rows = ReturnType<typeof journalRows>;
type Categories = { id: string; name: string }[];
export function Bulk({
  ctx,
  rows,
  page,
  categories,
  parts,
}: {
  ctx: Context;
  rows: Rows;
  page: Rows;
  categories: Categories;
  parts: Parts;
}) {
  const [ids, pick] = useState<string[]>([]),
    [category, choose] = useState(''),
    [confirm, ask] = useState(false),
    [busy, lock] = useState(false),
    [message, say] = useState('');
  const [done, finish] = useState(false);
  const [rule, pattern] = useState('');
  const eligible = (r: Rows[number]) => r.kind === 'Расход' && !r.related && !parts[r.id];
  const [draft, edit] = useState<{ category: string; value: string }[]>([]);
  const amounts = draft.map((d) => {
    try {
      return parseRubMinor(d.value);
    } catch {
      return 0;
    }
  });
  const [correction, fix] = useState('');
  const original = Math.abs(rows.find((r) => r.id === ids[0])?.amount || 0);
  let amount = original;
  if (correction) {
    try {
      amount = parseRubMinor(correction);
    } catch {
      amount = 0;
    }
  }
  const left = amount - amounts.reduce<number>((s, n) => s + (n || 0), 0);
  const valid = draft.length
    ? left === 0 &&
      amounts.every((n) => n && n > 0) &&
      draft.every((d) => d.category) &&
      new Set(draft.map((d) => d.category)).size === draft.length
    : !!category;
  function change(next: string[]) {
    fix('');
    pick(next);
    edit([]);
    ask(false);
  }
  function select(value: string, update: (s: string) => void) {
    return (
      <select aria-label="Категория" value={value} onChange={(e) => update(e.target.value)}>
        <option value="">Выберите категорию</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    );
  }
  async function save() {
    lock(true);
    try {
      await automate(ctx, {
        action: 'categories',
        ids,
        category,
        correct: correction ? amount : undefined,
        parts: draft.map((d, i) => ({ category: d.category, amount: amounts[i] })),
      });
      finish(true);
      say('Обновлено операций: ' + ids.length + '.');
      lock(false);
    } catch (e) {
      say((e as Error).message);
      lock(false);
    }
  }
  async function addRule() {
    lock(true);
    try {
      const active = captureFinanceSpace();
      if (active && (active.actor !== ctx.actor || active.profileId !== ctx.profile)) throw Error();
      const response = await scopeFinanceTransport(fetch, active)('/api/finance/v2/daily', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'X-FH-Expected-Actor': ctx.actor,
          'X-FH-Expected-Profile': ctx.profile,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          version: 0,
          pattern: rule.trim(),
          match_type: 'exact',
          category_id: category,
          archived: false,
        }),
      });
      if (!response.ok) throw Error();
      say('Правило добавлено.');
      pattern('');
    } catch {
      say('Не удалось добавить правило. Категории операций сохранены.');
    } finally {
      lock(false);
    }
  }
  if (done)
    return (
      <section className="fh-auto">
        <p role="status">{message}</p>
        {!draft.length && (
          <details>
            <summary>Создать правило для будущих выписок</summary>
            <label>
              Точное назначение платежа
              <input value={rule} maxLength={100} onChange={(e) => pattern(e.target.value)} />
            </label>
            <button disabled={busy || !rule.trim()} onClick={addRule}>
              Назначать категорию «{categories.find((c) => c.id === category)?.name}»
            </button>
          </details>
        )}
        <button onClick={() => location.reload()}>Обновить журнал</button>
      </section>
    );
  const blank = { category: '', value: '' };
  return (
    <details className="fh-auto">
      <summary>Категории и разделение покупок · {ids.length}</summary>
      <fieldset disabled={busy}>
        <button onClick={() => change(page.filter(eligible).map((r) => r.id))}>
          Выбрать страницу
        </button>
        <button onClick={() => change(rows.filter(eligible).map((r) => r.id))}>
          Все результаты · {rows.filter(eligible).length}
        </button>
        <button onClick={() => change([])}>Снять выбор</button>
        {page
          .filter((r) => eligible(r) || (parts[r.id] && !r.related))
          .map((r) => (
            <div key={r.id}>
              {eligible(r) && (
                <label>
                  <input
                    type="checkbox"
                    checked={ids.includes(r.id)}
                    onChange={() =>
                      change(ids.includes(r.id) ? ids.filter((i) => i !== r.id) : [...ids, r.id])
                    }
                  />
                  {r.date} · {r.note || r.kind} · {money(r.amount)}
                </label>
              )}
              <button
                onClick={() => {
                  change([r.id]);
                  edit(
                    parts[r.id]?.map((p) => ({
                      category: p.category,
                      value: (p.amount / 100).toFixed(2),
                    })) || [blank, blank],
                  );
                }}
              >
                Разделить · {money(Math.abs(r.amount))}
              </button>
            </div>
          ))}
        {!!ids.length && (
          <>
            {draft.length ? (
              <>
                <h4>Исходная покупка · {money(original)}</h4>
                {parts[ids[0]!] && (
                  <label>
                    Исправить сумму покупки, ₽
                    <input
                      inputMode="decimal"
                      value={correction}
                      placeholder="Оставить прежнюю"
                      onChange={(e) => {
                        fix(e.target.value);
                        ask(false);
                      }}
                    />
                  </label>
                )}
                <h4>Осталось распределить {money(left)}</h4>
                {draft.map((d, i) => (
                  <div key={i}>
                    {select(d.category, (c) =>
                      edit(draft.map((x, j) => (j === i ? { ...d, category: c } : x))),
                    )}
                    <input
                      aria-label="Доля в рублях"
                      inputMode="decimal"
                      value={d.value}
                      onChange={(e) =>
                        edit(draft.map((x, j) => (j === i ? { ...d, value: e.target.value } : x)))
                      }
                    />
                    {draft.length > 2 && (
                      <button onClick={() => edit(draft.filter((_, j) => i !== j))}>Убрать</button>
                    )}
                  </div>
                ))}
                <button onClick={() => edit([...draft, blank])}>Добавить долю</button>
              </>
            ) : (
              select(category, choose)
            )}
            <p>
              Выбрано {ids.length}.{' '}
              {correction
                ? 'Будут созданы компенсация и исправленная покупка.'
                : 'Остатки не изменятся.'}{' '}
              Правило для будущих выписок можно добавить отдельно в разделе импорта.
            </p>
            {confirm ? (
              <>
                <article>
                  <b>
                    {draft.length
                      ? 'Распределение покупки'
                      : 'Новая категория · ' + categories.find((c) => c.id === category)?.name}
                  </b>
                  {rows
                    .filter((r) => ids.includes(r.id))
                    .slice(0, 25)
                    .map((r) => (
                      <p key={r.id}>
                        {r.date} · {r.note || r.kind} · {money(r.amount)} · {r.category}
                      </p>
                    ))}
                  {ids.length > 25 && <p>И ещё {ids.length - 25} операций по выбранному фильтру</p>}
                </article>
                <button disabled={!valid} onClick={save}>
                  Подтвердить · {ids.length}
                </button>
                <button onClick={() => ask(false)}>Назад</button>
              </>
            ) : (
              <button disabled={!valid} onClick={() => ask(true)}>
                Проверить выбор
              </button>
            )}
          </>
        )}
        <p role="status">{message}</p>
      </fieldset>
    </details>
  );
}

export function Regular({
  ctx,
  rows,
  entities,
  dismissed,
}: {
  ctx: Context;
  rows: Rows;
  entities: Parameters<typeof journalRows>[0];
  dismissed: string[];
}) {
  const [busy, lock] = useState(false),
    [message, say] = useState('');
  const [draft, setDraft] = useState<{
    id: string;
    title: string;
    amount: string;
    start: string;
    category: string;
  }>();
  const clean = (s: string) =>
    s
      .toLocaleLowerCase('ru')
      .replace(/[^а-яёa-z0-9]+/gu, ' ')
      .trim();
  const known = new Set(
    entities
      .filter((e) => e.kind === 'obligation' && !(e.data as { deleted_at?: string }).deleted_at)
      .map((e) => clean((e.data as { title: string }).title)),
  );
  const muted = new Set(
    rows
      .filter((r) => dismissed.includes(r.id))
      .map((r) => r.parts[0]?.account_id + '|' + clean(r.note)),
  );
  const groups = new Map<string, Rows>();
  for (const r of rows) {
    if (r.kind !== 'Расход' || r.related || !clean(r.note) || known.has(clean(r.note))) continue;
    const key = r.parts[0]?.account_id + '|' + clean(r.note);
    if (muted.has(key)) continue;
    const group = groups.get(key) || [];
    if (group.length < 3) group.push(r);
    groups.set(key, group);
  }
  const proposals = [...groups.values()].filter((g) => {
    if (g.length !== 3 || dismissed.includes(g[0]!.id)) return false;
    const months = g.map((r) => Number(r.date.slice(0, 4)) * 12 + Number(r.date.slice(5, 7)));
    const days = g.map((r) => Number(r.date.slice(-2)));
    return (
      months[0]! - months[1]! === 1 &&
      months[1]! - months[2]! === 1 &&
      days.every(
        (value, i) =>
          Math.abs(
            value -
              Math.min(
                Math.max(...days),
                new Date(
                  Date.UTC(Number(g[i]!.date.slice(0, 4)), Number(g[i]!.date.slice(5, 7)), 0),
                ).getUTCDate(),
              ),
          ) <= 2,
      )
    );
  });
  async function submit(r: Rows[number], day: string, skip: boolean) {
    lock(true);
    try {
      await automate(ctx, {
        action: skip ? 'dismiss' : 'regular',
        series: r.id,
        values: skip
          ? undefined
          : [
              draft!.title,
              parseRubMinor(draft!.amount),
              day,
              'Расход',
              draft!.category,
              'Ежемесячно',
              1,
              '',
            ],
      });
      location.reload();
    } catch (e) {
      say((e as Error).message);
      lock(false);
    }
  }
  return (
    <details className="fh-auto">
      <summary>Регулярные расходы · {proposals.length}</summary>
      {!proposals.length && <p>Новых предложений нет</p>}
      {proposals.map((g) => {
        const r = g[0]!,
          d = new Date(r.date + 'T00:00:00Z');
        const median = g.map((a) => Math.abs(a.amount)).sort((a, b) => a - b)[1]!;
        const irregular = g.some((a) => Math.abs(Math.abs(a.amount) - median) > median / 10);
        const target = d.getUTCDate();
        d.setUTCDate(1);
        do {
          d.setUTCMonth(d.getUTCMonth() + 1);
          d.setUTCDate(
            Math.min(
              target,
              new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(),
            ),
          );
          if (d.getTime() > Date.now()) break;
          d.setUTCDate(1);
        } while (d.getUTCFullYear() < 2200);
        const day = d.toISOString().slice(0, 10);
        return (
          <article key={r.id}>
            {irregular && <p>Проверьте вручную. Суммы отличаются от медианы более чем на 10%.</p>}
            <b>
              {r.note} · {money(-r.amount)} в месяц
            </b>
            <p>
              Один счёт и получатель · {g.map((a) => a.date + ' ' + money(-a.amount)).join(' · ')}
            </p>
            {g.some((a) => a.amount !== r.amount) && (
              <p>Цена изменилась. План рассчитан по последней сумме.</p>
            )}
            {draft?.id === r.id ? (
              <fieldset disabled={busy}>
                <label>
                  Название
                  <input
                    maxLength={160}
                    value={draft.title}
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  />
                </label>
                <label>
                  Сумма, ₽
                  <input
                    inputMode="decimal"
                    value={draft.amount}
                    onChange={(e) => setDraft({ ...draft, amount: e.target.value })}
                  />
                </label>
                <label>
                  Первый платёж
                  <input
                    type="date"
                    value={draft.start}
                    onChange={(e) => setDraft({ ...draft, start: e.target.value })}
                  />
                </label>
                <label>
                  Категория
                  <input
                    maxLength={100}
                    value={draft.category}
                    onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                  />
                </label>
                <button
                  disabled={!draft.title.trim() || !draft.start}
                  onClick={() => submit(r, draft.start, false)}
                >
                  Подтвердить ежемесячный платёж
                </button>
                <button onClick={() => setDraft(undefined)}>Отмена</button>
              </fieldset>
            ) : (
              <button
                disabled={busy}
                onClick={() =>
                  setDraft({
                    id: r.id,
                    title: r.note,
                    amount: (-r.amount / 100).toFixed(2),
                    start: day,
                    category: r.category,
                  })
                }
              >
                Проверить план с {day}
              </button>
            )}
            <button disabled={busy} onClick={() => submit(r, day, true)}>
              Больше не предлагать
            </button>
          </article>
        );
      })}
      <p role="status">{message}</p>
    </details>
  );
}
