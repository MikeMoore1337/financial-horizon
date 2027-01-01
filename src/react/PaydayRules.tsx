import { useEffect, useState } from 'react';
import { getMonthEvents, shiftMonth } from '../../finance.js';
import { effective, version, type Decision, type Funding } from '../domain/planner/payday-rules';
import { formatSummaryMinor as money, parseRubMinor } from './accounts-view-model';
import { automate } from './Automation';
import { Sheet, type useDistribution } from './Distribution';
import { distribution, type Options } from './distribution-model';
import { installments, funding } from './payday-funding';
import { paydayPlan, type Payday, type Assignment } from './payday-model';
import type { ReservesServerView } from './reserves-finance-gateway';

type Controller = ReturnType<typeof useDistribution>;
export type Panel = {
  mode: 'list' | 'rule' | 'move' | 'income' | 'goal' | 'risk' | 'return';
  p: Payday;
  row?: Assignment;
  goal?: string;
  revision: number;
};
type Props = {
  panel: Panel;
  view: ReservesServerView;
  actor: string;
  options: Options;
  ctl: Controller;
  day: string;
  close: () => void;
  open: (x: Panel) => void;
};
const titles = {
  list: 'Все правила',
  rule: 'Повторять распределение',
  move: 'Перенести платёж',
  goal: 'Взносы в цель',
  income: 'Поступление',
  risk: 'Обеспеченность выплаты',
  return: 'Вернуть по правилу',
};
const methods = { pay: 'Оплатить сразу', transfer: 'Перевести на счёт', save: 'Отложить' };
const date = (x: string) => x.split('-').reverse().join('.');
const pair = (p: Payday): Funding => [p.id!, p.date!];
const same = (p: Payday, k: Funding) => p.id === k[0] && p.date === k[1];
const decimal = (n: number) => String(Math.floor(n / 100)) + ',' + String(n % 100).padStart(2, '0');
const cents = (s: string) => {
  try {
    return parseRubMinor(s);
  } catch {
    return 0;
  }
};
const sourceName = (p: Payday) => p.name + ' · ' + date(p.expected ?? p.date!);
function periods(view: ReservesServerView, options: Options, month: string, change?: Decision) {
  const entries = view.planner.entries.map((e) =>
    e.id === change?.id ? { ...e, payday: [...(e.payday ?? []), change] } : e,
  );
  const planner = view.loanPlanner
    ? { ...view.planner, ...view.loanPlanner, entries }
    : { ...view.planner, entries };
  return (
    paydayPlan(
      planner,
      month,
      view.profileId,
      getMonthEvents(planner, month),
      !!view.loanPlanner?.missing,
      options,
    )?.periods ?? []
  );
}
const find = (view: ReservesServerView, options: Options, k: Funding, change?: Decision) =>
  periods(view, options, k[1].slice(0, 7), change).find((p) => same(p, k));

function Accounts({
  options,
  label,
  value,
  choose,
}: {
  options: Options;
  label: string;
  value: string;
  choose: (id: string) => void;
}) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => choose(e.target.value)} required>
        <option value="">Выберите счёт</option>
        {options.accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {options.accounts.some((x) => x.id !== a.id && x.name === a.name)
              ? ' · № ' + a.id.slice(-6)
              : ''}
          </option>
        ))}
      </select>
    </label>
  );
}

