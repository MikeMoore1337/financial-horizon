import { formatSummaryMinor as money } from './accounts-view-model';

export function DayDial({ left, start }: { left: number; start: number }) {
  const fraction = start > 0 ? Math.max(0, Math.min(1, left / start)) : 0;
  const arc = 'M16 156 A140 140 0 0 1 296 156';
  return (
    <div className={'atlas-dial' + (left < 0 ? ' neg' : '')}>
      <svg viewBox="0 0 312 170" aria-hidden="true">
        <path d={arc} stroke="var(--line)" />
        {fraction > 0 && (
          <path
            d={arc}
            pathLength="100"
            strokeDasharray={fraction * 100 + ' 100'}
            stroke="var(--accent)"
          />
        )}
      </svg>
      <div>
        {left < 0 ? 'Перерасход' : 'Осталось сегодня'}
        <strong data-long={money(Math.abs(left)).length > 9 || undefined}>
          {money(Math.abs(left))}
        </strong>
        {start > 0 && left >= 0 && (
          <small>{String((BigInt(left) * 100n) / BigInt(start))}% лимита</small>
        )}
      </div>
    </div>
  );
}
export function Ring({ percent }: { percent: number }) {
  if (!Number.isFinite(percent)) return null;
  return (
    <svg className="atlas-ring" viewBox="0 0 80 80" aria-hidden="true">
      <circle cx="40" cy="40" r="34" stroke="var(--line)" />
      {percent > 0 && (
        <circle
          cx="40"
          cy="40"
          r="34"
          transform="rotate(-90 40 40)"
          pathLength="100"
          strokeDasharray={Math.min(100, percent) + ' 100'}
          stroke="var(--accent)"
        />
      )}
      <text x="40" y="45" textAnchor="middle">
        {percent.toLocaleString('ru-RU', { maximumFractionDigits: 2 })}%
      </text>
    </svg>
  );
}
export function Parts({ values }: { values: number[] }) {
  const total = values.reduce((a, b) => a + b, 0);
  if (total <= 0 || values.some((v) => v < 0)) return null;
  let offset = 0;
  return (
    <svg className="atlas-parts" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
      {values.map((v, i) => {
        const start = offset;
        offset += (100 * v) / total;
        return (
          <rect
            key={i}
            x={start}
            y={0}
            height={8}
            width={(100 * v) / total}
            fill={['var(--accent)', '#83a5d6', '#e8a344'][i]}
          />
        );
      })}
    </svg>
  );
}
export function Comparisons({ rows }: { rows: [string, number][] }) {
  const max = Math.max(1, ...rows.map(([, v]) => Math.abs(v)));
  return (
    <div className="atlas-compare">
      {rows.map(([label, value]) => (
        <div key={label}>
          <span>{label}</span>
          <b>{money(value)}</b>
          <progress aria-label={label + ' · величина'} value={Math.abs(value)} max={max} />
        </div>
      ))}
    </div>
  );
}
export function Horizon({
  days,
}: {
  days: readonly { date: string; expectedAvailableCents: number }[];
}) {
  if (!days.length) return <p>Нет данных прогноза</p>;
  const values = days.map((d) => d.expectedAvailableCents);
  const low = Math.min(0, ...values),
    high = Math.max(0, ...values);
  const y = (v: number) => 106 - (96 * (v - low)) / Math.max(1, high - low);
  const x = (i: number) => 6 + (i * 328) / Math.max(1, days.length - 1);
  const first = days[0]!,
    last = days[days.length - 1]!;
  const label = (d: typeof first) =>
    d.date.slice(5).split('-').reverse().join('.') + ' · ' + money(d.expectedAvailableCents);
  return (
    <>
      <small>Доступно к концу дня</small>
      <svg className="atlas-line" viewBox="0 0 340 116" aria-hidden="true">
        <path d={'M6 ' + y(0) + ' H334'} stroke="var(--sub)" strokeDasharray="4 5" />
        <path
          d={values.map((v, i) => (i ? 'H' + x(i) + 'V' + y(v) : 'M6 ' + y(v))).join(' ')}
          stroke="var(--accent)"
          strokeWidth="3"
        />
        {values.map((v, i) =>
          i === 0 || v !== values[i - 1] || i === values.length - 1 ? (
            <circle
              key={i}
              cx={x(i)}
              cy={y(v)}
              r="4"
              fill={v < 0 ? 'var(--red)' : 'var(--accent)'}
            />
          ) : null,
        )}
      </svg>
      <div className="atlas-ends">
        <span>{label(first)}</span>
        {first !== last && <span>{label(last)}</span>}
      </div>
      <details>
        <summary>По дням</summary>
        {days.map((d) => (
          <p key={d.date}>{label(d)}</p>
        ))}
      </details>
    </>
  );
}
