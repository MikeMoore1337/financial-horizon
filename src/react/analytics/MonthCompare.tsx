import { useState, useMemo } from 'react';
import { DailyJournal } from '../DailyJournal';
import { buildServerAnalyticsReport } from '../../domain/analytics/server-report.ts';
import { formatKopecks as money } from '../../domain/analytics/text-alternatives.ts';
import type { AnalyticsWorkspaceProps } from './AnalyticsWorkspace';
type Props = Extract<AnalyticsWorkspaceProps, { mode: 'account' }>;
function end(m: string) {
  return new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0))
    .toISOString()
    .slice(0, 10);
}
function delta(a: number | null | undefined, b: number | null | undefined) {
  if (a == null || b == null || !Number.isSafeInteger(b - a)) return 'Нет сравнения';
  const n = b - a;
  return (
    (n > 0 ? '+' : '') +
    money(n) +
    (a > 0
      ? ' · ' +
        (n > 0 ? '+' : '') +
        ((100 * n) / a).toLocaleString('ru', { maximumFractionDigits: 2 }) +
        '%'
      : '')
  );
}
export function MonthCompare({ source: s, today }: { source: Props; today: string }) {
  const max = today.slice(0, 7);
  const [a, A] = useState(() =>
    new Date(Date.parse(max + '-01') - 86400000).toISOString().slice(0, 7),
  );
  const [b, B] = useState(max);
  const [category, C] = useState('');
  const pair = useMemo(() => {
    if (!a || !b || a >= b || b > max || s.blocked) return null;
    try {
      const partial = end(b) > today;
      const day = [today, end(a), end(b)].map((x) => x.slice(8)).sort()[0];
      const get = (m: string) =>
        buildServerAnalyticsReport({
          parts:s.parts,
          expectedProfileId: s.profileId,
          verifiedActorUserId: s.actor,
          from: m + '-01',
          to: partial ? m + '-' + day : end(m),
          raw: {
            schema_version: 1,
            profile_id: s.profileId,
            currency: 'RUB',
            revision: s.revision,
            entities: s.entities,
            next_cursor: null,
            server_at: s.serverAt,
          },
        });
      return { left: get(a), right: get(b), partial, day };
    } catch {
      return null;
    }
  }, [s, a, b, max, today]);
  const fields = (
    <div className="header-tools">
      <label>
        Базовый месяц{' '}
        <input
          type="month"
          max={max}
          value={a}
          onChange={(e) => {
            A(e.target.value);
            C('');
          }}
        />
      </label>
      <label>
        Сравнить с{' '}
        <input
          type="month"
          max={max}
          value={b}
          onChange={(e) => {
            B(e.target.value);
            C('');
          }}
        />
      </label>
    </div>
  );
  if (!pair)
    return (
      <section className="surface">
        {fields}
        <p role="status">
          {!a || !b || a >= b || b > max
            ? 'Выберите два месяца по порядку до текущего включительно'
            : 'Не удалось получить подтверждённые данные'}
        </p>
      </section>
    );
  const { left, right, partial, day } = pair;
  const reports = [left, right];
  const values = (key: 'incomeMinor' | 'expenseMinor' | 'netMinor') =>
    reports.map((x) => (x.report.totals.hasActual ? x.report.totals[key] : null));
  const [x, y] = values('netMinor');
  const scale = Math.max(1, Math.abs(x ?? 0), Math.abs(y ?? 0));
  const ids = Array.from(
    new Set(reports.flatMap((r) => r.report.categories.map((c) => c.categoryId))),
  );
  function row(title: string, [first, last]: (number | null)[], link = '') {
    return (
      <div className="list-row" style={{ flexWrap: 'wrap', overflowWrap: 'anywhere' }}>
        <div className="list-row-main">
          {link ? (
            <button
              type="button"
              className="button-text"
              style={{ whiteSpace: 'normal' }}
              onClick={() => C(link)}
            >
              {title}
            </button>
          ) : (
            title
          )}
          <div>
            {first == null ? 'Нет данных' : money(first)} →{' '}
            {last == null ? 'Нет данных' : money(last)}
          </div>
        </div>
        <b>{delta(first, last)}</b>
      </div>
    );
  }
  return (
    <section className="surface">
      <h2>Сравнение месяцев</h2>
      {fields}
      <p>
        {partial ? 'Неполный месяц · сравниваем дни с 1 по ' + day : 'Два полных месяца'} · Только
        факт
      </p>
      <h3>Чистый денежный поток</h3>
      <strong className="amount-medium">{y == null ? 'Нет данных' : money(y)}</strong> ·{' '}
      {delta(x, y)}
      {[x, y].map((n, i) => (
        <div key={i}>
          {i ? b : a} · {n == null ? 'Нет данных' : money(n)}
          <div aria-hidden="true" style={{ height: 9, background: 'var(--soft)' }}>
            <div
              style={{
                height: 9,
                marginLeft: (n ?? 0) < 0 ? 50 - (50 * Math.abs(n ?? 0)) / scale + '%' : '50%',
                width: (50 * Math.abs(n ?? 0)) / scale + '%',
                background: i ? 'var(--accent)' : 'var(--sub)',
              }}
            />
          </div>
        </div>
      ))}
      <details>
        <summary>Таблица показателей</summary>
        <table style={{ width: '100%', tableLayout: 'fixed', overflowWrap: 'anywhere' }}>
          <thead>
            <tr>
              <th>Факт</th>
              <th>{a}</th>
              <th>{b}</th>
              <th>Разница</th>
            </tr>
          </thead>
          <tbody>
            {(['incomeMinor', 'expenseMinor', 'netMinor'] as const).map((k, i) => {
              const [l, r] = values(k);
              return (
                <tr key={k}>
                  <th>{['Доходы', 'Расходы', 'Поток'][i]}</th>
                  <td>{l == null ? 'Нет данных' : money(l)}</td>
                  <td>{r == null ? 'Нет данных' : money(r)}</td>
                  <td>{delta(l, r)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
      <h3>Расходы по категориям</h3>
      {ids.map((id) => {
        const cats = reports.map((r) => r.report.categories.find((c) => c.categoryId === id));
        const c = cats[1] ?? cats[0];
        if (!c) return null;
        return (
          <div key={id ?? 'none'}>
            {row(
              c.name,
              cats.map((t) => (t?.hasActual ? t.expenseMinor : null)),
              cats[1]?.hasActual && id ? id : '',
            )}
            {!partial &&
              id &&
              reports
                .map((r) =>
                  r.budgetComparison.months[0]?.categoryBudgets.find((q) => q.categoryId === id),
                )
                .map((q, i) => (
                  <small key={i} style={{ display: 'block' }}>
                    {i ? b : a} ·{' '}
                    {q ? money(q.spentMinor) + ' из ' + money(q.limitMinor) : 'Нет лимита'}
                  </small>
                ))}
            {c.archived && 'Архив'}
          </div>
        );
      })}
      <p>
        Возвраты учтены по дате операции. Переводы исключены. Процент доступен только при
        положительной базе.
      </p>
      {partial ? (
        <p>Исполнение лимитов сравнивается за полные месяцы.</p>
      ) : (
        <>
          {row(
            'Лимит',
            reports.map((r) => r.budgetComparison.months[0]?.limitMinor ?? null),
          )}
          {row(
            'Расход по бюджету',
            reports.map((r) => r.budgetComparison.months[0]?.budgetSpentMinor ?? null),
          )}
        </>
      )}
      {category && (
        <>
          <button type="button" className="button-secondary" onClick={() => C('')}>
            Закрыть журнал
          </button>
          <DailyJournal
            key={category}
            initial={{
              start: right.report.period.from,
              end: right.report.period.to,
              categoryId: category,
            }}
            parts={s.parts}
            categories={right.categories}
            entities={[...s.entities]}
            authors={{}}
            canReverse={new Set()}
            canPlan={false}
          />
        </>
      )}
    </section>
  );
}
