import { useState } from 'react';
import type { SyncState } from './OfflineSyncAccounts';
import type { useDaily } from './DailyTemplates';
import { getReminderMonthEvents } from '../../finance.js';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { buildServerAnalyticsReport } from '../domain/analytics/server-report';
import { summarizeAnalyticsBudgets } from './analytics/analytics-view-model';
import { parseRubMinor, formatRubMinor as money } from './accounts-view-model';
export function MonthReview({
  actor,
  state,
  daily,
  blocked,
  today,
}: {
  actor: string;
  state: SyncState;
  daily: ReturnType<typeof useDaily>;
  blocked: boolean;
  today: string;
}) {
  const current = today.slice(0, 7);
  const [month, select] = useState(current);
  const [expanded, expand] = useState(false);
  const { profileId, revision, entities } = state.cloud;
  const review = daily.value?.reviews?.find((x) => x.month === month);
  const pending = state.outbox.length + state.conflicts.length + Number(!!state.onlinePending);
  const [values, setValues] = useState<Record<string, string>>({});
  function renderReport() {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > current)
      return <p>Выберите прошедший или текущий месяц.</p>;
    if (!state.onlineVerified || pending || state.status === 'CONFLICT')
      return <p>Есть неподтверждённые изменения или конфликт. Обновите данные перед сверкой.</p>;
    try {
      const from = month + '-01',
        end = new Date(from + 'T00:00:00Z');
      end.setUTCMonth(end.getUTCMonth() + 1, 0);
      const to = month === current ? today : end.toISOString().slice(0, 10);
      const accounts = reviewBalances(entities, from, to);
      const key = [actor, profileId, revision, month].join(':');
      const differences = accounts
        .map((row) => {
          const old = review?.balances?.[row.id] ?? [0, 0, 0];
          if (old[0] !== row.start)
            return (
              row.name +
              ' · изменился начальный остаток ' +
              money(old[0]) +
              ' → ' +
              money(row.start)
            );
          if (old[1] !== row.end)
            return (
              row.name + ' · изменился конечный остаток ' + money(old[1]) + ' → ' + money(row.end)
            );
          if (old[2] !== row.count) return row.name + ' · изменились операции за месяц';
          return '';
        })
        .filter(Boolean);
      const stale = review?.balances ? differences.length > 0 : review?.revision !== revision;
      const checks = accounts.map((row) => {
        const raw = values[key + row.id] ?? String(row.end / 100).replace('.', ',');
        let delta: number | null = null;
        try {
          delta = parseRubMinor(raw, true) - row.end;
        } catch {
          delta = null;
        }
        return { ...row, raw, delta };
      });
      const invalid = checks.some((x) => x.delta !== 0 || !x.complete);
      const total = checks.reduce((a, x) => a + BigInt(x.delta ?? 0), 0n);
      const data = buildServerAnalyticsReport({
        expectedProfileId: profileId,
        verifiedActorUserId: actor,
        from,
        to,
        raw: {
          schema_version: 1,
          profile_id: profileId,
          currency: 'RUB',
          revision,
          entities,
          next_cursor: null,
          server_at: state.confirmedServerAt ?? null,
        },
      });
      const { totals, reserves } = data.report,
        budget = summarizeAnalyticsBudgets(data.budgetComparison),
        reserve = reserves.find((x) => x.date === to);
      const loans = readServerBudgetLoanInputs(entities);
      const all: {
        id: string;
        source: string;
        date: string;
        title: string;
        plannedCents: number;
        paidCents: number;
      }[] = getReminderMonthEvents(
        { ...projectServerPaymentPlanner(entities), ...loans },
        month,
        true,
      );
      const events = all.filter((x) => x.date.slice(0, 7) === month),
        open = events.filter((x) => x.paidCents < x.plannedCents);
      return (
        <>
          <p>
            {month === current ? 'Неполный месяц. ' : ''}Факт до {to} ·{' '}
            {totals.hasActual
              ? 'Доходы ' +
                money(totals.incomeMinor) +
                ' · Расходы ' +
                money(totals.expenseMinor) +
                ' · Поток ' +
                money(totals.netMinor)
              : 'Нет подтверждённых операций'}
          </p>
          <section aria-label="Остатки на начало и конец">
            <h3>Остатки на начало и конец</h3>
            {checks.map((x) => (
              <div key={x.id} className="daily-filters">
                <strong>
                  {x.name}
                  {x.archived ? ' · архив' : ''}
                </strong>
                <span>На начало {money(x.start)}</span>
                <span>На конец {money(x.end)}</span>
                <label>
                  По выписке, ₽
                  <input
                    aria-label={'Факт · ' + x.name}
                    inputMode="decimal"
                    maxLength={22}
                    disabled={state.readOnly || blocked}
                    value={x.raw}
                    onChange={(e) => setValues({ ...values, [key + x.id]: e.target.value })}
                  />
                </label>
                <strong className={x.delta ? 'neg' : ''}>
                  {!x.complete
                    ? 'История неполная. Обновите данные счёта.'
                    : x.delta === null
                      ? 'Проверьте сумму'
                      : x.delta === 0
                        ? 'Совпадает'
                        : money(x.delta)}
                </strong>
              </div>
            ))}
            <p role="status">
              Факт минус расчёт ·{' '}
              {checks.some((x) => x.delta === null || !x.complete) ||
              !Number.isSafeInteger(Number(total))
                ? 'нет данных'
                : money(Number(total))}
            </p>
            {invalid && <p>Проверьте расхождения в журнале. Автоматических проводок не будет.</p>}
          </section>
          <p>Резерв на конец периода · {reserve ? money(reserve.balanceMinor) : 'нет данных'}</p>
          <p>
            Лимит ·{' '}
            {budget.limit === null || budget.spent === null
              ? 'нет общего лимита'
              : money(budget.spent) + ' из ' + money(budget.limit)}
          </p>
          <p>
            По плану {events.length} · Оплачено {events.length - open.length} · Частично{' '}
            {open.filter((x) => x.paidCents > 0).length} · Не оплачено{' '}
            {open.filter((x) => !x.paidCents).length}
          </p>
          {loans.missing && <p>Нет полного графика кредитов.</p>}
          {open.map((x, i) => (
            <button
              type="button"
              className="button-text"
              key={i}
              onClick={(e) => {
                const el = e.currentTarget
                  .closest('details')
                  ?.querySelectorAll('details[data-payment]')[i] as HTMLDetailsElement | undefined;
                if (el) {
                  el.open = true;
                  el.querySelector('summary')?.focus();
                  el.scrollIntoView({ block: 'center' });
                }
              }}
            >
              Открыть · {x.title} · {x.date}
            </button>
          ))}
          {open.map((x) => (
            <details data-payment="" key={x.source + x.id + x.date}>
              <summary>
                {x.date} · {x.title} · осталось {money(x.plannedCents - x.paidCents)}
              </summary>
              Оплачено {money(x.paidCents)} из {money(x.plannedCents)}
              <button
                type="button"
                className="button-secondary"
                data-view={x.source === 'loan' ? 'loans' : 'obligations'}
              >
                {x.source === 'loan' ? 'Открыть кредиты' : 'К платежам'}
              </button>
            </details>
          ))}
          <p role="status">
            {review
              ? 'Сверено ' +
                new Date(review.reviewed_at).toLocaleString('ru-RU') +
                ' · версия ' +
                review.revision +
                (stale
                  ? ' · Повторите сверку. ' +
                    (review.balances ? differences.join('; ') : 'Старая отметка без детализации.')
                  : '')
              : daily.error
                ? 'Статус сверки недоступен'
                : daily.value?.reviews
                  ? 'Месяц ещё не сверен'
                  : 'Загрузка статуса сверки'}
          </p>
          <p>Отметка не списывает деньги и не запрещает исправления.</p>
          {daily.error && (
            <button type="button" className="button-secondary" onClick={() => void daily.load()}>
              Повторить загрузку сверки
            </button>
          )}
          {state.readOnly ? (
            <p>Только просмотр</p>
          ) : (
            month < current &&
            stale && (
              <button
                type="button"
                className="button-primary"
                disabled={
                  invalid || blocked || daily.busy || !daily.value?.reviews || !!loans.missing
                }
                onClick={() =>
                  void daily.load({
                    kind: 'review',
                    month,
                    revision,
                    version: review?.version ?? 0,
                  })
                }
              >
                {review ? 'Сверить повторно' : 'Отметить как сверенный'}
              </button>
            )
          )}
        </>
      );
    } catch {
      return <p role="alert">Не удалось сверить месяц. Обновите данные.</p>;
    }
  }
  return (
    <details className="daily surface" onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>Сверка месяца</summary>
      <p className="small-hint">
        Сравните план с фактическими платежами и проверьте остатки на начало и конец месяца.
      </p>
      <label>
        Месяц{' '}
        <input type="month" max={current} value={month} onChange={(e) => select(e.target.value)} />
      </label>
      {expanded && renderReport()}
    </details>
  );
}

