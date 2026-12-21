import { projectAuthorizedCashflow } from '../domain/cashflow/server-projection';
import { useState } from 'react';
import type { SyncState } from './OfflineSyncAccounts';
import type { useDaily } from './DailyTemplates';
import { getReminderMonthEvents } from '../../finance.js';
import { readServerBudgetLoanInputs } from '../domain/budgets/server-loan-plan.mjs';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { buildServerAnalyticsReport } from '../domain/analytics/server-report';
import { summarizeAnalyticsBudgets } from './analytics/analytics-view-model';
import { formatRubMinor as money } from './accounts-view-model';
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
          <Balances
            key={JSON.stringify([actor, profileId, revision, from, to])}
            actor={actor}
            state={state}
            today={today}
            from={from}
            to={to}
          />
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
                (revision !== review.revision ? ' · Бюджет изменился, повторите сверку.' : '')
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
            review?.revision !== revision && (
              <button
                type="button"
                className="button-primary"
                disabled={blocked || daily.busy || !daily.value?.reviews || !!loans.missing}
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

function Balances({
  actor,
  state,
  today,
  from,
  to,
}: {
  actor: string;
  state: SyncState;
  today: string;
  from: string;
  to: string;
}) {
  const { profileId, revision, entities } = state.cloud;
  const [result, set] = useState('Нет подтверждённых остатков за период.');
  const rows = entities.filter((x) => x.kind === 'account');
  return (
    <details>
      <summary>Остатки на начало и конец</summary>
      <p role="status">{result}</p>
      {!!rows.length && (
        <form
          onInput={() => set('Подтвердите исходные суммы.')}
          onSubmit={(e) => {
            e.preventDefault();
            try {
              const fields = new FormData(e.currentTarget);
              const accounts = rows.map(({ id }) => {
                const parts = /^(-?)(\d{1,15})(?:[,.](\d{1,2}))?$/.exec(
                  String(fields.get(id)).trim(),
                );
                if (!parts) throw Error();
                const openingBalanceCents =
                  Number(BigInt(parts[2]!) * 100n + BigInt((parts[3] || '').padEnd(2, '0'))) *
                  (parts[1] ? -1 : 1);
                return { id, currency: 'RUB' as const, openingBalanceCents };
              });
              const { result: projection } = projectAuthorizedCashflow(
                {
                  schema_version: 1,
                  profile_id: profileId,
                  currency: 'RUB',
                  revision,
                  entities,
                  next_cursor: null,
                },
                profileId,
                actor,
                { profileId, revision, openingDate: from, accounts },
                today,
                1,
              );
              const closing = projection.days.find((day) => day.date === to)?.confirmedBalanceCents;
              const opening = Number(
                accounts.reduce((acc, row) => acc + BigInt(row.openingBalanceCents), 0n),
              );
              if (closing == null || !Number.isSafeInteger(opening)) throw Error();
              set('На начало ' + money(opening) + ' · На конец ' + money(closing));
            } catch {
              set(
                'Суммы не сходятся с журналом или не хватает подтверждённых данных. Проверьте счета и импортированные оплаты.',
              );
            }
          }}
        >
          <p>Остатки до первой операции {from}. Проверка не создаёт проводок.</p>
          {rows.map((x) => (
            <label key={x.id}>
              {String((x.data as { name: string }).name)}
              <input name={x.id} inputMode="decimal" required maxLength={20} />
            </label>
          ))}
          <button type="submit" className="button-secondary">
            Подтвердить суммы и проверить
          </button>
        </form>
      )}
    </details>
  );
}
