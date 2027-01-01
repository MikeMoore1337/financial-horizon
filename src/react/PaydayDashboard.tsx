import { useLayoutEffect, useRef, useState } from 'react';
import { getMonthEvents } from '../../finance.js';
import { useHiddenMoney } from './PaymentSheet';
import { PaydayRules, fundingPeriods, type Panel } from './PaydayRules';
import { funding as fundingStatus } from './payday-funding';
import { Icon } from './Calendar';
import { billTarget } from './Situation';
import { formatSummaryMinor as money } from './accounts-view-model';
import { FOREGROUND_ACCOUNT_REFRESH_EVENT } from '../cloud/foreground-account-refresh.mjs';
import {
  paydayPlan,
  paymentAccounts,
  type Assignment,
  type Payday,
  type PaydayNavigation,
  type PaydayPlan,
} from './payday-model';
import type { ReservesServerView } from './reserves-finance-gateway';
import './payday.css';
import { distribution } from './distribution-model';
import { Distribution, useDistribution } from './Distribution';

const dateName = (date: string, full = true) =>
  new Date(date + 'T12:00Z')
    .toLocaleDateString('ru-RU', {
      timeZone: 'UTC',
      day: 'numeric',
      month: full ? 'long' : 'short',
      year: full ? 'numeric' : undefined,
    })
    .replace(/ г\.$|\./g, '');
const fullDate = (date: string) => date.split('-').reverse().join('.');
const marker = (key: string, top: number) => ({ key, top });
function usePosition(navigation: PaydayNavigation, refreshing: boolean) {
  const root = useRef<HTMLElement>(null);
  const position = useRef<ReturnType<typeof marker> | undefined>(undefined);
  const focused = useRef(false);
  useLayoutEffect(() => {
    function remember() {
      const el = root.current;
      if (!el) return;
      const active = el.ownerDocument.activeElement?.closest<HTMLElement>('[data-pay-key]');
      const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-pay-key]'));
      const visible = (row: HTMLElement) => {
        const box = row.getBoundingClientRect();
        return box.bottom > 70 && box.top < innerHeight - 110;
      };
      focused.current = !!active && el.contains(active);
      const row = focused.current && active && visible(active) ? active : rows.find(visible);
      position.current = row
        ? marker(row.dataset.payKey!, row.getBoundingClientRect().top)
        : undefined;
    }
    const moved = () => {
      if (position.current) remember();
    };
    window.addEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, remember);
    window.addEventListener('scroll', moved, { passive: true });
    return () => {
      window.removeEventListener(FOREGROUND_ACCOUNT_REFRESH_EVENT, remember);
      window.removeEventListener('scroll', moved);
    };
  }, []);
  useLayoutEffect(() => {
    // The payment centre temporarily hides the mounted home screen. A refresh
    // there must not consume the return location before the screen is visible.
    if (!root.current?.getClientRects().length) return;
    const saved = navigation.returnTo ?? position.current;
    const returning = !!navigation.returnTo;
    delete navigation.returnTo;
    position.current = undefined;
    if (!saved || !root.current) return;
    const row = Array.from(root.current.querySelectorAll<HTMLElement>('[data-pay-key]')).find(
      (el) => el.dataset.payKey === saved.key,
    );
    if (!row) {
      if ((returning || focused.current) && document.activeElement === document.body)
        root.current.querySelector<HTMLElement>('.pay-filter')?.focus();
      return;
    }
    if (returning || (focused.current && document.activeElement === document.body))
      row.focus({ preventScroll: true });
    const delta = row.getBoundingClientRect().top - saved.top;
    if (Math.abs(delta) > 1) window.scrollBy(0, delta);
    // The ledger and distribution read can finish in separate renders. Keep
    // the same anchor until the risk summary above this payment is reconciled.
    if (refreshing) position.current = saved;
  });
  return root;
}