export function reviewBalances(entities: SyncState['cloud']['entities'], from: string, to: string) {
  const accounts = new Map(
    entities
      .filter((e) => e.kind === 'account')
      .map((e) => {
        const d = e.data as {
          name: string;
          opening_minor: number;
          balance_minor: number;
          archived_at?: string | null;
        };
        const initial = BigInt(d.opening_minor);
        return [
          e.id,
          {
            id: e.id,
            name: d.name,
            archived: !!d.archived_at,
            start: initial,
            end: initial,
            all: initial,
            balance: d.balance_minor,
            count: 0,
          },
        ];
      }),
  );
  for (const e of entities) {
    if (e.kind !== 'transaction') continue;
    const t = e.data as {
      occurred_on: string;
      postings: { account_id: string; signed_minor: number }[];
    };
    for (const entry of t.postings) {
      const a = accounts.get(entry.account_id);
      if (!a || !Number.isSafeInteger(entry.signed_minor)) throw Error();
      const value = BigInt(entry.signed_minor);
      a.all += value;
      if (t.occurred_on < from) a.start += value;
      if (t.occurred_on <= to) {
        a.end += value;
        if (t.occurred_on >= from) a.count++;
      }
    }
  }
  return [...accounts.values()].map((a) => {
    const start = Number(a.start),
      end = Number(a.end);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw Error();
    return {
      id: a.id,
      name: a.name,
      archived: a.archived,
      start,
      end,
      count: a.count,
      complete: a.all === BigInt(a.balance),
    };
  });
}
