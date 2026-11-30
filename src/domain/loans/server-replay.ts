/** #39: replay only server-confirmed cash facts, never write or infer bank terms.
 * The caller must supply an authenticated, complete snapshot bound to the current
 * actor and profile, and discard this projection whenever its revision changes.
 */
import type { Cents, ISODate } from '../../types/finance.ts';
import { decodeCompleteFinanceState } from '../accounts/server-snapshot.ts';
import { calculateLoan } from './engine.ts';
import { prepareLegacyLoanPreview, type ExplicitLoanTermsSelection, type StoredLoanSnapshot } from './legacy-preview.ts';
import { assertMoney, parseDate } from './math.ts';
import type { BankScheduleRow, LoanResult, PaymentEvent } from './types.ts';

type Entity = { id: string; kind: string; data: Record<string, unknown> };
export interface ConfirmedLoanFact {
  readonly id: string;
  readonly date: string;
  readonly amountCents: number;
  readonly accountId: string;
  readonly accountName: string;
  readonly strategy: 'term' | 'amount';
}
export type LoanHistorySource =
  | { readonly status: 'ready'; readonly facts: readonly ConfirmedLoanFact[] }
  | { readonly status: 'blocked'; readonly reason: 'unlinked-or-inconsistent' | 'ambiguous-date' };
export interface ServerLoanReplaySource {
  readonly profileId: string;
  readonly revision: number;
  readonly loanId: string;
  readonly asOfDate: string;
  readonly snapshot: StoredLoanSnapshot;
  readonly bankSchedule: readonly BankScheduleRow[];
  readonly history: LoanHistorySource;
}
export interface LoanFactClassification {
  readonly id: string;
  readonly kind: 'regular' | 'extra';
}
export interface ConfirmedLoanReplay {
  readonly actual: LoanResult;
  readonly forecast: LoanResult;
  readonly paidInterestCents: number;
  readonly forecastInterestCents: number;
  readonly bankParityVerified: false;
  readonly storedDataChanged: false;
}
function fail(): never {
  throw new Error('Недостаточно подтверждённых данных кредита для расчёта');
}
function money(value: unknown, positive = false): Cents {
  if (typeof value !== 'number') return fail();
  assertMoney(value, 'loan amount', positive);
  return value as Cents;
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return fail();
  return value;
}
function date(value: unknown): ISODate {
  if (typeof value !== 'string') return fail();
  parseDate(value);
  return value as ISODate;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
}
function schedule(value: unknown): BankScheduleRow[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || value.length > 1500) return fail();
  let previous = '';
  return value.map(item => {
    const row = record(item);
    const on = date(row.date);
    if (previous && on <= previous) return fail();
    previous = on;
    const optional = (key: string) => row[key] == null ? null : money(row[key]);
    return {date: on, amountCents: money(row.amountCents),
      interestCents: optional('interestCents'), principalCents: optional('principalCents'),
      balanceCents: optional('balanceCents')};
  });
}

/** Cross-check cash amount, posting account, paid date, reversal and fact identity.
 * Legacy imported facts without postings are never promoted to cash evidence.
 * Pre-opening facts belong to the separately attested opening balance; facts on
 * that date or multiple active facts on one day require a richer contract/order.
 */
