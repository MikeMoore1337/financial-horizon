import type { Context } from './Automation';

type Person = { id: string; name: string };
export type Entry = {
  id: string;
  author: string;
  day: string;
  kind: string;
  note?: string;
  amount?: number;
  credit?: number;
  reversed: boolean;
  payer?: string;
  parts?: Record<string, number>;
  payerId?: string;
  allocatedBy?: string;
  allocations?: Record<string, number>;
  issue?: 'unassigned' | 'linked' | 'payer' | 'refund' | 'invalid';
};
export type Report = {
  writable: boolean;
  revision: number;
  etag: string;
  pending: number;
  purchases: { id: string; day: string; left: number }[];
  items: Entry[];
  members: Person[];
  totals: (Person & { paid: number; part: number })[];
  settlement: {
    month: string;
    profileId: string;
    currency: string;
    itemCount: number;
    state: 'ready' | 'balanced' | 'returned' | 'empty' | 'reversed' | 'incomplete';
    pairs: { payer: string; recipient: string; amount: number }[];
  };
};

// The pre-settlement endpoint has presentation labels only. Never reconstruct IDs from them.
export type LegacyReport = Omit<Report, 'totals' | 'settlement'> & {
  settlement?: never;
  totals: { id?: never; name: string; paid: number; part: number }[];
};

const text = (value: string | undefined) => typeof value === 'string' && value.trim().length > 0;
const unique = (rows: { id: string }[]) =>
  Array.isArray(rows) &&
  rows.every((r) => text(r.id)) &&
  new Set(rows.map((r) => r.id)).size === rows.length;
const minor = Number.isSafeInteger;

function validLegacy(data: LegacyReport): boolean {
  const keys = [
    'revision',
    'etag',
    'writable',
    'members',
    'items',
    'purchases',
    'pending',
    'totals',
  ];
  if (Object.keys(data).some((k) => !keys.includes(k))) return false;
  let pending = 0,
    confirmed = 0n;
  for (const row of data.items) {
    if ('issue' in row || 'allocations' in row || 'payerId' in row) return false;
    if (row.reversed || !['expense', 'refund'].includes(row.kind)) {
      if (row.amount !== undefined || row.parts || row.payer) return false;
      continue;
    }
    const n = row.amount;
    if (n === undefined || !minor(n) || (row.kind === 'expense' ? n <= 0 : n >= 0)) return false;
    if (!('parts' in row)) {
      if (row.kind !== 'expense' || 'payer' in row || 'allocatedBy' in row) return false;
      pending += n;
      continue;
    }
    if (
      !text(row.payer) ||
      !text(row.allocatedBy) ||
      !row.parts ||
      typeof row.parts !== 'object' ||
      Array.isArray(row.parts)
    )
      return false;
    let left = BigInt(n);
    for (const [label, part] of Object.entries(row.parts)) {
      if (!text(label) || !minor(part) || (n > 0 && part < 0)) return false;
      left -= BigInt(part);
    }
    if (left !== 0n) return false;
    confirmed += BigInt(n);
  }
  let paid = 0n,
    part = 0n;
  for (const t of data.totals) {
    if ('id' in t || !text(t.name) || !minor(t.paid) || !minor(t.part) || !minor(t.paid - t.part))
      return false;
    paid += BigInt(t.paid);
    part += BigInt(t.part);
  }
  return pending === data.pending && paid === confirmed && part === confirmed;
}

