import { useLayoutEffect, useRef, useState } from 'react';
import { captureFinanceSpace, FAMILY_ACCESS_REJECTED } from '../cloud/family-space.mjs';
import { automate, type Context } from './Automation';
import { formatRubMinor as money } from './accounts-view-model';
import { useMoneyHidden } from './Privacy';
import { FamilySettlements, LegacyContributions, dayLabel } from './FamilySettlements';
import { validReport, type Entry, type LegacyReport, type Report } from './family-report';
import './family-activity.css';

const months = Array.from({ length: 12 }, (_, i) => {
  const name = new Date(2026, i, 1).toLocaleDateString('ru-RU', { month: 'long' });
  return { value: String(i + 1).padStart(2, '0'), name: name[0]!.toUpperCase() + name.slice(1) };
});
const kinds: Record<string, string> = {
  income: 'Доход',
  refund: 'Возврат',
  expense: 'Расход',
  transfer: 'Перевод',
  reversal: 'Отмена',
  payment: 'Платёж',
};
export function FamilyActivity({ ctx, today }: { ctx: Context; today: string }) {
  const hidden = useMoneyHidden();
  const [open, toggle] = useState(false);
  const [month, period] = useState(today.slice(0, 7));
  const [requested, request] = useState(false);
  return (
    <details
      className="surface p6-family"
      onToggle={(e) => {
        if (e.target === e.currentTarget) toggle(e.currentTarget.open);
      }}
    >
      <summary>Участники и общие расходы</summary>
      {open &&
        (hidden ? (
          <p role="status">Данные отчёта скрыты</p>
        ) : (
          <FamilyMonth
            key={[ctx.actor, ctx.profile, ctx.revision].join('/')}
            ctx={ctx}
            month={month}
            period={period}
            requested={requested}
            request={() => request(true)}
          />
        ))}
    </details>
  );
}

