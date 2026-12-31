import { previewLoanPayment, loanLedger } from '../../../finance.js';
import type { readServerBudgetLoanInputs } from '../budgets/server-loan-plan.mjs';

// The payment form and the dashboard must use the same cap on the final instalment.
export function instalmentLimit(
  inputs: ReturnType<typeof readServerBudgetLoanInputs>,
  event: { id: string; plannedCents: number; paidCents: number },
  date: string,
) {
  const credit = inputs.loans.find((x: { id: string }) => x.id === event.id);
  if (!credit) return 0;
  const payments = inputs.loanPayments;
  const outstanding = loanLedger(credit, payments);
  if (!outstanding.outstandingCents) return 0;
  const remaining = event.plannedCents - event.paidCents;
  if (remaining <= 0) return 0;
  const preview = previewLoanPayment(credit, payments, remaining, date);
  const applied = preview.principalPaidCents + preview.interestPaidCents;
  const cap =
    outstanding.outstandingCents +
    outstanding.unpaidInterestCents +
    Math.round((outstanding.outstandingCents * credit.apr) / 1200);
  const limit = Math.min(applied, cap, remaining);
  if (limit <= 0) return 0;
  const result = previewLoanPayment(credit, payments, limit, date);
  return result.canApply &&
    result.history.every(
      (row: { amountCents: number; interestPaidCents: number; principalPaidCents: number }) =>
        row.amountCents === row.interestPaidCents + row.principalPaidCents,
    )
    ? limit
    : 0;
}