// Check the server's proof against the selected journal before displaying any result.
// Never match participants by labels or construct replacement recommendations here.
export function validReport(data: Report | LegacyReport, ctx: Context, month: string): boolean {
  const { settlement: s, items, members, totals, purchases } = data;
  if (
    !minor(data.revision) ||
    data.revision < ctx.revision ||
    !text(data.etag) ||
    !minor(data.pending) ||
    typeof data.writable !== 'boolean' ||
    !unique(items) ||
    !unique(members) ||
    !members.some((m) => m.id === ctx.actor) ||
    !members.every((m) => /^[a-f0-9]{32}$/.test(m.id) && text(m.name)) ||
    !unique(purchases) ||
    !purchases.every((p) => text(p.day) && minor(p.left) && p.left > 0) ||
    !Array.isArray(totals)
  )
    return false;
  for (const row of items) {
    if (
      !text(row.author) ||
      !text(row.kind) ||
      !text(row.day) ||
      !row.day.startsWith(month + '-') ||
      !/^\d{4}-\d{2}-\d{2}$/.test(row.day) ||
      typeof row.reversed !== 'boolean' ||
      (row.note != null && typeof row.note !== 'string') ||
      (row.credit !== undefined && (!minor(row.credit) || row.credit <= 0 || row.kind !== 'income'))
    )
      return false;
  }
  if (!('settlement' in data)) return validLegacy(data);
  if (
    !s ||
    s.profileId !== ctx.profile ||
    s.month !== month ||
    s.currency !== 'RUB' ||
    !Array.isArray(s.pairs) ||
    items.length !== s.itemCount ||
    !unique(totals) ||
    new Set(totals.map((t) => t.name)).size !== totals.length
  )
    return false;

  const ledger = new Map<string, { paid: bigint; part: bigint; balance: number; seen: boolean }>();
  for (const t of totals) {
    if (!text(t.name) || !minor(t.paid) || !minor(t.part) || !minor(t.paid - t.part)) return false;
    ledger.set(t.id, {
      paid: BigInt(t.paid),
      part: BigInt(t.part),
      balance: t.paid - t.part,
      seen: false,
    });
  }
  let pending = 0,
    incomplete = false,
    reversed = false,
    refund = false;
  for (const row of items) {
    if (row.reversed || !['expense', 'refund'].includes(row.kind)) {
      if (row.issue || row.amount !== undefined || row.allocations) return false;
      reversed ||= row.reversed && row.kind === 'expense';
      continue;
    }
    const n = row.amount;
    if (n === undefined || !minor(n) || (row.kind === 'expense' ? n <= 0 : n >= 0)) return false;
    if (row.issue) {
      if (
        !['unassigned', 'linked', 'payer', 'refund', 'invalid'].includes(row.issue) ||
        row.allocations ||
        (row.issue === 'unassigned' && row.kind !== 'expense')
      )
        return false;
      incomplete = true;
      pending += Math.max(n, 0);
      continue;
    }
    refund ||= row.kind === 'refund';
    const payer = row.payerId && ledger.get(row.payerId);
    if (!payer || !text(row.allocatedBy) || !row.allocations || Array.isArray(row.allocations))
      return false;
    payer.paid -= BigInt(n);
    payer.seen = true;
    let left = BigInt(n);
    for (const [id, part] of Object.entries(row.allocations)) {
      const person = ledger.get(id);
      if (!person || !minor(part) || (row.kind === 'expense' && part < 0)) return false;
      person.part -= BigInt(part);
      person.seen = true;
      left -= BigInt(part);
    }
    if (left !== 0n) return false;
  }
  if (
    pending !== data.pending ||
    [...ledger.values()].some((t) => !t.seen || t.paid !== 0n || t.part !== 0n)
  )
    return false;
  if (incomplete) return s.state === 'incomplete' && !s.pairs.length;
  if (!totals.length) return !s.pairs.length && s.state === (reversed ? 'reversed' : 'empty');
  const used = new Set<string>();
  let total = 0;
  for (const { payer, recipient, amount } of s.pairs) {
    const from = ledger.get(payer),
      to = ledger.get(recipient),
      key = JSON.stringify([payer, recipient]);
    if (
      !from ||
      !to ||
      used.has(key) ||
      !minor(amount) ||
      amount <= 0 ||
      from.balance > -amount ||
      to.balance < amount
    )
      return false;
    used.add(key);
    from.balance += amount;
    to.balance -= amount;
    total += amount;
  }
  if (!minor(total) || [...ledger.values()].some((t) => t.balance !== 0)) return false;
  if (s.pairs.length) return s.state === 'ready';
  return (
    s.state === 'balanced' ||
    (s.state === 'returned' && refund && totals.every((t) => !t.paid && !t.part))
  );
}
