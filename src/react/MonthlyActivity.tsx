import { useMemo, useRef, useState } from 'react';
import { buildServerAnalyticsReport } from '../domain/analytics/server-report';
import type { Parts } from '../domain/portions';
import type { AnalyticsReport, AnalyticsTransaction } from '../domain/analytics/types';
import type { ReservesServerView } from './reserves-finance-gateway';
import type { useDaily } from './DailyTemplates';
import { categoryIncludes, DailyJournal, journalRows } from './DailyJournal';
import { CategoryIcon, expenseSlices, SpendingWheel } from './FinanceCharts';
import { formatSummaryMinor as money } from './accounts-view-model';
import { Icon } from './Calendar';

type Entities = Parameters<typeof journalRows>[0];
export function CategoryBreakdown({
  report,
  guestExpenses,
  canExport = true,
  entities,
  parts,
  categories,
}: {
  report: AnalyticsReport;
  guestExpenses?: readonly AnalyticsTransaction[];
  canExport?: boolean;
  entities?: readonly Entities[number][];
  parts?: Parts;
  categories: readonly { id: string; name: string }[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, select] = useState('');
  const rows = expenseSlices(report);
  if (!rows.length) return null;
  const single = rows.length === 1 ? rows[0] : undefined;
  const refunds = report.categories.some((c) => c.expenseMinor < 0);
  const open = (id: string) => {
    select(id);
    dialog.current?.showModal();
  };
  const guestRows = (id: string) =>
    guestExpenses?.filter((row) => (row.categoryId ?? 'none') === id);
  const canOpen = !!(entities || guestExpenses);
  const count =
    single && entities
      ? journalRows([...entities]).filter(
          (row) =>
            row.date >= report.period.from &&
            row.date <= report.period.to &&
            categoryIncludes(row, single.id ?? 'none', parts),
        ).length
      : (guestRows(single?.id ?? 'none')?.length ?? 0);
  const content = single && (
    <>
      <CategoryIcon name={single.name} />
      <span>
        {single.name}
        {canOpen && <small>Операций · {count}</small>}
      </span>
      <strong>{money(single.value)}</strong>
      {canOpen && <Icon name="chevron" />}
    </>
  );
  return (
    <>
      {single ? (
        <>
          {canOpen ? (
            <button
              type="button"
              className="single-category"
              onClick={() => open(single.id ?? 'none')}
            >
              {content}
            </button>
          ) : (
            <div className="single-category">{content}</div>
          )}
          {refunds && (
            <p className="small-hint">
              Положительный итог категории. Расходы с учётом возвратов ·{' '}
              {money(report.totals.expenseMinor)}
            </p>
          )}
        </>
      ) : (
        <SpendingWheel rows={rows} refunds={refunds} onSelect={canOpen ? open : undefined} />
      )}
      {canOpen && (
        <dialog
          className="fh-detail category-dialog"
          aria-label="Операции категории"
          ref={dialog}
          onClose={() => select('')}
        >
          <button type="button" className="button-text" onClick={() => dialog.current?.close()}>
            Закрыть
          </button>
          <h2>{rows.find((row) => (row.id ?? 'none') === selected)?.name}</h2>
          <p>
            {report.period.from} — {report.period.to}
          </p>
          {selected && guestExpenses && (
            <dl className="fh-an-pairs">
              {guestRows(selected)?.map((row) => (
                <div key={row.id}>
                  <dt>Расход · {row.date.split('-').reverse().join('.')}</dt>
                  <dd>{money(-row.signedMinor)}</dd>
                </div>
              ))}
            </dl>
          )}
          {selected && entities && (
            <DailyJournal
              key={[selected, report.period.from, report.period.to].join(':')}
              canExport={canExport}
              fixedPeriod
              initial={{
                start: report.period.from,
                end: report.period.to,
                categoryId: selected,
              }}
              parts={parts}
              categories={[...categories]}
              entities={[...entities]}
              authors={{}}
              canReverse={new Set()}
              canPlan={false}
            />
          )}
        </dialog>
      )}
    </>
  );
}

export function MonthlyActivity({
  view,
  actor,
  day,
  month = day.slice(0, 7),
  canExport = true,
  directory,
}: {
  view: ReservesServerView;
  actor: string;
  day: string;
  month?: string;
  canExport?: boolean;
  directory: ReturnType<typeof useDaily>['value'];
}) {
  const data = useMemo(() => {
    if (!view.planningSnapshot || !directory) return null;
    try {
      const raw = view.planningSnapshot() as { entities: Entities };
      const needsParts = raw.entities.some(
        (e) =>
          e.kind === 'budget_assignment' &&
          (e.data as { category_id: unknown }).category_id === null,
      );
      if ((needsParts || directory.parts) && directory.partsRevision !== view.revision) return null;
      const result = buildServerAnalyticsReport({
        raw,
        expectedProfileId: view.profileId,
        verifiedActorUserId: actor,
        from: month + '-01',
        to:
          month === day.slice(0, 7)
            ? day
            : new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0))
                .toISOString()
                .slice(0, 10),
        parts: directory.parts,
      });
      if (result.revision !== view.revision) return null;
      const latest = journalRows(raw.entities)
        .filter((r) => r.kind !== 'Начальный остаток')
        .slice(0, 3);
      return { ...result, entities: raw.entities, latest };
    } catch {
      return null;
    }
  }, [view, actor, day, month, directory]);
  if (!data) return null;
  const label = new Date(month + '-01T12:00Z').toLocaleDateString('ru-RU', {
    month: 'long',
    timeZone: 'UTC',
  });
  return (
    <>
      {month <= day.slice(0, 7) && !!expenseSlices(data.report).length && (
        <div className="surface month-spending">
          <header>
            <h2>Расходы · {label}</h2>
            <button className="button-text" type="button" data-view="analytics">
              Аналитика <Icon name="chevron" />
            </button>
          </header>
          <CategoryBreakdown canExport={canExport} {...data} parts={directory?.parts} />
        </div>
      )}
      {!!data.latest.length && (
        <div className="surface latest-activity">
          <header>
            <h2>Последние операции</h2>
            <button className="button-text" type="button" data-action="show-journal">
              Все <Icon name="chevron" />
            </button>
          </header>
          {data.latest.map((r) => (
            <button
              type="button"
              key={r.id}
              className="recent-item"
              data-action="expense-details"
              data-profile={view.profileId}
              data-revision={view.revision}
              data-transaction={r.id}
            >
              <CategoryIcon name={r.transfer ? r.kind : r.category} />
              <span>
                {r.note || r.title || (r.categoryId ? r.category : r.kind)}
                <small>
                  {r.date} · {r.accounts.join(' → ')}
                </small>
              </span>
              <b className={!r.transfer && r.amount > 0 ? 'pos' : ''}>
                {r.transfer ? '↔ ' : r.amount > 0 ? '+' : ''}
                {money(r.amount)}
              </b>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
