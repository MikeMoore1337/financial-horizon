import { contributions } from '../../domain/analytics/insights.ts';
import './insights.css';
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
  const [base, setBase] = useState(false);
  const [category, C] = useState('');
  const pair = useMemo(() => {
    if (!a || !b || a >= b || b > max || s.blocked) return null;
    try {
      const partial = end(b) > today;
      const day = [today, end(a), end(b)].map((x) => x.slice(8)).sort()[0];
      const get = (m: string) =>
        buildServerAnalyticsReport({
          parts: s.parts,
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
      const left = get(a),
        right = get(b);
      return { left, right, partial, day, changes: contributions(left.report, right.report) };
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
  const { rows } = pair.changes;
  const maxChange = Math.max(1, Math.abs(rows[0]?.change ?? 0));
  const period = (base ? left : right).report.period;
  const facts = rows.filter((r) => r.change !== 0).slice(0, 3);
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
      <div className="p4-grid">
        <div>
          <h3>Расходы по категориям</h3>
          <p>
            {left.report.period.from} - {left.report.period.to} → {right.report.period.from} -{' '}
            {right.report.period.to}
          </p>
          {rows.map((r) => (
            <div className="p4-line" key={r.id ?? 'none'}>
              <button
                type="button"
                className="button-text"
                onClick={() => {
                  setBase(r.state === 'Исчезла');
                  C(r.id ?? 'none');
                }}
              >
                {r.name} ›
              </button>
              <b>{delta(r.left, r.right)}</b>
              <small>
                {money(r.left)} → {money(r.right)} {r.state} {r.archived ? ' · Архив' : ''}
              </small>
              <div className="p4-bar" aria-hidden="true">
                <i
                  style={{
                    marginLeft:
                      (r.change < 0 ? 50 - (49 * Math.abs(r.change)) / maxChange : 50) + '%',
                    width: (49 * Math.abs(r.change)) / maxChange + '%',
                    background: r.change < 0 ? 'var(--green)' : 'var(--accent)',
                  }}
                />
              </div>
              {!partial &&
                r.id &&
                reports.map((rep, i) => {
                  const q = rep.budgetComparison.months[0]?.categoryBudgets.find(
                    (v) => v.categoryId === r.id,
                  );
                  return (
                    <small key={i}>
                      {i ? b : a} ·{' '}
                      {q ? money(q.spentMinor) + ' из ' + money(q.limitMinor) : 'Нет лимита'}
                    </small>
                  );
                })}
            </div>
          ))}
        </div>
        <aside>
          <h3>Изменение расходов</h3>
          {!rows.length ? (
            <p>Нет операций по расходам</p>
          ) : (
            <>
              <strong className="amount-medium">{money(right.report.totals.expenseMinor)}</strong>
              <p>{delta(left.report.totals.expenseMinor, right.report.totals.expenseMinor)}</p>
              <p>Было {money(left.report.totals.expenseMinor)}</p>
              <p>
                {facts.length
                  ? facts
                      .map(
                        (r) =>
                          r.name +
                          ' · ' +
                          (r.change > 0 ? 'рост на ' : 'снижение на ') +
                          money(Math.abs(r.change)),
                      )
                      .join('. ')
                  : 'Расходы не изменились'}
              </p>
              {rows.filter((r) => r.change !== 0).length > 3 && (
                <p>Прочее · {money(rows.slice(3).reduce((n, r) => n + r.change, 0))}</p>
              )}
              <small>Выберите категорию для сверки с журналом.</small>
            </>
          )}
        </aside>
      </div>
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
          <button type="button" className="button-text" onClick={() => setBase(!base)}>
            Показать {base ? b : a}
          </button>
          <DailyJournal
            key={category + period.from}
            initial={{
              start: period.from,
              end: period.to,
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
