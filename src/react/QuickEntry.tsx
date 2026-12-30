import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Calendar';
import { CategoryIcon } from './FinanceCharts';
import { automate } from './Automation';
import { useDaily, type Preset } from './DailyTemplates';
import { calculate } from './quick-money';
import { formatRubMinor as money } from './accounts-view-model';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import {
  PaymentSheet,
  Suggestion,
  suggestions,
  useHiddenMoney,
  type Schedule,
  type PaymentTarget,
} from './PaymentSheet';
import './quick.css';

export type Identity = { actor: string; profile: string };
const labels = {
  expense: 'Расход',
  income: 'Доход',
  payment: 'Платёж',
  transfer: 'Перевод',
  goal: 'Цель',
};
type Kind = keyof typeof labels;
type Launch = { source?: string; edit?: boolean; favorite?: boolean; revision?: number };
type Part = { category: string; amount: number };
type Options = Schedule & {
  accounts: { id: string; name: string }[];
  recent: string[];
  categories: string[];
  goals: boolean;
  plans: {
    id: string;
    title: string;
    direction: string;
    day: string;
    remaining: number;
    repeat: string;
  }[];
  draft?: {
    kind: 'expense' | 'income';
    account: string;
    amount: number;
    note: string;
    category: string | null;
    day: string;
    parts: Part[];
  };
  revision: number;
  etag: string;
};
type Ticket = { token: string; original: string; revision: number; etag: string; expires: number };
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const rub = (n: number) => String(n / 100).replace('.', ',');
const hidden = () => document.body.dataset.privateMoney === 'true';
const message = (e: unknown) =>
  e instanceof Error && !(e instanceof TypeError) && /[А-Яа-яЁё]/.test(e.message)
    ? e.message
    : 'Нет связи с сервером. Проверьте подключение и повторите запрос.';
export function QuickEntry({
  identity,
  enabled,
  spaceName,
  more,
  setup,
}: {
  identity: Identity;
  enabled: boolean;
  spaceName: string;
  more: () => void;
  setup: () => void;
}) {
  const [open, setOpen] = useState<Launch>();
  const [target, show] = useState<PaymentTarget>();
  const [ticket, setTicket] = useState<Ticket>();
  const [notice, notify] = useState('');
  const busy = useRef(false),
    live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    function launch(e: Event) {
      if (enabled && !busy.current) {
        setTicket(undefined);
        notify('');
        setOpen((e as CustomEvent<Launch>).detail || {});
      }
    }
    function payment(e: Event) {
      const t = (e as CustomEvent<PaymentTarget>).detail;
      if (t.actor !== identity.actor || t.profile !== identity.profile) return;
      e.preventDefault();
      if (!busy.current) {
        show(t);
        notify('');
        setTicket(undefined);
      }
    }
    window.addEventListener('fh-payment', payment);
    window.addEventListener('fh-quick', launch);
    return () => {
      window.removeEventListener('fh-quick', launch);
      window.removeEventListener('fh-payment', payment);
    };
  }, [enabled, identity.actor, identity.profile]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(
      () => {
        setTicket(undefined);
        notify('');
      },
      ticket ? Math.max(0, ticket.expires - Date.now()) : 5000,
    );
    return () => clearTimeout(t);
  }, [ticket, notice]);
  async function undo() {
    if (!ticket || busy.current || !enabled) return;
    busy.current = true;
    try {
      await automate(
        { ...identity, revision: ticket.revision },
        { action: 'quickUndo', original: ticket.original, token: ticket.token, etag: ticket.etag },
      );
      if (!live.current) return;
      setTicket(undefined);
      notify('Действие отменено');
      window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
    } catch (e) {
      if (live.current) {
        if (e instanceof Error && e.name === 'Conflict') setTicket(undefined);
        notify(message(e));
      }
    } finally {
      busy.current = false;
    }
  }
  return createPortal(
    <>
      {target && (
        <PaymentSheet
          {...{ target, enabled, spaceName }}
          today={today()}
          close={() => show(undefined)}
          done={(notice) => {
            show(undefined);
            notify(notice);
            window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
          }}
          repeat={() => {
            show(undefined);
            setOpen({ source: target.transaction, revision: target.revision });
          }}
        />
      )}
      {open && (
        <Entry
          {...{ identity, enabled, spaceName, open }}
          close={() => setOpen(undefined)}
          more={() => {
            setOpen(undefined);
            more();
          }}
          setup={() => {
            setOpen(undefined);
            setup();
          }}
          done={(t) => {
            setOpen(undefined);
            notify(open.edit ? 'Изменения сохранены' : 'Сохранено');
            setTicket(t);
            window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
          }}
        />
      )}
      {notice && (
        <div className="quick-notice" role="status">
          {notice}
          {ticket && (
            <button type="button" className="button-secondary" disabled={!enabled} onClick={undo}>
              Отменить
            </button>
          )}
        </div>
      )}
    </>,
    document.body,
  );
}
// The fieldset has an anonymous content box in Chromium. Give scrolling to a
// separate flex item so expanded controls cannot paint behind the submit button.
function EntryFields({ disabled, children }: { disabled: boolean; children: React.ReactNode }) {
  return (
    <div className="quick-scroll">
      <fieldset className="quick-body" disabled={disabled}>
        {children}
      </fieldset>
    </div>
  );
}

