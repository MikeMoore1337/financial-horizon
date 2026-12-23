import { useMemo, useState } from 'react';
import { getReminderMonthEvents } from '../../../finance.js';
import { projectServerPaymentPlanner } from '../reserves-finance-gateway';
import { projectServerBudgetLoans } from '../../domain/budgets/server-loan-plan.mjs';
import { toAuthoritativeAnalyticsTransactions } from '../../domain/analytics/ledger-adapter.ts';
import { distribute, type Parts } from '../../domain/portions.ts';
import type { AccountServerView } from '../../domain/accounts/server-snapshot.ts';
import type { BudgetUsage } from '../../domain/budgets/index.ts';
import { forecastData, limitOutlook, exact } from '../../domain/analytics/insights.ts';
import { formatKopecks as money } from '../../domain/analytics/text-alternatives.ts';
import { DailyJournal } from '../DailyJournal';
import type { SyncState } from '../OfflineSyncAccounts';
import './insights.css';
type Data = {
  today: string;
  view: AccountServerView;
  parts?: Parts;
  usage: readonly BudgetUsage[];
  entities: readonly unknown[];
};
function project({ today, view, parts, usage, entities }: Data) {
  const month = today.slice(0, 7);
  const planner = projectServerPaymentPlanner(entities);
  const loans = projectServerBudgetLoans(entities, month);
  const categories = view.budget.categories;
  const rows = distribute(
    toAuthoritativeAnalyticsTransactions(
      view.ledger,
      view.ledger.profileId,
      view.budget.assignments,
    ),
    parts,
  );
  const data = forecastData(
    rows.map((r) => ({
      ...r,
      kind: r.kind === 'reservation' ? ('reserve' as const) : r.kind,
      profileId: view.ledger.profileId,
      status: 'confirmed' as const,
      occurredOn: r.date,
      categoryId: r.categoryId ?? null,
    })),
    today,
  );
  const known = new Map<string, number>(),
    limits = new Map<string, number>();
  const unresolved = new Set<string>();
  for (const e of [...getReminderMonthEvents(planner, month, true), ...loans.events]) {
    if (e.date.slice(0, 7) > month || e.kind !== 'expense' || e.plannedCents <= e.paidCents)
      continue;
    const matches = categories.filter((c) => !c.archived && c.name === e.category);
    if (matches.length !== 1) {
      unresolved.add(e.category || 'Без категории');
      continue;
    }
    const id = matches[0]!.id;
    known.set(id, exact(BigInt(known.get(id) ?? 0) + BigInt(e.plannedCents) - BigInt(e.paidCents)));
  }
  for (const u of usage)
    if (u.scope.kind === 'category') limits.set(u.scope.categoryId, u.limitMinor);
  const complete = !loans.missing && !unresolved.size;
  const list = Array.from(new Set([...limits.keys(), ...data.categories, ...known.keys()])).map(
    (id) => {
      const { fact, samples } = data.get(id);
      const k = known.get(id) ?? 0,
        l = limits.get(id) ?? null;
      const category = categories.find((c) => c.id === id)?.name ?? 'Без категории';
      const confirmed = !unresolved.has(category) && !(loans.missing && category === 'Кредиты');
      const result = limitOutlook(fact, k, l, samples, data.days, confirmed);
      return {
        id,
        fact,
        samples,
        k,
        l,
        result,
        name: categories.find((c) => c.id === id)?.name ?? 'Без категории',
      };
    },
  );
  return { list, days: data.days, complete, unresolved: [...unresolved] };
}
export function LimitStudy(props: Data) {
  const [journal, set] = useState('');
  const model = useMemo(() => {
    try {
      return project(props);
    } catch {
      return null;
    }
  }, [props.today, props.view, props.entities, props.usage, props.parts]);
  if (!model) return <p>Проверьте историю обязательств. Прогноз недоступен.</p>;
  return (
    <section className="p4-box">
      <h3>Прогноз до конца месяца</h3>
      <small>
        На {props.today} · осталось дней {model.days}. Переменные расходы оценены по медиане трёх
        сопоставимых периодов после того же дня с поправкой на длину месяца.
      </small>
      {!model.complete && (
        <p>
          Неполный план. Не удалось подтвердить график или категорию платежа.{' '}
          {model.unresolved.join(', ')}
        </p>
      )}
      {!model.list.length && <p>Нет расходов и лимитов.</p>}
      {model.list.map(({ id, name, fact, samples, k, l, result: r }) => (
        <div key={id} className="p4-line">
          <strong>{name}</strong>
          <b>{r.status}</b>
          <small>
            Факт {money(fact)} · лимит {l === null ? 'не задан' : money(l)}{' '}
            {l !== null && (
              <>
                · остаток {money(l - fact)}{' '}
                {l > 0 && (
                  <>· {((100 * fact) / l).toLocaleString('ru', { maximumFractionDigits: 2 })}%</>
                )}
              </>
            )}
          </small>
          {l !== null && l > 0 && (
            <i
              aria-hidden="true"
              className="p4-meter"
              style={{ width: Math.min(100, Math.max(0, (100 * fact) / l)) + '%' }}
            />
          )}
          <small>
            {r.projected === null
              ? 'Недостаточно данных. Известно ' + money(fact + k)
              : 'Прогноз ' + money(r.projected)}{' '}
            {!!r.over && ' · превышение ' + money(r.over)}
          </small>
          <details>
            <summary>Как посчитано</summary>Факт {money(fact)} + неоплаченные обязательства{' '}
            {money(k)} + переменные расходы {r.estimate === null ? 'не оценены' : money(r.estimate)}
            .
            <p>
              Приведённые суммы за прошлые месяцы ·{' '}
              {samples.map(money).join(' / ') || 'нет истории'}
            </p>
            {r.high !== null && (
              <p>
                При максимальном расходе из выборки · {money(r.high)}. Сигнал риска появляется, если
                только этот сценарий выше лимита.
              </p>
            )}
          </details>
          <button
            type="button"
            className="button-text"
            onClick={() => set(journal === (id || 'none') ? '' : id || 'none')}
          >
            {journal === (id || 'none') ? 'Закрыть журнал' : 'Операции ›'}
          </button>
          {journal === (id || 'none') && (
            <DailyJournal
              entities={[...props.entities] as SyncState['cloud']['entities']}
              initial={{
                categoryId: journal,
                start: props.today.slice(0, 7) + '-01',
                end: props.today,
              }}
              parts={props.parts}
              categories={[...props.view.budget.categories]}
              authors={{}}
              canReverse={new Set()}
              canPlan={false}
            />
          )}
        </div>
      ))}
    </section>
  );
}
