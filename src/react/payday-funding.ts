import type { Payday } from './payday-model';
import type { ReservesServerView } from './reserves-finance-gateway';
import { distribution, sum, type Options } from './distribution-model.ts';

export function installments(view: ReservesServerView, p: Payday) {
  const links = new Map(view.ledger.paymentLinks.map((l) => [l.settlementId, l.transactionId]));
  const credits = new Map(
    view.ledger.postings
      .filter((x) => x.signedMinor > 0)
      .map((x) => [x.transactionId, x.accountId]),
  );
  return view.planner.settlements
    .filter(
      (x) =>
        !x.voidedAt &&
        x.entryId === p.id &&
        (x.exactDate ? x.exactDate === p.date : x.occurrence === p.date?.slice(0, 7)),
    )
    .map((x) => ({ ...x, account: credits.get(links.get(x.id) ?? '') }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

type Adjustment = {
  payday: string;
  remove?: string;
  credit?: { account: string; amountCents: number; date: string };
};
export function funding(
  periods: Payday[],
  view: ReservesServerView,
  options: Options,
  change?: Adjustment,
) {
  // A receipt already sits inside the ledger balance. Both limits must be reduced.
  const adjusted = change && periods.find((p) => p.key === change.payday);
  const old = adjusted && installments(view, adjusted).find((x) => x.id === change?.remove);
  const available = new Map(
    options.accounts.map((a) => [
      a.id,
      Math.max(
        0,
        a.available -
          (old?.account === a.id ? old.amountCents : 0) +
          (change?.credit?.account === a.id ? change.credit.amountCents : 0),
      ),
    ]),
  );
  // A transfer recommendation does not credit the destination. Independently
  // allocate its free balance by due date, without adding this gap to the payday gap.
  const paymentBalances = new Map(available);
  const result = new Map<string, { missing: number; rows: FundingRow[] }>();
  for (const p of [...periods].sort(
    (a, b) => a.date!.localeCompare(b.date!) || a.key.localeCompare(b.key),
  )) {
    const changesHere = p.key === change?.payday;
    const facts: { account?: string; amountCents: number; date: string }[] = installments(
      view,
      p,
    ).filter((f) => !changesHere || f.id !== change?.remove);
    if (changesHere && change?.credit) facts.push(change.credit);
    const { rows, transfers } = distribution(p, options);
    const assigned = new Set(facts.map((f) => f.account).filter(Boolean));
    const one = assigned.size === 1 ? [...assigned][0] : undefined;
    const source = (x: (typeof rows)[number]) =>
      x.config ? (x.config.method === 'transfer' ? x.config.source : x.config.account) : one;
    const used = new Map<string, number>();
    for (const x of rows) {
      const account = source(x);
      if (account) used.set(account, sum([used.get(account) ?? 0, x.prepared, x.settledCents]));
    }
    const gaps: FundingRow[] = [];
    const order = rows
      .filter((x) => x.config?.method !== 'transfer')
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
      .concat(transfers.flatMap((t) => t.parts));
    for (const x of order) {
      if (!x.need && !x.unpaidCents) continue;
      const account = source(x) ?? '';
      const consumed = used.get(account) ?? 0;
      const receipts = facts.filter((f) => f.account === account);
      const eligible = sum(receipts.map((f) => f.amountCents));
      const timely = sum(receipts.filter((f) => f.date <= x.date).map((f) => f.amountCents));
      const free = available.get(account) ?? 0;
      const applied = x.attention ? 0 : Math.min(x.need, free, Math.max(0, eligible - consumed));
      const late =
        !!x.late ||
        (x.need > 0 &&
          timely < consumed + x.need &&
          ((p.expected ?? p.date!) > x.date || receipts.some((f) => f.date > x.date)));
      used.set(account, sum([consumed, applied]));
      available.set(account, free - applied);
      gaps.push({
        id: x.key,
        title: x.title,
        due: x.date,
        account: x.config?.account ?? account,
        need: x.need,
        missing: x.need - applied,
        accountGap: 0,
        sameDay: x.need > 0 && timely < consumed + x.need && (p.expected ?? p.date) === x.date,
        late,
        attention: !!x.attention || (!account && !!p.receivedCents),
      });
    }
    result.set(p.key, { missing: sum(gaps.map((r) => r.missing)), rows: gaps });
  }
  const obligations = [...result.values()].flatMap((x) => x.rows);
  obligations.sort((a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id));
  for (const x of obligations) {
    if (!x.account || x.attention) continue;
    const free = paymentBalances.get(x.account) ?? 0;
    x.accountGap = Math.max(0, x.need - free);
    paymentBalances.set(x.account, Math.max(0, free - x.need));
  }
  return result;
}

export type FundingRow = {
  id: string;
  title: string;
  due: string;
  account: string;
  need: number;
  missing: number;
  accountGap: number;
  late: boolean;
  sameDay: boolean;
  attention: boolean;
};