function Entry({
  identity,
  enabled,
  spaceName,
  open,
  close,
  more,
  setup,
  done,
}: {
  identity: Identity;
  enabled: boolean;
  spaceName: string;
  open: Launch;
  close: () => void;
  more: () => void;
  setup: () => void;
  done: (t?: Ticket) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null);
  const [o, options] = useState<Options>(),
    [kind, type] = useState<Kind>('expense'),
    [value, set] = useState(''),
    [account, from] = useState(''),
    [to, destination] = useState(''),
    [day, date] = useState(today),
    [category, choose] = useState(''),
    [note, comment] = useState(''),
    [plan, link] = useState(''),
    [occurrence, period] = useState(today),
    [title, name] = useState(''),
    [error, warn] = useState(''),
    [pending, saving] = useState(false),
    [template, rename] = useState(''),
    [parts, split] = useState<{ category: string; value: string }[]>([]);
  const daily = useDaily(identity.actor, identity.profile, 0);
  const privateMode = useHiddenMoney();
  const [choice, pick] = useState('');
  const [reselect, requireChoice] = useState(false);
  const rank = (id: string) => {
    const index = o?.categories.indexOf(id) ?? -1;
    return index < 0 ? Infinity : index;
  };
  const categories = [...(daily.value?.categories || [])].sort((a, b) => rank(a.id) - rank(b.id));
  const alive = useRef(false),
    lock = useRef(false),
    attempt = useRef<ReturnType<typeof prepareSave> | undefined>(undefined);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    alive.current = true;
    const resize = () => {
      dialog.style.setProperty('--visible', (window.visualViewport?.height || innerHeight) + 'px');
      const viewport = window.visualViewport;
      dialog.style.setProperty(
        '--inset',
        Math.max(
          0,
          document.documentElement.clientHeight -
            (viewport?.height || innerHeight) -
            (viewport?.offsetTop || 0),
        ) + 'px',
      );
      dialog.style.top = (viewport?.offsetTop || 0) + 'px';
    };
    resize();
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    let current = true;
    async function load() {
      if (open.source && hidden()) throw Error('Для этой операции сначала покажите суммы.');
      const data: Options = await (
        await automate(
          { ...identity, revision: 0 },
          {
            action: 'quickOptions',
            today: today(),
            source: open.source,
            withSchedule: !open.favorite && !open.edit,
          },
        )
      ).json();
      if (!current) return;
      if (open.revision !== undefined && open.revision !== data.revision)
        throw Error('Данные изменились. Обновите журнал.');
      const d = data.draft;
      const first =
        d?.account ||
        data.recent.find((id) => data.accounts.some((a) => a.id === id)) ||
        (data.accounts.length === 1 ? data.accounts[0]!.id : '');
      from(data.accounts.some((a) => a.id === first) ? first : '');
      destination(data.accounts.find((a) => a.id !== first)?.id || '');
      if (d) {
        if (open.favorite && d.parts.length)
          throw Error('Для шаблона нужна операция без разделения');
        type(d.kind);
        set(rub(d.amount));
        choose(d.category || '');
        comment(d.note);
        split(d.parts.map((p) => ({ category: p.category, value: rub(p.amount) })));
        if (open.edit) date(d.day);
        if (open.favorite) rename(d.note.slice(0, 80) || 'Новый шаблон');
      }
      options(data);
    }
    void load().catch((e) => {
      if (current) warn(message(e));
    });
    return () => {
      current = false;
      alive.current = false;
      dialog.close();
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
    };
  }, [open, identity.actor, identity.profile]);
  useLayoutEffect(() => {
    if (o) input.current?.focus({ preventScroll: true });
  }, [o]);
  let amount = 0,
    problem = '';
  try {
    amount = calculate(value);
  } catch (e) {
    problem = message(e);
  }
  const [stale, conflict] = useState(false);
  const [uncertain, retry] = useState(false);
  const [editing, edit] = useState<Preset>();
  const matches =
    o &&
    enabled &&
    !stale &&
    !privateMode &&
    !parts.length &&
    kind === 'expense' &&
    !editing &&
    !open.edit &&
    !open.favorite &&
    account &&
    day <= today()
      ? suggestions(o, day, amount, note, categories.find((c) => c.id === category)?.name ?? '')
      : [];
  useLayoutEffect(() => {
    if (!attempt.current) pick('');
  }, [value, note, category, account, day, kind, parts, privateMode, enabled, editing, o]);
  const selected = matches.find((b) => b.key === choice);
  const unresolved =
    !uncertain &&
    (choice === 'pick' ||
      (!!choice && choice !== 'separate' && !selected) ||
      (reselect && !choice));
  const cash = kind === 'expense' || kind === 'income';
  const plans =
    o?.plans.filter((p) => p.direction === (kind === 'income' ? 'income' : 'expense')) || [];
  function apply(t: Preset) {
    if (
      hidden() ||
      !o?.accounts.some((a) => a.id === t.account_id) ||
      (t.category_id && !categories.some((c) => c.id === t.category_id))
    ) {
      warn('Проверьте доступность счёта, категории и режим приватности');
      return false;
    }
    type(t.kind);
    from(t.account_id);
    choose(t.category_id || '');
    set(t.amount_minor ? rub(t.amount_minor) : '');
    comment(t.note);
    date(today());
    warn('');
    link('');
    split([]);
    input.current?.focus();
    return true;
  }
  async function favorite(t?: Preset) {
    if (hidden()) return;
    if (!account || !template.trim() || (value && !amount) || parts.length || plan) {
      warn('Укажите название и счёт. Шаблон допускает одну категорию без привязки к плану.');
      return;
    }
    if (
      await daily.load({
        id: t?.id || crypto.randomUUID(),
        version: t?.version || 0,
        position: t?.position || 0,
        kind: kind === 'expense' ? 'expense' : 'income',
        name: template.trim(),
        amount_minor: amount || null,
        account_id: account,
        note,
        category_id: kind === 'expense' ? category || null : null,
      })
    ) {
      edit(undefined);
      rename('');
      if (open.favorite || t) {
        close();
        window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
        return;
      }
      warn('Шаблон сохранён. Операция не проведена.');
    }
  }
  function prepareSave(snapshot: Options) {
    if (!amount) throw Error(problem);
    if (!account || !day) throw Error('Выберите счёт и дату');
    if (kind === 'payment' && !plan) throw Error('Выберите обязательство');
    if (kind === 'transfer' && (!to || to === account)) throw Error('Выберите два разных счёта');
    if (kind === 'goal' && !title.trim()) throw Error('Введите название цели');
    const allocations = parts.map((p) => ({ category: p.category, amount: calculate(p.value) }));
    if (
      allocations.length &&
      (allocations.some((p) => !categories.some((c) => c.id === p.category)) ||
        new Set(parts.map((p) => p.category)).size !== parts.length ||
        allocations.reduce((a, p) => a + p.amount, 0) !== amount)
    )
      throw Error('Выберите разные категории. Сумма частей должна совпасть с расходом.');
    if (category && !allocations.length && !categories.some((c) => c.id === category))
      throw Error('Выберите действующую категорию');
    const draft = {
      kind,
      amount,
      account,
      to,
      day,
      category: kind === 'expense' && !parts.length ? category || null : null,
      note,
      plan: selected?.id || plan,
      occurrence: selected?.due || occurrence,
      title,
      parts: allocations,
      edit: open.edit ? open.source : undefined,
    };
    return {
      context: { actor: identity.actor, profile: identity.profile, revision: snapshot.revision },
      command: { action: 'quickSave', etag: snapshot.etag, token: crypto.randomUUID(), draft },
    };
  }
  async function submit() {
    if (
      !o ||
      !enabled ||
      hidden() ||
      lock.current ||
      open.favorite ||
      editing ||
      unresolved ||
      stale
    )
      return;
    try {
      // A reconnect can change suggestions while the original receipt is still pending.
      // Keep the entire request in this dialog only and recheck its scope before retrying.
      const request = attempt.current ?? prepareSave(o);
      if (request.context.actor !== identity.actor || request.context.profile !== identity.profile)
        throw Error('Бюджет изменился. Проверьте журнал.');
      attempt.current = request;
      lock.current = true;
      saving(true);
      warn('');
      const response = await automate(request.context, request.command);
      const result = await response.json();
      if (alive.current && open.edit)
        window.dispatchEvent(
          new CustomEvent('fh-quick-edited', {
            detail: { source: open.source, target: result.target },
          }),
        );
      if (alive.current)
        done(
          result.undo
            ? {
                token: crypto.randomUUID(),
                original: request.command.token,
                etag: result.etag,
                revision: result.revision,
                expires: Date.now() + Math.min(15000, result.remaining),
              }
            : undefined,
        );
    } catch (e) {
      if (alive.current) {
        if (
          uncertain ||
          (attempt.current && !(e instanceof Error && ['Rejected', 'Conflict'].includes(e.name)))
        ) {
          retry(true);
          warn(
            uncertain
              ? 'Результат не подтверждён. Повторите тот же запрос или проверьте журнал.'
              : message(e),
          );
          return;
        }
        attempt.current = undefined;
        if (e instanceof Error && e.name === 'Conflict') {
          conflict(true);
          if (selected) {
            requireChoice(true);
            pick('');
            window.dispatchEvent(new Event(FOREGROUND_ACCOUNT_REFRESH_EVENT));
          }
        }
        warn(message(e));
      }
    } finally {
      lock.current = false;
      if (alive.current) saving(false);
    }
  }
  async function refresh() {
    if (!o || lock.current) return;
    lock.current = true;
    saving(true);
    try {
      const fresh: Options = await (
        await automate(
          { ...identity, revision: 0 },
          {
            action: 'quickOptions',
            today: today(),
            source: open.source,
            withSchedule: !open.favorite && !open.edit,
          },
        )
      ).json();
      if (!alive.current) return;
      if (open.edit && JSON.stringify(o.draft) !== JSON.stringify(fresh.draft))
        throw Error('Запись уже исправлена. Сверьте изменения в журнале.');
      if (!fresh.accounts.some((a) => a.id === account)) from('');
      if (plan) {
        const matched = fresh.plans.find(
          (p) =>
            p.id === plan &&
            p.day === occurrence &&
            p.direction === (kind === 'income' ? 'income' : 'expense'),
        );
        if (!matched || matched.remaining < amount)
          throw Error(
            'План изменён или уже оплачен. Проверьте период и остаток. Для отдельной записи явно выберите «Без связи».',
          );
      }
      options(fresh);
      conflict(false);
      void daily.load();
      warn('Данные обновлены. Проверьте сумму, счёт и привязку к плану перед подтверждением.');
    } catch (e) {
      if (alive.current) warn(message(e));
    } finally {
      lock.current = false;
      if (alive.current) saving(false);
    }
  }
  const [calculator, expandCalculator] = useState(false);
  const missingAccount = kind === 'transfer' && !!o && o.accounts.length < 2;
  function switchType(next: Kind) {
    if (next === kind) return;
    requireChoice(false);
    if (plan) set('');
    if (kind === 'goal' || next === 'goal') date(today());
    type(next);
    link('');
    period(today());
    name('');
    comment('');
    choose('');
    split([]);
    warn('');
    rename('');
    expandCalculator(false);
    if (next === 'transfer') destination(o?.accounts.find((a) => a.id !== account)?.id ?? '');
    input.current?.focus({ preventScroll: true });
  }
  return (
    <dialog
      className="quick-entry"
      ref={ref}
      aria-label="Быстрая операция"
      onCancel={(e) => {
        e.preventDefault();
        if (!pending) close();
      }}
    >
      <div className="quick-head">
        <strong>
          {editing
            ? 'Изменить шаблон'
            : open.favorite
              ? 'Новый шаблон'
              : open.edit
                ? 'Исправление'
                : 'Новая операция'}
          {!open.edit && <small>{spaceName}</small>}
        </strong>
        <button
          type="button"
          disabled={pending}
          className="tool-icon"
          aria-label="Закрыть"
          title="Закрыть"
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </div>
      {!enabled && <p role="alert">Запись недоступна. Проверьте сеть и права.</p>}
      {error && <p role="alert">{error}</p>}
      {stale && (
        <button className="button-secondary" disabled={pending} onClick={() => void refresh()}>
          Обновить без потери ввода
        </button>
      )}
      {!o && !error && (
        <p className="loading-overview" role="status">
          Обновляем счета…
        </p>
      )}
      {o && !o.accounts.length && (
        <p>
          Нет доступного счёта.{' '}
          <button className="button-secondary" onClick={setup}>
            Создать счёт
          </button>
        </p>
      )}
      {privateMode && <p role="status">Для ввода сначала покажите суммы.</p>}
      {o && o.accounts.length > 0 && !privateMode && (
        <>
          <EntryFields disabled={pending || uncertain || !enabled}>
            {!open.edit && !open.favorite && !editing && (
              <div className="quick-tabs entry-kinds">
                {(Object.keys(labels) as Kind[])
                  .filter((k) => k !== 'goal')
                  .map((k) => (
                    <button
                      type="button"
                      key={k}
                      aria-pressed={kind === k}
                      onClick={() => switchType(k)}
                    >
                      {labels[k]}
                    </button>
                  ))}
              </div>
            )}
            {missingAccount && (
              <div role="status" className="transfer-setup">
                Для перевода нужны два счёта.{' '}
                <button type="button" onClick={setup}>
                  Добавить счёт
                </button>
              </div>
            )}
            {open.edit && <small>{spaceName}</small>}
            <div className="entry-expression">
              <input
                aria-label="Сумма в рублях"
                ref={input}
                inputMode="decimal"
                autoComplete="off"
                className="quick-amount"
                placeholder="0"
                value={value}
                onChange={(e) => set(e.target.value)}
              />
              <span className="entry-currency" aria-hidden="true">
                ₽
              </span>
              <button
                type="button"
                title="Калькулятор"
                aria-label="Калькулятор"
                aria-expanded={calculator}
                onClick={() => expandCalculator(!calculator)}
              >
                <Icon name="vf-calc" />
              </button>
            </div>
            {value && (problem || privateMode || /[()+*/-]/.test(value)) && (
              <small role="status">
                {problem || (privateMode ? 'Сумма скрыта' : 'К сохранению ' + money(amount))}
              </small>
            )}
            {kind === 'expense' && !parts.length && (
              <div
                className="quick-chips entry-categories"
                role="group"
                aria-label="Категории расходов"
              >
                {categories.slice(0, 5).map((c) => (
                  <button
                    type="button"
                    key={c.id}
                    aria-pressed={category === c.id}
                    onClick={() => choose(c.id)}
                  >
                    <CategoryIcon name={c.name} />
                    {c.name}
                  </button>
                ))}
                <label className="all-categories">
                  <span>
                    {categories.some((c) => c.id === category)
                      ? categories.find((c) => c.id === category)?.name
                      : 'Категория'}
                  </span>
                  <Icon name="chevron" />
                  <select
                    aria-label="Категория"
                    value={category}
                    onChange={(e) => choose(e.target.value)}
                  >
                    <option value="">Без категории</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            {daily.error && (
              <p role="alert">
                {kind === 'expense' &&
                  !daily.value?.categories &&
                  'Не удалось загрузить категории. '}
                {daily.error}{' '}
                <button type="button" onClick={() => void daily.load()}>
                  Обновить
                </button>
              </p>
            )}
            {calculator && (
              <div className="quick-tabs entry-math">
                {['+', '-', '*', '/', '(', ')'].map((op) => (
                  <button
                    key={op}
                    aria-label={
                      (
                        {
                          '+': 'Плюс',
                          '-': 'Минус',
                          '*': 'Умножить',
                          '/': 'Разделить',
                          '(': 'Открыть скобку',
                          ')': 'Закрыть скобку',
                        } as Record<string, string>
                      )[op]
                    }
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const el = input.current!;
                      el.setRangeText(
                        op,
                        el.selectionStart ?? value.length,
                        el.selectionEnd ?? value.length,
                        'end',
                      );
                      set(el.value);
                      el.focus();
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
                {kind === 'goal' ? 'Срок цели' : 'Дата'}
                <input type="date" value={day} onChange={(e) => date(e.target.value)} />
              </label>
            </div>
            {kind === 'transfer' && !missingAccount && (
              <label>
                Куда
                <select value={to} onChange={(e) => destination(e.target.value)}>
                  <option value="">Выберите</option>
                  {o.accounts.map((a) => (
                    <option key={a.id} disabled={a.id === account} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {kind === 'goal' && (
              <label>
                Название цели
                <input value={title} onChange={(e) => name(e.target.value)} maxLength={160} />
              </label>
            )}
            {!open.edit &&
              !open.favorite &&
              !editing &&
              (kind === 'payment' || kind === 'income') && (
                <>
                  <label>
                    {kind === 'payment' ? 'Обязательство' : 'Поступление по плану'}
                    <select
                      value={plan}
                      onChange={(e) => {
                        link(e.target.value);
                        const selected = plans.find((p) => p.id === e.target.value);
                        period(selected?.day || today());
                        if (selected && !hidden()) set(rub(selected.remaining));
                      }}
                    >
                      <option value="">{kind === 'payment' ? 'Выберите' : 'Без связи'}</option>
                      {plans.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title} · {p.day} {privateMode ? '' : money(p.remaining)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {plan && (
                    <label>
                      Дата платежа по плану
                      <input type="date" value={occurrence} readOnly />
                    </label>
                  )}
                </>
              )}

            {matches.length > 0 ? (
              <Suggestion items={matches} amount={amount} choice={choice} choose={pick} />
            ) : (
              reselect &&
              !stale && (
                <div className="expense-match">
                  <p>Предыдущая связь недоступна. Проверьте сумму и дату.</p>
                  <button
                    type="button"
                    aria-pressed={choice === 'separate'}
                    onClick={() => pick('separate')}
                  >
                    Отдельный расход
                  </button>
                </div>
              )
            )}
            <details key={kind} open={open.favorite || !!editing || !!parts.length}>
              <summary>Дополнительно</summary>
              {cash && !plan && (
                <>
                  <label>
                    Комментарий
                    <input value={note} maxLength={500} onChange={(e) => comment(e.target.value)} />
                  </label>
                  {kind === 'expense' && !open.favorite && !editing && (
                    <>
                      {parts.map((p, i) => (
                        <div className="quick-pair" key={i}>
                          <select
                            aria-label={'Категория части ' + (i + 1)}
                            value={p.category}
                            onChange={(e) =>
                              split(
                                parts.map((x, j) =>
                                  i === j ? { ...x, category: e.target.value } : x,
                                ),
                              )
                            }
                          >
                            <option value="">Выберите</option>
                            {categories.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                          <input
                            aria-label={'Сумма части ' + (i + 1)}
                            inputMode="decimal"
                            value={p.value}
                            onChange={(e) =>
                              split(
                                parts.map((x, j) =>
                                  i === j ? { ...x, value: e.target.value } : x,
                                ),
                              )
                            }
                          />
                        </div>
                      ))}
                      <button
                        type="button"
                        disabled={parts.length >= 64}
                        onClick={() =>
                          split([
                            ...(parts.length ? parts : [{ category, value: '' }]),
                            { category: '', value: '' },
                          ])
                        }
                      >
                        {parts.length ? 'Ещё часть' : 'Разделить расход'}
                      </button>
                      {!!parts.length && (
                        <button type="button" onClick={() => split([])}>
                          Убрать разделение
                        </button>
                      )}
                    </>
                  )}
                  {!parts.length && !privateMode && (
                    <>
                      <label>
                        Название шаблона
                        <input
                          maxLength={80}
                          value={template}
                          onChange={(e) => rename(e.target.value)}
                        />
                      </label>
                      {!open.favorite && !editing && (
                        <button type="button" disabled={daily.busy} onClick={() => void favorite()}>
                          Сохранить в избранное
                        </button>
                      )}
                      <small>Пустая сумма для переменной стоимости.</small>
                    </>
                  )}
                </>
              )}
              {!open.edit && !open.favorite && !privateMode && !!daily.value?.templates.length && (
                <>
                  <div className="quick-chips">
                    {daily.value.templates.slice(0, 3).map((t) => (
                      <button
                        type="button"
                        key={t.id}
                        onClick={() => {
                          edit(undefined);
                          rename('');
                          apply(t);
                        }}
                      >
                        ☆ {t.name} {t.amount_minor ? money(t.amount_minor) : ''}
                      </button>
                    ))}
                  </div>
                  <details>
                    <summary>Всё избранное</summary>
                    {daily.value.templates.map((t, i) => (
                      <div className="quick-chips" key={t.id}>
                        <button
                          onClick={() => {
                            edit(undefined);
                            rename('');
                            apply(t);
                          }}
                        >
                          {t.name}
                        </button>
                        <button
                          onClick={() => {
                            if (!apply(t)) return;
                            edit(t);
                            rename(t.name);
                          }}
                        >
                          Изменить
                        </button>
                        {!!i && (
                          <button
                            disabled={daily.busy}
                            onClick={() =>
                              void daily.load({
                                ...t,
                                position: (daily.value?.templates[0]?.position ?? 0) - 1,
                              })
                            }
                          >
                            В начало
                          </button>
                        )}
                        <button
                          disabled={daily.busy}
                          onClick={() => void daily.load({ ...t, archived: true })}
                        >
                          Убрать
                        </button>
                      </div>
                    ))}
                  </details>
                </>
              )}
              {!open.edit && !open.favorite && !editing && o.goals && kind !== 'goal' && (
                <button type="button" onClick={() => switchType('goal')}>
                  Создать цель
                </button>
              )}
              {!open.edit && !open.favorite && !editing && (
                <button type="button" onClick={more}>
                  Другие действия и обязательства
                </button>
              )}
            </details>
          </EntryFields>
          {open.favorite || editing ? (
            <button
              className="button-primary"
              disabled={pending || !enabled || daily.busy || privateMode}
              onClick={() => void favorite(editing)}
            >
              {editing ? 'Обновить шаблон' : 'Сохранить в избранное'}
            </button>
          ) : (
            <button
              className="button-primary"
              disabled={
                pending ||
                stale ||
                unresolved ||
                !enabled ||
                !!problem ||
                !account ||
                daily.busy ||
                missingAccount ||
                (kind === 'payment' && !plan) ||
                (kind === 'transfer' && (!to || to === account))
              }
              onClick={() => void submit()}
            >
              {pending
                ? 'Сохраняем…'
                : uncertain
                  ? 'Повторить запрос'
                  : open.edit
                    ? 'Сохранить изменения'
                    : kind === 'goal'
                      ? 'Создать цель'
                      : kind === 'payment'
                        ? 'Оплатить'
                        : selected || choice === 'pick'
                          ? 'Сохранить и зачесть'
                          : 'Сохранить ' + labels[kind].toLowerCase()}
            </button>
          )}
        </>
      )}
    </dialog>
  );
}
