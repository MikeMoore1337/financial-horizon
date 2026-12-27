import { BalanceTimeline } from './FinanceCharts';
import { Icon } from './Calendar';
import { Horizon, Parts } from './Visuals';
import { Assistant } from './Assistant';
import { useRef, type ReactNode } from 'react';
import { formatSummaryMinor as money } from './accounts-view-model';
import type { ReservesServerView } from './reserves-finance-gateway';
import type { projectAuthorizedCashflow } from '../domain/cashflow/server-projection';
import { source, type risk, type allowance } from '../domain/cashflow/planning';
import './situation.css';
export function Amount({
  label,
  value,
  children,
  target = 'cashflow',
}: {
  label: string;
  value: string;
  children: ReactNode;
  target?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" className="fh-amount" onClick={() => ref.current?.showModal()}>
        {label}
        <strong key={value}>{value}</strong>
      </button>
      <dialog className="fh-detail" ref={ref} aria-label={label}>
        <button type="button" className="button-text" onClick={() => ref.current?.close()}>
          Закрыть
        </button>
        <h2>{label}</h2>
        {children}
        <strong>{value}</strong>
        <p>
          <button
            className="button-text"
            type="button"
            data-view={target}
            onClick={() => ref.current?.close()}
          >
            Открыть источник
          </button>
        </p>
      </dialog>
    </>
  );
}
const date = (d: string) => d.split('-').reverse().join('.');
export function Situation({
  activity,
  fallback,
  links = {},
  review,
  view,
  day,
  received,
  opening,
  selected,
  projection,
  check,
  limit,
  incomplete,
  space,
}: {
  activity?: ReactNode;
  fallback: readonly { date: string; title: string; plannedCents: number; paidCents: number }[];
  links?: Record<string, string>;
  review?: { reviewed_at: string; revision: number };
  view: ReservesServerView;
  day: string;
  received: string;
  opening?: string | null;
  selected: string[];
  projection?: ReturnType<typeof projectAuthorizedCashflow>;
  check?: ReturnType<typeof risk>;
  limit?: ReturnType<typeof allowance>;
  incomplete: boolean;
  space?: string;
}) {
  const a = incomplete ? null : limit;
  const r = projection?.result;
  const until = a?.next ?? r?.endDate ?? day;
  const accounts = view.accounts.filter((w) => !w.archived);
  const pending = (r?.occurrences ?? [])
    .filter((o) => o.remainingCents > 0)
    .sort((x, y) => x.date.localeCompare(y.date) || y.remainingCents - x.remainingCents);
  const bills = pending.filter((o) => o.kind !== 'income');

  const title = (id: string) =>
    projection?.scenarioBasis.flows.find((f) => f.id === id)?.title ??
    projection?.scenarioBasis.loans.find((l) => l.planIds.includes(id))?.title ??
    'Платёж';
  const income = pending.filter(
    (o) => o.kind === 'income' && selected.includes(source(o.planId)) && o.date === a?.next,
  );
  const upcoming = pending.filter((o) => o.kind !== 'income' || income.includes(o)).slice(0, 3);
  if (bills[0] && !upcoming.includes(bills[0])) upcoming.push(bills[0]);
  const overdue = bills.filter((o) => o.date < day);
  const risks = (check?.rows ?? [])
    .filter((w) => w.first && w.first <= until)
    .sort((x, y) => x.first.localeCompare(y.first));
  const gap = r?.days.find(
    (d) =>
      d.date >= day && d.date <= until && d.expectedAvailableCents - d.projectedIncomeCents < 0,
  );
  const missing = !accounts.length
    ? 'Добавьте счёт'
    : incomplete
      ? 'Сверьте условия кредита'
      : !opening
        ? 'Подтвердите начальные остатки'
        : !selected.length
          ? 'Выберите источник дохода'
          : !r
            ? 'Проверьте исходные данные прогноза'
            : pending.some(
                  (o) =>
                    o.kind === 'income' && o.date === day && selected.includes(source(o.planId)),
                )
              ? 'Подтвердите или перенесите доход за сегодня'
              : 'Укажите дату следующего дохода';
  const danger = view.availableMinor < 0 || !!gap;
  const late = fallback.filter((e) => e.date < day);
  const attention = late.length || overdue.length || risks.length || check?.unknown.length;
  const warning = a && a.margin < 0;
  const tone = danger ? 'red' : attention ? 'orange' : warning ? 'yellow' : a ? 'green' : 'neutral';
  const records = (items: typeof pending) =>
    items.map((o) => (
      <details key={o.planId + o.occurrenceDate}>
        <summary>
          {date(o.date)} · {title(o.planId)} · {o.kind === 'income' ? '+' : '−'}
          {money(o.remainingCents)}
        </summary>
        <p>
          По плану {money(o.amountCents)} · Учтено {money(o.settledCents)} · Осталось{' '}
          {money(o.remainingCents)}
        </p>
        <button
          type="button"
          className="button-text"
          data-action="overview-day"
          data-date={o.date}
          onClick={(e) => e.currentTarget.closest('dialog')?.close()}
        >
          В календарь на {date(o.date)}
        </button>
      </details>
    ));
  const breakdown = a && (
    <>
      <p>
        {date(day)} · Доступно сейчас {money(a.current)}
      </p>
      {r?.days
        .filter((d) => d.date >= day && d.date <= a.at)
        .map((d) => (
          <div key={d.date}>
            {d.projectedExpenseCents > 0 && (
              <>
                <p>
                  {date(d.date)} · Расходы {money(-d.projectedExpenseCents)}
                </p>
                {records(bills.filter((o) => o.date === d.date || (d.date === day && o.overdue)))}
              </>
            )}
            {d.projectedReserveDeltaCents !== 0 && (
              <p>
                {date(d.date)} · Изменение резервов {money(-d.projectedReserveDeltaCents)}
              </p>
            )}
            {d.date < a.at && d.projectedIncomeCents > 0 && (
              <>
                <p>
                  {date(d.date)} · Доход +{money(d.projectedIncomeCents)}
                </p>
                {records(pending.filter((o) => o.kind === 'income' && o.date === d.date))}
              </>
            )}
          </div>
        ))}
      <p>
        Минимум до зачисления · {date(a.at)} · {money(a.minimum)}
      </p>
      <p>Страховой остаток −{money(a.floor)}</p>
    </>
  );
  return (
    <section className="fh-situation" aria-label="Финансовая ситуация">
      <div className="situation-hero">
        <div className="situation-numbers">
          {accounts.length > 0 ? (
            <div className="current-funds">
              <Amount
                label="Доступно сейчас"
                value={money(view.availableMinor)}
                target="accounts-connected"
              >
                <p>
                  {space || 'Личный бюджет'} · {date(day)}
                </p>
                <p>
                  Остаток на счетах {money(view.totalMinor)} − резервы {money(view.reservedMinor)}
                </p>
                {accounts.map((w) => (
                  <p key={w.id}>
                    {w.name} · {money(w.availableMinor)}
                  </p>
                ))}
              </Amount>
            </div>
          ) : (
            <h2>Начните с первого счёта</h2>
          )}
          {!incomplete && projection && check && (
            <Assistant
              key={view.profileId + day + view.revision}
              p={projection}
              cap={a ?? null}
              check={check}
              selected={selected}
              title={title}
              links={links}
              linked={new Set(view.ledger?.paymentLinks?.map((l) => l.transactionId))}
            />
          )}

          {a ? (
            <div className="until-income">
              <Amount label={'До дохода ' + date(a.next).slice(0, 5)} value={money(a.minimum)}>
                {breakdown}
                <p>
                  {warning ? 'Не хватает до страхового остатка' : 'Можно потратить до дохода'} ·{' '}
                  {money(Math.abs(a.margin))}
                </p>
                <p>
                  В день · {money(a.daily)} на {a.days} дн. Округление вниз до копейки.
                </p>
              </Amount>
              <small>Минимум до зачисления</small>
            </div>
          ) : (
            <div className="complete-basics">
              <strong>Лимит недоступен</strong>
              <button
                className="button-text"
                type="button"
                data-view={accounts.length ? 'cashflow' : 'accounts-connected'}
              >
                {missing}
                <Icon name="chevron" />
              </button>
            </div>
          )}
          <div className={'fh-signal ' + tone} role="status">
            {danger && (
              <p>
                Дефицит бюджета ·{' '}
                {view.availableMinor < 0
                  ? date(day) + ' · ' + money(-view.availableMinor)
                  : gap &&
                    date(gap.date) +
                      ' · ' +
                      money(gap.projectedIncomeCents - gap.expectedAvailableCents)}
              </p>
            )}
            {late.map((e, i) => (
              <p key={i}>
                Просрочено · {e.title} · {date(e.date)} · {money(e.plannedCents - e.paidCents)}
              </p>
            ))}
            {overdue.map((o) => (
              <p key={o.planId}>
                Просрочено · {title(o.planId)} · {date(o.date)} · {money(o.remainingCents)}
              </p>
            ))}
            {risks.map((w) => (
              <p key={w.id}>
                Пополните счёт «{w.name}» к {date(w.first)} на{' '}
                {money(-(w.lows.get(w.first) ?? w.available))}
              </p>
            ))}
            {!!check?.unknown.length && <p>Уточните счета списания в прогнозе</p>}
            {warning && (
              <p>
                До страхового остатка на {date(a.at)} не хватает {money(-a.margin)}
              </p>
            )}
            {tone === 'green' && (
              <button type="button" className="button-text" data-view="cashflow">
                На платежи до {date(until).slice(0, 5)} хватит <Icon name="chevron" />
              </button>
            )}

            {(danger || !!attention || warning) && (
              <button type="button" className="button-text" data-view="cashflow">
                Проверить прогноз
              </button>
            )}
          </div>
        </div>
        {a && r && <BalanceTimeline key={day + a.next + view.revision} report={r} until={a.next} />}
      </div>
      <div className="situation-pair">
        {activity}
        {(upcoming.length > 0 || fallback.length > 0 || !!r) && (
          <div className="surface fh-top">
            <header>
              <h2>Ближайшие события</h2>
              <button className="button-text" type="button" data-view="obligations">
                Планы <Icon name="chevron" />
              </button>
            </header>
            <div>
              {upcoming.map((o) =>
                o.kind === 'income' ? (
                  <p key={o.planId + o.occurrenceDate}>
                    <span className="due-date" aria-hidden="true">
                      <b>{o.date.slice(8)}</b>
                      {new Date(o.date + 'T12:00Z')
                        .toLocaleDateString('ru-RU', { month: 'short', timeZone: 'UTC' })
                        .replace('.', '')}
                    </span>
                    <span>
                      {title(o.planId)}
                      <small>{date(o.date)}</small>
                    </span>
                    <strong className="pos">+{money(o.remainingCents)}</strong>
                  </p>
                ) : (
                  <button
                    type="button"
                    className="button-text"
                    data-action="open-server-payments"
                    key={o.planId + o.occurrenceDate}
                  >
                    <span className="due-date" aria-hidden="true">
                      <b>{o.date.slice(8)}</b>
                      {new Date(o.date + 'T12:00Z')
                        .toLocaleDateString('ru-RU', { month: 'short', timeZone: 'UTC' })
                        .replace('.', '')}
                    </span>
                    <span>
                      {title(o.planId)}
                      <small>{date(o.date)}</small>
                    </span>
                    <strong>−{money(o.remainingCents)}</strong>
                  </button>
                ),
              )}
              {!bills.length &&
                (fallback[0] ? (
                  <button type="button" className="button-text" data-action="open-server-payments">
                    {fallback[0].title} · {date(fallback[0].date)} ·{' '}
                    {money(fallback[0].plannedCents - fallback[0].paidCents)}
                  </button>
                ) : (
                  <p>{r ? 'Нет платежей до ' + date(r.endDate) : 'График недоступен'}</p>
                ))}
            </div>
          </div>
        )}
      </div>
      <div className="situation-notes">
        {a && r && (
          <details className="atlas-forecast">
            <summary>Прогноз до дохода · {date(a.next)}</summary>
            <Horizon days={r.days.filter((d) => d.date >= day && d.date <= a.next)} />
            <button type="button" className="button-text" data-view="cashflow">
              Прогноз и сценарии
            </button>
          </details>
        )}
        {!!accounts.length && (
          <details className="atlas-funds">
            <summary>Из чего сложилась сумма</summary>
            {a &&
              a.margin >= 0 &&
              a.current > 0 &&
              a.current >= a.minimum &&
              a.margin + a.floor === a.minimum && (
                <>
                  <Parts values={[a.margin, a.current - a.minimum, a.floor]} />
                  <div className="atlas-key">
                    <span>Можно потратить · {money(a.margin)}</span>
                    <span>До минимума · {money(a.current - a.minimum)}</span>
                    <span>Страховой остаток · {money(a.floor)}</span>
                  </div>
                </>
              )}
            <div className="fh-funds">
              {(['balanceMinor', 'reservedMinor', 'availableMinor'] as const).map((field, i) => (
                <Amount
                  key={field}
                  label={['Остаток на счетах', 'Зарезервировано', 'Доступно сейчас'][i]!}
                  value={money([view.totalMinor, view.reservedMinor, view.availableMinor][i]!)}
                  target="accounts-connected"
                >
                  {accounts.map((w) => (
                    <p key={w.id}>
                      {w.name} · {money(w[field])}
                    </p>
                  ))}
                  {i === 2 && (
                    <p>
                      {money(view.totalMinor)} − {money(view.reservedMinor)}
                    </p>
                  )}
                </Amount>
              ))}
            </div>
          </details>
        )}
        <details className="atlas-source">
          <summary>Источник и сверка</summary>
          <p>
            С сервера · {received} ·{' '}
            {review
              ? 'Сверка ' +
                new Date(review.reviewed_at).toLocaleString('ru-RU') +
                (review.revision !== view.revision ? ' (данные изменились)' : '')
              : 'Нет подтверждённой сверки'}{' '}
            · {opening ? 'Начальные остатки на ' + date(opening) : 'Нет начальных остатков'} ·{' '}
            {a ? 'Прогноз рассчитан' : 'Лимит недоступен'}
          </p>
        </details>
      </div>
    </section>
  );
}
