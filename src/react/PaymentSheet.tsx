import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { automate } from './Automation';
import { Icon } from './Calendar';
import { formatSummaryMinor as money } from './accounts-view-model';
import { calculate } from './quick-money';
import { projectServerPaymentPlanner } from './reserves-finance-gateway';
import { expenseOccurrences, rankOccurrences } from '../importers/bank-statements/occurrences';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import type { Identity } from './QuickEntry';

export type PaymentTarget = Identity & {
  revision: number;
  plan?: string;
  account?: string;
  source?: string;
  occurrence?: string;
  transaction?: string;
  all: () => void;
};
type Fact = { plan: string; day: string; fact: string };
export type Schedule = {
  schedule?: {
    id: string;
    kind: string;
    data: { expense_transaction_id?: string; obligation_id: string; occurrence_on: string };
  }[];
  reserved?: string[];
};
type Options = Schedule & {
  revision: number;
  etag: string;
  writable: boolean;
  recent: string[];
  accounts: { id: string; name: string; available: number }[];
  transaction?: {
    id: string;
    day: string;
    note: string;
    kind: string;
    eligible: boolean;
    category?: string;
    postings: { amount: number; balance: number; account: string }[];
    history: { before: Fact | null; after: Fact | null; mine: boolean; at: string }[];
  };
};
type Bill = ReturnType<typeof expenseOccurrences>[number];
const fmt = (day: string) => day.split('-').reverse().join('.');
const masked = () => document.body.dataset.privateMoney === 'true';
const refresh = () => window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));

