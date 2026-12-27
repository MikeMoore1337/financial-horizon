import { useState } from 'react';
import { formatRubMinor as money } from './accounts-view-model';
import type { Context } from './Automation';

type Item = {
  id: string;
  name: string;
  mine: boolean;
  at: string;
  linked?: boolean;
  created: number;
  updated: number | null;
  skipped: number | null;
  errors: number | null;
  reason: string;
};
type History = { rows: Item[]; revision: number; etag: string };
type Plan = {
  id: string;
  token: string;
  items: { line: number; before: number; after: number | null }[];
  balances: { name: string; before: number; delta: number }[];
};
export function UploadHistory({
  ctx,
  request,
  onChanged,
}: {
  ctx: Context;
  onChanged?: (() => Promise<void>) | undefined;
  request: typeof import('./Automation').automate;
}) {
  const [history, set] = useState<History>(),
    [plan, show] = useState<Plan>(),
    [notice, say] = useState(''),
    [busy, lock] = useState(false);
  async function run(action: string, id?: string) {
    lock(true);
    say('');
    show(undefined);
    try {
      const value = await (
        await request(ctx, {
          action,
          id,
          revision: history?.revision ?? ctx.revision,
          etag: history?.etag,
          token: plan?.token,
        })
      ).json();
      if (action === 'uploadHistory') set(value);
      else if (value.undone) {
        set(undefined);
        say('Загрузка отменена.');
        await onChanged?.();
      } else show({ ...value, id });
    } catch (e) {
      say((e as Error).message);
      set(undefined);
    } finally {
      lock(false);
    }
  }
  return (
    <fieldset disabled={busy} className="fh-auto">
      <legend>История импортов</legend>
      <button onClick={() => run('uploadHistory')}>Показать историю</button>
      <p role="status">{notice}</p>
      {history?.rows.length === 0 && <p>Загрузок пока нет.</p>}
      {history?.rows.map((r) => (
        <details key={r.id}>
          <summary>
            {new Date(r.at).toLocaleString('ru-RU')} · {r.name}
          </summary>
          <p>
            {r.mine ? 'Вы' : 'Участник семьи'} · {r.linked ? 'Связано' : 'Создано'} {r.created} ·
            Изменено {r.updated ?? 'нет данных'} · Пропущено {r.skipped ?? 'нет данных'} · Ошибок{' '}
            {r.errors ?? 'нет данных'}
          </p>
          {r.reason || (
            <button onClick={() => run('uploadCheck', r.id)}>Проверить отмену · 30 дней</button>
          )}
          {plan?.id === r.id && (
            <>
              <h3>Отмена всей загрузки</h3>
              {plan.balances.map((a, i) => (
                <p key={i}>
                  {a.before > 0 && a.delta < 0 && a.before + a.delta >= 0 && (
                    <progress
                      className="atlas-meter"
                      aria-label="Остаток после отмены"
                      max={a.before}
                      value={a.before + a.delta}
                    />
                  )}
                  {a.name} · {money(a.before)} → {money(a.before + a.delta)} · Изменение{' '}
                  {money(a.delta)}
                </p>
              ))}
              <details>
                <summary>Затронутые строки · {plan.items.length}</summary>
                {plan.items.map((i) => (
                  <p key={i.line}>
                    Строка {i.line} · {money(i.before)} →{' '}
                    {i.after === null ? 'отменить' : money(i.after)}
                  </p>
                ))}
              </details>
              <button onClick={() => show(undefined)}>Оставить как есть</button>
              <button onClick={() => run('uploadUndo', r.id)}>
                Подтвердить отмену всей загрузки
              </button>
            </>
          )}
        </details>
      ))}
    </fieldset>
  );
}
