import { useId, useState } from 'react';
import { Icon } from './Calendar';
import { formatSummaryMinor as money } from './accounts-view-model';
import type { CashflowResult } from '../domain/cashflow/types';
import type { AnalyticsReport } from '../domain/analytics/types';

export function CategoryIcon({ name }: { name: string }) {
  const key = /продукт|супермаркет|пищ/i.test(name.toLowerCase())
    ? 'cart'
    : /кофе|кафе|ресторан/.test(name.toLowerCase())
      ? 'coffee'
      : /жиль|дом|аренд|квартир/.test(name.toLowerCase())
        ? 'home'
        : /транспорт|такси|проезд/.test(name.toLowerCase())
          ? 'bus'
          : /перевод/.test(name.toLowerCase())
            ? 'journal'
            : /доход|зарплат/.test(name.toLowerCase())
              ? 'inc'
              : 'bag';
  return (
    <i className={'category-icon category-' + key}>
      <Icon name={'vf-' + key} />
    </i>
  );
}

type Slice = { name: string; value: number; id: string | null };
export function expenseSlices(report: AnalyticsReport): Slice[] {
  return report.categories
    .filter((c) => c.hasActual && c.expenseMinor > 0)
    .map((c) => ({
      id: c.categoryId,
      name: c.name + (c.archived ? ' (архив)' : ''),
      value: c.expenseMinor,
    }))
    .sort((a, b) => b.value - a.value);
}

