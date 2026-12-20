import { afterEach, describe, expect, it } from 'vitest';
import type { CashflowResult } from '../../src/domain/cashflow/types.ts';
import {
  clearForecastPreview,
  publishForecastPreview,
  readForecastPreview,
} from '../../src/react/cashflow/forecast-preview';

const scope = {
  actor: 'synthetic-actor',
  profileId: 'space-a',
  revision: 3,
  asOfDate: '2026-12-20',
};
const result = {
  horizonMonths: 1,
  asOfDate: scope.asOfDate,
  endDate: '2027-01-20',
  expectedClosingAvailableCents: 50000,
  minimumExpectedAvailableCents: -300,
  firstCashGap: { date: '2026-12-29', shortfallCents: 300 },
  confirmedAsOfBalanceCents: 90000,
  confirmedAsOfReservedCents: 15000,
} as CashflowResult;
const verified = { ...scope, totalMinor: 90000, reservedMinor: 15000 };

afterEach(clearForecastPreview);

describe('account-only overview forecast preview', () => {
  it('only serves an explicitly calculated one-month result for the exact verified context', () => {
    expect(readForecastPreview(verified)).toBeNull();
    publishForecastPreview(scope, result, true);
    expect(readForecastPreview(verified)).toEqual({
      endDate: result.endDate,
      closingAvailableMinor: 50000,
      minimumAvailableMinor: -300,
      firstGap: result.firstCashGap,
      loanEstimated: true,
    });
    for (const mismatch of [
      { actor: 'other-actor' },
      { profileId: 'space-b' },
      { revision: 4 },
      { asOfDate: '2026-12-21' },
      { totalMinor: 90001 },
      { reservedMinor: 0 },
    ]) {
      expect(readForecastPreview({ ...verified, ...mismatch })).toBeNull();
    }
    clearForecastPreview();
    expect(readForecastPreview(verified)).toBeNull();
  });
  it('never presents a different horizon or date as the one-month preview', () => {
    publishForecastPreview(scope, { ...result, horizonMonths: 3 }, false);
    expect(readForecastPreview(verified)).toBeNull();
    publishForecastPreview(scope, { ...result, asOfDate: '2026-12-19' }, false);
    expect(readForecastPreview(verified)).toBeNull();
  });
});