function category(e: Assignment) {
  if (e.source === 'loan') return 'credit';
  // The text only selects a pictogram. It never determines the payment target.
  const text = (e.category || e.title).toLowerCase();
  if (/жиль|аренд|квартир|жкх|домашн/.test(text)) return 'home';
  if (/связь|мобильн|интернет/.test(text)) return 'smartphone';
  if (/транспорт|проезд|парковк/.test(text)) return 'vf-bus';
  if (/страхов/.test(text)) return 'shield';
  if (/ипотек|кредит|рассрочк|взнос/.test(text)) return 'credit';
  if (/накоплен/.test(text)) return 'goal';
  if (/продукт|питан/.test(text)) return 'vf-cart';
  if (/курс|сад|репетитор|обучен/.test(text)) return 'sheet';
  return 'tag';
}
function PaymentRow({
  event: e,
  day,
  month: eMonth,
  period,
  view,
  account,
  navigation,
  index,
  funding,
  controls,
  quick,
}: {
  funding?: string;
  controls?: React.ReactNode;
  quick?: () => void;
  event: Assignment;
  day: string;
  month: string;
  period: string;
  view: ReservesServerView;
  account: ReturnType<ReturnType<typeof paymentAccounts>>;
  navigation: PaydayNavigation;
  index: number;
}) {
  const partial = e.unpaidCents > 0 && e.settledCents > 0;
  const late = e.date < day && e.unpaidCents > 0;
  const [tone, status] = !e.unpaidCents
    ? ['paid', e.capped ? 'Кредит закрыт' : 'Оплачено']
    : late
      ? ['late', 'Просрочено']
      : partial
        ? ['partial', 'Частично']
        : ['pending', 'К оплате'];
  const loan = e.source === 'loan';
  const reserve = account.reserve;
  const target =
    loan || account.protectedPlan
      ? { 'data-special': e.id, 'data-occurrence': e.date }
      : billTarget(view, { plan: e.id, occurrence: e.date });
  const short =
    dateName(e.date, false) +
    (e.date.slice(0, 4) !== day.slice(0, 4) || e.date.slice(0, 4) !== eMonth.slice(0, 4)
      ? ' ' + e.date.slice(0, 4)
      : '');
  return (
    <li className={quick ? 'dist-direct' : undefined}>
      <button
        type="button"
        className={'pay-row ' + tone}
        data-pay-key={e.key}
        data-source={e.source}
        data-action="open-server-payments"
        data-month={e.date.slice(0, 7)}
        data-profile={view.profileId}
        data-revision={view.revision}
        data-account={account.account}
        {...target}
        onClick={(ev) => {
          ev.currentTarget.focus({ preventScroll: true });
          if (loan || account.protectedPlan)
            navigation.returnTo = marker(e.key, ev.currentTarget.getBoundingClientRect().top);
        }}
      >
        <Icon name={reserve ? 'lock' : category(e)} />
        <span className="pay-name">
          {e.title}
          {loan ? ' · Взнос по кредиту' : reserve ? ' · Резерв' : ''}
        </span>
        <span className="pay-account">{account.label}</span>
        <time dateTime={e.date}>{short}</time>
        <b className="pay-sum">{money(e.plannedCents)}</b>
        <span className="pay-status">
          <span aria-hidden="true">{!e.unpaidCents ? '✓' : late ? '!' : partial ? '◐' : '◷'}</span>
          {status}
          {funding && <strong>{funding}</strong>}
          {(partial || (e.capped && e.unpaidCents > 0)) && (
            <strong>Ещё {money(e.unpaidCents)}</strong>
          )}
          {e.capped && !e.unpaidCents && e.settledCents > 0 && (
            <strong>Внесено {money(e.settledCents)}</strong>
          )}
        </span>
        <Icon name="chevron" />
        <span className="pay-sr">
          Срок {fullDate(e.date)}. {period}. Платёж {index + 1}
        </span>
      </button>
      {quick && (
        <button
          type="button"
          onClick={quick}
          aria-label={'Оплатил · ' + e.title + ' · ' + fullDate(e.date)}
        >
          Оплатил
        </button>
      )}
      {controls}
    </li>
  );
}

