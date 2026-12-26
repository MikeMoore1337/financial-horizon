export type Service = {
  id: string;
  title: string;
  amount_minor: number;
  recurrence_every: number;
  recurrence_unit: string;
  starts_on: string;
};
export type Selection = Record<string, 'active' | 'unwanted' | 'paused' | 'ended'>;
export function equivalent(items: Service[]) {
  // Sum exact monthly fractions before rounding, even for irregular intervals.
  let num = 0n,
    den = 1n;
  for (const item of items) {
    const { recurrence_every: step, recurrence_unit: unit, amount_minor: value } = item;
    if (
      !Number.isSafeInteger(step) ||
      step < 1 ||
      step > 120 ||
      !Number.isSafeInteger(value) ||
      value < 0
    )
      throw RangeError();
    const cycles = unit === 'week' ? 52 : unit === 'month' ? 12 : unit === 'year' ? 1 : 0;
    if (!cycles) throw RangeError();
    num = num * BigInt(step) + den * BigInt(value) * BigInt(cycles);
    den *= BigInt(step);
  }
  function round(divisor: bigint) {
    const n = Number((2n * num + divisor) / (2n * divisor));
    if (!Number.isSafeInteger(n)) throw RangeError();
    return n;
  }
  return { year: round(den), month: round(12n * den) };
}