// Draw only non-negative contributions. Net totals and refunds remain in the report.
export function SpendingWheel({
  rows,
  onSelect,
  refunds = false,
}: {
  rows: Slice[];
  onSelect?: (id: string) => void;
  refunds?: boolean;
}) {
  const [active, highlight] = useState<number | null>(null);
  const total = rows.reduce((s, r) => s + r.value, 0);
  if (!Number.isSafeInteger(total) || total <= 0 || rows.some((r) => r.value < 0)) return null;
  const arcs = rows.slice(0, 5);
  if (rows.length > 5)
    arcs.push({
      id: null,
      name: 'Другие категории',
      value: total - arcs.reduce((s, r) => s + r.value, 0),
    });
  const selected = active === null ? undefined : arcs[active];
  const tone = (i: number) => 'var(--series-' + i + ')';
  const open = (i: number) => {
    const entry = arcs[i];
    if (!entry) return;
    if (onSelect && i < 5) onSelect(entry.id ?? 'none');
    else highlight(i);
  };
  let start = 0;
  return (
    <div className="distribution">
      <div className="wheel">
        <svg viewBox="0 0 200 200" aria-hidden="true">
          {arcs.map((item, i) => {
            const span = (100 * item.value) / total,
              offset = start;
            start += span;
            return (
              <circle
                key={i}
                cx="100"
                cy="100"
                r="85"
                transform="rotate(-90 100 100)"
                pathLength="100"
                stroke={tone(i)}
                strokeLinecap="butt"
                strokeWidth={active === i ? 24 : 19}
                strokeDasharray={span + ' ' + (100 - span)}
                strokeDashoffset={-offset}
                onPointerEnter={() => highlight(i)}
                onPointerLeave={() => highlight(null)}
                onClick={() => open(i)}
              />
            );
          })}
        </svg>
        <div>
          <small>
            {selected
              ? ((100 * selected.value) / total).toLocaleString('ru-RU', {
                  maximumFractionDigits: 1,
                }) + '%'
              : refunds
                ? 'Положительные итоги'
                : 'Всего'}
          </small>
          <strong>{money(selected?.value ?? total)}</strong>
        </div>
      </div>
      <div className="wheel-legend">
        {arcs.map((item, i) => (
          <button
            type="button"
            key={i}
            onFocus={() => highlight(i)}
            onBlur={() => highlight(null)}
            onPointerEnter={() => highlight(i)}
            onPointerLeave={() => highlight(null)}
            onClick={() => open(i)}
          >
            <i style={{ background: tone(i) }} />
            <span>{item.name}</span>
            <b>{money(item.value)}</b>
            <span className="visually-hidden">
              {onSelect && i < 5 ? 'Открыть операции' : 'Доля расходов'}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

const shortDay = (day: string) =>
  new Date(day + 'T12:00:00Z')
    .toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' })
    .replace('.', '');

export function timelinePoints(r: CashflowResult, until: string) {
  const past = r.days
    .flatMap((d) =>
      d.date < r.asOfDate && d.confirmedBalanceCents != null && d.confirmedReservedCents != null
        ? [{ date: d.date, amount: d.confirmedBalanceCents - d.confirmedReservedCents, fact: true }]
        : [],
    )
    .slice(-7);
  const now = {
    date: r.asOfDate,
    amount: r.confirmedAsOfBalanceCents - r.confirmedAsOfReservedCents,
    fact: true,
  };
  // Include today's unbooked changes at the same x coordinate. The next income
  // must not be added to what is available immediately before its arrival.
  const plan = r.days
    .filter((d) => d.date >= r.asOfDate && d.date <= until)
    .map((d) => ({
      date: d.date,
      amount: d.expectedAvailableCents - (d.date === until ? d.projectedIncomeCents : 0),
      fact: false,
    }))
    .filter((d) => d.date !== now.date || d.amount !== now.amount);
  return [...past, now, ...plan];
}

export function BalanceTimeline({ report, until }: { report: CashflowResult; until: string }) {
  const id = useId();
  const points = timelinePoints(report, until);
  const now = points.findIndex((p) => p.date === report.asOfDate);
  const [index, select] = useState<number>();
  const selected = index !== undefined && points[index] ? index : now;
  const point = points[selected]!;
  if (points.length < 2 || points.some((p) => !Number.isSafeInteger(p.amount))) return null;
  const values = points.map((p) => p.amount);
  const low = Math.min(0, ...values),
    high = Math.max(0, ...values);
  const y = (v: number) => 106 - (96 * (v - low)) / Math.max(1, high - low);
  const origin = Date.parse(points[0]!.date);
  const x = (i: number) =>
    8 +
    (324 * (Date.parse(points[i]!.date) - origin)) / Math.max(86400000, Date.parse(until) - origin);
  const pos = (i: number) => x(i) + ' ' + y(values[i]!);
  const path = points.map((_, i) => (i ? 'L' : 'M') + pos(i));
  const caption =
    (point.date === report.asOfDate ? 'Сегодня' : shortDay(point.date)) +
    ' · ' +
    (point.fact ? 'факт' : point.date === until ? 'до зачисления' : 'прогноз');
  return (
    <div className="balance-line">
      <h2>До следующего дохода</h2>
      <div className="balance-caption">
        <span>{caption}</span>
        <strong>{money(point.amount)}</strong>
      </div>
      <div className="balance-plot">
        <svg viewBox="0 0 340 116" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="var(--plot)" stopOpacity=".22" />
              <stop offset="1" stopColor="var(--plot)" stopOpacity=".01" />
            </linearGradient>
          </defs>
          {[10, 58, 106].map((row) => (
            <path
              key={row}
              d={'M8 ' + row + 'H332'}
              stroke="var(--plot)"
              opacity=".24"
              strokeDasharray="2 4"
            />
          ))}
          {low < 0 && <path d={'M8 ' + y(0) + 'H332'} stroke="var(--red)" strokeDasharray="4 4" />}
          <path d={path.join(' ') + 'V108H8Z'} fill={'url(#' + id + ')'} />
          <path d={path.slice(0, now + 1).join(' ')} stroke="var(--plot)" strokeWidth="2.6" />
          <path
            d={'M' + pos(now) + ' ' + path.slice(now + 1).join(' ')}
            stroke="var(--plot)"
            strokeDasharray="5 5"
            strokeWidth="2.4"
          />
          <path d={'M' + pos(selected) + 'V108'} stroke="var(--plot)" strokeDasharray="2 3" />
        </svg>
        <i
          style={{
            left: (x(selected) / 340) * 100 + '%',
            top: (y(point.amount) / 116) * 100 + '%',
          }}
        />
        <input
          type="range"
          min={0}
          max={points.length - 1}
          value={selected}
          aria-label="Доступно по дням"
          aria-valuetext={caption + ' · ' + money(point.amount)}
          onChange={(e) => select(e.currentTarget.valueAsNumber)}
        />
      </div>
      <div className="balance-dates">
        <span>{shortDay(points[0]!.date)}</span>
        {now > 0 && <b>{shortDay(report.asOfDate)}</b>}
        <span>{shortDay(until)}</span>
      </div>
      <details className="balance-data">
        <summary>Значения графика</summary>
        {points.map((p) => (
          <div key={p.date + String(p.fact)}>
            {shortDay(p.date)} · {p.fact ? 'Факт' : p.date === until ? 'До зачисления' : 'Прогноз'}{' '}
            · {money(p.amount)}
          </div>
        ))}
      </details>
    </div>
  );
}
