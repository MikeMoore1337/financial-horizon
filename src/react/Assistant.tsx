import { DayDial } from './Visuals';
import { PurchasePrivacy, PurchaseResult } from './PurchaseResult';
import { useRef, useState } from 'react';
import { daily, simulate, timeline, delayed } from '../domain/cashflow/assistant';
import { source, type allowance, type risk } from '../domain/cashflow/planning';
import type { projectAuthorizedCashflow } from '../domain/cashflow/server-projection';
import { formatSummaryMinor as money } from './accounts-view-model';
import { calculate } from './quick-money';
import './assistant.css';
export function Assistant({
  p,
  cap,
  defaultFloor,
  check,
  selected,
  title,
  links,
  linked,
}: {
  p: ReturnType<typeof projectAuthorizedCashflow>;
  cap: ReturnType<typeof allowance>;
  defaultFloor: number;
  check: ReturnType<typeof risk>;
  selected: string[];
  title: (id: string) => string;
  links: Record<string, string>;
  linked: Set<string>;
}) {
  const r = p.result,
    today = r.asOfDate;
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, set] = useState(''),
    [cost, edit] = useState(''),
    [date, choose] = useState(today),
    [id, account] = useState(''),
    [threshold, limit] = useState(''),
    [floor, protect] = useState(''),
    [more, expand] = useState(false);
  const open = (name: string) => {
    if (name === 'Проверить покупку' && document.body.dataset.privateMoney === 'true') {
      window.alert('Сначала покажите суммы.');
      return;
    }
    set(name);
    dialog.current?.showModal();
  };
  const late = delayed(r, selected);
  const w = check.rows.find((row) => row.id === id);
  const period = timeline(r).filter(
    (d) =>
      (more || !cap || d.date <= cap.next) &&
      (d.items.length ||
        d.projectedReserveDeltaCents ||
        d.projectedIncomeCents ||
        d.projectedExpenseCents),
  );
  const first = period.find((d) => d.low < 0);
  function comparison() {
    if (!cost) return <p>Введите стоимость или выражение, например 2500 + 300.</p>;
    if (id && (!w || check.unknown.length))
      return <p>Для надёжного расчёта проверьте поступления и привязки счетов.</p>;
    try {
      const f =
        floor && floor !== '0'
          ? calculate(floor)
          : floor === '0'
            ? 0
            : (cap?.floor ?? defaultFloor);
      const price = calculate(cost);
      const v = simulate(
        r,
        p.scenarioBasis,
        selected,
        date,
        price,
        f,
        threshold && threshold !== '0' ? calculate(threshold) : 0,
        w,
      );
      return (
        <div aria-live="polite">
          <PurchaseResult
            decision={v.decision}
            wallet={w?.name}
            noIncome={!v.n}
            belowTarget={v.status === 'Ниже выбранного лимита'}
          />
          <p>
            Доступно сейчас {money(v.current)} → {money(v.now)}
          </p>
          {!!v.n && (
            <>
              <p>
                До {v.next} сверх защиты {money(v.before)} → {money(v.after)}
              </p>
              <p>
                В день {money(Math.floor(Math.max(v.before, 0) / v.n))} → {money(v.average)}
              </p>
            </>
          )}
          <p>
            Минимум с даты покупки {money(v.low)} → {money(v.minimum)}
          </p>
          {f > 0 && (
            <p>
              Страховой остаток {money(f)} · {v.minimum < f ? 'затронут' : 'сохранён'}
            </p>
          )}
          {w && (
            <p>
              Минимум на счёте {money(v.cash)} → {money(v.cash - price)}
            </p>
          )}
          {v.safe ? (
            v.safe.date !== date && (
              <p>
                Ближайшая дата по плану · {v.safe.date}{' '}
                {v.safe.conditional ? 'после зачисления' : ''}. Останется {money(v.safe.remaining)},
                в день {money(v.safe.average)}. Последующие платежи учтены до {r.endDate}.
              </p>
            )
          ) : v.n ? (
            <p>До {r.endDate} подходящая дата не подтверждена.</p>
          ) : null}
          <small>Проверка не создаёт операцию.</small>
        </div>
      );
    } catch {
      return <p>Проверьте сумму, дату и параметры расчёта.</p>;
    }
  }
  function budget() {
    if (!cap) return null;
    try {
      const d = daily(cap.margin, cap.days, today, p.scenarioBasis.cashflow.actuals, linked);

      return (
        <>
          {late && <p>Прошлое поступление не отмечено и исключено из прогноза.</p>}
          <details className="day-summary">
            <summary>
              {d.left < 0 ? 'Перерасход сегодня' : 'Осталось сегодня'}
              <strong className={d.left < 0 ? 'neg' : undefined} key={d.left}>
                {money(Math.abs(d.left))}
              </strong>
            </summary>
            <DayDial left={d.left} start={d.start} />
            <small>
              Потрачено {money(d.spent)} из {money(d.start)} · без обязательных платежей
            </small>
            {d.tomorrow !== null && (
              <details>
                <summary>Лимит на завтра</summary>Если больше не тратить, завтра {money(d.tomorrow)}
              </details>
            )}
          </details>
        </>
      );
    } catch {
      return <p>Уточните данные расходов</p>;
    }
  }
  return (
    <div className="fh-assistant">
      {budget()}
      <div className="header-tools">
        <button type="button" className="button-primary" onClick={() => open('Проверить покупку')}>
          Проверить покупку
        </button>
        <button type="button" className="button-secondary" onClick={() => open('Денежные события')}>
          Все события
        </button>
      </div>
      <dialog ref={dialog} className="fh-detail" aria-label={mode}>
        <button type="button" className="button-text" onClick={() => dialog.current?.close()}>
          Закрыть
        </button>
        <h2>{mode}</h2>
        {mode === 'Проверить покупку' ? (
          <PurchasePrivacy>
            <label>
              Стоимость, ₽
              <input inputMode="decimal" value={cost} onChange={(e) => edit(e.target.value)} />
            </label>
            <details>
              <summary>Дата, счёт и условия</summary>
              <label>
                Дата покупки
                <input
                  type="date"
                  min={today}
                  max={r.endDate}
                  value={date}
                  onChange={(e) => choose(e.target.value)}
                />
              </label>
              <label>
                Счёт
                <select value={id} onChange={(e) => account(e.target.value)}>
                  <option value="">Весь бюджет</option>
                  {check.rows.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Минимум в день, ₽
                <input
                  inputMode="decimal"
                  value={threshold}
                  onChange={(e) => limit(e.target.value)}
                />
              </label>
              <label>
                Страховой остаток, ₽
                <input
                  inputMode="decimal"
                  placeholder={money(cap?.floor ?? defaultFloor)}
                  value={floor}
                  onChange={(e) => protect(e.target.value)}
                />
              </label>
            </details>
            {comparison()}
          </PurchasePrivacy>
        ) : (
          <>
            <p>
              Сегодня · {money(r.confirmedAsOfBalanceCents - r.confirmedAsOfReservedCents)}.{' '}
              {cap && (
                <>
                  Минимум до дохода {money(cap.minimum)} · {cap.at}
                </>
              )}
            </p>
            {r.occurrences
              .filter((o) => o.kind === 'income' && o.date <= today && o.remainingCents)
              .map((o) => (
                <p key={o.planId + o.date}>
                  {o.date} · {title(o.planId)} · не отмечено {money(o.remainingCents)}. В остаток не
                  включено.
                </p>
              ))}
            {first && (
              <p role="alert">
                {first.date} · до поступлений не хватит {money(-first.low)}
              </p>
            )}
            {period.map((d) => (
              <section key={d.date}>
                <b>
                  {d.date} · останется {money(d.expectedAvailableCents)}
                </b>
                {d.items.map((o) => (
                  <div key={o.planId + o.occurrenceDate}>
                    {title(o.planId)} ·{' '}
                    {money(o.kind === 'income' ? o.remainingCents : -o.remainingCents)} ·{' '}
                    {check.rows.find((row) => row.id === links[source(o.planId)])?.name ??
                      'Счёт не задан'}{' '}
                    ·{' '}
                    {o.date < today
                      ? 'просрочено'
                      : o.settledCents
                        ? 'частично оплачено'
                        : 'по плану'}
                  </div>
                ))}
                {!!d.projectedReserveDeltaCents && (
                  <div>Резервы · {money(-d.projectedReserveDeltaCents)}</div>
                )}
                {!!d.projectedIncomeCents && <div>До зачисления · {money(d.low)}</div>}
                {check.rows
                  .filter((row) => (row.lows.get(d.date) ?? 0) < 0)
                  .map((row) => (
                    <p key={row.id}>
                      {row.name} · не хватает {money(-row.lows.get(d.date)!)}
                    </p>
                  ))}
                <button
                  type="button"
                  className="button-text"
                  data-action="overview-day"
                  data-date={d.date}
                  onClick={() => dialog.current?.close()}
                >
                  Открыть день
                </button>
              </section>
            ))}
            {cap && (
              <button type="button" className="button-secondary" onClick={() => expand(!more)}>
                {more ? 'До дохода' : 'До ' + r.endDate}
              </button>
            )}
          </>
        )}
      </dialog>
    </div>
  );
}
