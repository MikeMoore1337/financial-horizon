import { equivalent, type Service, type Selection } from '../../domain/cashflow/services';
import { source } from '../../domain/cashflow/planning';
import type { CashflowResult } from '../../domain/cashflow/types';
import { formatSummaryMinor as money } from '../accounts-view-model';

export function Services({
  items,
  selection,
  write,
  change,
  r,
  account,
}: {
  items: Service[];
  selection: Selection;
  write: boolean;
  change: (s: Selection) => void;
  r: CashflowResult;
  account: (id: string) => string;
}) {
  const options = items.filter((item) => ['month', 'year', 'week'].includes(item.recurrence_unit));
  const active = options.filter((item) =>
    ['active', 'unwanted'].includes(selection[item.id] ?? ''),
  );
  function total(list: Service[]) {
    try {
      const x = equivalent(list);
      return money(x.month) + ' в месяц · ' + money(x.year) + ' в год';
    } catch {
      return 'Проверьте суммы и периодичность';
    }
  }
  return (
    <details>
      <summary>Подписки · {active.length}</summary>
      <p>По текущим ценам · {total(active)}</p>
      <p>Можно сэкономить · {total(active.filter((item) => selection[item.id] === 'unwanted'))}</p>
      <p>
        Выберите услуги из регулярных платежей. Отметки меняют только этот список. Для отмены услуги
        обратитесь к поставщику и обновите платёж в календаре.
      </p>
      {!options.length && (
        <p>Добавьте регулярный платёж или подтвердите предложение в журнале операций.</p>
      )}
      {options.map((item) => {
        const next = r.occurrences.find(
          (o) => source(o.planId) === item.id && o.remainingCents > 0 && o.date >= r.asOfDate,
        );
        return (
          <details key={item.id}>
            <summary>
              {item.title} · {money(item.amount_minor)}
            </summary>
            <p>
              Интервал · {item.recurrence_every}{' '}
              {item.recurrence_unit === 'month'
                ? 'мес.'
                : item.recurrence_unit === 'week'
                  ? 'нед.'
                  : 'г.'}{' '}
              · {account(item.id)}
            </p>
            <p>{total([item])}</p>
            <p>
              {next
                ? 'Ближайшая оплата ' + next.date + ' · ' + money(next.remainingCents)
                : 'Нет списания в текущем прогнозе'}
            </p>
            <label>
              Учёт услуги
              <select
                disabled={!write}
                value={selection[item.id] ?? ''}
                onChange={(e) => {
                  const updated = { ...selection };
                  if (!e.target.value) delete updated[item.id];
                  else updated[item.id] = e.target.value as Selection[string];
                  change(updated);
                }}
              >
                <option value="">Не подписка</option>
                <option value="active">Активна</option>
                <option value="unwanted">Ненужная</option>
                <option value="paused">Пауза в списке</option>
                <option value="ended">Учёт завершён</option>
              </select>
            </label>
          </details>
        );
      })}
      {write && <small>Подтвердите изменения кнопкой сохранения настроек бюджета внизу.</small>}
    </details>
  );
}
