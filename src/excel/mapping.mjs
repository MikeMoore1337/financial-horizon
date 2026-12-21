export const fields = {
  title: 'Название',
  amount: 'Сумма, ₽',
  kind: 'Направление',
  date: 'Дата',
  category: 'Категория',
  repeat: 'Повтор',
  period: 'Расчётный период',
  principal: 'Остаток кредита, ₽',
  payment: 'Платёж, ₽',
  rate: 'Ставка, % годовых',
  months: 'Осталось месяцев',
  day: 'День платежа',
};
function positive(value, max) {
  if (!/^\d+$/.test(value) || +value < 1 || +value > max)
    throw Error('Проверьте срок и день платежа');
  return +value;
}
function minor(value, zero = false) {
  const m = /^(\d{1,11})(?:[.,](\d{1,2}))?$/.exec(value);
  if (!m) throw Error('Проверьте сумму или ставку. Пример: 1250,50');
  const n = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  if ((!zero && !n) || n > 1e12) throw Error('Сумма вне допустимого диапазона');
  return n;
}
export function mapPlan(row, index, epoch1904 = false) {
  const v = Object.fromEntries(Object.keys(fields).map((k) => [k, String(row[k] ?? '').trim()]));
  const { title, period } = v;
  if (!title || title.length > 100 || period.length > 100 || v.category.length > 80)
    throw Error('Проверьте название, период и категорию');
  let date = v.date.replace(/^(\d\d)\.(\d\d)\.(\d{4})$/, '$3-$2-$1');
  if (
    typeof row.date === 'number' &&
    Number.isInteger(row.date) &&
    row.date > 60 &&
    row.date < 100000
  )
    date = new Date(Date.UTC(1899, 11, 30 + row.date + (epoch1904 ? 1462 : 0)))
      .toISOString()
      .slice(0, 10);
  if (
    !/^(19|20)\d\d-\d\d-\d\d$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw Error('Уточните дату в формате ГГГГ-ММ-ДД');
  const kind = new Map([
    ['доход', 'income'],
    ['income', 'income'],
    ['расход', 'expense'],
    ['expense', 'expense'],
    ['кредит', 'loan'],
    ['loan', 'loan'],
  ]).get(v.kind.toLowerCase());
  if (!kind) throw Error('Укажите доход, расход или кредит');
  const note = period ? 'Расчётный период: ' + period : '';
  if (kind === 'loan') {
    if (v.amount || v.repeat)
      throw Error('Для кредита очистите общую сумму и повтор, укажите отдельные условия');
    if (typeof row.rate === 'number')
      throw Error(
        'Подтвердите ставку вручную в процентах. Для 12% введите 12, даже если Excel хранит 0,12.',
      );
    const apr = minor(v.rate, true) / 100;
    if (apr > 100) throw Error('Проверьте ставку');
    return {
      title,
      source: 'A' + index,
      openingCents: minor(v.principal),
      paymentCents: minor(v.payment),
      apr,
      termMonths: positive(v.months, 600),
      dueDay: positive(v.day, 31),
      asOfDate: date,
      schedule: [],
      note,
    };
  }
  if (v.principal || v.payment || v.rate || v.months || v.day)
    throw Error('Уточните кредитные условия или очистите лишние поля');
  const recurrence = new Map([
    ['разово', 'once'],
    ['однократно', 'once'],
    ['once', 'once'],
    ['ежемесячно', 'monthly'],
    ['monthly', 'monthly'],
    ['ежегодно', 'yearly'],
    ['yearly', 'yearly'],
  ]).get(v.repeat.toLowerCase());
  if (!recurrence || !v.category)
    throw Error('Укажите категорию и повтор: разово, ежемесячно или ежегодно');
  return {
    title,
    kind,
    amountCents: minor(v.amount),
    date,
    category: v.category,
    recurrence,
    note,
    source: 'I' + index,
  };
}
