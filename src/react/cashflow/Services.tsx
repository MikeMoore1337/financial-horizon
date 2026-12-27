import { useState } from 'react';
import { addMonthsAnchored } from '../../domain/cashflow/calendar';
import { addCents } from '../../domain/cashflow/adapters';
import { equivalent, type Service, type Selection } from '../../domain/cashflow/services';
import { source } from '../../domain/cashflow/planning';
import type { CashflowResult } from '../../domain/cashflow/types';
import { formatSummaryMinor as money } from '../accounts-view-model';

export function Services({
  muted,
  mute,
  projectYear,
  archive,
  payments,
  items,
  selection,
  write,
  change,
  r,
  account,
}: {
  projectYear?: (() => CashflowResult | null) | undefined;
  archive?: ((id: string) => Promise<void>) | undefined;
  payments: { obligation_id: string; paid_on?: string; amount_minor: number }[];
  items: (Service & { category?: string | null })[];
  muted: string[];
  mute: (ids: string[]) => void;
  selection: Selection;
  write: boolean;
  change: (s: Selection) => void;
  r: CashflowResult;
  account: (id: string) => string;
}) {
  const [opened, open] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  let year: CashflowResult | null = null;
  try {
    if (opened) year = projectYear?.() ?? null;
  } catch {
    year = null;
  }
  function report(list: Service[]) {
    const ids = new Set(list.map((x) => x.id));
    const end = addMonthsAnchored(r.asOfDate, 12);
    const paid = payments
      .filter((x) => ids.has(x.obligation_id) && x.paid_on?.slice(0, 7) === r.asOfDate.slice(0, 7))
      .reduce((a, x) => addCents(a, x.amount_minor), 0);
    const plan =
      year && year.endDate >= end
        ? year.occurrences
            .filter((o) => ids.has(source(o.planId)) && o.date >= r.asOfDate && o.date < end)
            .reduce((a, x) => addCents(a, x.remainingCents), 0)
        : null;
    return (
      <p>
        Оплачено за месяц · {money(paid)}. План на 12 месяцев ·{' '}
        {plan === null ? 'неполный прогноз' : money(plan)}
      </p>
    );
  }
  const options = items.filter((item) => ['month', 'year', 'week'].includes(item.recurrence_unit));
  const active = options.filter((item) =>
    ['active', 'unwanted'].includes(selection[item.id] ?? ''),
  );
  function monthlyTotal() {
    try {
      return equivalent(active).month;
    } catch {
      return 0;
    }
  }
  const monthly = opened ? monthlyTotal() : 0;
  function total(list: Service[]) {
    try {
      const x = equivalent(list);
      return money(x.month) + ' в месяц · ' + money(x.year) + ' в год';
    } catch {
      return 'Проверьте суммы и периодичность';
    }
  }
  return (
    <details onToggle={(e) => open(e.currentTarget.open)}>
      <summary>Подписки · {active.length}</summary>
      {opened && report(active)}
      <p role="status">{message}</p>
      <p>По текущим ценам · {total(active)}</p>
      {opened && active.length > 0 && (
        <div className="atlas-services">
          {active.map((item) => {
            try {
              const cost = equivalent([item]).month,
                all = monthly;
              return all > 0 && cost >= 0 ? (
                <div key={item.id}>
                  <span>{item.title}</span>
                  <b>{money(cost)} / мес.</b>
                  <progress
                    className="atlas-meter"
                    aria-label={item.title}
                    max={all}
                    value={cost}
                  />
                </div>
              ) : null;
            } catch {
              return null;
            }
          })}
        </div>
      )}
      <p>Можно сэкономить · {total(active.filter((item) => selection[item.id] === 'unwanted'))}</p>
      <p>
        Выберите услуги из регулярных платежей. Отметки меняют только этот список. Для отмены услуги
        обратитесь к поставщику и обновите платёж в календаре.
      </p>
      {!options.length && (
        <p>Добавьте регулярный платёж или подтвердите предложение в журнале операций.</p>
      )}
      {options.map((item) => {
        const next = (year ?? r).occurrences.find(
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
            <p>
              {item.category ?? 'Без категории'} · {total([item])}
            </p>
            {opened && report([item])}
            {archive && write && selection[item.id] && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  if (
                    !window.confirm(
                      'Перенести регулярный платёж в архив с сегодняшнего дня? Он исчезнет из плана. История оплат сохранится. Восстановить можно в календаре. Услугу у поставщика это не отменит.',
                    )
                  )
                    return;
                  setBusy(true);
                  setMessage('');
                  try {
                    await archive(item.id);
                  } catch {
                    setMessage(
                      'Не удалось изменить план. Проверьте связи платежа и обновите данные.',
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Приостановить или завершить учёт в плане
              </button>
            )}
            <p>
              {next
                ? 'Ближайшая оплата ' + next.date + ' · ' + money(next.remainingCents)
                : 'Нет списания в текущем прогнозе'}
            </p>
            {selection[item.id] && (
              <label>
                <input
                  type="checkbox"
                  disabled={!write}
                  checked={muted.includes(item.id)}
                  onChange={(e) =>
                    mute(
                      e.target.checked ? [...muted, item.id] : muted.filter((id) => id !== item.id),
                    )
                  }
                />
                Не напоминать об этой услуге в бюджете
              </label>
            )}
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
              </select>
            </label>
          </details>
        );
      })}
      {write && <small>Подтвердите изменения кнопкой сохранения настроек бюджета внизу.</small>}
    </details>
  );
}