export function PaydayDashboard({
  actor,
  plan,
  view,
  day,
  month,
  desktop,
  links,
  navigation,
}: {
  actor?: string;
  plan: PaydayPlan;
  view: ReservesServerView;
  day: string;
  month: string;
  desktop: boolean;
  links?: Record<string, string>;
  navigation: PaydayNavigation;
}) {
  const dist = useDistribution(actor, view.profileId, view.revision, !!plan.periods.length);
  const hidden = useHiddenMoney();
  const [panel, setPanel] = useState<Panel>();
  const opts =
    dist.options?.revision === view.revision && dist.options.paydayVersion === 4
      ? dist.options
      : undefined;
  const planner = view.loanPlanner ? { ...view.planner, ...view.loanPlanner } : view.planner;
  const { periods, other, standard, extras, names } =
    (opts &&
      paydayPlan(
        planner,
        month,
        view.profileId,
        getMonthEvents(planner, month),
        !!view.loanPlanner?.missing,
        opts,
      )) ||
    plan;
  const risks =
    opts && !hidden ? fundingStatus(fundingPeriods(view, opts, periods), view, opts) : undefined;
  const open = (mode: Panel['mode'], p: Payday, row?: Assignment, goal?: string) =>
    setPanel({ mode, p, row, goal, revision: view.revision });
  const writable = dist.options?.paydayVersion === 4 && dist.options?.writable && !hidden;
  const editable = writable && !dist.busy && !!opts;
  const first = periods[0];
  const close = () => {
    setPanel(undefined);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        root.current
          ?.querySelector<HTMLButtonElement>('.pd-all:not(:disabled), .pay-filter')
          ?.focus({ preventScroll: true });
    });
  };
  const saved = navigation.choice;
  const current = saved?.profile === view.profileId && saved.month === month ? saved : undefined;
  const [choice, select] = useState(
    () => periods.find((p) => p.key === dist.resume)?.key ?? current?.key,
  );
  const [unpaid, filter] = useState(current?.unpaid ?? false);
  const byDate = [...periods].sort((a, b) =>
    (a.expected ?? a.date).localeCompare(b.expected ?? b.date),
  );
  const initial = byDate.filter((p) => (p.expected ?? p.date) <= day).at(-1) ?? byDate[0];
  const selected =
    choice === 'all' || periods.some((p) => p.key === choice) ? choice! : (initial?.key ?? 'all');
  const all = desktop || selected === 'all';
  const visible = all ? periods : periods.filter((p) => p.key === selected);
  const root = usePosition(navigation, !!dist.options && dist.options.revision !== view.revision);
  useLayoutEffect(() => {
    navigation.choice = { profile: view.profileId, month, key: selected, unpaid };
  }, [navigation, view.profileId, month, selected, unpaid]);
  const account = paymentAccounts(view, links);
  const label = (p: (typeof periods)[number]) => {
    const title = names.get(p.id);
    return title && title !== p.name ? p.name + ' · ' + title : p.name;
  };
  const options = periods.map((p, i) => ({
    key: p.key,
    name: p.name,
    description:
      label(p) +
      ' · ' +
      dateName(p.expected ?? p.date) +
      (periods.some((q) => q !== p && q.name === p.name && q.date === p.date)
        ? ' · №' + (i + 1)
        : ''),
  }));
  options.push({ key: 'all', name: 'Весь месяц', description: 'Весь месяц' });
  const received = (amount: number, date: string) =>
    amount ? (
      <span className="pay-received">
        <Icon name="check" />
        Получено {money(amount)}
      </span>
    ) : (
      <span>{date > day ? 'Ожидается' : 'Получение не подтверждено'}</span>
    );
  const rows = (p: Payday, description: string) => {
    const details = new Map(
      (dist.options?.revision === view.revision ? distribution(p, dist.options).rows : []).map(
        (r) => [r.key, r],
      ),
    );
    const items = p.assignments.filter(
      (e) => !unpaid || (e.source === 'goal' ? !!details.get(e.key)?.need : e.unpaidCents > 0),
    );
    return items.length ? (
      <>
        <div className="pay-fields" aria-hidden="true">
          <span>Платёж</span>
          <span>Срок</span>
          <span>Счёт</span>
          <span>По плану</span>
          <span>Статус</span>
        </div>
        <ul>
          {items.map((e, i) => {
            const row = details.get(e.key);
            const configured = row?.config;
            if (e.source === 'goal')
              return (
                <li key={e.key} className="pd-goal">
                  <div>
                    <b>
                      {e.title} · {money(e.plannedCents)}
                    </b>
                    <small>
                      {!row
                        ? 'Взнос не сверён'
                        : row.attention
                          ? 'Требует внимания · проверьте цель'
                          : row.need
                            ? 'Осталось внести ' + money(row.need)
                            : 'Взнос внесён'}
                    </small>
                  </div>
                  {writable && row?.attention && (
                    <button disabled={!editable} onClick={() => open('goal', p, undefined, e.id)}>
                      Изменить правило
                    </button>
                  )}
                  {editable && row?.need && configured ? (
                    <button onClick={() => dist.quickPay(e.key)}>Внести</button>
                  ) : null}
                </li>
              );
            const controls =
              !p.id && e.attention ? (
                <div className="pd-row">
                  <small>Выплата недоступна. Проверьте назначение.</small>
                  {writable && first && !e.move && e.recurrence !== 'once' && (
                    <button disabled={!editable} onClick={() => open('rule', first, e)}>
                      Выбрать выплату
                    </button>
                  )}
                </div>
              ) : (
                writable &&
                p.id &&
                e.source === 'entry' && (
                  <div
                    className="pd-row"
                    role="group"
                    aria-label={e.title + ' · ' + fullDate(e.date)}
                  >
                    {row?.attention && <small>Требует внимания</small>}
                    {e.late && <small>Выплата после срока</small>}
                    {e.move ? (
                      !e.key.endsWith(':fixed') ? (
                        <button disabled={!editable} onClick={() => open('return', p, e)}>
                          Вернуть по правилу
                        </button>
                      ) : (
                        <small>Защищённая часть</small>
                      )
                    ) : (
                      e.recurrence !== 'once' && (
                        <button
                          disabled={!editable}
                          aria-label={
                            (e.rule ? 'Повторяется · ' : 'Правило · ') +
                            fullDate(e.date) +
                            ' · № ' +
                            (i + 1)
                          }
                          onClick={() => open('rule', p, e)}
                        >
                          {e.rule ? 'Повторяется' : 'Правило'}
                        </button>
                      )
                    )}
                    {!!e.unpaidCents && !e.move?.fixed && (
                      <button
                        disabled={!editable}
                        aria-label={'Перенести · ' + fullDate(e.date) + ' · № ' + (i + 1)}
                        onClick={() => open('move', p, e)}
                      >
                        Перенести
                      </button>
                    )}
                  </div>
                )
              );
            return (
              <PaymentRow
                key={e.key}
                event={e}
                controls={controls}
                index={i}
                period={description}
                account={account(e, configured?.account)}
                funding={row?.prepared ? row.status : undefined}
                quick={
                  dist.options?.writable && !dist.busy && e.unpaidCents && configured
                    ? () => dist.quickPay(e.key)
                    : undefined
                }
                {...{ view, day, navigation, month }}
              />
            );
          })}
        </ul>
      </>
    ) : (
      <p className="small-hint">
        {p.assignments.length ? 'Все платежи оплачены' : 'На эту выплату ничего не назначено'}
      </p>
    );
  };
  const card = (p: (typeof periods)[number]) => {
    const description = options.find((o) => o.key === p.key)!.description;
    const allocated = money(p.expenseCents);
    const outstanding = money(
      p.assignments.filter((r) => r.source !== 'goal').reduce((n, r) => n + r.unpaidCents, 0),
    );
    const risk = risks?.get(p.key);
    const late = risk?.rows.some((x) => x.late);
    const attention = risk?.rows.some(
      (x) => x.attention || x.sameDay || (p.receivedCents > 0 && x.accountGap),
    );
    const lack = risk && (p.receivedCents > 0 || (p.expected ?? p.date) <= day) ? risk.missing : 0;
    const balance = money(p.netCents);
    const wide = [allocated, outstanding, balance].some((amount) => amount.length > 9);
    return (
      <article className="surface pay-card" key={p.key} aria-label={description}>
        <header>
          <div>
            <h2>{label(p)}</h2>
            <time dateTime={p.expected ?? p.date}>{dateName(p.expected ?? p.date)}</time>
          </div>
          <div className="pay-income">
            <div>
              Доход по плану <b>{money(p.incomeCents)}</b>
            </div>
            {p.closed && !p.receivedCents ? (
              <span>Ожидание закрыто</span>
            ) : p.receivedCents > 0 && p.receivedCents < p.incomeCents ? (
              <span className="pay-received">
                {p.closed ? 'Получено' : 'Получено частично'}{' '}
                <span className="pd-receipt">· {money(p.receivedCents)}</span>
              </span>
            ) : (
              received(p.receivedCents, p.expected ?? p.date)
            )}
            {writable && (
              <button
                disabled={!editable}
                className="pd-edit"
                aria-label={'Изменить поступление · ' + description}
                onClick={() => open('income', p)}
              >
                Изменить
              </button>
            )}
          </div>
        </header>
        <div className={wide ? 'pay-metrics wide-sums' : 'pay-metrics'}>
          <div>
            Назначено<strong>{allocated}</strong>
          </div>
          <div>
            К оплате<strong>{outstanding}</strong>
          </div>
          <div className={p.netCents < 0 ? 'deficit' : ''}>
            {p.netCents < 0 ? 'Дефицит по плану' : 'Остаток по плану'}
            <strong>{balance}</strong>
          </div>
        </div>
        {risk && (!!lack || late || attention) && (
          <button disabled={!opts} className="pd-alert" onClick={() => open('risk', p)}>
            <b>
              {lack ? 'Не хватает ' + money(lack) : late ? 'Риск опоздания' : 'Требует внимания'}
            </b>
            <small>
              {risk.rows
                .filter((x) => x.missing || x.late || x.attention || x.sameDay || x.accountGap)
                .map((x) => x.title)
                .join(', ')}
            </small>
          </button>
        )}
        {!dist.options && dist.error && (
          <div role="alert">
            {dist.error} <button onClick={dist.reload}>Повторить загрузку</button>
          </div>
        )}
        {p.assignments.length > 0 && dist.options && (
          <Distribution
            p={p}
            view={view}
            day={day}
            account={account}
            controller={dist}
            options={dist.options}
          />
        )}
        {rows(p, description)}
      </article>
    );
  };
  const unassigned = other && (
    <section className="surface pay-card pay-other" aria-label="Без распределения">
      <header>
        <h2>Без распределения</h2>
        {!!other.assignments.length && (
          <span>
            К оплате <b>{money(other.unpaidCents)}</b>
          </span>
        )}
      </header>
      {extras.map((e) => (
        <div className="pay-extra" key={e.key}>
          {e.title} · {dateName(e.date)} <b>{money(e.plannedCents)}</b>
          {received(e.paidCents, e.date)}
        </div>
      ))}
      {!!other.assignments.length && rows(other, 'Без распределения')}
    </section>
  );
  const rails = [visible.filter((_, i) => !(i % 2)), visible.filter((_, i) => i % 2)];
  const height = (list: typeof visible) =>
    list.reduce((sum, p) => sum + 3 + p.assignments.length, 0);
  const short = height(rails[0]!) <= height(rails[1]!) ? 0 : 1;
  return (
    <section
      ref={root}
      className="payday"
      aria-label="Бюджет по поступлениям"
      onClickCapture={(e) => {
        // WebKit does not always focus a tapped button before showModal().
        const opener =
          e.target instanceof Element &&
          e.target.closest<HTMLButtonElement>(
            '.pd-alert,.pd-edit,.pd-all,.pd-row button,.pd-goal button',
          );
        if (opener) opener.focus({ preventScroll: true });
      }}
    >
      <div className="pay-tools">
        <h1>План по выплатам</h1>
        <div>
          <button
            type="button"
            aria-label="Предыдущий месяц"
            data-action="prev-month"
            data-payday-month={month}
          >
            <Icon name="chevron" />
          </button>
          <strong aria-live="polite">
            {new Date(month + '-01T12:00Z')
              .toLocaleDateString('ru-RU', { timeZone: 'UTC', month: 'long', year: 'numeric' })
              .replace(' г.', '')}
          </strong>
          <button
            type="button"
            aria-label="Следующий месяц"
            data-action="next-month"
            data-payday-month={month}
          >
            <Icon name="chevron" />
          </button>
        </div>
        {dist.options?.paydayVersion === 4 && first && !hidden && (
          <button
            disabled={!opts}
            className="pd-all"
            type="button"
            onClick={() => open('list', first)}
          >
            Все правила
          </button>
        )}
        <button
          type="button"
          className="pay-filter"
          aria-label="К оплате · только платежи с остатком"
          aria-pressed={unpaid}
          onClick={() => filter(!unpaid)}
        >
          <Icon name={unpaid ? 'check' : 'vf-filter'} />К оплате
        </button>
      </div>
      {actor && panel && dist.options && !hidden && (
        <PaydayRules
          key={panel.mode + panel.p.key + (panel.row?.key ?? '')}
          {...{ actor, panel, view, day, close }}
          options={dist.options}
          ctl={dist}
          open={setPanel}
        />
      )}
      {!desktop && !!periods.length && (
        <div className="pay-picker" role="group" aria-label="Выбор выплаты">
          {standard || periods.length === 1 ? (
            options.map((o) => (
              <button
                type="button"
                key={o.key}
                aria-pressed={o.key === selected}
                aria-label={o.description}
                onClick={() => select(o.key)}
              >
                {o.name}
              </button>
            ))
          ) : (
            <select
              aria-label="Поступление"
              value={selected}
              onChange={(ev) => select(ev.currentTarget.value)}
            >
              {options.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.description}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {!periods.length && (
        <p className="small-hint">
          В этом месяце нет выплат. Укажите расчётный период в записи дохода или откройте{' '}
          <button type="button" className="button-text" data-view="calendar">
            Календарь
          </button>
        </p>
      )}
      {desktop && (visible.length > 1 || (!!other && visible.length === 1)) ? (
        <div className="pay-columns">
          {rails.map((rail, i) => (
            <div key={i}>
              {rail.map(card)}
              {i === short && unassigned}
            </div>
          ))}
        </div>
      ) : (
        <div className="pay-stack">
          {visible.map(card)}
          {all
            ? unassigned
            : other && (
                <button type="button" className="button-text" onClick={() => select('all')}>
                  Без распределения · {other.assignments.length + extras.length}{' '}
                  <Icon name="chevron" />
                </button>
              )}
        </div>
      )}
    </section>
  );
}
