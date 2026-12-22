import type { CashflowResult } from '../../domain/cashflow/types.ts';

type Scope = {
  actor: string;
  profileId: string;
  revision: number;
  asOfDate: string;
};
type Current = Scope & { totalMinor: number; reservedMinor: number };
export type ForecastPreview = {
  warning?:{name:string;date:string;amount:number};
  spending?: ReturnType<typeof import('../../domain/cashflow/planning').allowance>;
  endDate: string;
  closingAvailableMinor: number;
  minimumAvailableMinor: number;
  firstGap: { date: string; shortfallCents: number } | null;
  loanEstimated: boolean;
};

// Only the compact derived result, never the opening checkpoint, is shared in
// memory. It is not persisted and is usable only with the same verified scope,
// revision, date and confirmed account aggregates.
let preview: (Scope & ForecastPreview & { totalMinor: number; reservedMinor: number }) | null =
  null;

export function clearForecastPreview() {
  preview = null;
}

export function publishForecastPreview(
  scope: Scope,
  result: CashflowResult,
  loanEstimated: boolean,
  spending?:ForecastPreview["spending"],
) {
  clearForecastPreview();
  if (result.horizonMonths !== 1 || result.asOfDate !== scope.asOfDate) return;
  preview = {
    ...scope,
    ...(spending?{spending}:{}),
    endDate: result.endDate,
    closingAvailableMinor: result.expectedClosingAvailableCents,
    minimumAvailableMinor: result.minimumExpectedAvailableCents,
    firstGap: result.firstCashGap ? { ...result.firstCashGap } : null,
    loanEstimated,
    totalMinor: result.confirmedAsOfBalanceCents,
    reservedMinor: result.confirmedAsOfReservedCents,
  };
}

export function readForecastPreview(current: Current): ForecastPreview | null {
  if (
    !preview ||
    preview.actor !== current.actor ||
    preview.profileId !== current.profileId ||
    preview.revision !== current.revision ||
    preview.asOfDate !== current.asOfDate ||
    preview.totalMinor !== current.totalMinor ||
    preview.reservedMinor !== current.reservedMinor
  ) {
    return null;
  }
  return {
    ...(preview.spending?{spending:{...preview.spending}}:{}),
    endDate: preview.endDate,
    closingAvailableMinor: preview.closingAvailableMinor,
    minimumAvailableMinor: preview.minimumAvailableMinor,
    firstGap: preview.firstGap ? { ...preview.firstGap } : null,
    loanEstimated: preview.loanEstimated,
  };
}
