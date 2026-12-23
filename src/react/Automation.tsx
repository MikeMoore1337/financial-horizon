import { useState } from 'react';
import { captureFinanceSpace, scopeFinanceTransport } from '../cloud/family-space.mjs';
import { formatRubMinor as money, parseRubMinor } from './accounts-view-model';
import type { journalRows } from './DailyJournal';
import type { Parts } from '../domain/portions';
import './automation.css';

export type Context = { actor: string; profile: string; revision: number };
export async function automate(c: Context, data: Record<string, unknown>) {
  const space = captureFinanceSpace();
  const response = await scopeFinanceTransport(fetch, space)('/api/finance/v2/automation', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'X-FH-Expected-Actor': c.actor,
      'X-FH-Expected-Profile': c.profile,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ revision: c.revision, ...data }),
  });
  if (space?.signal.aborted) throw Error('Бюджет изменился');
  if (!response.ok)
    throw Error(
      response.status === 409
        ? 'Бюджет изменился. Обновите данные.'
        : (await response.json().catch(() => ({}))).detail ||
            'Не удалось сохранить. Проверьте сеть и повторите запрос.',
    );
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
};
type Preview = { preview: string; revision: number; changes: Change[]; legacy?: boolean };
function describe(row: Change, values: Change['values']) {
  const amount = row.sheet === 'Операции' ? 3 : row.sheet === 'Бюджеты' ? 0 : 1;
  return values
    .map((v, i) => (i === amount && typeof v === 'number' ? money(v) : v))
    .filter(Boolean)
    .join(' · ');
}
export function Workbook({ ctx, from, to }: { ctx: Context; from: string; to: string }) {
  const [review, set] = useState<Preview>(),
    [file, save] = useState(''),
    [busy, lock] = useState(false),
    [message, say] = useState(''),
    [selected, pick] = useState(new Set<number>()),
    [confirm, ask] = useState(false),
    [problems, filter] = useState(false),
    [page, move] = useState(0);
  async function send(action: string, input?: File) {
    lock(true);
    say('');
    try {
      if (action === 'export') {
        const url = URL.createObjectURL(await (await automate(ctx, { action, from, to })).blob());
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
        if (input.size > 10485760) throw Error('Файл больше 10 МБ');
        const bytes = new Uint8Array(await input.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 16384)
          binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
        const encoded = btoa(binary);
        const r: Preview = await (await automate(ctx, { action, file: encoded })).json();
        if (r.legacy) {
          say(
            'Книга без версии FH/2. Выберите «Импортировать XLSX» для сопоставления колонок без перезаписи.',
          );
          return;
        }
        set(r);
        save(encoded);
        pick(new Set(r.changes.flatMap((c, i) => (['new', 'edit'].includes(c.status) ? [i] : []))));
      } else if (review) {
        const result = await (
          await automate(ctx, {
            action,
            file,
            revision: review.revision,
            preview: review.preview,
            selected: [...selected],
          })
        ).json();
        say('Применено изменений: ' + result.applied + '. Обновите страницу для просмотра.');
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
          c.status !== 'same' &&
          (!problems || ['error', 'conflict', 'duplicate'].includes(c.status)),
      ) || [];
  return (
    <fieldset className="fh-auto" disabled={busy}>
      <legend>Редактируемый бюджет · Excel</legend>
      <p>
        Период {from} - {to}. Голубые поля можно менять. Пропущенные строки останутся в бюджете.
      </p>
      <button onClick={() => send('export')}>Скачать XLSX</button>
      <label>
        Загрузить обратно
        <input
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
          <div>
            {Object.entries(names).map(([k, v]) => (
              <span key={k}>
                {v} · {review.changes.filter((c) => c.status === k).length}　
              </span>
            ))}
          </div>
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
              {rows.slice(page, page + 25).map(({ c, i }) => (
                <article key={i}>
                  <b>
                    {c.sheet} · строка {c.line} · {names[c.status]}
                  </b>
                  {c.before.length > 0 && <p>При выгрузке · {describe(c, c.before)}</p>}
                  {c.now.length > 0 && <p>Сейчас · {describe(c, c.now)}</p>}
                  <p>Excel · {describe(c, c.values)}</p>
                  {c.reason || (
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
                      {c.status === 'duplicate' ? 'Это отдельная запись' : 'Принять из Excel'}
                    </label>
                  )}
                </article>
              ))}
              {page > 0 && <button onClick={() => move(page - 25)}>Предыдущие</button>}
              {rows.length > page + 25 && (
                <button onClick={() => move(page + 25)}>Следующие</button>
              )}
              <button disabled={!selected.size} onClick={() => ask(true)}>
                Проверить выбор · {selected.size}
              </button>
            </>
          ) : (
            <>
              <p>
                Выбрано {selected.size}. Пропущено {review.changes.length - selected.size}. Удалений
                нет.
              </p>
              <button onClick={() => send('apply')}>Применить выбранные</button>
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
      location.reload();
    } catch (e) {
      say((e as Error).message);
      lock(false);
    }
  }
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
  const groups = new Map<string, Rows>();
  for (const r of rows) {
    if (r.kind !== 'Расход' || r.related || !clean(r.note) || known.has(clean(r.note))) continue;
    const key = r.parts[0]?.account_id + '|' + clean(r.note);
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
      Math.max(...days) - Math.min(...days) <= 3
    );
  });
  async function submit(r: Rows[number], day: string, skip: boolean) {
    lock(true);
    try {
      await automate(ctx, {
        action: skip ? 'dismiss' : 'regular',
        series: r.id,
        values: [r.note, -r.amount, day, 'Расход', r.category, 'Ежемесячно', 1, ''],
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
            <b>
              {r.note} · {money(-r.amount)} в месяц
            </b>
            <p>
              Один счёт и получатель · {g.map((a) => a.date + ' ' + money(-a.amount)).join(' · ')}
            </p>
            {g.some((a) => a.amount !== r.amount) && (
              <p>Цена изменилась. План рассчитан по последней сумме.</p>
            )}
            <button disabled={busy} onClick={() => submit(r, day, false)}>
              Добавить в план с {day}
            </button>
            <button disabled={busy} onClick={() => submit(r, day, true)}>
              Отклонить
            </button>
          </article>
        );
      })}
      <p role="status">{message}</p>
    </details>
  );
}
