import type { BudgetOperation } from '../budgets/index.ts';
import type { AnalyticsReport } from './types.ts';
export function exact(n: bigint) {
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < -BigInt(Number.MAX_SAFE_INTEGER))
    throw Error('Сумма вне диапазона');
  return Number(n);
}
export function contributions(a: AnalyticsReport, b: AnalyticsReport) {
  const before = new Map(a.categories.map((c) => [c.categoryId, c]));
  const after = new Map(b.categories.map((c) => [c.categoryId, c]));
  const rows = Array.from(new Set([...before.keys(), ...after.keys()]))
    .map((id) => {
      const x = before.get(id),
        y = after.get(id);
      const left = x?.expenseMinor ?? 0,
        right = y?.expenseMinor ?? 0;
      return {
        id,
        name: (y ?? x)!.name,
        left,
        right,
        archived: !!(y ?? x)?.archived,
        change: exact(BigInt(right) - BigInt(left)),
        state: !x?.hasActual && right ? 'Новая' : !y?.hasActual && left ? 'Исчезла' : '',
      };
    })
    .filter(
      (r) =>
        r.left ||
        r.right ||
        [before.get(r.id), after.get(r.id)].some((c) => c?.hasActual && !c.incomeMinor),
    )
    .sort(
      (x, y) => Math.abs(y.change) - Math.abs(x.change) || String(x.id).localeCompare(String(y.id)),
    );
  const delta = exact(BigInt(b.totals.expenseMinor) - BigInt(a.totals.expenseMinor));
  if (rows.reduce((n, r) => n + BigInt(r.change), 0n) !== BigInt(delta))
    throw Error('Расходы не сходятся');
  return { delta, rows };
}
export function limitOutlook(
  fact: number,
  known: number,
  limit: number | null,
  samples: number[],
  days: number,
  complete = true,
) {
  const sorted = [...samples].sort((a, b) => a - b);
  const estimate = !complete ? null : days === 0 ? 0 : sorted.length === 3 ? sorted[1]! : null;
  const floor = exact(BigInt(fact) + BigInt(known));
  const projected = estimate === null ? null : exact(BigInt(floor) + BigInt(estimate));
  const high = projected === null ? null : days ? exact(BigInt(floor) + BigInt(sorted[2]!)) : floor;
  const status =
    limit === null
      ? 'Без лимита'
      : fact > limit
        ? 'Лимит уже превышен'
        : floor > limit
          ? 'Известные расходы выше лимита'
          : projected === null
            ? 'Недостаточно данных'
            : projected > limit
              ? 'Прогноз выше лимита'
              : high! > limit
                ? 'Есть риск превышения'
                : projected === limit
                  ? 'Ровно в пределах лимита'
                  : 'В пределах лимита';
  return {
    status,
    estimate,
    projected,
    high,
    over: limit === null ? null : Math.max(0, (projected ?? floor) - limit),
  };
}
export function monthEnd(month: string) {
  return new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).toISOString().slice(0, 10);
}
export function forecastData(ops: BudgetOperation[], today: string) {
  const month = today.slice(0, 7),
    day = Number(today.slice(8)),
    days = Number(monthEnd(month).slice(8)) - day;
  const observed = new Set<string>();
  const first = ops.reduce(
    (s, o) =>
      o.status === 'confirmed' && o.kind === 'expense' && o.occurredOn < s ? o.occurredOn : s,
    today,
  );
  const byId = new Map(ops.map((o) => [o.id, o]));
  const totals = new Map<string, bigint>();
  const categories = new Set<string>();
  const add = (key: string, n: number) => totals.set(key, (totals.get(key) ?? 0n) + BigInt(n));
  for (const o of ops) {
    if (o.status !== 'confirmed' || o.occurredOn > today) continue;
    const src = o.reversedTransactionId ? byId.get(o.reversedTransactionId) : o;
    if (!src || !(src.kind === 'expense' || (src.kind === 'payment' && src.signedMinor < 0)))
      continue;
    const id = src.categoryId ?? '';
    const m = o.occurredOn.slice(0, 7);
    if (o.kind === 'expense') observed.add(id + ':' + m);
    if (m === month) {
      categories.add(id);
      add(id, -o.signedMinor);
    } else if (src.kind === 'expense' && Number(o.occurredOn.slice(8)) > day)
      add(id + ':' + m, -o.signedMinor);
  }
  const history: { m: string; left: number }[] = [];
  for (let i = 1; i <= 12 && history.length < 3; i++) {
    const m = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5) - 1 - i, 1))
      .toISOString()
      .slice(0, 7);
    if (m + '-01' < first) break;
    const left = Number(monthEnd(m).slice(8)) - day;
    if (left > 0) history.push({ m, left });
  }
  return {
    days,
    categories,
    get(id: string) {
      const samples = history
        .filter(({ m }) => observed.has(id + ':' + m))
        .map(({ m, left }) => {
          const v = (totals.get(id + ':' + m) ?? 0n) * BigInt(days);
          return v <= 0n ? 0 : exact((v * 2n + BigInt(left)) / (2n * BigInt(left)));
        });
      return { fact: exact(totals.get(id) ?? 0n), samples };
    },
  };
}
export function capitalSeries(
  accounts: { id: string; name: string; openingMinor: number }[],
  postings: { accountId: string; date: string; signedMinor: number }[],
  today: string,
  count: number,
  dates?:readonly string[],
) {
  const sorted = [...postings].sort((a, b) => a.date.localeCompare(b.date));
  const balances = new Map(accounts.map((a) => [a.id, BigInt(a.openingMinor)]));
  const seen = new Set<string>();
  let cursor = 0;
  return Array.from({ length: count }, (_, i) => {
    const date = dates?.[i]??(
      i === count - 1
        ? today
        : new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - count + 1 + i, 0))
            .toISOString()
            .slice(0, 10));
    while (cursor < sorted.length && sorted[cursor]!.date <= date) {
      const p = sorted[cursor++]!;
      balances.set(p.accountId, balances.get(p.accountId)! + BigInt(p.signedMinor));
      seen.add(p.accountId);
    }
    const complete =
      accounts.length > 0 &&
      (date === today || accounts.every((a) => !a.openingMinor || seen.has(a.id))) &&
      (date === today || seen.size > 0);
    const assets = complete ? exact([...balances.values()].reduce((s, v) => s + v, 0n)) : null;
    return {
      date,
      assets,
      items: complete
        ? accounts.map((a) => ({ name: a.name, value: exact(balances.get(a.id)!) }))
        : [],
    };
  });
}
