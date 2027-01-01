/** A saved decision is not a payment or an instance of a future obligation. */
export type Funding = [string, string];
export type Decision = {
  kind: 'move' | 'rule' | 'contribution' | 'plan';
  id: string;
  revision: number;
  date: string;
  active: boolean;
  end?: string;
  target?: Funding;
  original?: Funding;
  offset?: number;
  weekly_lag?: number;
  fixed?: number;
  paid?: number;
  late?: boolean;
  amount?: number;
  expected?: string;
  closed?: boolean;
  method?: 'transfer' | 'save' | 'pay';
  source?: string;
  account?: string;
  receiving?: string;
  goal?: string;
};
type Item = { payday?: Decision[] };

export function decisions(value: unknown, id: string): Decision[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some(
      (x) =>
        !x ||
        x.id !== id ||
        !['move', 'rule', 'contribution', 'plan'].includes(x.kind) ||
        !Number.isSafeInteger(x.revision) ||
        x.revision < 1 ||
        typeof x.active !== 'boolean' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(x.date) ||
        (x.amount !== undefined && (!Number.isSafeInteger(x.amount) || x.amount < 1)) ||
        (x.fixed !== undefined && (!Number.isSafeInteger(x.fixed) || x.fixed < 0)),
    )
  )
    throw Error('Проверьте правила распределения');
  return value;
}

export function version(item: Item, kind: Decision['kind'], day: string, goal?: string) {
  let best: Decision | undefined;
  for (const x of item.payday ?? []) {
    if (x.kind !== kind || (kind === 'contribution' && x.goal !== goal)) continue;
    if (kind === 'move' || kind === 'plan' ? x.date !== day : x.date > day) continue;
    if (!best || x.date > best.date || (x.date === best.date && x.revision > best.revision))
      best = x;
  }
  return best;
}
export function effective(item: Item, kind: Decision['kind'], day: string, goal?: string) {
  const x = version(item, kind, day, goal);
  return x?.active && (!x.end || x.end > day) ? x : undefined;
}

export function preference(rule: Decision | undefined, id: string, date: string, payday: Funding) {
  if (!rule?.method || !rule.account || !rule.source || !rule.receiving) return;
  return {
    id,
    date,
    payday,
    method: rule.method,
    account: rule.account,
    source: rule.source,
    receiving: rule.receiving,
    goal: rule.goal ?? undefined,
    saved: 0,
  };
}
