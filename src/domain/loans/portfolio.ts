import { calculateLoan } from './engine.ts';
import { assertMoney, parseDate, monthDueDate } from './math.ts';
import type { LoanTerms, PaymentEvent } from './types.ts';
export type Contract = { id: string; name: string; terms: LoanTerms; events: PaymentEvent[] };
export type Options = {
  today: string;
  start: string;
  extra: number;
  once: boolean;
  reuse: boolean;
  manual: number[];
};
export const strategies = [
  'По договору',
  'Высокая ставка',
  'Малый долг',
  'Пропорционально',
  'Вручную',
];
export function sum(values: number[]) {
  const n = values.reduce((a, b) => a + BigInt(b), 0n);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < -BigInt(Number.MAX_SAFE_INTEGER))
    throw Error('Сумма вне диапазона');
  return Number(n);
}
type Share = { id: string; balance: number; cap: number; rate: number };
export function allocate(
  mode: number,
  items: Share[],
  extra: number,
  free: number,
  manual: number[],
) {
  const out = items.map(() => 0);
  const ids = items.map((_, i) => i);
  const byId = (i: number, j: number) => items[i]!.id.localeCompare(items[j]!.id);
  const highest = (i: number, j: number) => items[j]!.rate - items[i]!.rate || byId(i, j);
  let pool = sum([mode === 4 ? sum(manual) : extra, free]);
  function give(i: number, amount: number) {
    const n = Math.min(items[i]!.cap - out[i]!, pool, amount);
    out[i] = out[i]! + n;
    pool -= n;
  }
  if (mode === 4) manual.forEach((v, i) => give(i, v));
  if (mode === 3) {
    const total = sum(items.map((x) => x.balance));
    if (total) {
      const numerator = items.map((x) => BigInt(x.balance) * BigInt(pool));
      const fractions = numerator.map((x) => Number(x % BigInt(total)));
      numerator.forEach((x, i) => give(i, Number(x / BigInt(total))));
      for (const i of ids.sort((i, j) => fractions[j]! - fractions[i]! || byId(i, j)))
        if (items[i]!.balance) give(i, 1);
    }
  }
  for (const i of ids.sort(
    mode === 2 ? (i, j) => items[i]!.balance - items[j]!.balance || byId(i, j) : highest,
  ))
    give(i, pool);
  return out;
}
function* calculateSteps(input: Contract[], o: Options) {
  parseDate(o.today);
  parseDate(o.start);
  if (!input.length || new Set(input.map((c) => c.id)).size !== input.length || o.start <= o.today)
    throw Error('Выберите кредиты и будущую дату начала');
  assertMoney(o.extra, 'extra');
  o.manual.forEach((v) => assertMoney(v, 'manual'));
  if (o.manual.length !== input.length || sum(o.manual) > o.extra)
    throw Error('Ручное распределение превышает доступную сумму');
  const original = input.map((c) => {
    if (c.events.some((e) => e.date > o.today)) throw Error('Проверьте даты оплат');
    const actual = calculateLoan(c.terms, c.events, { mode: 'actual', asOfDate: o.today });
    const base = calculateLoan(c.terms, c.events, { mode: 'forecast', asOfDate: o.today });
    const rows = base.rows.filter((r) => r.kind === 'forecast');
    if (!base.complete || !rows.length || actual.complete)
      throw Error('Исключите закрытые кредиты или уточните график');
    return {
      ...c,
      rows,
      principal: actual.principalBalanceCents,
      minimum: rows[0]!.plannedPaymentCents,
    };
  });
  const principal = sum(original.map((c) => c.principal));

  const last = original
    .map((c) => c.rows.at(-1)!.date)
    .sort()
    .at(-1)!;
  const months = new Set(original.flatMap((c) => c.rows.map((r) => r.date.slice(0, 7))));
  const start = o.start.slice(0, 7);
  if (!months.has(start) || o.start > last) throw Error('Дата начала за пределами графика');
  const results = [];
  for (const [mode, name] of strategies.entries()) {
    const loans = original.map((c) => ({
      ...c,
      events: [...c.events],
      balance: c.principal,
      closed: '',
    }));
    const history = [];
    let interest = 0;
    for (const month of [...months].sort()) {
      yield;
      const capacity = original.filter((c) => c.rows[0]!.date.slice(0, 7) <= month);
      const ceiling = sum(capacity.map((c) => c.minimum));
      const due = loans.map((c) => c.rows.find((x) => x.date.startsWith(month)));
      const required = sum(due.map((r) => r?.amountCents ?? 0));
      const date = [
        ...due.map((r) => r?.date || ''),
        ...capacity.map((c) =>
          monthDueDate(
            c.rows[0]!.date,
            (+month.slice(0, 4) - Number(c.rows[0]!.date.slice(0, 4))) * 12 +
              Number(month.slice(5)) -
              Number(c.rows[0]!.date.slice(5, 7)),
            c.terms.dueDayAnchor ?? Number(c.terms.firstDueDate.slice(8)),
          ),
        ),
        month === start ? o.start : '',
      ]
        .sort()
        .at(-1)!;
      if (!date) continue;
      due.forEach((r, i) => {
        if (!r) return;
        const c = loans[i]!;
        c.events.push({
          id: 'due-' + month,
          type: 'payment',
          paymentKind: 'regular',
          date: r.date,
          amountCents: r.amountCents,
        });
        interest = sum([interest, r.interestPaidCents]);
        c.balance = r.balanceCents;
        if (!r.balanceCents && !r.unpaidInterestCents) c.closed = r.date;
      });
      const active = mode !== 0 && month >= start;
      const spend = active && (!o.once || month === start);
      const released = Math.max(0, ceiling - required);
      const free = active && o.reuse ? released : 0;
      const extra = spend ? o.extra : 0;
      const available = loans.map((c) => {
        const debt =
          c.closed || (!extra && !free)
            ? 0
            : calculateLoan(c.terms, c.events, { mode: 'actual', asOfDate: date })
                .remainingDebtCents;
        return { id: c.id, rate: c.terms.annualRateMicroPercent, balance: c.balance, cap: debt };
      });
      const payments = allocate(mode, available, extra, free, spend ? o.manual : []);
      payments.forEach((v, i) => {
        if (!v) return;
        const c = loans[i]!;
        c.events.push({
          id: 'extra-' + month,
          type: 'payment',
          paymentKind: 'extra',
          strategy: 'shorten-term',
          date,
          amountCents: v,
        });
        const result = calculateLoan(c.terms, c.events, { mode: 'forecast', asOfDate: date });
        const event = result.history.at(-1)!;
        interest = sum([interest, event.interestPaidCents!]);
        c.balance = event.balanceCents;
        c.rows = result.rows.filter((x) => x.kind === 'forecast');
        if (!c.rows.length && result.complete) c.closed = date;
      });
      history.push({ date, required, released, payments, out: sum([required, ...payments]) });
      if (loans.every((c) => c.closed)) break;
    }
    const total = sum(history.map((h) => h.out));
    if (!loans.every((c) => c.closed) || total !== sum([principal, interest]))
      throw Error('Не удалось сверить график');
    const closed = loans.map((c) => c.closed).sort();
    results.push({
      name,
      principal,
      total,
      interest,
      history,
      first: closed[0]!,
      last: closed.at(-1)!,
      drop: history.find((h) => h.released > 0)?.date || '',
      order: loans
        .map((c) => ({ id: c.id, name: c.name, date: c.closed }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    });
  }
  return results;
}
export function comparePortfolio(input: Contract[], o: Options) {
  const iterator = calculateSteps(input, o);
  let step = iterator.next();
  while (!step.done) step = iterator.next();
  return step.value;
}
export async function compareResponsive(input: Contract[], o: Options, signal: AbortSignal) {
  const iterator = calculateSteps(input, o);
  let last = performance.now();
  while (!signal.aborted) {
    const step = iterator.next();
    if (step.done) return step.value;
    if (performance.now() - last >= 12) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      last = performance.now();
    }
  }
  return null;
}