function FamilyMonth({
  ctx,
  month,
  period,
  requested,
  request,
}: {
  ctx: Context;
  month: string;
  period: (v: string) => void;
  requested: boolean;
  request: () => void;
}) {
  const [report, set] = useState<Report | LegacyReport>(),
    [notice, say] = useState(''),
    [busy, lock] = useState(false),
    [saving, writing] = useState(false),
    [author, filter] = useState(''),
    [chosen, choose] = useState(''),
    [percent, mode] = useState(false),
    [page, move] = useState(0),
    [target, focus] = useState('');
  const version = useRef(0);
  const active = useRef(false);
  const previous = useRef<Report | LegacyReport | undefined>(undefined);
  const validMonth = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month);
  const [year, selected] = month.split('-');
  function selectMonth(value: string) {
    if (value === month) return;
    version.current++;
    reset();
    lock(false);
    say('');
    period(value);
  }
  function reset() {
    previous.current = undefined;
    set(undefined);
    choose('');
    filter('');
    move(0);
    focus('');
  }

  async function load(change?: Record<string, unknown>, background = false) {
    const space = captureFinanceSpace();
    const id = ++version.current;
    const current = () =>
      version.current === id && !space?.signal.aborted && space === captureFinanceSpace();
    active.current = true;
    if (!background) {
      reset();
      lock(true);
      writing(!!change);
      say('');
    }
    try {
      if (space?.type !== 'family' || !navigator.onLine || space.signal.aborted) throw Error();
      if (change) {
        await automate(ctx, { action: 'shareSave', month, ...change });
        if (!current()) return;
      }
      const response = await automate(ctx, { action: 'familyActivity', month });
      const next: Report | LegacyReport = await response.json();
      if (!current()) return;
      if (!validReport(next, ctx, month)) throw new TypeError('report');
      next.writable = next.writable && space.writable;
      if (background && JSON.stringify(next) === JSON.stringify(previous.current)) return;
      reset();
      previous.current = next;
      set(next);
      say(change ? 'Доли сохранены. Остатки не изменились.' : '');
    } catch (e) {
      if (!current()) return;
      reset();
      say(
        e instanceof Error && e.name === 'Conflict'
          ? 'Бюджет изменился. Обновите отчёт.'
          : e instanceof SyntaxError || (e instanceof TypeError && e.message === 'report')
            ? 'Недостаточно данных для расчёта.'
            : !navigator.onLine
              ? 'Нет сети. Семейный бюджет недоступен.'
              : change
                ? 'Не удалось подтвердить сохранение. Обновите отчёт.'
                : 'Не удалось загрузить расчёт.',
      );
    } finally {
      if (id === version.current) {
        active.current = false;
        lock(false);
        writing(false);
      }
    }
  }

  useLayoutEffect(() => {
    if (!requested || !validMonth) return;
    const space = captureFinanceSpace();
    function clear() {
      version.current++;
      active.current = false;
      reset();
      lock(false);
      writing(false);
      say('Семейный бюджет недоступен.');
    }
    function refresh() {
      if (document.visibilityState === 'visible' && !active.current && !space?.signal.aborted)
        void load(undefined, !!previous.current);
    }
    function poll() {
      if (previous.current && !active.current && document.visibilityState === 'visible')
        void load(undefined, true);
    }
    function membersChanged() {
      clear();
      refresh();
    }
    void load();
    const timer = window.setInterval(poll, 30000);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', clear);
    window.addEventListener('fh-family-members-changed', membersChanged);
    window.addEventListener(FAMILY_ACCESS_REJECTED, clear);
    document.addEventListener('visibilitychange', refresh);
    space?.signal.addEventListener('abort', clear);
    return () => {
      version.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', clear);
      window.removeEventListener('fh-family-members-changed', membersChanged);
      window.removeEventListener(FAMILY_ACCESS_REJECTED, clear);
      document.removeEventListener('visibilitychange', refresh);
      space?.signal.removeEventListener('abort', clear);
    };
  }, [requested, validMonth, month]);

  function save(data: Record<string, unknown>) {
    if (report?.writable && !busy)
      return load({ ...data, revision: report.revision, etag: report.etag });
  }
  function inspect(t: Entry) {
    filter('');
    move(20 * Math.floor(report!.items.indexOf(t) / 20));
    choose(report?.writable && t.issue === 'unassigned' ? t.id : '');
    mode(false);
    focus(t.id);
  }
  useLayoutEffect(() => {
    if (!target) return;
    const row = document.getElementById('family-row-' + target);
    (row?.querySelector<HTMLElement>('select[name=payer]') ?? row)?.focus();
    focus('');
  }, [target]);
  const names = new Map(report?.totals.map((t) => [t.id, t.name]));
  const items = report?.items.filter((t) => !author || t.author === author) ?? [];
  return (
    <fieldset className="fh-auto">
      <legend className="visually-hidden">Семейный бюджет</legend>
      <div className="family-month">
        <label>
          <span>Месяц</span>
          <select
            value={selected}
            disabled={saving}
            onChange={(e) => selectMonth(year + '-' + e.target.value)}
          >
            {months.map((m) => (
              <option key={m.value} value={m.value}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <input
          aria-label="Год"
          type="text"
          inputMode="numeric"
          value={year}
          placeholder="Год"
          maxLength={4}
          disabled={saving}
          onChange={(e) => {
            if (/^\d{0,4}$/.test(e.target.value)) selectMonth(e.target.value + '-' + selected);
          }}
        />
        <button
          type="button"
          disabled={!validMonth || busy}
          onClick={() => (requested ? void load() : request())}
        >
          {!requested ? 'Показать расходы и историю' : !report && !busy ? 'Повторить' : 'Обновить'}
        </button>
      </div>
      <p role="status">
        {busy ? (saving ? 'Сохраняем распределение…' : 'Загружаем расчёт…') : notice}
      </p>
      {report && (
        <>
          {report.settlement ? (
            <FamilySettlements report={report} inspect={inspect} />
          ) : (
            <LegacyContributions report={report} />
          )}
          <div className="family-heading">
            <h3>История операций</h3>
            <label>
              Автор{' '}
              <select
                value={author}
                onChange={(e) => {
                  filter(e.target.value);
                  move(0);
                  choose('');
                }}
              >
                <option value="">Все участники</option>
                {[...new Set(report.items.map((t) => t.author))].map((a) => (
                  <option key={a}>{a}</option>
                ))}
              </select>
            </label>
          </div>
          {!items.length && <p>В этом месяце операций пока нет.</p>}
          {items.slice(page, page + 20).map((t) => (
            <article key={t.id} id={'family-row-' + t.id} tabIndex={-1} className="family-row">
              <div>
                {dayLabel(t.day)}
                <small>
                  {kinds[t.kind] ?? 'Операция'}
                  {t.reversed ? ' · отменено' : ''} · {t.id.slice(0, 8)}
                </small>
              </div>
              <div>
                <b>{t.note || kinds[t.kind] || 'Операция'}</b>
                <small>Автор · {t.author}</small>
              </div>
              <b>{t.amount !== undefined && money(t.amount)}</b>
              {report.writable && t.credit !== undefined && report.purchases.length > 0 && (
                <details>
                  <summary>Связать поступление {money(t.credit)} с покупкой</summary>
                  <label>
                    Исходный расход
                    <select defaultValue="">
                      <option value="">Выберите покупку</option>
                      {report.purchases
                        .filter((p) => p.day <= t.day && p.left >= (t.credit ?? 0))
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.day} · {money(p.left)} · {p.id.slice(0, 8)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={(e) => {
                      const refundOf =
                        e.currentTarget.parentElement?.querySelector('select')?.value;
                      if (refundOf) void save({ id: t.id, refundOf });
                    }}
                  >
                    Учесть как возврат по исходным долям
                  </button>
                </details>
              )}
              {t.allocations || (!report.settlement && t.parts) ? (
                <details>
                  <summary>Плательщик · {t.allocations ? names.get(t.payerId!) : t.payer}</summary>
                  <p>Распределил · {t.allocatedBy}</p>
                  {Object.entries(t.allocations ?? t.parts!).map(([id, n]) => (
                    <p key={id}>
                      {t.allocations ? names.get(id) : id} · {money(n)}
                    </p>
                  ))}
                </details>
              ) : (
                report.writable &&
                (report.settlement
                  ? t.issue === 'unassigned'
                  : t.amount !== undefined && t.kind === 'expense') &&
                (chosen !== t.id ? (
                  <button
                    type="button"
                    onClick={() => {
                      choose(t.id);
                      mode(false);
                      say('');
                    }}
                  >
                    Распределить
                  </button>
                ) : (
                  <div className="family-allocation">
                    <label>
                      Кто оплатил{' '}
                      <select name="payer" defaultValue="">
                        <option value="">Укажите плательщика</option>
                        {report.members.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={percent}
                        onChange={(e) => mode(e.target.checked)}
                      />{' '}
                      Указать проценты вместо равных долей
                    </label>
                    {report.members.map((m) => (
                      <label key={m.id}>
                        {m.name}{' '}
                        {percent ? (
                          <input
                            name={m.id}
                            type="number"
                            step="0.01"
                            min="0"
                            max="100"
                            placeholder="%"
                          />
                        ) : (
                          <input type="checkbox" name={m.id} />
                        )}
                      </label>
                    ))}
                    <p>
                      Выберите участников на дату покупки. Если нужного участника нет в списке,
                      оставьте расход без распределения.
                    </p>
                    <button
                      type="button"
                      onClick={(e) => {
                        const root = e.currentTarget.parentElement!;
                        const payer = root.querySelector('select')?.value;
                        const weights: Record<string, number> = {};
                        for (const m of report.members) {
                          const input = root.querySelector<HTMLInputElement>(
                            'input[name="' + m.id + '"]',
                          )!;
                          if (!input.validity.valid) return say('Проверьте проценты');
                          const n = percent
                            ? Math.round(Number(input.value) * 100)
                            : Number(input.checked);
                          if (n) weights[m.id] = n;
                        }
                        if (
                          !payer ||
                          !Object.keys(weights).length ||
                          (percent && Object.values(weights).reduce((a, b) => a + b, 0) !== 10000)
                        )
                          return say(
                            'Укажите плательщика и участников. Сумма процентов должна равняться 100.',
                          );
                        void save({
                          id: t.id,
                          payer,
                          weights,
                          mode: percent ? 'percent' : 'equal',
                        });
                      }}
                    >
                      Сохранить распределение
                    </button>
                    <button type="button" onClick={() => choose('')}>
                      Отмена
                    </button>
                  </div>
                ))
              )}
            </article>
          ))}
          {page > 0 && (
            <button type="button" onClick={() => move(page - 20)}>
              Предыдущие
            </button>
          )}
          {page + 20 < items.length && (
            <button type="button" onClick={() => move(page + 20)}>
              Следующие
            </button>
          )}
        </>
      )}
    </fieldset>
  );
}
