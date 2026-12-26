import { metrics } from '../domain/metric-labels.mjs';
export class AccountSnapshotError extends Error {}
import { entryDueDate, shiftMonth } from '../../finance.js';
export function inPeriod(d, from, to) {
  if (d.deleted_at || d.starts_on > to) return false;
  if(d.recurrence_unit==='week'){
    const stride=d.recurrence_every*7*86400000;
    return Date.parse(d.starts_on)+Math.max(0,Math.ceil((Date.parse(from)-Date.parse(d.starts_on))/stride))*stride<=Date.parse(to);
  }
  const entry = {
    date: d.starts_on,
    recurrence: { month: 'monthly', year: 'yearly', none: 'once' }[d.recurrence_unit],
    recurrenceEvery: d.recurrence_every,
  };
  if (entry.recurrence === 'once') return d.starts_on >= from;
  const start = (d.starts_on > from ? d.starts_on : from).slice(0, 7);
  const stride = d.recurrence_every * (entry.recurrence === 'yearly' ? 12 : 1);
  const months =
    (Number(start.slice(0, 4)) - Number(d.starts_on.slice(0, 4))) * 12 +
    Number(start.slice(5)) -
    Number(d.starts_on.slice(5, 7));
  const first = shiftMonth(start, (stride - (months % stride)) % stride);
  for (const m of [first, shiftMonth(first, stride)]) {
    const due = entryDueDate(entry, m);
    if (due && due >= from && due <= to) return true;
  }
  return false;
}
import { workbook } from './workbook.mjs';
import { calculateGoal } from '../domain/goals/engine.ts';
import { decodeGoalEntity } from '../domain/goals/server-goals.ts';
const rub = (n) => {
  if (n == null) return null;
  if (!Number.isSafeInteger(n) || Math.abs(n) > 999999999999999)
    throw Error('Сумму нельзя точно представить в Excel');
  return n / 100;
};
export function exportBudget(entities, journal, from, to, asOf) {
  if (!from || !to || from > to) throw Error('Проверьте период');
  const byId = new Map(entities.map((e) => [e.id, e.data]));
  const rows = (kind, fn) =>
    entities.filter((e) => e.kind === kind && !e.data.deleted_at).map((e) => fn(e.data, e));
  const accounts = rows('account', (a) => {
    const { balance_minor: balance, reserved_minor: reserved, available_minor: available } = a;
    if (![balance, reserved, available].every(Number.isSafeInteger) ||
        reserved < 0 || balance - reserved !== available) {
      throw new AccountSnapshotError('Остаток и резерв не сходятся с доступной суммой. Обновите счета и повторите выгрузку.');
    }
    return [
      a.name,
      rub(balance),
      rub(reserved),
      rub(available),
      asOf,
      a.archived_at ? 'Архив' : 'Действует',
    ];
  });
  const facts = journal
    .filter((t) => t.date >= from && t.date <= to)
    .flatMap((t) =>
      t.parts.map((p, i) => [
        t.date,
        t.kind,
        t.accounts[i],
        rub(p.signed_minor),
        t.category,
        t.title,
        t.note,
      ]),
    );
  const plans = rows('obligation', (d) => d)
    .filter((d) => inPeriod(d, from, to))
    .map((d) => [
      d.title,
      d.direction === 'income' ? 'Доход' : 'Расход',
      rub(d.amount_minor),
      d.starts_on,
      d.category,
      { week:'Еженедельно', month: 'Ежемесячно', year: 'Ежегодно', none: 'Разово' }[d.recurrence_unit],
      String(d.recurrence_every),
      d.note,
      d.archived_at ? 'Архив' : '',
    ]);
  const budgets = rows('budget_rule', (d) => d)
    .filter(
      (d) =>
        d.from_month <= to.slice(0, 7) &&
        (!d.ends_before_month || d.ends_before_month > from.slice(0, 7)) &&
        (!d.archived_from_month || d.archived_from_month > from.slice(0, 7)) &&
        (d.recurrence !== 'once' || d.from_month >= from.slice(0, 7)),
    )
    .map((d) => [
      d.category_id ? byId.get(d.category_id)?.name : 'Общий',
      rub(d.limit_minor),
      d.from_month,
      d.recurrence === 'once' ? 'Разово' : 'Ежемесячно',
      d.ends_before_month,
      d.archived_from_month,
    ]);
  return workbook({
    'Счета и остатки': [
      ['Счёт', 'Остаток на счёте, ₽', metrics.reserved + ', ₽', metrics.available + ', ₽', 'Срез на', 'Состояние'],
      ...accounts,
    ],
    Операции: [
      ['Дата', 'Тип', 'Счёт', 'Изменение, ₽', 'Категория', 'Основание', 'Комментарий'],
      ...facts,
    ],
    План: [
      [
        'Название',
        'Направление',
        'Сумма, ₽',
        'Дата начала',
        'Категория',
        'Повтор',
        'Интервал',
        'Примечание и период',
        'Состояние',
      ],
      ...plans,
    ],
    Кредиты: [
      [
        'Название',
        'Исходный долг, ₽',
        'Платёж, ₽',
        'Ставка, %',
        'Дата остатка',
        'День платежа',
        'Примечание',
      ],
      ...rows('loan', (d) => [
        d.title,
        rub(d.opening_minor),
        rub(d.payment_minor),
        rub(d.apr_basis_points),
        d.as_of_date,
        String(d.due_day),
        d.note,
      ]),
    ],
    Резервы: [
      ['Название', 'Цель, ₽', 'Выделено, ₽', 'Срез на'],
      ...rows('reserve', (d) => [d.title, rub(d.target_minor), rub(d.allocated_minor), asOf]),
    ],
    Бюджеты: [
      ['Категория', 'Лимит, ₽', 'С месяца', 'Повтор', 'До месяца', 'В архиве с'],
      ...budgets,
    ],
    Цели: [
      ['Название', 'Цель, ₽', 'Накоплено, ₽', 'Срез на'],
      ...rows('goal', (d, e) => {
        const g = calculateGoal(decodeGoalEntity(e).record, '2200-12-31');
        return [g.title, rub(g.targetCents), rub(d.saved_minor), asOf];
      }),
    ],
  });
}