export function useHiddenMoney() {
  const [hidden, set] = useState(masked);
  useLayoutEffect(() => {
    const observer = new MutationObserver(() => set(masked()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-private-money'] });
    return () => observer.disconnect();
  }, []);
  return hidden;
}

function calendar(data: Schedule) {
  const planner = projectServerPaymentPlanner(data.schedule ?? []);
  return (month: string) => expenseOccurrences(planner, month, data.reserved);
}

function nearby(day: string) {
  const ms = Date.parse(day);
  if (!Number.isFinite(ms) || day.length !== 10) return [];
  return [...new Set([-7, 0, 7].map((d) => new Date(ms + d * 86400000).toISOString().slice(0, 7)))];
}

export function suggestions(
  data: Schedule,
  day: string,
  amount: number,
  note: string,
  category: string,
) {
  if (!amount || !data.schedule) return [];
  return rankOccurrences(nearby(day).flatMap(calendar(data)), day, amount, note, category).filter(
    (b) => b.distance <= 7 && (b.named || (b.full && b.distance <= 1)),
  );
}

function Choice({
  bill,
  selected,
  choose,
}: {
  bill: Bill;
  selected: string;
  choose?: (key: string) => void;
}) {
  return (
    <label className="bill-row">
      {choose && (
        <input
          type="radio"
          name="payment"
          value={bill.key}
          checked={selected === bill.key}
          onChange={() => choose(bill.key)}
        />
      )}
      <span>
        <b>{bill.title}</b>
        <small>{fmt(bill.due)}</small>
      </span>
      <span>
        <b>{money(bill.left)}</b>
        <small>осталось</small>
      </span>
    </label>
  );
}

export function Suggestion({
  items,
  amount,
  choice,
  choose,
}: {
  items: Bill[];
  amount: number;
  choice: string;
  choose: (key: string) => void;
}) {
  const one = items.length === 1 ? items[0] : undefined;
  const selected = items.find((b) => b.key === choice);
  const applied = !!selected || choice === 'pick';
  return (
    <section className="expense-match" aria-label="Зачёт расхода">
      <strong>{one ? 'Похоже на платёж по плану' : 'Подходящие платежи'}</strong>
      {items.map((b) => (
        <Choice key={b.key} bill={b} selected={choice} choose={one ? undefined : choose} />
      ))}
      <div className="quick-pair">
        <button
          type="button"
          aria-pressed={applied}
          onClick={() => choose(selected?.key || one?.key || 'pick')}
        >
          Зачесть в платёж
        </button>
        <button
          type="button"
          aria-pressed={choice === 'separate'}
          onClick={() => choose('separate')}
        >
          Отдельный расход
        </button>
      </div>
      <div role="status">
        {selected
          ? 'Останется по плану ' + money(selected.left - amount)
          : choice === 'separate'
            ? 'Платёж останется в плане'
            : applied
              ? 'Выберите платёж выше'
              : ''}
      </div>
    </section>
  );
}

function Remaining({ bill, delta }: { bill: Bill; delta: number }) {
  return (
    <div className="bill-row">
      <span>
        <b>{bill.title}</b>
        <small>{fmt(bill.due)}</small>
      </span>
      <span>
        {money(bill.left)} → <b>{money(bill.left + delta)}</b>
      </span>
    </div>
  );
}

type Mode = 'view' | 'move' | 'unlink';
const kinds: Record<string, string> = {
  expense: 'Расход',
  income: 'Доход',
  transfer: 'Перевод',
  adjustment: 'Корректировка',
  reversal: 'Компенсация',
  payment: 'Оплата',
};

export function PaymentSheet({
  target,
  enabled,
  spaceName,
  today,
  close,
  done,
  repeat,
}: {
  target: PaymentTarget;
  enabled: boolean;
  spaceName: string;
  today: string;
  close: () => void;
  done: (notice: string) => void;
  repeat: () => void;
}) {
  const list = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null);
  const [o, options] = useState<Options>(),
    [mode, change] = useState<Mode>('view');
  const [selected, choose] = useState(''),
    [month, period] = useState(''),
    [value, set] = useState('');
  const [account, from] = useState(''),
    [day, date] = useState(today),
    [math, expand] = useState(false);
  const [error, warn] = useState(''),
    [pending, saving] = useState(false),
    [stale, conflict] = useState(false);
  const [uncertain, retry] = useState(false);
  const hidden = useHiddenMoney();
  const live = useRef(false),
    lock = useRef(false),
    attempt = useRef<Record<string, unknown> | null>(null);
  const { actor, profile, transaction, plan, occurrence } = target;
  const read = async (): Promise<Options> => {
    if (target.source && target.source !== 'entry') throw Error('Источник платежа изменился');
    const data: Options = await (
      await automate({ actor, profile, revision: 0 }, { action: 'paymentOptions', transaction })
    ).json();
    if (data.transaction?.id !== transaction || !data.schedule) throw Error('Запись недоступна');
    calendar(data);
    return data;
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    const trigger = document.activeElement;
    const y = window.scrollY;
    el.showModal();
    const resize = () => {
      const v = window.visualViewport;
      el.style.setProperty('--visible', (v?.height || innerHeight) + 'px');
      el.style.setProperty(
        '--inset',
        Math.max(
          0,
          document.documentElement.clientHeight - (v?.height || innerHeight) - (v?.offsetTop || 0),
        ) + 'px',
      );
    };
    resize();
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    // Keep the originating view mounted, including local filters and disclosure state.
    const marker = crypto.randomUUID();
    history.pushState({ ...history.state, paymentSheet: marker }, '');
    const back = (event: PopStateEvent) => {
      event.stopImmediatePropagation();
      if (lock.current) history.pushState({ ...event.state, paymentSheet: marker }, '');
      else close();
    };
    window.addEventListener('popstate', back, true);
    return () => {
      live.current = false;
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
      window.removeEventListener('popstate', back, true);
      if (history.state?.paymentSheet === marker) {
        window.addEventListener(
          'popstate',
          (event) => {
            event.stopImmediatePropagation();
            if (list.current) target.all();
          },
          {
            capture: true,
            once: true,
          },
        );
        history.back();
      }
      el.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
        window.scrollTo(0, y);
      }
    };
  }, [target]);
  useEffect(() => {
    let current = true;
    live.current = true;
    void read()
      .then((data) => {
        if (!current) return;
        options(data);
        if (target.revision !== data.revision) {
          conflict(true);
          warn('Бюджет изменился. Проверьте обновлённые данные.');
          refresh();
          return;
        }
        if (occurrence) {
          const bill = calendar(data)(occurrence.slice(0, 7)).find(
            (b) => b.id === plan && b.due === occurrence,
          );
          if (bill) set(String(bill.left / 100).replace('.', ','));
          from(
            data.accounts.find((a) => a.id === target.account)?.id ||
              data.recent.find((id) => data.accounts.some((a) => a.id === id)) ||
              (data.accounts.length === 1 ? data.accounts[0]!.id : ''),
          );
        }
      })
      .catch(() => {
        if (current) warn('Не удалось открыть запись. Проверьте подключение и доступ к бюджету.');
      });
    return () => {
      current = false;
      live.current = false;
    };
  }, [target]);
  useLayoutEffect(() => {
    if (dialog.current) dialog.current.querySelector('.quick-scroll')?.scrollTo?.(0, 0);
    if (mode !== 'view')
      dialog.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  }, [mode]);

  const bills = calendar(o ?? {});
  const lookup = (id: string, d: string) =>
    bills(d.slice(0, 7)).find((b) => b.id === id && b.due === d);
  const bill = plan && occurrence ? lookup(plan, occurrence) : undefined;
  const tx = o?.transaction,
    postings = [...(tx?.postings ?? [])].sort((a, b) => a.amount - b.amount),
    post = postings[0],
    transfer = postings.length === 2 && post!.amount === -postings[1]!.amount;
  const fact =
    tx &&
    o?.schedule?.find((e) => e.kind === 'settlement' && e.data.expense_transaction_id === tx.id);
  const old =
    fact &&
    expenseOccurrences(
      projectServerPaymentPlanner(
        o?.schedule?.map((e) =>
          e.id === fact.data.obligation_id ? { ...e, data: { ...e.data, deleted_at: null } } : e,
        ),
      ),
      fact.data.occurrence_on.slice(0, 7),
    ).find((b) => b.id === fact.data.obligation_id && b.due === fact.data.occurrence_on);
  const debit = post ? Math.abs(post.amount) : 0;
  const candidates =
    tx && mode === 'move'
      ? rankOccurrences(
          (month ? [month] : nearby(tx.day))
            .flatMap(bills)
            .filter(
              (b) =>
                b.key !== old?.key &&
                (month || Math.abs(Date.parse(b.due) - Date.parse(tx.day)) <= 7 * 86400000),
            ),
          tx.day,
          debit,
          tx.note || '',
          tx.category || '',
        )
      : [];
  const next = candidates.find((b) => b.key === selected);
  const active = o?.accounts.find((a) => a.id === account);
  const readonly = hidden || !enabled || !o?.writable || stale;
  const eligible = tx?.eligible && !readonly && (!fact || !!old);
  const paying = bill && bill.left > 0 && !readonly;
  let amount = 0,
    problem = '';
  if (bill && value) {
    try {
      amount = calculate(value);
    } catch {
      problem = 'Введите сумму больше нуля с точностью до копейки.';
    }
    if (amount > bill.left)
      problem = 'К оплате осталось ' + money(bill.left) + '. Уменьшите сумму.';
  }
  const title = plan
    ? paying
      ? 'Записать оплату'
      : bill?.left === 0
        ? 'Платёж уже оплачен'
        : 'Платёж по плану'
    : mode === 'view'
      ? 'Детали операции'
      : mode === 'unlink'
        ? 'Снять связь с платежом?'
        : old
          ? 'Изменить связь'
          : 'Зачесть расход в платёж';
  const canConfirm = paying
    ? !!amount && !problem && !!active && !!day && day <= today
    : eligible && (mode === 'unlink' ? !!old : mode === 'move' && !!next);
  function step(nextMode: Mode) {
    change(nextMode);
    choose('');
    period('');
    warn('');
  }
  async function submit() {
    if (!o || lock.current || masked() || !canConfirm) return;
    const command = attempt.current ?? {
      token: crypto.randomUUID(),
      etag: o.etag,
      ...(tx
        ? {
            action: 'expenseLink',
            transaction: tx.id,
            expected: fact?.id ?? null,
            plan: next?.id ?? null,
            occurrence: next?.due ?? null,
          }
        : {
            action: 'quickSave',
            draft: { kind: 'payment', plan, occurrence, amount, account, day },
          }),
    };
    attempt.current = command;
    lock.current = true;
    saving(true);
    warn('');
    try {
      const response = await automate({ actor, profile, revision: o.revision }, command);
      const result = await response.json();
      if (!result.revision || (tx && result.target !== tx.id)) throw Error();
      if (live.current)
        done(
          !tx
            ? 'Оплата записана'
            : !next
              ? 'Связь снята'
              : old
                ? 'Связь изменена'
                : 'Расход зачтён',
        );
    } catch (e) {
      if (!live.current) return;
      if (!uncertain && e instanceof Error && ['Conflict', 'Rejected'].includes(e.name)) {
        attempt.current = null;
        retry(false);
        conflict(true);
        step('view');
        warn(
          tx
            ? 'Связь не изменена. Проверьте актуальные остатки.'
            : 'Бюджет изменился. Оплата не записана. Проверьте остаток.',
        );
        options(undefined);
        refresh();
        try {
          const updated = await read();
          if (live.current) options(updated);
        } catch {
          if (live.current) warn('Обновите бюджет и проверьте запись.');
        }
      } else {
        retry(true);
        warn('Результат не подтверждён. Повторите тот же запрос или проверьте журнал.');
      }
    } finally {
      lock.current = false;
      if (live.current) saving(false);
    }
  }
  const caption = (f: Fact) => (lookup(f.plan, f.day)?.title || 'Платёж') + ' · ' + fmt(f.day);
  return (
    <dialog
      ref={dialog}
      className="quick-entry payment-sheet"
      aria-labelledby="payment-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!lock.current) close();
      }}
    >
      <div className="quick-head">
        <div>
          <h2 id="payment-title" tabIndex={-1}>
            {title}
          </h2>
          <small>{spaceName}</small>
        </div>
        {plan && (
          <button
            type="button"
            className="button-text all-bills"
            disabled={pending}
            onClick={() => {
              list.current = true;
              close();
            }}
          >
            Все платежи
          </button>
        )}
        <button
          type="button"
          className="tool-icon"
          aria-label="Закрыть"
          onClick={close}
          disabled={pending}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="quick-scroll">
        <fieldset className="quick-body" disabled={pending || uncertain}>
          {error && <p role="alert">{error}</p>}
          {!o && !error && <p role="status">Обновляем данные…</p>}
          {hidden ? (
            <p>Суммы скрыты. Чтобы проверить сумму и счёт, сначала покажите суммы.</p>
          ) : (
            o && (
              <>
                {plan &&
                  (!bill ? (
                    <p>Платёж недоступен. Проверьте график и резерв в разделе «Планы».</p>
                  ) : (
                    <>
                      <div className="bill-row bill-card">
                        <time dateTime={bill.due}>
                          {bill.due.slice(-2)}
                          <small>
                            {new Date(bill.due + 'T12:00Z')
                              .toLocaleDateString('ru-RU', { month: 'short', timeZone: 'UTC' })
                              .replace('.', '')}
                          </small>
                        </time>
                        <span>
                          <b>{bill.title}</b>
                          <small>По плану · {fmt(bill.due)}</small>
                        </span>
                        <span>
                          <b>{money(bill.left)}</b>
                          <small>к оплате</small>
                        </span>
                      </div>
                      {bill.left === 0 ? (
                        <p>Этот платёж уже оплачен. Повторного списания не будет.</p>
                      ) : (
                        paying && (
                          <>
                            <div>
                              <label htmlFor="debit">Сумма списания</label>
                              <div className="entry-expression">
                                <input
                                  id="debit"
                                  aria-label="Сумма в рублях"
                                  ref={input}
                                  inputMode="decimal"
                                  autoComplete="off"
                                  className="quick-amount"
                                  value={value}
                                  onChange={(e) => set(e.target.value)}
                                />
                                <span className="entry-currency">₽</span>
                                <button
                                  type="button"
                                  aria-label="Калькулятор"
                                  aria-expanded={math}
                                  onClick={() => expand(!math)}
                                >
                                  <Icon name="vf-calc" />
                                </button>
                              </div>
                            </div>
                            {math && (
                              <div className="quick-tabs entry-math">
                                {['+', '-', '*', '/', '(', ')'].map((op) => (
                                  <button
                                    key={op}
                                    type="button"
                                    onClick={() => {
                                      set(value + op);
                                      input.current?.focus();
                                    }}
                                  >
                                    {op}
                                  </button>
                                ))}
                              </div>
                            )}
                            <div className="quick-pair">
                              <label>
                                Счёт
                                <select value={account} onChange={(e) => from(e.target.value)}>
                                  <option value="">Выберите</option>
                                  {o.accounts.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      {a.name}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label>
                                Дата списания
                                <input
                                  type="date"
                                  max={today}
                                  value={day}
                                  onChange={(e) => date(e.target.value)}
                                />
                              </label>
                            </div>
                            {!o.accounts.length && <p role="alert">Нет доступного счёта.</p>}
                            {(!day || day > today) && (
                              <p role="alert">Укажите дату не позднее {fmt(today)}.</p>
                            )}
                            {problem ? (
                              <p role="alert">{problem}</p>
                            ) : (
                              amount > 0 && (
                                <div className="bill-summary">
                                  <div className="bill-row">
                                    После оплаты останется <b>{money(bill.left - amount)}</b>
                                  </div>
                                  {active && (
                                    <div className="bill-row">
                                      Доступно после списания{' '}
                                      <b>{money(active.available - amount)}</b>
                                    </div>
                                  )}
                                </div>
                              )
                            )}
                          </>
                        )
                      )}
                    </>
                  ))}
                {tx && post && (
                  <>
                    <div className="bill-row bill-card">
                      <span>
                        <b>{tx.note || kinds[tx.kind] || 'Операция'}</b>
                        <small>
                          {fmt(tx.day)} · {postings.map((p) => p.account).join(' → ')}
                          {tx.category && ' · ' + tx.category}
                        </small>
                      </span>
                      <b>{transfer ? '↔ ' + money(debit) : money(post.amount)}</b>
                    </div>
                    {mode === 'view' ? (
                      <>
                        {old && (
                          <div className="bill-row">
                            <span>
                              <b>{old.title}</b>
                              <small>Зачтено за {fmt(old.due)}</small>
                            </span>
                            <b>{money(debit)}</b>
                          </div>
                        )}
                        <div className="bill-summary">
                          {postings.map((p, index) => (
                            <div className="bill-row" key={index}>
                              {transfer ? p.account : 'На счёте'} <b>{money(p.balance)}</b>
                            </div>
                          ))}
                          {old && (
                            <div className="bill-row">
                              Осталось по плану <b>{money(old.left)}</b>
                            </div>
                          )}
                        </div>
                        {o.writable && !tx.eligible && (
                          <p>
                            {tx.kind === 'payment'
                              ? 'Оплата проведена через «Платежи». Управляйте ей в исходном разделе.'
                              : 'Изменить связь этой операции здесь нельзя.'}
                          </p>
                        )}
                        {!!tx.history.length && (
                          <details>
                            <summary>История связи · {tx.history.length}</summary>
                            {tx.history.map((h, i) => (
                              <div key={i}>
                                {h.before ? caption(h.before) + ' → ' : ''}
                                {h.after ? caption(h.after) : 'Связь снята'}
                                <small>
                                  {h.mine ? 'Вы' : 'Участник'} · {fmt(h.at.slice(0, 10))}
                                </small>
                              </div>
                            ))}
                          </details>
                        )}
                      </>
                    ) : (
                      eligible && (
                        <>
                          {mode === 'move' && (
                            <div>
                              <strong>{old ? 'Новый платёж' : 'Платёж по плану'}</strong>
                              {candidates.map((b) => (
                                <Choice key={b.key} bill={b} selected={selected} choose={choose} />
                              ))}
                              {!candidates.length && (
                                <p>Нет платежей с достаточным остатком. Выберите другой месяц.</p>
                              )}
                              <label>
                                Другой месяц
                                <input
                                  type="month"
                                  value={month}
                                  onChange={(e) => {
                                    period(e.target.value);
                                    choose('');
                                  }}
                                />
                              </label>
                            </div>
                          )}
                          <strong>Остаток к оплате</strong>
                          <div className="bill-summary" aria-live="polite">
                            {old && (
                              <Remaining bill={old} delta={next || mode === 'unlink' ? debit : 0} />
                            )}
                            {next ? (
                              <Remaining bill={next} delta={-debit} />
                            ) : (
                              mode === 'move' && <p>Выберите дату для сравнения.</p>
                            )}
                          </div>
                          <div className="bill-row">
                            На счёте останется <b>{money(post.balance)}</b>
                          </div>
                          <div className="bill-card">
                            {mode === 'unlink'
                              ? 'Расход останется в журнале. Деньги на счёт не вернутся.'
                              : 'Сумма, счёт и дата расхода сохранятся. Повторного списания не будет.'}
                          </div>
                        </>
                      )
                    )}
                  </>
                )}
                {!stale && readonly && (
                  <p>В этом бюджете у вас есть доступ только для просмотра.</p>
                )}
              </>
            )
          )}
        </fieldset>
      </div>
      {eligible && mode === 'view' ? (
        <>
          <button className="button-primary" onClick={() => step('move')}>
            {old ? 'Изменить связь' : 'Зачесть в платёж'}
          </button>
          <button className="button-text" onClick={old ? () => step('unlink') : repeat}>
            {old ? 'Снять связь' : 'Повторить расход'}
          </button>
        </>
      ) : paying || eligible ? (
        <>
          <button
            className="button-primary"
            disabled={pending || !canConfirm}
            onClick={() => void submit()}
          >
            {pending
              ? 'Сохраняем…'
              : uncertain
                ? 'Повторить запрос'
                : paying
                  ? 'Записать оплату' + (canConfirm ? ' · ' + money(amount) : '')
                  : mode === 'unlink'
                    ? 'Снять связь'
                    : old
                      ? 'Перенести зачёт'
                      : 'Зачесть без списания'}
          </button>
          {tx && !uncertain && (
            <button className="button-text" disabled={pending} onClick={() => step('view')}>
              Назад к операции
            </button>
          )}
        </>
      ) : (
        <button
          className="button-secondary"
          disabled={pending}
          onClick={close}
          aria-label="Закрыть окно"
        >
          Закрыть
        </button>
      )}
    </dialog>
  );
}
