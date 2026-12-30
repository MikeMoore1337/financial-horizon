import { useState } from 'react';
import type { SyncState } from './OfflineSyncAccounts';
import type { useDaily } from './DailyTemplates';
import { getReminderMonthEvents } from '../../finance.js';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { buildServerAnalyticsReport } from '../domain/analytics/server-report';
import { summarizeAnalyticsBudgets } from './analytics/analytics-view-model';
import { formatSummaryMinor as money } from './accounts-view-model';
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
      const key = [actor, profileId, revision, month].join(':');
      const accounts = reviewBalances(entities, from, to);
      const unlinked = missingFacts(entities, to);
      const historical = unlinked.filter((e) => e.kind === 'settlement');
      const missingLoan = unlinked.length > historical.length;
      const accepted = values[key + 'historical'] === 'yes';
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
      if (review?.balances && (review.historical_count ?? 0) !== historical.length)
        differences.push('Изменились исторические оплаты');
      const stale = review?.balances ? differences.length > 0 : review?.revision !== revision;
      const checks = accounts.map((row) => {
        const opening = values[key + 'opening' + row.id] ?? '';
        const raw = values[key + row.id] ?? (row.complete ? decimalBalance(row.end) : '');
        let delta: number | null = null;
        try {
          const value = balanceMinor(raw) - row.end;
          if (Number.isSafeInteger(value)) delta = value;
        } catch {
          delta = null;
        }
        let entered: number | null = null;
        if (!row.complete) {
          try {
            entered = balanceMinor(opening);
          } catch {
            entered = null;
          }
        }
        const end = entered === null ? row.end : entered + row.movement;
        if (!row.complete) {
          delta = null;
          try {
            const diff = balanceMinor(raw) - end;
            if (entered !== null && Number.isSafeInteger(end) && Number.isSafeInteger(diff))
              delta = diff;
          } catch {
            delta = null;
          }
        }
        return { ...row, raw, delta, opening, entered, end };
      });
      const invalid =
        missingLoan ||
        (historical.length > 0 && stale && !accepted) ||
        checks.some((x) => x.delta !== 0 || !x.complete);
      const total = checks.reduce((a, x) => a + BigInt(x.delta ?? 0), 0n);
      const balances = (
        <section aria-label="Остатки на начало и конец">
          <h3>Остатки на начало и конец</h3>
          {missingLoan && (
            <p role="alert">
              У кредитной оплаты нет проводки. Проверьте историю кредита до сверки.
            </p>
          )}
          {historical.length > 0 && (
            <details>
              <summary>Оплаты из импорта без проводок · {historical.length}</summary>
              {historical.map((x) => {
                const d = x.data as {
                  paid_on: string;
                  amount_minor: number;
                  obligation_id: string;
                };
                const plan = entities.find(
                  (e) => e.kind === 'obligation' && e.id === d.obligation_id,
                );
                return (
                  <p key={x.id}>
                    {d.paid_on} · {(plan?.data as { title?: string })?.title || 'Оплата'} ·{' '}
                    {money(d.amount_minor)}
                  </p>
                );
              })}
              <p>
                Эти оплаты не изменяют остатки счетов. Подтвердите, что они уже учтены или прошли
                вне этих счетов.
              </p>
              {stale && !state.readOnly && (
                <label>
                  <input
                    className="batch-check"
                    type="checkbox"
                    checked={accepted}
                    disabled={blocked}
                    onChange={(e) =>
                      setValues({ ...values, [key + 'historical']: e.target.checked ? 'yes' : '' })
                    }
                  />
                  Подтверждаю исторические оплаты
                </label>
              )}
            </details>
          )}
          {checks.map((x) => (
            <div key={x.id} className="daily-filters">
              <strong>
                {x.name}
                {x.archived ? ' · архив' : ''}
              </strong>
              {x.complete ? (
                <span>На начало {money(x.start)}</span>
              ) : (
                <label>
                  Начальный остаток, ₽
                  <input
                    inputMode="decimal"
                    maxLength={22}
                    disabled={state.readOnly || blocked}
                    value={x.opening}
                    onChange={(e) =>
                      setValues({ ...values, [key + 'opening' + x.id]: e.target.value })
                    }
                  />
                </label>
              )}
              <span>
                На конец{' '}
                {(!x.complete && x.entered === null) || !Number.isSafeInteger(x.end)
                  ? 'нет данных'
                  : money(x.end)}
              </span>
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
                  ? 'Неполная история. Предварительная разница · ' +
                    (x.delta === null ? 'нет данных' : money(x.delta)) +
                    '. Обновите данные счёта.'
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
      );
      if (checks.some((x) => !x.complete)) return balances;
      if (
        entities.some(
          (e) =>
            e.kind === 'budget_assignment' &&
            (e.data as { category_id: string | null }).category_id === null,
        ) &&
        daily.value?.partsRevision !== revision
      )
        return <p>Обновите распределение покупок перед сверкой.</p>;
      const data = buildServerAnalyticsReport({
        parts: daily.value?.parts,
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
          {balances}
          <p>Резерв на конец периода · {reserve ? money(reserve.balanceMinor) : 'нет данных'}</p>
          <p>
            Лимит ·{' '}
            {budget.limit === null || budget.spent === null
              ? 'нет общего лимита'
              : money(budget.spent) + ' из ' + money(budget.limit)}
          </p>
          {events.length > 0 && (
            <progress
              className="atlas-meter"
              aria-label="Оплачено за месяц"
              max={events.length}
              value={events.length - open.length}
            />
          )}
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
                    historical_count: historical.length,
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
        const initial = Number.isSafeInteger(d.opening_minor) ? BigInt(d.opening_minor) : 0n;
        return [
          e.id,
          {
            id: e.id,
            name: d.name,
            archived: !!d.archived_at,
            known: Number.isSafeInteger(d.opening_minor),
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
      movement: end - start,
      complete: a.known && Number.isSafeInteger(a.balance) && a.all === BigInt(a.balance),
    };
  });
}

function decimalBalance(n: number) {
  const value = BigInt(Math.abs(n));
  return (n < 0 ? '-' : '') + String(value / 100n) + ',' + String(value % 100n).padStart(2, '0');
}
export function balanceMinor(raw: string) {
  const parts = /^(-?)(\d{1,15})(?:[,.](\d{1,2}))?$/.exec(raw.trim());
  if (!parts) throw Error();
  const n = Number(BigInt(parts[2]!) * 100n + BigInt((parts[3] || '').padEnd(2, '0')));
  if (!Number.isSafeInteger(n)) throw Error();
  return parts[1] ? -n : n;
}
export function missingFacts(entities: SyncState['cloud']['entities'], to: string) {
  const linked = new Set<string>();
  for (const e of entities) {
    if (e.kind !== 'transaction') continue;
    const link = (e.data as { payment_link?: { settlement_id?: string; loan_payment_id?: string } })
      .payment_link;
    if (link?.settlement_id) linked.add('settlement:' + link.settlement_id);
    if (link?.loan_payment_id) linked.add('loan_payment:' + link.loan_payment_id);
  }
  return entities.filter((e) => {
    if (e.kind !== 'settlement' && e.kind !== 'loan_payment') return false;
    const d = e.data as {
      voided_at?: string | null;
      paid_on: string;
      expense_transaction_id?: string;
    };
    if (e.kind === 'settlement' && d.expense_transaction_id) return false;
    return !d.voided_at && d.paid_on <= to && !linked.has(e.kind + ':' + e.id);
  });
}
