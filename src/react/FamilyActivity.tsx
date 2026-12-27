import { Comparisons } from './Visuals';
import { useState } from 'react';
import { automate, type Context } from './Automation';
import { formatRubMinor as money } from './accounts-view-model';
type Entry = {
  id: string;
  author: string;
  day: string;
  kind: string;
  note?: string;
  amount?: number;
  credit?: number;
  reversed: boolean;
  payer?: string;
  allocatedBy?: string;
  parts?: Record<string, number>;
};
type Report = {
  writable: boolean;
  revision: number;
  etag: string;
  pending: number;
  purchases: { id: string; day: string; left: number }[];
  items: Entry[];
  members: { id: string; name: string }[];
  totals: { name: string; paid: number; part: number }[];
};
const kinds: Record<string, string> = {
  income: 'Доход',
  refund: 'Возврат',
  expense: 'Расход',
  transfer: 'Перевод',
  reversal: 'Отмена',
  payment: 'Платёж',
};
export function FamilyActivity({ ctx, today }: { ctx: Context; today: string }) {
  const [month, period] = useState(today.slice(0, 7)),
    [report, set] = useState<Report>(),
    [notice, say] = useState(''),
    [busy, lock] = useState(false),
    [author, filter] = useState(''),
    [chosen, choose] = useState(''),
    [percent, mode] = useState(false),
    [page, move] = useState(0);
  async function load(save?: Record<string, unknown>) {
    lock(true);
    say('');
    try {
      if (save && report)
        await automate(ctx, {
          action: 'shareSave',
          month,
          ...save,
          revision: report.revision,
          etag: report.etag,
        });
      const next: Report = await (await automate(ctx, { action: 'familyActivity', month })).json();
      set(next);
      choose('');
      filter('');
      move(0);
      if (save) say('Доли сохранены. Остатки не изменились.');
    } catch (e) {
      set(undefined);
      say((e as Error).message);
    } finally {
      lock(false);
    }
  }
  const items = report?.items.filter((t) => !author || t.author === author) ?? [];
  return (
    <details className="surface p6-family">
      <summary>Участники и общие расходы</summary>
      <fieldset disabled={busy} className="fh-auto">
        <legend>Семейный бюджет</legend>
        <label>
          Месяц{' '}
          <input
            type="month"
            value={month}
            onChange={(e) => {
              period(e.target.value);
              set(undefined);
              say('');
            }}
          />
        </label>
        <button type="button" disabled={!month} onClick={() => load()}>
          Показать расходы и историю
        </button>
        <p role="status">{notice}</p>
        {report && (
          <>
            <h3>Вклад участников</h3>
            {report.totals.map((t) => (
              <article key={t.name}>
                <b>{t.name}</b>
                <Comparisons
                  rows={[
                    ['Оплачено', t.paid],
                    ['Доля', t.part],
                  ]}
                />
                <strong>
                  Разница {t.paid > t.part ? '+' : ''}
                  {money(t.paid - t.part)}
                </strong>
              </article>
            ))}
            <p>Плюс означает оплату сверх доли. Переводы не создаются.</p>
            <p>
              Не распределено · {money(report.pending)}. Для общих счетов не указывайте личного
              плательщика без подтверждения.
            </p>
            <h3>История операций</h3>
            <label>
              Автор{' '}
              <select
                value={author}
                onChange={(e) => {
                  filter(e.target.value);
                  move(0);
                  choose('');
                }}
              >
                <option value="">Все участники</option>
                {[...new Set(report.items.map((t) => t.author))].map((a) => (
                  <option key={a}>{a}</option>
                ))}
              </select>
            </label>
            {!items.length && <p>В этом месяце операций пока нет.</p>}
            {items.slice(page, page + 20).map((t) => (
              <article key={t.id}>
                <b>
                  {t.day} · {t.id.slice(0, 8)} · {kinds[t.kind] ?? 'Операция'}
                  {t.reversed ? ' · отменено' : ''}
                </b>
                <p>
                  Автор · {t.author} {t.amount !== undefined && money(t.amount)}
                </p>
                {t.note && <p>{t.note}</p>}
                {report.writable && t.credit !== undefined && report.purchases.length > 0 && (
                  <details>
                    <summary>Связать поступление {money(t.credit)} с покупкой</summary>
                    <label>
                      Исходный расход
                      <select defaultValue="">
                        <option value="">Выберите покупку</option>
                        {report.purchases
                          .filter((p) => p.day <= t.day && p.left >= (t.credit ?? 0))
                          .map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.day} · {money(p.left)} · {p.id.slice(0, 8)}
                            </option>
                          ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      onClick={(e) => {
                        const refundOf =
                          e.currentTarget.parentElement?.querySelector('select')?.value;
                        if (refundOf) void load({ id: t.id, refundOf });
                      }}
                    >
                      Учесть как возврат по исходным долям
                    </button>
                  </details>
                )}
                {t.parts ? (
                  <details>
                    <summary>Оплатил · {t.payer}</summary>
                    <p>Распределил · {t.allocatedBy}</p>
                    {Object.entries(t.parts).map(([name, n]) => (
                      <p key={name}>
                        {name} · {money(n)}
                      </p>
                    ))}
                  </details>
                ) : (
                  report.writable &&
                  t.amount !== undefined &&
                  (chosen !== t.id ? (
                    <button
                      type="button"
                      onClick={() => {
                        choose(t.id);
                        mode(false);
                        say('');
                      }}
                    >
                      Распределить
                    </button>
                  ) : (
                    <div>
                      <label>
                        Кто оплатил{' '}
                        <select name="payer" defaultValue="">
                          <option value="">Укажите плательщика</option>
                          {report.members.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={percent}
                          onChange={(e) => mode(e.target.checked)}
                        />{' '}
                        Указать проценты вместо равных долей
                      </label>
                      {report.members.map((m) => (
                        <label key={m.id}>
                          {m.name}{' '}
                          {percent ? (
                            <input
                              name={m.id}
                              type="number"
                              step="0.01"
                              min="0"
                              max="100"
                              placeholder="%"
                            />
                          ) : (
                            <input type="checkbox" name={m.id} />
                          )}
                        </label>
                      ))}
                      <p>Выберите участников на дату покупки. Состав и доли будут зафиксированы.</p>
                      <button
                        type="button"
                        onClick={(e) => {
                          const root = e.currentTarget.parentElement!;
                          const payer = root.querySelector('select')?.value;
                          const weights: Record<string, number> = {};
                          for (const m of report.members) {
                            const input = root.querySelector<HTMLInputElement>(
                              'input[name="' + m.id + '"]',
                            )!;
                            if (!input.validity.valid) return say('Проверьте проценты');
                            const n = percent
                              ? Math.round(Number(input.value) * 100)
                              : Number(input.checked);
                            if (n) weights[m.id] = n;
                          }
                          if (
                            !payer ||
                            !Object.keys(weights).length ||
                            (percent && Object.values(weights).reduce((a, b) => a + b, 0) !== 10000)
                          )
                            return say(
                              'Укажите плательщика и участников. Сумма процентов должна равняться 100.',
                            );
                          void load({
                            id: t.id,
                            payer,
                            weights,
                            mode: percent ? 'percent' : 'equal',
                          });
                        }}
                      >
                        Сохранить распределение
                      </button>
                      <button type="button" onClick={() => choose('')}>
                        Отмена
                      </button>
                    </div>
                  ))
                )}
              </article>
            ))}
            {page > 0 && (
              <button type="button" onClick={() => move(page - 20)}>
                Предыдущие
              </button>
            )}
            {page + 20 < items.length && (
              <button type="button" onClick={() => move(page + 20)}>
                Следующие
              </button>
            )}
          </>
        )}
      </fieldset>
    </details>
  );
}