export function readServerLoanReplaySource(
  raw: unknown, profileId: string, actor: string, loanId: string, asOfDate: string,
): ServerLoanReplaySource {
  const view = decodeCompleteFinanceState(raw, profileId, actor);
  const entities = (raw as { entities: Entity[] }).entities;
  const loan = entities.find(e => e.kind === 'loan' && e.id === loanId);
  if (!loan || loan.data.deleted_at !== null || loan.data.calculation_version !== 1) return fail();
  const d = loan.data;
  const snapshot: StoredLoanSnapshot = {
    openingCents: money(d.opening_minor, true), paymentCents: money(d.payment_minor, true),
    termMonths: integer(d.term_months, 1, 1200), dueDay: integer(d.due_day, 1, 31),
    asOfDate: date(d.as_of_date),
  };
  if (date(asOfDate) < snapshot.asOfDate) return fail();
  const base = {profileId, revision: view.ledger.revision, loanId, asOfDate,
    snapshot, bankSchedule: schedule(d.imported_schedule)};
  const blocked = (reason: Extract<LoanHistorySource, {status: 'blocked'}>['reason']): ServerLoanReplaySource =>
    ({...base, history: {status: 'blocked', reason}});
  const txById = new Map(view.ledger.transactions.map(tx => [tx.id, tx]));
  const accountById = new Map(view.ledger.accounts.map(a => [a.id, a]));
  const postingById = new Map(view.ledger.postings.map(p => [p.transactionId, p]));
  const linkByFact = new Map(view.ledger.paymentLinks.flatMap(link =>
    typeof link.loanPaymentId === 'string' ? [[link.loanPaymentId, link.transactionId] as const] : []));
  const reversalByOriginal = new Map(view.ledger.transactions.filter(tx => tx.kind === 'reversal')
    .map(tx => [tx.reversedTransactionId, tx]));
  const facts: ConfirmedLoanFact[] = [];
  const dates = new Set<string>();
  for (const entity of entities) {
    if (entity.kind !== 'loan_payment' || entity.data.loan_id !== loanId) continue;
    const f = entity.data;
    const on = date(f.paid_on);
    const transactionId = linkByFact.get(entity.id);
    const reversal = transactionId ? reversalByOriginal.get(transactionId) : undefined;
    if (on > asOfDate) return blocked('ambiguous-date');
    if (f.voided_at !== null) {
      // A cancellation straddling the opening checkpoint cannot be represented
      // by ignoring the original payment. Never reconstruct a historical
      // balance from a snapshot whose cancellation occurred after asOfDate.
      if (typeof f.voided_at !== 'string' || !Number.isFinite(Date.parse(f.voided_at))) return blocked('unlinked-or-inconsistent');
      const voidOn = new Date(f.voided_at).toISOString().slice(0,10);
      if (voidOn > asOfDate || (reversal && (reversal.occurredOn > asOfDate || reversal.occurredOn < on)) ||
          (on < snapshot.asOfDate && (voidOn >= snapshot.asOfDate ||
            (reversal && reversal.occurredOn >= snapshot.asOfDate)))) return blocked('ambiguous-date');
      if (on < snapshot.asOfDate) continue;
    } else if (on < snapshot.asOfDate) {
      // Earlier active events belong to the separately attested opening snapshot.
      continue;
    }
    const tx = transactionId ? txById.get(transactionId) : undefined;
    const posting = transactionId ? postingById.get(transactionId) : undefined;
    const account = posting ? accountById.get(posting.accountId) : undefined;
    const amount = money(f.amount_minor, true);
    if (!tx || tx.kind !== 'payment' || tx.occurredOn !== on || !posting || !account ||
        posting.signedMinor !== -amount || Boolean(reversal) !== (f.voided_at !== null) ||
        (f.strategy !== 'term' && f.strategy !== 'amount')) return blocked('unlinked-or-inconsistent');
    if (reversal) continue; // Validated linked compensation, never a second repayment.
    if (on === snapshot.asOfDate || dates.has(on)) return blocked('ambiguous-date');
    dates.add(on);
    facts.push({id: entity.id, date: on, amountCents: amount,
      accountId: account.id, accountName: account.name, strategy: f.strategy});
  }
  facts.sort((a,b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  return {...base, history: {status: 'ready', facts}};
}

/** The legacy strategy does not identify a regular vs. early payment. Require
 * an explicit classification of each fact, preserving its recorded strategy.
 * This replay is only valid for a confirmed unchanged agreement and complete
 * payment history since the opening balance. No hypothetical cash is posted.
 */
export function replayConfirmedServerLoan(
  source: ServerLoanReplaySource, approved: ExplicitLoanTermsSelection,
  completeUnchangedAgreement: boolean, classifications: readonly LoanFactClassification[],
): ConfirmedLoanReplay {
  if (completeUnchangedAgreement !== true || source.history.status !== 'ready' ||
      !Array.isArray(classifications) || classifications.length !== source.history.facts.length) return fail();
  const gate = prepareLegacyLoanPreview(source.snapshot, approved);
  if (gate.status !== 'ready' || !gate.terms) return fail();
  const selected = new Map<string, 'regular' | 'extra'>();
  for (const c of classifications) {
    if (!c || (c.kind !== 'regular' && c.kind !== 'extra') || selected.has(c.id)) return fail();
    selected.set(c.id, c.kind);
  }
  const events: PaymentEvent[] = source.history.facts.map(f => {
    const kind = selected.get(f.id);
    if (!kind || (kind === 'regular' && f.strategy === 'amount')) return fail();
    return {id: f.id, date: f.date, amountCents: f.amountCents, type: 'payment',
      paymentKind: kind, ...(kind === 'extra' ? {
        strategy: f.strategy === 'amount' ? 'reduce-payment' : 'shorten-term',
      } : {})};
  });
  const actual = calculateLoan(gate.terms, events, {mode: 'actual', asOfDate: source.asOfDate});
  const forecast = calculateLoan(gate.terms, events, {mode: 'forecast', asOfDate: source.asOfDate});
  // Guard aggregate outputs as well as each individual amount.
  const sum = (values: number[]) => {
    const value = values.reduce((total, x) => total + BigInt(x), 0n);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return fail();
    return Number(value);
  };
  return {actual, forecast,
    paidInterestCents: sum(actual.history.map(e => e.interestPaidCents ?? 0)),
    forecastInterestCents: sum(forecast.rows.filter(e => e.kind === 'forecast').map(e => e.interestPaidCents)),
    bankParityVerified: false, storedDataChanged: false};
}