function Income({ panel: { p }, view, actor, options: o, ctl, day, close }: Props) {
  const all = installments(view, p);
  const [tab, select] = useState('record');
  const [fact, setFact] = useState(all[0]?.id ?? '');
  const selected = all.find((f) => f.id === fact);
  const [amount, edit] = useState(decimal(Math.max(0, p.incomeCents - p.receivedCents)));
  const [on, when] = useState(day);
  const [account, setAccount] = useState(
    all.at(-1)?.account ?? (o.accounts.length === 1 ? o.accounts[0]!.id : ''),
  );
  const paid = tab === 'record' ? 0 : (selected?.amountCents ?? 0);
  const n = tab === 'void' ? 0 : cents(amount);
  const value = p.receivedCents - paid + n;
  const shown = tab === 'plan' ? n : p.incomeCents;
  function change(mode: string, f = selected) {
    select(mode);
    if (f) setFact(f.id);
    when(mode === 'plan' ? (p.expected ?? p.date!) : mode === 'record' ? day : (f?.date ?? day));
    edit(
      decimal(
        mode === 'plan'
          ? p.incomeCents
          : mode === 'record'
            ? Math.max(0, p.incomeCents - p.receivedCents)
            : (f?.amountCents ?? 0),
      ),
    );
    if (f?.account) setAccount(f.account);
  }
  const [closed, setClosed] = useState(p.closed ?? false);
  const warning = p.assignments.filter((r) => r.unpaidCents > 0 && r.date < on);
  const preview = tab === 'plan' ? p.receivedCents : value;
  const relevant = periods(view, o, p.date!.slice(0, 7));
  const before = funding(relevant, view, o).get(p.key)!;
  const after =
    tab === 'plan'
      ? before
      : funding(relevant, view, o, {
          payday: p.key,
          remove: tab === 'record' ? undefined : fact,
          credit: tab === 'void' ? undefined : { account, date: on, amountCents: n },
        }).get(p.key)!;
  const balance = shown - p.expenseCents;
  const draft = { kind: 'plan', id: p.id, date: p.date, amount: n, expected: on, closed };
  const review = usePreview({
    actor,
    view,
    options: o,
    cmd: tab === 'plan' && n > 0 && on ? { ...draft, payday: pair(p) } : null,
  });
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (tab === 'plan' && !review.data) return;
        const cmd =
          tab === 'plan'
            ? { action: 'paydayChange', ...draft, preview: review.data!.preview }
            : {
                kind: 'receipt',
                operation: tab,
                account,
                paidOn: on,
                amount: n,
                ...(tab !== 'record' ? { fact } : {}),
              };
        if (await ctl.send(p, cmd)) close();
      }}
    >
      <b>{sourceName(p)}</b>
      <p>
        План {money(p.incomeCents)} · Получено {money(p.receivedCents)}
      </p>
      <small>
        {p.closed || p.receivedCents >= p.incomeCents
          ? 'Больше поступлений не ожидается'
          : 'Ждём ещё ' + money(p.incomeCents - p.receivedCents)}
        {p.closed && p.receivedCents < p.incomeCents
          ? ' · недополучено ' + money(p.incomeCents - p.receivedCents)
          : ''}
      </small>
      <div className="pd-actions">
        <button type="button" aria-pressed={tab === 'record'} onClick={() => change('record')}>
          Зачислить
        </button>
        <button type="button" aria-pressed={tab === 'plan'} onClick={() => change('plan')}>
          План
        </button>
      </div>
      {all.map((x) => (
        <section key={x.id}>
          <b>
            {date(x.date)} · {money(x.amountCents)}
          </b>
          <small>
            {o.accounts.find((a) => a.id === x.account)?.name ?? 'Проверьте запись в журнале'}
          </small>
          {x.account && (
            <>
              <button type="button" onClick={() => change('correct', x)}>
                Исправить
              </button>
              <button type="button" onClick={() => change('void', x)}>
                Отменить поступление
              </button>
            </>
          )}
        </section>
      ))}
      {tab === 'void' ? (
        <p role="alert">
          Отменить зачисление {money(paid)} от {date(selected!.date)}? В журнале останется история.
        </p>
      ) : (
        <>
          <label>
            {tab === 'plan'
              ? 'Сумма по плану, ₽'
              : tab === 'correct'
                ? 'Верная сумма, ₽'
                : 'Получено сейчас, ₽'}
            <input
              required
              inputMode="decimal"
              value={amount}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          <label>
            {tab === 'plan' ? 'Ожидаемая дата' : 'Дата поступления'}
            <input
              required
              type="date"
              max={tab === 'plan' ? undefined : day}
              value={on}
              onChange={(e) => when(e.target.value)}
            />
          </label>
          {tab === 'plan' ? (
            <label>
              <input
                type="checkbox"
                checked={closed}
                onChange={(e) => setClosed(e.target.checked)}
              />{' '}
              Больше поступлений не жду
            </label>
          ) : (
            <Accounts options={o} label="Счёт зачисления" value={account} choose={setAccount} />
          )}
        </>
      )}
      <section aria-live="polite">
        Назначено {money(p.expenseCents)}
        <p className={balance < 0 ? 'pd-danger' : ''}>
          {balance < 0 ? 'Дефицит по плану' : 'Остаток по плану'} · {money(balance)}
        </p>
        <b>Будет получено {money(preview)}</b>
        <small>{tab === 'plan' ? 'Счета и журнал не изменятся.' : 'План не изменится.'}</small>
        {tab !== 'plan' && (tab === 'void' || (account && n > 0)) && (
          <small>
            Нехватка сейчас {money(before.missing)} → {money(after.missing)}
          </small>
        )}
        {warning.length > 0 && tab !== 'void' && (
          <p className="pd-danger">
            Риск опоздания · {warning.map((r) => r.title + ' ' + date(r.date)).join(', ')}
          </p>
        )}
      </section>
      {review.error && <p role="alert">{review.error}</p>}
      <button
        className="dist-cta"
        disabled={ctl.busy || (!n && tab !== 'void') || (tab === 'plan' && !review.data)}
      >
        {tab === 'plan'
          ? 'Сохранить план'
          : tab === 'void'
            ? 'Подтвердить отмену'
            : tab === 'correct'
              ? 'Подтвердить исправление'
              : 'Подтвердить зачисление'}
      </button>
    </form>
  );
}

