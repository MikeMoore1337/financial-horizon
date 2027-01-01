import type { Payday } from './payday-model';
export type Config = {
  id: string;
  date: string;
  payday: string[];
  method: 'pay' | 'transfer' | 'save';
  source: string;
  account: string;
  receiving: string;
  reserve?: string;
  goal?: string;
  saved?: number;
};
export type EventRecord = {
  token: string;
  payday: string[];
  kind: string;
  total: number;
  account: string;
  source: string;
  match?: string;
  parts: { id?: string; title: string; amount: number; date: string }[];
};
export type Options = {
  version: 1;
  paydayVersion?: 4;
  revision: number;
  etag: string;
  writable: boolean;
  configs: Config[];
  events: EventRecord[];
  goals: { id: string; title: string; account: string; left: number }[];
  accounts: { id: string; name: string; available: number }[];
  reserves: {
    id: string;
    amount: number;
    account?: string;
    plan?: string;
    date: string;
    target?: number;
  }[];
  matches: {
    id: string;
    kind: string;
    day: string;
    amount: number;
    source: string;
    account?: string;
  }[];
};
export function sum(values: number[]) {
  return values.reduce((a, b) => {
    if (!Number.isSafeInteger(b) || b < 0 || !Number.isSafeInteger(a + b))
      throw Error('Проверьте суммы');
    return a + b;
  }, 0);
}
export function distribution(p: Payday, o: Options) {
  const same = (e: { payday: string[] }) => e.payday[0] === p.id && e.payday[1] === p.date;
  const accounts = new Map(o.accounts.map((a) => [a.id, a]));
  const rows = p.assignments.map((e) => {
    const config = o.configs.find((c) => same(c) && c.id === e.id && c.date === e.date) ?? e.config;
    const reserve = o.reserves.find((r) =>
      r.plan ? r.plan === e.id && r.date === e.date : r.id === config?.reserve,
    );
    const periodic = o.reserves.find((r) => r.plan === e.id);
    const mismatch =
      !!periodic &&
      (periodic.date !== e.date ||
        (periodic.target !== undefined && periodic.target !== e.plannedCents));
    const held = config?.goal ? (config.saved ?? 0) : (reserve?.amount ?? 0);
    const prepared = Math.min(e.unpaidCents, held);
    const excess = held - prepared;
    const need = e.unpaidCents - prepared;
    const valid =
      !mismatch &&
      !e.attention &&
      config &&
      (!config.goal ||
        !need ||
        o.goals.some(
          (g) =>
            g.id === config.goal &&
            g.account === config.account &&
            need <= (g.left ?? Number.MAX_SAFE_INTEGER),
        )) &&
      [config.source, config.account, config.receiving].every((a) => accounts.has(a));
    const status = !e.unpaidCents
      ? 'Оплачено'
      : prepared
        ? need
          ? 'Частично подготовлено'
          : config?.method === 'save'
            ? 'Отложено'
            : 'На счёте'
        : 'Запланировано';
    return {
      ...e,
      mismatch,
      attention: !!e.attention || (!!config && !valid),
      prepared,
      excess,
      need,
      status,
      config: valid ? config : undefined,
      reserve,
    };
  });
  const remaining = new Map(o.accounts.map((a) => [a.id, Math.max(0, a.available)]));
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const c = r.config;
    if (!c || !r.need) continue;
    if (c.method !== 'transfer') {
      remaining.set(c.account, Math.max(0, remaining.get(c.account)! - r.need));
      continue;
    }
    const key = [c.source, c.account].join(':');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  const transfers = [...groups]
    .map(([key, parts]) => ({
      key,
      parts: parts.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => a.parts[0]!.date.localeCompare(b.parts[0]!.date) || a.key.localeCompare(b.key))
    .map(({ key, parts }) => {
      const { source, account } = parts[0]!.config!;
      const amount = sum(parts.map((x) => x.need)),
        available = remaining.get(source)!;
      remaining.set(source, Math.max(0, available - amount));
      return {
        key,
        parts,
        source,
        account,
        amount,
        available,
        shortfall: Math.max(0, amount - available),
      };
    });
  const prepared = sum(rows.map((x) => x.prepared)),
    left = sum(rows.map((x) => x.need)),
    paid = sum(rows.map((x) => x.settledCents));
  return { rows, accounts, transfers, prepared, left, paid, events: o.events.filter(same) };
}
export type Row = ReturnType<typeof distribution>['rows'][number];
