import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { automate } from './Automation';
import { useHiddenMoney } from './PaymentSheet';
import { formatSummaryMinor, parseRubMinor } from './accounts-view-model';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import { distribution, sum, type Row, type Options, type EventRecord } from './distribution-model';
import type { Payday, paymentAccounts } from './payday-model';
import type { ReservesServerView } from './reserves-finance-gateway';
import './distribution.css';

const refresh = () => window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
export function useDistribution(
  actor: string | undefined,
  profile: string,
  revision: number,
  enabled: boolean,
) {
  const [state, set] = useState<Options>();
  const [error, warn] = useState('');
  const [busy, block] = useState(false);
  const [attempt, retry] = useState(0);
  const lock = useRef(false);
  const live = useRef(false);
  const key = 'fh:dist:v1:' + actor + ':' + profile;
  const [notice, notify] = useState('');
  const [receipt, remember] = useState<{ payday?: string; token: string }>();
  const [quick, quickPay] = useState<string>();
  const [opened, openPayday] = useState<string>();
  const resumeKey = 'fh:dist-route:v1:' + actor + ':' + profile;
  const [resume] = useState(() => {
    try {
      return sessionStorage.getItem(resumeKey);
    } catch {
      return null;
    }
  });

  useEffect(() => {
    if (!actor || !enabled) return;
    let valid = true;
    live.current = true;
    async function read() {
      const ctx = { actor: actor!, profile, revision };
      try {
        const token = sessionStorage.getItem(key);
        if (token && !lock.current) {
          const result = await (
            await automate(ctx, { action: 'distributionResolve', token })
          ).json();
          if (!valid) return;
          sessionStorage.removeItem(key);
          remember({ token });
          notify(result.committed ? 'Действие подтверждено' : 'Действие не записано');
          refresh();
        }
        const o: Options = await (
          await automate(ctx, { action: 'distributionOptions', schema: 4 })
        ).json();
        if (!valid) return;
        if (o.version === 1 && o.revision > revision) refresh();
        if (o.version !== 1 || o.revision !== revision) {
          set(undefined);
          return;
        }
        set(o);
        warn('');
        block(false);
      } catch {
        if (valid) {
          set(undefined);
          warn('Не удалось сверить распределение');
        }
      }
    }
    void read();
    return () => {
      valid = false;
      live.current = false;
    };
  }, [actor, profile, revision, attempt, enabled, key]);
  const options = state;
  async function send(p: Payday, command: Record<string, unknown>) {
    if (
      options?.revision !== revision ||
      !options?.writable ||
      !actor ||
      lock.current ||
      busy ||
      error
    )
      return false;
    lock.current = true;
    block(true);
    notify('');
    try {
      if (sessionStorage.getItem(key)) throw Error();
      const token = crypto.randomUUID();
      sessionStorage.setItem(key, token);
      const result = await (
        await automate(
          { actor, profile, revision },
          {
            action: 'distribution',
            schema: 4,
            token,
            etag: options.etag,
            payday: [p.id, p.date],
            ...command,
          },
        )
      ).json();
      if (result.token !== token || result.revision !== revision + 1) throw Error();
      sessionStorage.removeItem(key);
      if (live.current) {
        remember({ payday: p.key, token });
        notify(
          command.kind === 'configure' || command.action === 'paydayChange'
            ? 'Настройки сохранены'
            : command.kind === 'cancel'
              ? 'Действие отменено'
              : 'Действие подтверждено',
        );
        refresh();
      }
      return true;
    } catch (e) {
      if (!live.current) return false;
      if (e instanceof Error && ['Rejected', 'Conflict'].includes(e.name)) {
        sessionStorage.removeItem(key);
        warn(e.message);
        refresh();
      } else warn('Результат неизвестен. Сверьте данные перед повтором.');
      return false;
    } finally {
      lock.current = false;
    }
  }
  return {
    options,
    resume,
    resumeKey,
    quick,
    quickPay,
    opened,
    openPayday,
    send,
    error,
    notice,
    receipt,
    busy: busy || options?.revision !== revision,
    reload: () => {
      refresh();
      retry((x) => x + 1);
    },
  };
}

