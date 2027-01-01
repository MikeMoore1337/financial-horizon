import { Ring } from '../Visuals';
import { PurchasePrivacy, PurchaseResult } from '../PurchaseResult';
import {calculateCushion} from './cushion';
import { Services } from './Services';
import { useEffect, useState, useMemo, Component, type ReactNode } from 'react';
import { formatRubMinor as money, parseRubMinor } from '../accounts-view-model';
import type { Ruleset, useDaily } from '../DailyTemplates';
import type { AccountTransfer } from '../Accounts';
import {
  allowance,
  bands,
  before,
  boundaries,
  contribution,
  slots,
  period,
  purchase,
  risk,
  source,
  type Wallet,
  type Allocation,
} from '../../domain/cashflow/planning.ts';
import { addMonthsAnchored } from '../../domain/cashflow/calendar.ts';
import { addCents } from '../../domain/cashflow/adapters.ts';
import type { CashflowResult } from '../../domain/cashflow/types.ts';
import type { ScenarioBasis } from '../../domain/cashflow/scenarios.ts';
import './planning.css';
import { revealSection } from './intent';

type Props = {
  assignments?:{transaction_id:string;category_id:string}[];
  projectYear?: () => Props['r'] | null;
  archive?: (id: string) => Promise<void>;
  r: CashflowResult;
  b: ScenarioBasis;
  titles: Map<string, string>;
  wallets: Wallet[];
  moves: Allocation[];
  funded: Record<string, number>;
  revision: number;
  daily: ReturnType<typeof useDaily>;
  write: boolean;
  transfer?: (x: AccountTransfer) => unknown;
  loans: Set<string>;
  saved?: Ruleset;
};
const label = (date: string) => date.split('-').reverse().join('.');
const row = (text: string, n: number) => (
  <div className="fh-plan-line">
    <span>{text}</span>
    <b>{money(n)}</b>
  </div>
);
function amount(s: string) {
  try {
    return parseRubMinor(s);
  } catch {
    return null;
  }
}
export class PlanBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p role="alert">Для планирования проверьте суммы и полноту снимка.</p>
    ) : (
      this.props.children
    );
  }
}
export function Planning({
  projectYear,
  archive,
  r,
  b,
  titles,
  assignments=[],wallets,
  moves,
  funded,
  revision,
  daily,
  write,
  transfer,
  loans,
  saved,
}: Props) {
  const today = r.asOfDate;
  useEffect(() => {
    revealSection();
  });
  const [rules, set] = useState<Ruleset>(
    () =>
      saved ?? {
        incomes: [],
        liquid: [],
        accounts: {},
        months: 3,
        floor: 0,
        version: 0,
        revision,
      },
  );
  const [floorText, changeFloor] = useState(
    () =>
      Math.floor(rules.floor / 100) +
      (rules.floor % 100 ? '.' + String(rules.floor % 100).padStart(2, '0') : ''),
  );
  const [mode, choose] = useState('month'),
    [pair, select] = useState(''),
    [start, begin] = useState(today),
    [end, finish] = useState(r.endDate);
  const [price, cost] = useState(''),
    [date, when] = useState(today),
    [card, pay] = useState('');
  const [draft, prepare] = useState(''),
    [sent, send] = useState(false);
  const [firstSlot, setFirstSlot] = useState(today);

  const [transferError, failed] = useState(false);
  const [target, pick] = useState(''),
    [frequency, every] = useState(1);
  const [month, showMonth] = useState(today.slice(0, 7));
  const floor = amount(floorText);
  const threshold = floor ?? rules.floor;
  const cap = allowance(r, b, rules.incomes, threshold);
  const dates = boundaries(r, b, rules.incomes);
  const intervals = bands(dates);
  const chosen = intervals.find((x) => x.from === pair) ?? intervals.find((x) => x.to >= today);
  const monthStart = month + '-01';
  const range =
    mode === 'month' && month
      ? { from: monthStart, to: before(addMonthsAnchored(monthStart, 1)) }
      : mode === 'custom'
        ? { from: start, to: end }
        : mode === 'between'
          ? chosen
          : mode === 'next' && cap
            ? { from: today, to: before(cap.next) }
            : null;
  const stats = range && period(r, range.from, range.to, threshold);
  const check = useMemo(
    () => risk(r, wallets, rules.accounts, moves),
    [r, wallets, rules.accounts, moves],
  );
  const expenses = useMemo(
    () =>
      r.occurrences
        .filter((o) => o.kind !== 'income' && o.remainingCents)
        .sort((a, b) => a.date.localeCompare(b.date)),
    [r],
  );
  const item = expenses.find((o) => o.planId === target) ?? expenses[0];
  const savedMinor = item ? (funded[item.planId.slice(4)] ?? 0) : 0;
  let count = 0;
  if (item && firstSlot >= today) count = slots(firstSlot, item.date, frequency);
  const plan = contribution(item?.remainingCents ?? 0, savedMinor, count);
  const {eligible,approved,sum,cushion,categories,excluding,credit,goal,used,months,progress}=calculateCushion(b,rules,daily,wallets,assignments,loans);
  const chooseCategories=(categories:string[])=>update({cushion:{...cushion,categories}});
  const exclude=(excluded:string[])=>update({cushion:{...cushion,excluded}});
  const includeCredit=(credit:boolean)=>update({cushion:{...cushion,credit}});
  const setGoal=(goal:number)=>update({cushion:{...cushion,goal}});
  const wallet = check.rows.find((w) => w.id === card);
  const uncertain = !!card && (!wallet || check.unknown.length > 0);
  const result = useMemo(() => {
    if (!price || !date || floor === null || uncertain) return null;
    try {
      return purchase(b, date, parseRubMinor(price), floor, wallet);
    } catch {
      return null;
    }
  }, [price, date, b, floor, wallet, uncertain]);
  const title = (id: string) => titles.get(id) ?? 'Платёж';
  const dueAtRisk = result?.first
    ? expenses.filter((o) => o.date === result.first).map((o) => title(source(o.planId)))
    : [];
  const options = wallets.map((w) => (
    <option key={w.id} value={w.id}>
      {w.name}
    </option>
  ));
  const incomeIds = new Set(
    r.occurrences.filter((o) => o.kind === 'income').map((o) => source(o.planId)),
  );
  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  const [dirty, mark] = useState(false);
  function update(change: Partial<Ruleset>) {
    set({ ...rules, ...change });
    mark(true);
    prepare('');
  }
  if (daily.error || !daily.value)
    return <p role="status">{daily.error || 'Загружаем настройки планирования…'}</p>;
  const enabled = write && !daily.busy && !daily.error && Boolean(daily.value) && floor !== null;
  return (
    <section className="surface fh-plan" aria-label="Финансовое планирование">
      <h2>Можно потратить до дохода</h2>
      {floor === null ? (
        <p role="alert">
          Исправьте страховой остаток. Для предварительного расчёта используется сохранённый порог.
        </p>
      ) : null}
      {cap ? (
        <>
          <strong className={cap.margin < 0 ? 'neg' : 'kpi-num'}>
            {cap.margin < 0 ? 'Не хватает ' : ''}
            {money(Math.abs(cap.margin))}
          </strong>
          <p>
            {money(cap.daily)} в день · дней до поступления {cap.days} · {label(cap.next)}
          </p>
          <details>
            <summary>Как получилась сумма?</summary>
            {row('Остаток на счетах', r.confirmedAsOfBalanceCents)}
            {row('Зарезервировано', r.confirmedAsOfReservedCents)}
            {row('Доступно сейчас', cap.current)}
            {row('Поступления до границы', cap.income)}
            {row('Обязательные расходы', cap.expenses)}
            {row('Изменение резервов', cap.reserve)}
            {row('Минимум · ' + label(cap.at), cap.minimum)}
            {row('Страховой остаток', threshold)}
            <p>
              Проверяем каждый день. Списания в день поступления учитываем первыми. Доходы
              оценочные.
            </p>
          </details>
        </>
      ) : (
        <p>
          Следующее поступление не определено или ожидается сегодня. Подтвердите доход, выберите
          источник в настройках или увеличьте горизонт.
        </p>
      )}
      <Services
        projectYear={projectYear}
        archive={archive}
        payments={daily.value.payments ?? []}
        items={daily.value.obligations ?? []}
        muted={rules.mutedServices ?? []}
        mute={(mutedServices) => update({ mutedServices })}
        selection={rules.services ?? {}}
        write={enabled}
        r={r}
        account={(id) => wallets.find((w) => w.id === rules.accounts[id])?.name ?? 'Счёт не задан'}
        change={(services) => update({ services })}
      />
      <details open={!saved}>
        <summary>Настройки расчёта</summary>
        <p>Предварительный расчёт на {label(r.openingDate)}. Проверьте страховой минимум и источники дохода.</p>
        {saved&&<p>Сохранение заменит прежние правила и сверенные остатки.</p>}
        <label>
          Страховой остаток, ₽
          <input
            inputMode="decimal"
            value={floorText}
            onChange={(e) => {
              changeFloor(e.target.value);
              mark(true);
              prepare('');
            }}
          />
        </label>
        <h3>Какие поступления начинают период?</h3>
        {!incomeIds.size && <p>Добавьте доход с датой в платежах.</p>}
        {[...incomeIds].map((id) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={rules.incomes.includes(id)}
              onChange={() => update({ incomes: toggle(rules.incomes, id) })}
            />
            {title(id)}
          </label>
        ))}
        <h3>Счета поступлений и списаний</h3>
        {[...titles].map(([id, name]) => (
          <label key={id}>
            {name}
            <select
              value={rules.accounts[id] ?? ''}
              onChange={(e) => update({ accounts: { ...rules.accounts, [id]: e.target.value } })}
            >
              <option value="">Не указан</option>
              {options}
            </select>
          </label>
        ))}
      </details>

      {transferError && (
        <p role="alert">Перевод не подтверждён. Обновите данные и проверьте журнал.</p>
      )}
      <details>
        <summary>Прогноз по счетам</summary>
        {check.rows.map((w) => (
          <div key={w.id}>
            {row(w.name + ' · доступно сейчас', w.available)}
            {row('Минимум до ' + label(r.endDate), w.minimum)}
          </div>
        ))}
      </details>
      {check.unknown.length > 0 && (
        <p className="small-hint">
          Без привязки к счёту: {check.unknown.map(title).join(', ')}. Оценка по картам неполная.
        </p>
      )}
      {check.rows
        .filter((w) => w.first)
        .map((w) => {
          const donors = check.rows.filter((x) => x.id !== w.id && x.minimum >= -w.minimum);
          const from = donors.find((x) => draft === x.id + w.id);
          return (
            <div key={w.id} className="fh-cf-warning">
              <div>
                <h3>
                  {w.name} · {w.ambiguous ? 'возможна нехватка' : 'риск дефицита'} с{' '}
                  {label(w.first)}
                </h3>
                <p>
                  {w.cause ? title(w.cause) : 'Остаток и резервы'} · до конца прогноза нужно{' '}
                  {money(-w.minimum)}. Сначала проверены списания.
                </p>
                {!donors.length || check.unknown.length ? (
                  <p>
                    Нет подтверждённого источника для перевода. Проверьте привязки и будущие
                    платежи.
                  </p>
                ) : from ? (
                  <>
                    <p>
                      Сегодня с «{from.name}» на «{w.name}» · {money(-w.minimum)}. Минимум источника
                      после перевода {money(addCents(from.minimum, w.minimum))}.
                    </p>
                    <button type="button" onClick={() => prepare('')}>
                      Отмена
                    </button>
                    <button
                      type="button"
                      disabled={!enabled || dirty || sent || !transfer || !rules.version}
                      onClick={async () => {
                        send(true);
                        prepare('');
                        try {
                          await transfer?.({
                            planningVersion: rules.version,
                            fromAccountId: from.id,
                            toAccountId: w.id,
                            amountMinor: -w.minimum,
                            occurredOn: today,
                            baseRevision: revision,
                            expectedEntityRevisions: {
                              [from.id]: from.revision,
                              [w.id]: w.revision,
                            },
                          });
                        } catch {
                          failed(true);
                        }
                      }}
                    >
                      Подтвердить перевод
                    </button>
                  </>
                ) : (
                  donors.map((d) => (
                    <button
                      type="button"
                      key={d.id}
                      disabled={!enabled || dirty || sent || !transfer || !rules.version}
                      onClick={() => prepare(d.id + w.id)}
                    >
                      Подготовить перевод · {d.name}
                    </button>
                  ))
                )}
              </div>
            </div>
          );
        })}
      <details>
        <summary>Планирование между поступлениями</summary>
        <label>
          Период
          <select value={mode} onChange={(e) => choose(e.target.value)}>
            <option value="month">Календарный месяц</option>
            <option value="next">До дохода</option>
            <option value="between">Между поступлениями</option>
            <option value="custom">Свои даты</option>
          </select>
        </label>
        {mode === 'month' && (
          <label>
            Месяц
            <input type="month" value={month} onChange={(e) => showMonth(e.target.value)} />
          </label>
        )}
        {mode === 'between' && (
          <label>
            Интервал
            <select value={chosen?.from ?? ''} onChange={(e) => select(e.target.value)}>
              {intervals.map((x) => (
                <option key={x.from} value={x.from}>
                  {label(x.from)} - {label(x.to)}
                </option>
              ))}
            </select>
          </label>
        )}
        {mode === 'custom' && (
          <>
            <label>
              С
              <input
                type="date"
                min={r.openingDate}
                max={r.endDate}
                value={start}
                onChange={(e) => begin(e.target.value)}
              />
            </label>
            <label>
              По
              <input
                type="date"
                min={r.openingDate}
                max={r.endDate}
                value={end}
                onChange={(e) => finish(e.target.value)}
              />
            </label>
          </>
        )}
        {stats && range ? (
          <>
            <h3>
              {label(range.from)} - {label(range.to)}
            </h3>
            {row('В начале', stats.opening)}
            {row('Получено', stats.income)}
            {row('Ожидается', stats.expected)}
            {row('Потрачено', stats.spent)}
            {row('Корректировки', stats.adjustment)}
            {row('Обязательные расходы по плану', stats.planned)}
            {row('В конце', stats.closing)}
            {row('Зарезервировано', stats.reserved)}
            {row('Будет доступно', stats.available)}
            {stats.margin !== null &&
              row('Свободно сверх запаса', mode === 'next' && cap ? cap.margin : stats.margin)}
            {mode === 'next' && cap && stats.margin !== cap.margin && (
              <p>
                Лимит учитывает также списания до поступления {label(cap.next)}. Они относятся к
                следующему календарному интервалу.
              </p>
            )}
            {expenses
              .filter((o) => {
                const d = o.date < today ? today : o.date;
                return d >= range.from && d <= range.to;
              })
              .map((o) => (
                <div key={o.planId}>
                  {row(label(o.date) + ' · ' + title(source(o.planId)), o.remainingCents)}
                </div>
              ))}
          </>
        ) : (
          <p>
            Для полного интервала нужны даты поступлений и покрытие прогноза. Уточните границы или
            увеличьте горизонт.
          </p>
        )}
      </details>
      <details id="fh-p2-buy">
        <summary>Могу ли я это купить?</summary>
        <PurchasePrivacy>
          <label>
            Стоимость, ₽
            <input inputMode="decimal" value={price} onChange={(e) => cost(e.target.value)} />
          </label>
          <label>
            Дата после событий дня
            <input
              type="date"
              min={today}
              max={r.endDate}
              value={date}
              onChange={(e) => when(e.target.value)}
            />
          </label>
          <label>
            Счёт покупки
            <select value={card} onChange={(e) => pay(e.target.value)}>
              <option value="">Общий бюджет</option>
              {options}
            </select>
          </label>
          <p>Прогнозная оценка до {label(r.endDate)}. Покупка не проводится.</p>
          {uncertain ? (
            <p>Для надёжного расчёта проверьте поступления и привязки счетов.</p>
          ) : result ? (
            <div role="status">
              <PurchaseResult
                decision={result.decision}
                wallet={wallet?.name}
                noIncome={!dates.some((d) => d > date && d <= r.endDate)}
              />
              {result.firstBase && (
                <p>
                  Первый риск без покупки · {label(result.firstBase)}
                  {result.firstBase < date ? ' (до покупки)' : ''}
                </p>
              )}
              {result.firstNew && result.firstNew !== result.decision.date && (
                <p>Новый риск · {label(result.firstNew)}</p>
              )}
              {result.increased && result.increased !== result.decision.date && (
                <p>
                  Нехватка увеличится · {label(result.increased)} на {money(result.growth)}
                </p>
              )}
              {row('Доступно сразу после', result.immediate)}
              {row('Минимум без покупки', result.original)}
              {row('Минимум с покупкой', result.minimum)}
              {dueAtRisk.length > 0 && <p>{label(result.first)} · {dueAtRisk.join(', ')}</p>}
              <p>
                {result.safe
                  ? 'Ближайшая дата по сумме: ' + label(result.safe)
                  : 'В выбранном горизонте подходящей даты нет.'}
              </p>
              {!card && <p>Проверьте отдельно счёт оплаты.</p>}
              {result.goals.map((g) => (
                <p key={g.id}>
                  {g.title} · {g.scenarioDate ? label(g.scenarioDate) : 'дата неизвестна'}. Взносы не
                  меняются, при дефиците срок под риском.
                </p>
              ))}
            </div>
          ) : (
            <p>Укажите положительную сумму и дату в пределах прогноза.</p>
          )}
        </PurchasePrivacy>
      </details>

      <details id="fh-p2-calendar">
        <summary>Календарь крупных расходов</summary>
        {item ? (
          <>
            <label>
              Предстоящий расход
              <select value={item.planId} onChange={(e) => pick(e.target.value)}>
                {expenses.map((o) => (
                  <option key={o.planId} value={o.planId}>
                    {label(o.date)} · {title(source(o.planId))}
                  </option>
                ))}
              </select>
            </label>
            {row('Сумма', item.amountCents)}
            {row('Оплачено', item.settledCents)}
            {row('Накоплено', savedMinor)}
            {row('Осталось накопить', plan.need)}
            <progress
              aria-label="Готовность к оплате"
              max={item.amountCents}
              value={Math.min(item.amountCents, item.settledCents + savedMinor)}
            />
            <label>
              Первый взнос
              <input
                type="date"
                min={today}
                value={firstSlot}
                onChange={(e) => {
                  if (e.target.value >= today) setFirstSlot(e.target.value);
                }}
              />
            </label>
            <label>
              Периодичность
              <select value={frequency} onChange={(e) => every(Number(e.target.value))}>
                {[1, 2, 3, 6].map((n) => (
                  <option key={n} value={n}>
                    Каждые {n} мес.
                  </option>
                ))}
              </select>
            </label>
            {count ? (
              <p>
                Взносов до оплаты: {count}. {count > 1 ? 'По ' + money(plan.each) + '. ' : ''}
                Последний взнос {money(plan.last)}.
              </p>
            ) : (
              <p>Срок наступил. Проверьте непокрытый остаток.</p>
            )}
            <p>
              Рекомендация для текущего обязательства. Измените сумму и срок в платежах, накопления
              - в связанном резерве. Новых проводок нет.
            </p>
          </>
        ) : (
          <p>Нет предстоящих расходов в выбранном горизонте.</p>
        )}
      </details>
      <details id="fh-p2-cushion">
        <summary>Финансовая подушка</summary>
        <p>
          Выберите доступные собственные средства без кредитных лимитов. Защищённые суммы исключены.
        </p>
        {wallets.map((w) => (
          <label key={w.id}>
            <input
              type="checkbox"
              checked={rules.liquid.includes(w.id)}
              onChange={() => update({ liquid: toggle(rules.liquid, w.id) })}
            />
            {w.name} · {money(w.available)}
          </label>
        ))}
        <label>
          Полных месяцев
          <select
            value={rules.months}
            onChange={(e) => update({ months: Number(e.target.value) as Ruleset['months'] })}
          >
            {[3, 6, 12].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        {eligible.map(x=><label key={x.id}><input type="checkbox" checked={approved.includes(x.id)} onChange={()=>update({cushion:{...cushion,assets:toggle(approved,x.id)}})}/>{x.name} · {money(x.amount_minor)} · подтверждаю доступность всей суммы</label>)}
        <details><summary>Настроить состав основных расходов</summary>
        <p>Изменения можно сохранить в настройках бюджета. Связанные платежи учитываются один раз. Годовой платёж распределён на 12 месяцев.</p>
        <label><input type="checkbox" checked={credit} onChange={()=>includeCredit(!credit)}/>Кредитные платежи</label>
        {daily.value.obligations?.map(o=><label key={o.id}><input type="checkbox" checked={!excluding.includes(o.id)} onChange={()=>exclude(toggle(excluding,o.id))}/>{o.title}</label>)}
        <p>Дополнительные категории</p>
        {daily.value.categories?.map(c=><label key={c.id}><input type="checkbox" checked={categories.includes(c.id)} onChange={()=>chooseCategories(toggle(categories,c.id))}/>{c.name}</label>)}
        </details>
        <label>Цель в месяцах<select value={goal} onChange={e=>setGoal(+e.target.value)}><option value={0}>Без цели</option>{Array.from({length:24},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}</select></label>
        {months&&used<rules.months&&<p role="status">Предварительная оценка. Полных месяцев: {used} из {rules.months}.</p>}
        {months&&row('Основные расходы в месяц',Math.round(months.required/used))}
        {progress&&<>{progress.progress!==null&&<Ring percent={progress.progress}/>}{row('Целевой запас',progress.goal)}{row('Осталось накопить',progress.remaining)}{progress.progress===null?<p>Нет данных для расчёта</p>:<p>Достигнуто {progress.progress}%</p>}</>}
        {row('Ликвидные средства', Math.max(0, sum))}
        {months ? (
          <>
            <p>
              {label(months.start)} - {label(months.end)} · только расходы по журналу. Обязательные
              определены по выбранным категориям и связям с платежами. Это историческая оценка, не дата дефицита.
            </p>
            {row('Обязательные за период', months.required)}
            {row('Все за период', months.all)}
            <p>
              Обязательные:{' '}
              {months.essential === null
                ? 'нет расходов'
                : months.essential.toLocaleString('ru-RU') + ' мес.'}
            </p>
            <p>
              Текущий уровень:{' '}
              {months.normal === null
                ? 'нет расходов'
                : months.normal.toLocaleString('ru-RU') + ' мес.'}
            </p>
          </>
        ) : (
          <p>Не хватает полных месяцев. Проверьте дату начала сверки и полноту истории.</p>
        )}
      </details>
      {dirty && (
        <p role="status">
          Изменения действуют в этом расчёте.{' '}
          {write ? 'Сохраните правила для бюджета.' : 'Только просмотр.'}
        </p>
      )}
      {write && (dirty || !saved || Boolean(saved && (saved.opening!==b.cashflow.openingDate || b.cashflow.accounts.some(a=>saved.balances?.[a.id]!==a.openingBalanceCents)))) && (
        <button
          type="button"
          className="button-primary"
          disabled={!enabled}
          onClick={() =>
            void daily.load({
              ...rules,
              revision,
              ...(rules.cushion?{cushion:{...rules.cushion,assets:approved.filter(id=>eligible.some(a=>a.id===id)),categories:categories.filter(id=>daily.value?.categories?.some(c=>c.id===id)),excluded:excluding.filter(id=>daily.value?.obligations?.some(o=>o.id===id))}}:{}),
              mutedServices: (rules.mutedServices ?? []).filter(
                (id) => rules.services?.[id] && daily.value?.obligations?.some((o) => o.id === id),
              ),
              services: Object.fromEntries(
                Object.entries(rules.services ?? {}).filter(([id]) =>
                  daily.value?.obligations?.some((o) => o.id === id),
                ),
              ),
              kind: 'rules',
              opening: b.cashflow.openingDate,
              balances: Object.fromEntries(
                b.cashflow.accounts.map((a) => [a.id, a.openingBalanceCents]),
              ),
              floor: threshold,
              incomes: rules.incomes.filter((id) => titles.has(id)),
              accounts: Object.fromEntries(
                Object.entries(rules.accounts).filter(
                  ([id, w]) => titles.has(id) && wallets.some((x) => x.id === w),
                ),
              ),
              liquid: rules.liquid.filter((id) => wallets.some((x) => x.id === id)),
            })
          }
        >
          Сохранить настройки бюджета и сверенные остатки
        </button>
      )}
      {daily.error && <p role="alert">{daily.error}</p>}
    </section>
  );
}