type Preview = Decision & {
  preview: string;
  remaining?: number;
  exceptions?: string[];
  prepared?: number;
};
function usePreview({
  actor,
  view,
  options,
  cmd,
}: {
  actor: string;
  view: ReservesServerView;
  options: Options;
  cmd: Record<string, unknown> | null;
}): { data?: Preview; error?: string } {
  const [result, set] = useState<{ key: string; data?: Preview; error?: string }>();
  const profile = view.profileId,
    revision = view.revision;
  const key = cmd ? JSON.stringify({ action: 'paydayPreview', etag: options.etag, ...cmd }) : '';
  useEffect(() => {
    if (!key) return;
    let valid = true;
    const timer = setTimeout(async () => {
      try {
        const data = await (await automate({ actor, profile, revision }, JSON.parse(key))).json();
        if (valid) set({ key, data });
      } catch (e) {
        if (valid) set({ key, error: e instanceof Error ? e.message : 'Обновите расчёт' });
      }
    }, 160);
    return () => {
      valid = false;
      clearTimeout(timer);
    };
  }, [key, profile, actor, revision]);
  return result?.key === key ? result : {};
}

function Editor({
  panel: { p, row, mode, goal: initialGoal },
  view,
  actor,
  options: o,
  ctl,
  close,
}: Props) {
  const goalMode = mode === 'goal';
  const moving = mode === 'move' || mode === 'return';
  const returning = mode === 'return';
  const [scope, setScope] = useState<'one' | 'all'>(moving ? 'one' : 'all');
  const [active, toggle] = useState(!returning);
  const [goal, chooseGoal] = useState(
    initialGoal ?? (goalMode ? (o.goals[0]?.id ?? '') : (row?.rule?.goal ?? '')),
  );
  const bill = row && distribution(p, o).rows.find((x) => x.key === row.key);
  const src = view.planner.entries.find((e) => e.id === p.id)!;
  const prior = goalMode ? version(src, 'contribution', p.date!, goal) : row?.rule;
  const config = bill?.config ?? prior;
  const [amount, edit] = useState(decimal(prior?.amount ?? (p.name === 'Аванс' ? 150000 : 300000)));
  const [start, setStart] = useState(p.date!);
  const [end, setEnd] = useState(prior?.end ?? '');
  const [method, setMethod] = useState(config?.method ?? 'pay');
  const [wallet, choose] = useState(
    config?.account ?? (o.accounts.length === 1 ? o.accounts[0]!.id : ''),
  );
  const [source, setSource] = useState(
    config?.source ?? installments(view, p).at(-1)?.account ?? wallet,
  );
  const [receiving, setReceiving] = useState(config?.receiving ?? source);
  const [month, selectMonth] = useState((moving ? row!.date : p.date!).slice(0, 7));
  const candidates = /^\d{4}-\d{2}$/.test(month)
    ? periods(view, o, month).filter((q) => !moving || q.key !== p.key)
    : [];
  const [choice, select] = useState(moving ? '' : p.key);
  const to =
    candidates.find((x) => x.key === choice) ??
    (!choice && candidates.length === 1 ? candidates[0] : undefined);
  const [accepted, accept] = useState('');
  const g = o.goals.find((x) => x.id === goal);
  const n = cents(amount);
  const id = goalMode ? p.id : row!.id;
  const anchor = goalMode ? start : row!.date;
  const from: Funding = goalMode ? [p.id!, start] : pair(p);
  const draft: Record<string, unknown> = {
    kind: goalMode ? 'contribution' : scope === 'all' ? 'rule' : 'move',
    id,
    date: anchor,
    active,
    payday: from,
    ...(end && scope === 'all' ? { end } : {}),
    ...(goalMode
      ? {
          goal,
          amount: n,
          account: g?.account,
          source: g?.account,
          receiving: g?.account,
          method: 'save',
        }
      : active
        ? {
            target: to && pair(to),
            ...(!moving
              ? {
                  method,
                  account: wallet,
                  source,
                  receiving,
                  goal: method === 'save' && goal ? goal : null,
                }
              : {}),
          }
        : {}),
  };
  const ready =
    !!anchor &&
    (!active || (goalMode ? !!g && !!n : !!to && (moving || !!(wallet && source && receiving))));
  const { data, error } = usePreview({ actor, view, options: o, cmd: ready ? draft : null });
  const target = data?.target ? find(view, o, data.target) : undefined;
  const after = target && data ? find(view, o, pair(target), data) : undefined;
  const currentAfter = data && moving ? find(view, o, pair(p), data) : undefined;
  const late = !!data?.late;
  const warning = !!bill?.prepared || !!row?.settledCents;
  const changed = [currentAfter, after].filter((x): x is NonNullable<typeof x> => !!x);
  const gaps = funding(changed, view, o);
  const preview = (before: Payday, next: Payday) => (
    <section className="pd-preview">
      <strong>{sourceName(before)}</strong>
      <p>
        {money(before.netCents)} → <b>{money(next.netCents)}</b>
      </p>
      {next.netCents < 0 && <p className="pd-danger">Дефицит по плану {money(-next.netCents)}</p>}
      {!!gaps.get(next.key)?.missing && (
        <small>Сейчас не хватает {money(gaps.get(next.key)!.missing)}</small>
      )}
      <details>
        <summary>Сравнить назначения</summary>
        {[before, next].map((item, i) => (
          <div key={i}>
            <b>{i ? 'После' : 'До'}</b>
            {item.assignments.map((x) => (
              <small key={x.key}>
                {x.title} · {date(x.date)} · {money(x.plannedCents)}
              </small>
            ))}
          </div>
        ))}
      </details>
    </section>
  );
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!data || (late && accepted !== data.preview)) return;
        if (
          await ctl.send(p, {
            ...draft,
            action: 'paydayChange',
            preview: data.preview,
            acceptLate: late,
          })
        )
          close();
      }}
    >
      {!goalMode && (
        <>
          <b>
            {row!.title} · {money(row!.plannedCents)}
          </b>
          <small>
            Срок {date(row!.date)} · {sourceName(p)}
          </small>
        </>
      )}
      {goalMode ? (
        <>
          <label>
            Цель
            <select
              value={goal}
              onChange={(e) => {
                chooseGoal(e.target.value);
                const old = version(src, 'contribution', start, e.target.value);
                if (old?.amount) edit(decimal(old.amount));
              }}
            >
              {o.goals.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.title} · № {x.id.slice(-6)}
                </option>
              ))}
            </select>
          </label>
          {!g ? (
            <p role="alert">Проверьте состояние цели в накоплениях.</p>
          ) : (
            <small>
              Счёт цели · {o.accounts.find((x) => x.id === g.account)?.name ?? 'Недоступен'}
            </small>
          )}
          <label>
            Взнос, ₽
            <input inputMode="decimal" value={amount} onChange={(e) => edit(e.target.value)} />
          </label>
          <label>
            С какой выплаты · {p.name}
            <input type="date" required value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <small>
            Выберите дату повтора этой выплаты. Накопления изменятся только после подтверждения
            взноса.
          </small>
        </>
      ) : (
        active && (
          <>
            <label>
              Месяц выплаты
              <input
                type="month"
                value={month}
                onChange={(e) => {
                  accept('');
                  selectMonth(e.target.value);
                  select('');
                }}
              />
            </label>
            <label>
              На какую выплату
              <select
                required
                value={to?.key ?? ''}
                onChange={(e) => {
                  accept('');
                  select(e.target.value);
                }}
              >
                <option value="">Выберите выплату</option>
                {candidates.map((x) => (
                  <option key={x.key} value={x.key}>
                    {sourceName(x)} · {view.planner.entries.find((item) => item.id === x.id)?.title}{' '}
                    · № {x.id.slice(-6)}
                  </option>
                ))}
              </select>
            </label>
            {!candidates.length && <p>В этом месяце нет другой выплаты. Выберите другой месяц.</p>}
            {moving ? (
              <div className="pd-actions">
                <button
                  type="button"
                  aria-pressed={scope === 'one'}
                  onClick={() => setScope('one')}
                >
                  Только этот платёж
                </button>
                <button
                  type="button"
                  aria-pressed={scope === 'all'}
                  disabled={warning || row?.recurrence === 'once' || !!row?.move}
                  onClick={() => {
                    accept('');
                    setScope('all');
                  }}
                >
                  Этот и следующие
                </button>
              </div>
            ) : (
              <>
                <label>
                  Способ
                  <select
                    value={method}
                    onChange={(e) => setMethod(e.target.value as typeof method)}
                  >
                    {Object.entries(methods).map(([v, t]) => (
                      <option key={v} value={v}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
                <Accounts
                  label="Куда поступают деньги"
                  options={o}
                  value={receiving}
                  choose={(x) => {
                    setReceiving(x);
                    if (!source) setSource(x);
                    if (!wallet && method !== 'transfer') choose(x);
                  }}
                />
                <Accounts label="Источник денег" options={o} value={source} choose={setSource} />
                <Accounts label="Счёт платежа" options={o} value={wallet} choose={choose} />
                {method === 'save' && (
                  <label>
                    Связать этот план с целью
                    <select value={goal} onChange={(e) => chooseGoal(e.target.value)}>
                      <option value="">Без цели</option>
                      {o.goals.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.title} · № {x.id.slice(-6)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            )}
          </>
        )
      )}
      {scope === 'all' && active && (
        <details>
          <summary>Ограничить срок действия</summary>
          <label>
            Не применять начиная с
            <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
          </label>
        </details>
      )}
      {!moving && prior?.active && (
        <label>
          <input type="checkbox" checked={!active} onChange={(e) => toggle(!e.target.checked)} />{' '}
          Отключить с выбранного срока
        </label>
      )}
      {moving && warning && (
        <p>
          Уже оплачено {money(row!.settledCents)}, подготовлено {money(bill?.prepared ?? 0)}. Эти
          деньги останутся на прежней выплате.
        </p>
      )}
      <div aria-live="polite">
        {error && <p role="alert">{error}</p>}
        {ready && !data && !error && <small>Проверяем назначение…</small>}
        {data && (
          <>
            {late && (
              <p role="alert">
                Риск опоздания. {row!.title} нужно оплатить до {date(row!.date)}, а деньги ожидаются{' '}
                {target && date(target.expected ?? target.date!)}.
              </p>
            )}
            {moving && currentAfter && target && after && (
              <>
                <b>Остаток по плану</b>
                {preview(p, currentAfter)}
                {preview(target, after)}
                <p>
                  Переносим {money(data.remaining ?? row!.plannedCents)}. Срок, счета и журнал не
                  изменятся.
                </p>
              </>
            )}
            {scope === 'all' && (
              <small>
                {active ? 'Этот и следующие повторы' : 'Повторение отключится'} с {date(anchor)}.
                Прошлые операции сохранятся.
              </small>
            )}
            {!!data.exceptions?.length && (
              <p>Сохранятся исключения · {data.exceptions.map(date).join(', ')}</p>
            )}
            {late && (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={accepted === data.preview}
                    onChange={(e) => accept(e.target.checked ? data.preview : '')}
                  />{' '}
                  Понимаю риск, перенести один раз
                </label>
              </>
            )}
          </>
        )}
      </div>
      <button
        className="dist-cta"
        disabled={
          ctl.busy ||
          !data ||
          (late && accepted !== data.preview) ||
          (moving && (!currentAfter || !after))
        }
      >
        {returning
          ? 'Вернуть по правилу'
          : !active
            ? 'Отключить правило'
            : moving
              ? warning
                ? 'Перенести остаток'
                : 'Подтвердить перенос'
              : prior?.active === false
                ? 'Включить правило'
                : 'Запомнить распределение'}
      </button>
    </form>
  );
}

export function PaydayRules(props: Props) {
  const { panel, view, options: o, ctl, close, open } = props;
  const { p, mode } = panel;
  const active = periods(view, o, p.date!.slice(0, 7));
  const balance = funding(active, view, o).get(p.key);
  const stale = panel.revision !== o.revision || o.revision !== view.revision;
  const jump = (mode: Panel['mode'], pay: Payday, row?: Assignment, goal?: string) =>
    open({ mode, p: pay, row, goal, revision: o.revision });
  const label = (id?: string) => o.accounts.find((a) => a.id === id)?.name ?? 'Счёт недоступен';
  const actions = (x: Payday, r: Assignment) => (
    <>
      {r.move ? (
        <button onClick={() => jump('return', x, r)}>Вернуть по правилу</button>
      ) : (
        r.recurrence !== 'once' && (
          <button onClick={() => jump('rule', x, r)}>{r.rule ? 'Изменить' : 'Настроить'}</button>
        )
      )}
      {r.unpaidCents > 0 && <button onClick={() => jump('move', x, r)}>Перенести</button>}
    </>
  );
  const contributions = active.flatMap((x) =>
    distribution(x, o).rows.filter((r) => r.config?.goal),
  );
  return (
    <Sheet title={titles[mode]} close={close}>
      {stale || ctl.error ? (
        <div role="alert">
          {ctl.error || 'Бюджет изменился. Откройте расчёт заново.'}
          <button
            onClick={() => {
              ctl.reload();
              close();
            }}
          >
            Сверить данные
          </button>
        </div>
      ) : mode === 'income' ? (
        <Income {...props} />
      ) : mode === 'risk' ? (
        <>
          <h3>{sourceName(p)}</h3>
          <p>
            Получено {money(p.receivedCents)} · Не хватает сейчас {money(balance?.missing ?? 0)}
          </p>
          <small>
            Учитываем только полученные деньги этой выплаты за вычетом уже использованных сумм и в
            пределах свободного остатка на счёте.
          </small>
          {balance?.rows
            .filter((x) => x.missing || x.late || x.attention || x.accountGap || x.sameDay)
            .map((x) => (
              <section key={x.id}>
                <b>
                  {x.title} · {date(x.due)}
                </b>
                {x.missing > 0 && <p>Не хватает {money(x.missing)}</p>}
                <small>
                  {label(x.account)}
                  {x.accountGap > 0 ? ' · нехватка на счёте ' + money(x.accountGap) : ''}
                </small>
                {x.sameDay && <p>Поступление и платёж в один день. Проверьте порядок списания.</p>}
                {x.late && <p role="alert">Риск опоздания. Поступление позже срока.</p>}
                {x.attention && <p>Требует внимания. Проверьте назначение.</p>}
              </section>
            ))}
          {o.writable && (
            <button className="dist-cta" onClick={() => jump('income', p)}>
              Изменить поступление
            </button>
          )}
        </>
      ) : mode === 'list' ? (
        <>
          <p>План на выбранный месяц. Деньги не перемещаются без подтверждения.</p>
          {o.goals.map((g) => {
            const parts = contributions.filter((r) => r.config?.goal === g.id);
            const saved = parts.reduce((n, r) => n + r.prepared, 0);
            return (
              <section key={g.id}>
                <b>
                  {g.title} · {label(g.account)}
                </b>
                <p>
                  За месяц по плану {money(parts.reduce((n, r) => n + r.plannedCents, 0))} · внесено{' '}
                  {money(saved)}
                </p>
                {active.map((x) => {
                  const income = view.planner.entries.find((e) => e.id === x.id)!;
                  const rule = effective(income, 'contribution', x.date!, g.id);
                  return (
                    <div key={x.key} className="dist-item">
                      <div>
                        {sourceName(x)}
                        <small>
                          {rule
                            ? money(rule.amount!)
                            : version(income, 'contribution', x.date!, g.id)
                              ? 'Отключено'
                              : 'Без взноса'}
                        </small>
                      </div>
                      {o.writable && income.recurrence !== 'once' && (
                        <button onClick={() => jump('goal', x, undefined, g.id)}>
                          {rule ? 'Изменить взнос' : 'Настроить взнос'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </section>
            );
          })}
          {active.map((x) => (
            <section key={x.key}>
              <h3>{sourceName(x)}</h3>
              {distribution(x, o)
                .rows.filter((r) => r.source !== 'goal')
                .map((r) => {
                  const entry = view.planner.entries.find((e) => e.id === r.id);
                  const rule = entry && version(entry, 'rule', r.date);
                  return (
                    <div key={r.key} className="dist-item">
                      <div>
                        <b>
                          {r.title} · {money(r.plannedCents)}
                        </b>
                        <small>
                          {date(r.date)} ·{' '}
                          {r.move
                            ? 'Разовый перенос'
                            : r.rule
                              ? 'Повторяется'
                              : rule
                                ? 'Отключено'
                                : 'Без правила'}
                        </small>
                        <small>
                          {r.config
                            ? methods[r.config.method] + ' · ' + label(r.config.account)
                            : r.attention
                              ? 'Требует внимания'
                              : 'Способ не выбран'}
                          {r.source === 'loan' && ' · Срок защищён графиком кредита'}
                          {r.reserve?.plan && ' · Проверьте периодический резерв'}
                          {r.config?.goal && ' · Связано с целью'}
                        </small>
                      </div>
                      {o.writable &&
                        entry &&
                        r.source === 'entry' &&
                        !r.move?.fixed &&
                        actions(x, r)}
                    </div>
                  );
                })}
            </section>
          ))}
          {!o.goals.length && <p>Для взносов выберите активную цель в разделе «Накопления».</p>}
        </>
      ) : (
        <Editor {...props} />
      )}
    </Sheet>
  );
}