type Edit = {
  kind: 'configure' | 'pay' | 'here' | 'transfer' | 'save' | 'release' | 'cancel';
  rows: Row[];
  revision: number;
  event?: EventRecord;
  limit?: number;
};
const labels = {
  configure: 'Настроить',
  pay: 'Оплатил',
  transfer: 'Перевёл',
  save: 'Отложил',
  here: 'Деньги уже на счёте',
  release: 'Освободить',
  cancel: 'Отменить действие',
};
const date = (v: string) => v.split('-').reverse().join('.');
const decimal = (n: number) => String(Math.floor(n / 100)) + ',' + String(n % 100).padStart(2, '0');
export function Sheet({
  children,
  close,
  title,
}: {
  children: React.ReactNode;
  close: () => void;
  title: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return createPortal(
    <dialog
      className="dist"
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <button onClick={close}>‹ Назад</button>
        <h2>{title}</h2>
      </header>
      {children}
    </dialog>,
    document.body,
  );
}
export function Distribution({
  p,
  view,
  day,
  options: o,
  controller: ctl,
  account,
}: {
  p: Payday;
  view: ReservesServerView;
  day: string;
  options: Options;
  controller: ReturnType<typeof useDistribution>;
  account: ReturnType<typeof paymentAccounts>;
}) {
  const hidden = useHiddenMoney();
  const current = o.revision === view.revision;
  const money = (n: number) => (hidden ? '••••' : formatSummaryMinor(n));
  const open = ctl.opened === p.key;
  const restored = useRef(false);
  const show = (v: boolean) => {
    tell('');
    ctl.openPayday(v ? p.key : undefined);
    try {
      if (v) sessionStorage.setItem(ctl.resumeKey, p.key);
      else sessionStorage.removeItem(ctl.resumeKey);
    } catch {
      /* Session-only hints are optional. */
    }
  };
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    if (ctl.resume === p.key && sessionStorage.getItem(ctl.resumeKey) === p.key)
      ctl.openPayday(p.key);
  }, [p.key, ctl.resume, ctl.resumeKey, ctl.openPayday]);
  const [edit, change] = useState<Edit>();
  useEffect(() => {
    if (hidden) {
      change(undefined);
      tell('');
    }
  }, [hidden]);
  const [message, tell] = useState('');
  const { rows, accounts, transfers, prepared, left, paid, events } = distribution(p, o);
  const toPay = sum(rows.filter((r) => r.source !== 'goal').map((r) => r.unpaidCents));
  const confirmed = events.find((e) => e.token === ctl.receipt?.token);
  const feedback =
    confirmed || !ctl.receipt?.payday || ctl.receipt.payday === p.key ? ctl.notice : '';
  const [subtotal, setSubtotal] = useState<string>();
  const name = (id?: string) => accounts.get(id ?? '')?.name ?? 'Счёт не выбран';
  const writable = o.writable && !hidden && o.revision === view.revision;
  const start = (kind: Edit['kind'], items: Row[], event?: EventRecord, limit?: number) => {
    setSubtotal(undefined);
    tell('');
    change({ kind, rows: items, event, limit, revision: o.revision });
  };
  useEffect(() => {
    if (!ctl.quick) return;
    const r = rows.find((x) => x.key === ctl.quick);
    if (!r) return;
    ctl.quickPay(undefined);
    if (writable && r.config) start(r.source === 'goal' ? 'save' : 'pay', [r]);
  }, [ctl.quick]);
  const done = left === 0;
  const progress = (
    <div className="dist-progress">
      <span>
        {done ? (
          '✓ Все деньги распределены'
        ) : (
          <>
            Распределено {money(p.expenseCents - left)} из {money(p.expenseCents)}
          </>
        )}
      </span>
      {!hidden && p.expenseCents > 0 && (
        <progress aria-label="Распределено" max={p.expenseCents} value={p.expenseCents - left} />
      )}
    </div>
  );
  const notice =
    o.revision !== view.revision ? (
      <p role="status">Обновляем суммы…</p>
    ) : ctl.error ? (
      <div role="alert">
        {ctl.error} <button onClick={ctl.reload}>Сверить данные</button>
      </div>
    ) : (
      <span role="status">{feedback}</span>
    );
  const action = (r: Row, kind: Edit['kind']) => (
    <button disabled={ctl.busy} onClick={() => start(kind, [r])}>
      {labels[kind]}
    </button>
  );
  const item = (r: Row) => (
    <div className="dist-item" key={r.key}>
      <div>
        <b>{r.title}</b>
        <small>
          {date(r.date)} · {name(r.config?.account ?? r.reserve?.account ?? account(r).account)}
        </small>
        <small>
          {r.status}
          {r.unpaidCents > 0 && r.settledCents > 0 ? ' · Частично оплачено' : ''}
          {r.source !== 'goal' && r.date < day && r.unpaidCents ? ' · Просрочено' : ''}
        </small>
      </div>
      <div>
        {r.source === 'goal' ? (
          <>
            Осталось внести {money(r.need)}
            <small>Внесено {money(r.prepared)}</small>
          </>
        ) : (
          <>
            К оплате {money(r.unpaidCents)}
            <small>Подготовлено {money(r.prepared)}</small>
          </>
        )}
      </div>
      {r.mismatch && <p>Сверьте срок и сумму в разделе «Накопления».</p>}
      {writable && !r.mismatch && r.unpaidCents > 0 && (
        <div>
          {!r.config ? (
            r.source === 'goal' ? (
              <small>Проверьте цель в правилах</small>
            ) : (
              action(r, 'configure')
            )
          ) : (
            <>
              {r.config.method === 'save' && r.need > 0 && action(r, 'save')}
              {r.source !== 'goal' &&
                (r.config.method === 'pay' || !!r.prepared) &&
                action(r, 'pay')}
            </>
          )}
        </div>
      )}
      {r.source === 'loan' && <small>Перевод на счёт не погашает кредит</small>}
    </div>
  );
  const section = (title: string, items: Row[]) =>
    items.length > 0 && (
      <section>
        <h3>{title}</h3>
        {items.map(item)}
      </section>
    );
  const summary = (
    <section>
      <h3>Итоги выплаты</h3>
      {(
        [
          ['Получено', p.receivedCents],
          ['Подготовлено', prepared],
          ['Оплачено', paid],
          ['Осталось распределить', left],
          ['Осталось оплатить', toPay],
          ['Остаток по плану', p.netCents],
        ] as const
      ).map(([label, value], i) => (
        <details key={label}>
          <summary>
            {label} · {money(value)}
          </summary>
          {i === 0 ? (
            <p>
              {date(p.date!)} · {p.name}
            </p>
          ) : (
            <>
              {i === 5 && <p>Доход по плану {money(p.incomeCents)} минус назначения</p>}
              {rows
                .filter((r) => i !== 4 || r.source !== 'goal')
                .map((r) => (
                  <p key={r.key}>
                    {r.title} · {date(r.date)} ·{' '}
                    {money(
                      [0, r.prepared, r.settledCents, r.need, r.unpaidCents, r.plannedCents][i]!,
                    )}
                  </p>
                ))}
            </>
          )}
        </details>
      ))}
    </section>
  );
  const dialog = () => {
    if (!edit || hidden) return null;
    if (!writable || edit.revision !== o.revision)
      return (
        <Sheet
          title="Данные изменились"
          close={() => {
            change(undefined);
            tell('');
          }}
        >
          <p>Откройте действие заново.</p>
        </Sheet>
      );
    const reviewedRevision = edit.revision;
    const { kind, rows: items, event } = edit;
    const first = items[0],
      c = first?.config;
    const accountId = c?.account ?? event?.account;
    const matches = o.matches.filter((m) =>
      kind === 'pay'
        ? first?.source === 'entry' &&
          m.kind === 'expense' &&
          m.source === accountId &&
          m.amount <= first!.unpaidCents
        : kind === 'transfer' &&
          m.kind === 'transfer' &&
          m.source === c?.source &&
          m.account === accountId,
    );
    const facts = new Set(
      view.planner.settlements
        .filter(
          (s) =>
            s.entryId === p.id &&
            !s.voidedAt &&
            (s.exactDate ?? s.occurrence) === (s.exactDate ? p.date : p.date?.slice(0, 7)),
        )
        .map((s) => s.id),
    );
    const ids = new Set(
      view.ledger.paymentLinks
        .filter((x) => x.settlementId && facts.has(x.settlementId))
        .map((x) => x.transactionId),
    );
    const income = new Set(
      view.ledger.postings
        .filter((x) => ids.has(x.transactionId) && x.signedMinor > 0)
        .map((x) => x.accountId),
    );
    const receiving = c?.receiving ?? (income.size === 1 ? [...income][0] : undefined);
    const select = (key: string, label: string, id?: string) => (
      <label>
        {label}
        <select name={key} required defaultValue={id && accounts.has(id) ? id : ''}>
          <option value="">Выберите счёт</option>
          {o.accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} · {money(a.available)}
            </option>
          ))}
        </select>
      </label>
    );
    const max = (r: Row) =>
      kind === 'pay' ? r.unpaidCents : kind === 'release' ? r.prepared + r.excess : r.need;
    async function submit(form: HTMLFormElement) {
      if (
        !writable ||
        ctl.busy ||
        reviewedRevision !== o.revision ||
        reviewedRevision !== view.revision
      )
        return;
      const data = new FormData(form);
      let body: Record<string, unknown> = { kind };
      try {
        if (kind === 'configure')
          body = {
            ...body,
            id: first!.id,
            date: first!.date,
            account: data.get('account'),
            method: data.get('method'),
            goal: data.get('goal') || null,
            source: data.get('source'),
            receiving: data.get('receiving'),
          };
        else if (kind === 'cancel')
          body = { ...body, original: event!.token, keepTransfer: data.has('keep') };
        else {
          const parts = items
            .map((r, i) => {
              const amount = parseRubMinor(String(data.get('part' + i)));
              if (amount > max(r)) throw Error('Сумма превышает остаток');
              return { id: r.id, date: r.date, amount };
            })
            .filter((x) => x.amount > 0);
          const total = sum(parts.map((x) => x.amount));
          if (!total) throw Error('Введите сумму');
          const goal = o.goals.find((g) => g.id === c?.goal);
          if (kind === 'save' && goal && total > goal.left)
            throw Error('До цели осталось ' + money(goal.left));
          const match = data.get('match');
          if (match && matches.find((m) => m.id === match)?.amount !== total)
            throw Error('Сумма должна совпадать с записью');
          if (!match && edit?.limit !== undefined && total > edit.limit)
            throw Error('Уменьшите части перевода до доступной суммы');
          body = { ...body, parts, total, ...(match ? { match } : {}) };
        }
        if (await ctl.send(p, body)) {
          change(undefined);
          tell('');
        }
      } catch (e) {
        tell(e instanceof Error ? e.message : 'Проверьте значения');
      }
    }
    return (
      <Sheet
        title={labels[kind]}
        close={() => {
          change(undefined);
          tell('');
        }}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          {kind === 'configure' ? (
            <>
              <h3>
                {first!.title} · {date(first!.date)}
              </h3>
              <label>
                Способ
                <select name="method" required defaultValue={c?.method ?? ''}>
                  <option value="">Выберите способ</option>
                  <option value="pay">Оплатить сразу</option>
                  <option value="transfer">Перевести на счёт</option>
                  <option value="save">Отложить</option>
                </select>
              </label>
              {select('receiving', 'Счёт поступления', receiving)}
              {select('source', 'Источник перевода', c?.source ?? receiving)}
              {select(
                'account',
                'Счёт оплаты или резерва',
                c?.account ?? first!.reserve?.account ?? account(first!).account,
              )}
              {o.goals.length > 0 && first!.source === 'entry' && (
                <label>
                  Назначение для «Отложить»
                  <select name="goal" defaultValue={c?.goal ?? ''}>
                    <option value="">Резерв платежа</option>
                    {o.goals.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.title} · {name(g.account)} · осталось {money(g.left)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p>Изменится только способ распределения.</p>
            </>
          ) : kind === 'cancel' ? (
            <>
              <b>
                {money(event!.total)} · {name(accountId)}
              </b>
              <p>
                {event!.match
                  ? 'Снимем связь. Запись в журнале сохранится.'
                  : event!.kind === 'pay'
                    ? 'Вернём списание и использованный резерв.'
                    : event!.kind === 'transfer'
                      ? 'Снимем резерв и вернём перевод на ' + name(event!.source)
                      : event!.kind === 'release'
                        ? 'Восстановим резерв.'
                        : 'Освободим резерв без движения денег.'}
              </p>
              {event!.kind === 'transfer' && !event!.match && (
                <label>
                  <input type="checkbox" name="keep" /> Только освободить резерв, сохранить перевод
                </label>
              )}
            </>
          ) : (
            <>
              <b>
                {kind === 'transfer' ? name(c?.source) + ' → ' : ''}
                {name(accountId)}
              </b>
              {items.map((r, i) => (
                <label key={r.key}>
                  {r.title} · {date(r.date)} · до {money(max(r))}
                  <input
                    onChange={(e) => {
                      const data = new FormData(e.currentTarget.form!);
                      try {
                        setSubtotal(
                          money(
                            sum(items.map((_, j) => parseRubMinor(String(data.get('part' + j))))),
                          ),
                        );
                      } catch {
                        setSubtotal('Проверьте суммы');
                      }
                    }}
                    name={'part' + i}
                    required
                    inputMode="decimal"
                    defaultValue={decimal(kind === 'release' && r.excess ? r.excess : max(r))}
                  />
                </label>
              ))}
              {items.length > 1 && (
                <output>Итого · {subtotal ?? money(sum(items.map(max)))}</output>
              )}
              {p.receivedCents < p.incomeCents &&
                kind !== 'release' &&
                (kind !== 'pay' || first!.prepared < first!.unpaidCents) && (
                  <label>
                    <input type="checkbox" required />
                    Получено {money(p.receivedCents)} из {money(p.incomeCents)}. Подтверждаю
                    использование свободного остатка, если поступления не хватит.
                  </label>
                )}
              {!!matches.length && (
                <label>
                  Сверка с журналом
                  <select name="match">
                    <option value="">Записать новую операцию</option>
                    {matches.map((m) => (
                      <option value={m.id} key={m.id}>
                        {date(m.day)} · {money(m.amount)} · № {m.id.slice(-6)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p>
                {kind === 'pay'
                  ? 'Расход будет учтён один раз. Сначала используем резерв до ' +
                    money(first!.prepared) +
                    '.'
                  : kind === 'release'
                    ? 'Деньги станут доступны. Перевод останется в журнале.'
                    : kind === 'transfer'
                      ? 'Один перевод между своими счетами. Деньги закрепим за платежами.'
                      : 'Закрепим деньги на счёте без перевода и оплаты.'}
              </p>
            </>
          )}
          {notice}
          {message && <p role="alert">{message}</p>}
          <button className="dist-cta" disabled={ctl.busy || !writable} type="submit">
            {kind === 'configure' ? 'Сохранить' : 'Подтвердить'}
          </button>
        </form>
      </Sheet>
    );
  };
  return (
    <>
      {/* Keep the row anchor stable while ledger and distribution revisions converge. */}
      <div className={o.revision === view.revision ? undefined : 'dist-refresh'}>{progress}</div>
      {!open && feedback && <small role="status">{feedback}</small>}
      <button
        disabled={!current}
        className={current ? 'dist-cta' : 'dist-cta dist-refresh'}
        onClick={() => show(true)}
      >
        Распределить деньги · {money(left)}
      </button>
      {open && (
        <Sheet title={p.name + ' · ' + date(p.date!)} close={() => show(false)}>
          {!current ? (
            <p role="status">Обновляем суммы…</p>
          ) : (
            <>
              <div className="dist-pin">
                {!done && <b>Осталось распределить · {money(left)}</b>}
                {progress}
                {done && <b>Осталось оплатить · {money(toPay)}</b>}
                {notice}
                {ctl.notice === 'Действие подтверждено' && confirmed && writable && (
                  <button onClick={() => start('cancel', [], confirmed)}>Отменить</button>
                )}
              </div>
              {!o.writable && <p>Только просмотр</p>}
              {hidden && <p>Покажите суммы, чтобы подтвердить действие.</p>}
              {rows
                .filter((r) => r.excess > 0)
                .map((r) => (
                  <section key={r.key} role="alert">
                    {r.title} · {date(r.date)}. Сверх суммы долга отложено {money(r.excess)}.
                    Сверьте резерв.
                    {writable && r.config && action(r, 'release')}
                  </section>
                ))}
              <div className="dist-grid">
                <div>
                  {section(
                    'Выберите способ',
                    rows.filter((r) => !r.config && r.unpaidCents),
                  )}
                  {section(
                    'Оплатить сразу',
                    rows.filter((r) => r.config?.method === 'pay' && r.need),
                  )}
                  {transfers.map((g) => (
                    <section key={g.key}>
                      <h3>Перевести на счёт</h3>
                      <b>
                        {name(g.source)} → {name(g.account)}
                      </b>
                      <div className="dist-amount">
                        {money(g.amount)}
                        {!hidden && (
                          <button
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(decimal(g.amount));
                                tell('Сумма скопирована');
                              } catch {
                                tell('Скопируйте сумму вручную');
                              }
                            }}
                          >
                            Копировать
                          </button>
                        )}
                      </div>
                      <small>Доступно для перевода {money(g.available)}</small>
                      {g.shortfall > 0 && <p role="alert">Не хватает {money(g.shortfall)}</p>}
                      {writable && (
                        <div>
                          <button
                            disabled={ctl.busy}
                            onClick={() => start('transfer', g.parts, undefined, g.available)}
                          >
                            Перевёл
                          </button>
                          <button disabled={ctl.busy} onClick={() => start('here', g.parts)}>
                            Деньги уже на счёте
                          </button>
                        </div>
                      )}
                      <details open>
                        <summary>Состав перевода · {g.parts.length}</summary>
                        {g.parts.map((r) => (
                          <div key={r.key} className="dist-item">
                            <div>
                              {r.title} · {date(r.date)}
                              {r.date < day ? ' · Просрочено' : ''}
                              <small>
                                К оплате {money(r.unpaidCents)} · Подготовлено {money(r.prepared)}
                              </small>
                            </div>
                            <b>{money(r.need)}</b>
                          </div>
                        ))}
                      </details>
                    </section>
                  ))}
                  {!hidden && !edit && message && <p role="status">{message}</p>}
                  {section(
                    'Отложить',
                    rows.filter((r) => r.config?.method === 'save' && r.need),
                  )}
                  {section(
                    'Подготовлено к оплате',
                    rows.filter((r) => r.source !== 'goal' && r.config && !r.need && r.unpaidCents),
                  )}
                  {section(
                    'Внесено в цели',
                    rows.filter((r) => r.source === 'goal' && !r.need),
                  )}
                  {events.length > 0 && (
                    <section>
                      <details>
                        <summary>Выполнено · {events.length}</summary>
                        {events.map((e) => (
                          <div className="dist-item" key={e.token}>
                            <div>
                              {labels[e.kind as keyof typeof labels]} · {money(e.total)}
                              <small>
                                {e.parts.map((a) => a.title + ' · ' + date(a.date)).join(', ')}
                              </small>
                            </div>
                            {writable && (
                              <button disabled={ctl.busy} onClick={() => start('cancel', [], e)}>
                                Отменить действие
                              </button>
                            )}
                          </div>
                        ))}
                      </details>
                    </section>
                  )}
                </div>
                <aside>
                  {summary}
                  {writable && (
                    <section>
                      <details>
                        <summary>Способы и счета</summary>
                        {rows
                          .filter((r) => r.unpaidCents && !r.mismatch)
                          .map((r) => (
                            <div className="dist-item" key={r.key}>
                              {r.title} · {date(r.date)}
                              {r.source !== 'goal' && action(r, 'configure')}
                              {!!r.prepared && r.config && action(r, 'release')}
                            </div>
                          ))}
                      </details>
                    </section>
                  )}
                  <small>Выполните операции в банке, затем подтвердите их здесь.</small>
                </aside>
              </div>
            </>
          )}
        </Sheet>
      )}
      {dialog()}
    </>
  );
}
