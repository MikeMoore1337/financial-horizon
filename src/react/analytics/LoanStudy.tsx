import {calculateCushion} from '../cashflow/cushion';
import {readConfirmedCashflowLedger} from '../../domain/cashflow/confirmed-ledger.ts';
import { useDaily } from '../DailyTemplates';
import { composition,selectedAt } from '../../domain/analytics/condition.ts';
import { parseRubMinor } from '../accounts-view-model';
import { useRef, useEffect, useMemo, useState, type FormEvent } from 'react';
import { decodeCompleteFinanceState } from '../../domain/accounts/server-snapshot.ts';
import {
  readServerLoanReplaySource,
  replayConfirmedServerLoan,
  type ServerLoanReplaySource,
} from '../../domain/loans/server-replay.ts';
import {
  prepareLegacyLoanPreview,
  type ExplicitLoanTermsSelection,
} from '../../domain/loans/legacy-preview.ts';
import {
  compareResponsive,
  type comparePortfolio,
  sum,
  type Contract,
} from '../../domain/loans/portfolio.ts';
import { calculateLoan } from '../../domain/loans/engine.ts';
import { capitalSeries } from '../../domain/analytics/insights.ts';
import { formatKopecks as money } from '../../domain/analytics/text-alternatives.ts';
import './insights.css';
type Props = {
  profileId: string;
  revision: number;
  actor: string;
  entities: readonly { id: string; kind: string; data: unknown }[];
  today: string;
  capital?: boolean;
  writable?:boolean;
  daily?:ReturnType<typeof useDaily>;
  opening?:string|null;
  intervals?:string[];
};
type Entry = { id: string; name: string; rate: number; source: ServerLoanReplaySource | null };
function read(p: Props) {
  const raw = {
    schema_version: 1,
    profile_id: p.profileId,
    currency: 'RUB',
    revision: p.revision,
    entities: p.entities,
    next_cursor: null,
  };
  const { ledger } = decodeCompleteFinanceState(raw, p.profileId, p.actor);
  const entries: Entry[] = [];
  let removed = false;
  for (const e of p.entities) {
    if (e.kind !== 'loan') continue;
    const d = e.data as { title: string; apr_basis_points: number; deleted_at: string | null };
    if (d.deleted_at != null) {
      removed = true;
      continue;
    }
    let source = null;
    try {
      source = readServerLoanReplaySource(raw, p.profileId, p.actor, e.id, p.today);
    } catch {
      source = null;
    }
    const rate = d.apr_basis_points;
    entries.push({
      name: d.title,
      id: e.id,
      rate,
      source: Number.isSafeInteger(rate) && rate >= 0 && rate <= 10000 ? source : null,
    });
  }
  const dates = new Map(ledger.transactions.map((t) => [t.id, t.occurredOn]));
  const postings = ledger.postings.map((p) => ({ ...p, date: dates.get(p.transactionId)! }));
  const voids = ledger.transactions.flatMap((t) =>
    t.reversedTransactionId &&
    ledger.paymentLinks.some((l) => l.loanPaymentId && l.transactionId === t.reversedTransactionId)
      ? [{ from: dates.get(t.reversedTransactionId)!, to: t.occurredOn }]
      : [],
  );
  return { ledger, entries, removed, postings, voids };
}
function termsFor(e: Entry, f: FormData, today: string): Contract {
  const src = e.source;
  if (!src || src.history.status !== 'ready' || !f.has(e.id + 'ok'))
    throw Error('Подтвердите параметры и историю кредита');
  const scheme = String(f.get(e.id + 'scheme'));
  const selected: ExplicitLoanTermsSelection = {
    agreementConfirmed: true,
    openingBalanceDateConfirmed: true,
    firstDueDate: String(f.get(e.id + 'due')),
    dueDayAnchor: src.snapshot.dueDay,
    annualRateMicroPercent: e.rate * 10000,
    dayCount: f.get(e.id + 'day') as ExplicitLoanTermsSelection['dayCount'],
    rounding: f.get(e.id + 'round') as ExplicitLoanTermsSelection['rounding'],
    scheduleType: scheme === 'fixed' ? 'annuity' : 'differentiated',
    installmentBasis: scheme === 'fixed' ? 'fixed-contractual' : 'recalculate',
  };
  const terms = prepareLegacyLoanPreview(src.snapshot, selected).terms;
  if (!terms || terms.firstDueDate <= src.snapshot.asOfDate || src.asOfDate !== today)
    throw Error('Уточните первую дату платежа');
  const facts = src.history.facts.map((v) => ({
    id: v.id,
    kind: f.get(e.id + v.id) as 'regular' | 'extra',
  }));
  replayConfirmedServerLoan(src, selected, true, facts);
  return {
    id: e.id,
    name: e.name,
    terms,
    events: src.history.facts.map((v, i) => ({
      type: 'payment',
      id: v.id,
      date: v.date,
      amountCents: v.amountCents,
      paymentKind: facts[i]!.kind,
      ...(facts[i]!.kind === 'extra'
        ? { strategy: v.strategy === 'amount' ? 'reduce-payment' : 'shorten-term' }
        : {}),
    })),
  };
}
function Terms({ e, capital }: { e: Entry; capital: boolean }) {
  const [active, set] = useState(true);
  const src = e.source;
  return (
    <fieldset style={{ minWidth: 0 }}>
      <legend>{e.name}</legend>
      {!capital && (
        <label>
          <input
            name={e.id}
            type="checkbox"
            checked={active}
            onChange={(ev) => set(ev.target.checked)}
          />{' '}
          Участвует
        </label>
      )}
      {active &&
        (!src || src.history.status !== 'ready' ? (
          <p>
            Неполные условия или неоднозначный порядок платежей.{' '}
            {capital ? 'Долг не подтверждён.' : 'Исключите этот кредит для сравнения остальных.'}
          </p>
        ) : (
          <>
            <p>
              {money(src.snapshot.openingCents)} на {src.snapshot.asOfDate} · {e.rate / 100}% ·{' '}
              {src.snapshot.termMonths} мес. · платёж {money(src.snapshot.paymentCents)} ·{' '}
              {src.snapshot.dueDay}-го числа
            </p>
            <div className="p4-grid">
              <label>
                Первый платёж после начальной даты
                <input name={e.id + 'due'} required type="date" />
              </label>
              <label>
                Начисление процентов
                <select name={e.id + 'day'} required defaultValue="">
                  <option value="">Выберите</option>
                  {['ACT/365F', 'ACT/360', 'ACT/ACT-ISDA', '30E/360'].map((d) => (
                    <option key={d}>{d}</option>
                  ))}
                </select>
              </label>
              <label>
                Округление
                <select name={e.id + 'round'} required defaultValue="">
                  <option value="">Выберите</option>
                  <option value="HALF_UP">Половина вверх</option>
                  <option value="HALF_EVEN">К ближайшему чётному</option>
                </select>
              </label>
              <label>
                Платёж
                <select name={e.id + 'scheme'} required defaultValue="">
                  <option value="">Выберите</option>
                  <option value="fixed">Фиксированный аннуитет</option>
                  <option value="diff">Дифференцированный</option>
                </select>
              </label>
            </div>
            {src.history.facts.map((v) => (
              <label key={v.id}>
                {v.date} · {money(v.amountCents)}
                <select required name={e.id + v.id} defaultValue="">
                  <option value="">Тип платежа</option>
                  {v.strategy === 'term' && <option value="regular">Обычный</option>}
                  <option value="extra">Досрочный</option>
                </select>
              </label>
            ))}
            <label>
              <input type="checkbox" required name={e.id + 'ok'} /> Подтверждаю начальный основной
              долг без просрочки, неизменные условия и полную историю платежей.
            </label>
            {!capital && (
              <label>
                Вручную, ₽ за взнос
                <input name={e.id + 'manual'} defaultValue="0" inputMode="decimal" required />
              </label>
            )}
          </>
        ))}
    </fieldset>
  );
}
function amount(v: FormDataEntryValue | null) {
  const s = String(v).trim().replace(',', '.');
  if (!/^\d{1,11}(\.\d{1,2})?$/.test(s))
    throw Error('Укажите сумму в рублях с точностью до копейки');
  const [a, b = ''] = s.split('.');
  return Number(a) * 100 + Number(b.padEnd(2, '0'));
}
type Rows = ReturnType<typeof comparePortfolio>;
function Results({ rows, left }: { rows: Rows; left: number }) {
  const base = rows[0]!;
  const candidates = rows.slice(1).filter((_, i) => !left || i < 3);
  const wins = (field: 'interest' | 'first' | 'last' | 'drop') => {
    const available = candidates.filter((r) => r[field] !== '');
    return (
      available
        .filter((r) => available.every((other) => r[field] <= other[field]))
        .map((r) => r.name)
        .join(' / ') || 'Нет снижения'
    );
  };
  const index = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
  const max = Math.max(1, ...rows.map((r) => Math.max(...r.history.map((h) => h.required))));
  return (
    <div>
      <h3>Основной долг · {money(base.principal)}</h3>
      <p>
        Не распределено вручную за взнос · {money(left)}{' '}
        {left > 0 && '· ручной вариант вне рейтинга'}
      </p>
      <div className="p4-scroll" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {[
                'Стратегия',
                'Все платежи',
                'Проценты',
                'Экономия',
                'Закрытие',
                'Выигрыш, мес.',
              ].map((x) => (
                <th key={x}>{x}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <th>{r.name}</th>
                <td>{money(r.total)}</td>
                <td>{money(r.interest)}</td>
                <td>{money(base.interest - r.interest)}</td>
                <td>{r.last}</td>
                <td>{index(base.last) - index(r.last)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>Среди досрочных вариантов</p>
      <ul>
        <li>Меньше процентов · {wins('interest')}</li>
        <li>Первое закрытие · {wins('first')}</li>
        <li>Все кредиты · {wins('last')}</li>
        <li>Первое снижение обязательного платежа · {wins('drop')}</li>
      </ul>
      {rows.map((r) => (
        <details key={r.name}>
          <summary>{r.name} · нагрузка и отток</summary>
          <p>{r.order.map((c) => c.name + ' ' + c.date).join(' → ')}</p>
          <p>
            Экономия · {money(base.interest)} − {money(r.interest)} ={' '}
            {money(base.interest - r.interest)}
          </p>
          <div className="p4-scroll" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  {['Месяц', 'Минимум', 'Отток', 'Высвободится', 'Досрочно по порядку ввода'].map(
                    (x) => (
                      <th key={x}>{x}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {r.history.map((h) => (
                  <tr key={h.date}>
                    <td>{h.date.slice(0, 7)}</td>
                    <td>
                      {money(h.required)}
                      <i className="p4-meter" style={{ width: (100 * h.required) / max + '%' }} />
                    </td>
                    <td>{money(h.out)}</td>
                    <td>{money(h.released)}</td>
                    <td>{h.payments.map(money).join(' / ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}
    </div>
  );
}
function Capital({
  scope,
  data,
  today,
  contracts,
}: {
  scope: Props;
  data: ReturnType<typeof read>;
  today: string;
  contracts: Contract[] | null;
}) {
  const fallback=useDaily(scope.actor,scope.daily?'':scope.profileId,scope.revision,true);
  const daily=scope.daily??fallback;
  const positions=daily.value?.positions;
  const ready=daily.value?.positionsReady;
  const coverage=useMemo(()=>{
    const rules=daily.value?.ruleset;
    if(!ready||!rules?.balances||!rules.opening)return null;
    try{
      const cashflow=readConfirmedCashflowLedger({schema_version:1,profile_id:scope.profileId,currency:'RUB',revision:scope.revision,entities:scope.entities,next_cursor:null},scope.profileId,scope.actor,{
        profileId:scope.profileId,revision:scope.revision,openingDate:rules.opening,
        accounts:Object.entries(rules.balances).map(([id,openingBalanceCents])=>({id,currency:'RUB',openingBalanceCents}))
      },today);
      const wallets=scope.entities.flatMap(e=>{
        if(e.kind!=='account')return [];
        const a=e.data as {archived_at:string|null;available_minor:number};
        return a.archived_at===null?[{id:e.id,available:a.available_minor}]:[];
      });
      const assignments=scope.entities.filter(e=>e.kind==='budget_assignment').map(e=>e.data as {transaction_id:string;category_id:string});
      return calculateCushion({cashflow},rules,daily,wallets,assignments,new Set(data.ledger.paymentLinks.filter(l=>l.loanPaymentId).map(l=>l.transactionId)));
    }catch{return null}
  },[ready,daily.value,scope.entities,scope.profileId,scope.revision,scope.actor,today,data]);
  const [selected,select]=useState<{id:string;version:number}|null>(null);
  const draftId=useRef('');
  const [limit,expand]=useState(20);
  const active=selectedAt(positions??[],today);
  const current=positions?.find(x=>x.id===selected?.id&&x.version===selected.version);
  const conflict=!!selected&&active.find(x=>x.id===selected.id)?.version!==selected.version;
  const [problem,message]=useState('');
  async function save(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const form=e.currentTarget;
    const f=new FormData(form);
    const value=(k:string)=>String(f.get(k)??'').trim();
    message('');
    try{
    const amount_minor=parseRubMinor(value('amount'));
    if(!Number.isSafeInteger(amount_minor)||amount_minor<0)throw Error();
    const position_type=current?.position_type??value('type');
    if(!scope.writable||conflict)return;
    if(!current&&!draftId.current)draftId.current=crypto.randomUUID();
    const ok=await daily.load({kind:'position',revision:scope.revision,independent:true,
    id:current?.id??draftId.current,version:current?.version??0,name:value('name'),
    effective:value('date'),position_type,amount_minor,liquid:position_type!=='Долг'&&f.has('liquid'),
    archived:!!current&&f.has('archive'),note:value('note')});
    if(ok){draftId.current='';form.reset();select(null);message('Запись сохранена')}
    }catch{message('Проверьте сумму и дату')}
  }
  const [count, set] = useState(12);
  const series = useMemo(() => {
    try {
      const history = capitalSeries(data.ledger.accounts, data.postings, today, count);
      const dates=[...new Set(scope.intervals??[])].sort();
      const checkpoints=capitalSeries(data.ledger.accounts,data.postings,today,dates.length,dates);
      const schedules = contracts?.map((c) => ({
        ...c,
        history: calculateLoan(c.terms, c.events, { mode: 'actual', asOfDate: today }).history,
      }));
      return [...history,...checkpoints].map((h) => {
        const gap = data.voids.some((v) => v.from <= h.date && v.to > h.date);
        const debts =
          !schedules || gap || data.removed || schedules.some((c) => c.terms.startDate > h.date)
            ? null
            : schedules.map((c) => ({
                name: c.name,
                value:
                  c.history.filter((x) => x.date <= h.date).at(-1)?.balanceCents ??
                  c.terms.principalCents,
              }));
        const balance=composition(positions??[],h.date,h.items,debts);
        return {...h,...balance,...(h.assets===null||(h.date!==today&&(!scope.opening||scope.opening>h.date))?{assets:null,net:null,debt:null,debts:null}:{})};
      });
    } catch {
      return [];
    }
  }, [data, today, contracts, count, positions,scope.opening,scope.intervals]);
  const points=series.slice(0,count);
  const markers=scope.intervals?.map(d=>series.slice(count).find(x=>x.date===d));

  const max = Math.max(1, ...points.map((h) => Math.abs(h.net ?? 0)));
  const diff = (a: number | null | undefined, b: number | null | undefined) =>
    a == null || b == null
      ? '—'
      : Number.isSafeInteger(b - a)
        ? (b > a ? '+' : '') + money(b - a)
        : '—';
  const fmt = (n: number | null) => (n === null ? '—' : money(n));
  return (
    <div className="fh-condition">
      <div className="fh-an-metrics">
      <div className="p4-box">Чистый капитал<h3>{ready?fmt(points.at(-1)?.net??null):'—'}</h3>Изменение за месяц · {ready?diff(points.at(-2)?.net,points.at(-1)?.net):'—'}</div>
      <div className="p4-box">Остаток долга<h3>{ready?fmt(points.at(-1)?.debt??null):'—'}</h3>Изменение за месяц · {ready?diff(points.at(-2)?.debt,points.at(-1)?.debt):'—'}</div>
      <div className="p4-box">Финансовая подушка<h3>{coverage?.months?.essential!=null?coverage.months.essential.toLocaleString('ru')+' мес.':'Нет оценки'}</h3>
      {coverage?.months&&<p>{money(coverage.sum)} / {money(Math.round(coverage.months.required/coverage.used))} в месяц · {coverage.months.start} - {coverage.months.end}{coverage.used!==(daily.value?.ruleset?.months??0)?' · предварительно':''}</p>}
      <button type="button" className="button-text" data-view="cashflow">Настроить в прогнозе</button></div>
      </div>
      {ready&&markers?.length===4&&<details><summary>Изменения за выбранные периоды</summary>{[0,2].map(i=><div key={i}>
      <b>{scope.intervals?.[i]} → {scope.intervals?.[i+1]}</b>
      <p>Долг на конец · {fmt(markers[i+1]?.debt??null)} · изменение {diff(markers[i]?.debt,markers[i+1]?.debt)}</p>
      <p>Капитал на конец · {fmt(markers[i+1]?.net??null)} · изменение {diff(markers[i]?.net,markers[i+1]?.net)}</p></div>)}От начального остатка на конец предыдущего дня. Прочерк означает нехватку истории.</details>}
      {!ready&&<p role="status">{daily.error??'Не все оценки доступны'} · показаны только счета и подтверждённые договоры. <button type="button" onClick={()=>void daily.load()}>Обновить</button></p>}
      <details>
      <summary>Имущество и другие долги · {active.length}</summary>
      <p>Оценки в текущем бюджете не создают операций. Не добавляйте вклады и кредиты, которые уже есть в счетах или договорах.</p>
      {active.map(x=><p key={x.id}><button type="button" className="button-text" onClick={()=>select({id:x.id,version:x.version})}>{x.name} · {money(x.amount_minor)}</button> · {x.position_type} · {x.effective} {x.liquid?'· ликвидный':''} {Date.parse(today)-Date.parse(x.effective)>365*86400000?'· проверьте оценку':''}</p>)}
      {ready&&scope.writable?<form key={selected?selected.id+':'+selected.version:'new'} onSubmit={save} className="p4-grid">
      <label>Название<input name="name" required maxLength={80} defaultValue={current?.name}/></label>
      <label>Тип<select name="type" defaultValue={current?.position_type} disabled={!!current}>{['Другое','Вклад','Инвестиции','Недвижимость','Автомобиль','Долг'].map(t=><option key={t}>{t}</option>)}</select></label>
      <label>Стоимость или остаток долга, ₽<input name="amount" required inputMode="decimal" defaultValue={current?String(current.amount_minor/100):''}/></label>
      <label>Дата оценки или выбытия<input name="date" required type="date" defaultValue={today} min={current?.effective} max={today}/></label>
      <label>Комментарий<input name="note" maxLength={300} defaultValue={current?.note}/></label>
      <label><input type="checkbox" name="liquid" defaultChecked={current?.liquid}/>Ликвидный актив</label>
      {current&&<label><input type="checkbox" name="archive"/>Архивировать с указанной даты</label>}
      <label><input type="checkbox" required/>Проверил, что объект не учтён дважды</label>
      <button className="button-primary" disabled={daily.busy||conflict}>{current?'Обновить оценку':'Добавить объект'}</button>
      {current&&<button type="button" onClick={()=>select(null)}>Отмена</button>}
      </form>:<p>Только просмотр</p>}<p role="status">{conflict?'Оценка изменена на другом устройстве. Скопируйте ввод и выберите актуальную версию.':daily.error||problem}</p>
      <details><summary>История переоценок</summary>{positions?.slice().sort((a,b)=>b.effective.localeCompare(a.effective)||b.version-a.version).slice(0,limit).map(x=><p key={x.id+':'+x.version}>{x.effective} · {x.name} · {x.archived?'Выбытие':money(x.amount_minor)} {x.note}</p>)}{(positions?.length??0)>limit&&<button type="button" onClick={()=>expand(limit+20)}>Ещё оценки</button>}</details>
      </details>
      <details><summary>История капитала и долга</summary>
      <label>
        Период
        <select aria-label="Глубина истории капитала" value={count} onChange={(e) => set(+e.target.value)}>
          {[3, 6, 12, 24, 36].map((n) => (
            <option key={n} value={n}>
              {n} мес.
            </option>
          ))}
        </select>
      </label>
      <p>
        На {today} · {fmt(points.at(-1)?.net ?? null)}. Изменение за период ·{' '}
        {diff(points[0]?.net, points.at(-1)?.net)}
      </p>
      <p>
        Счета и имущество минус долги. Резервы и цели входят в счета. Без будущих процентов. Прочерк
        означает, что нет подтверждённого остатка на дату.
      </p>
      {data.removed && <p>В истории есть удалённый договор. Его долг нельзя восстановить.</p>}
      <div className="p4-scroll" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {['Дата', 'Активы', 'Долг', 'Капитал', 'Изменение'].map((x) => (
                <th key={x}>{x}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {points.map((h, i) => (
              <tr key={h.date}>
                <td>{h.date}</td>
                <td>{fmt(h.assets)}</td>
                <td>{fmt(h.debt)}</td>
                <td>{fmt(h.net)}</td>
                <td>{diff(points[i - 1]?.net, h.net)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {points.map((h) => (
        <details key={h.date}>
          <summary>
            {h.date} · {fmt(h.net)}
            {h.net !== null && (
              <div className="p4-bar">
                <i
                  style={{
                    marginLeft: 50 + (Math.min(0, h.net) * 49) / max + '%',
                    width: (49 * Math.abs(h.net)) / max + '%',
                  }}
                />
              </div>
            )}
          </summary>
          {h.assets === null
            ? 'Нет подтверждения начальных остатков счетов'
            : h.items.map((x) => x.name + ' ' + money(x.value)).join(' · ')}
          <p>
            Основной долг ·{' '}
            {h.debts === null
              ? 'не хватает подтверждённой истории договоров'
              : h.debts.map((x) => x.name + ' ' + money(x.value)).join(' · ') || 'нет кредитов'}
          </p>
        </details>
      ))}
    </details></div>
  );
}
export function LoanStudy(p: Props) {
  const data = useMemo(() => {
    try {
      return read(p);
    } catch {
      return null;
    }
  }, [p.entities, p.revision, p.profileId, p.actor, p.today]);
  const [result, set] = useState<{ rows: Rows; left: number } | null>(null);
  const [contracts, confirm] = useState<Contract[] | null>(null);
  const [error, warn] = useState('');
  const running = useRef<AbortController | null>(null);
  const [busy, mark] = useState(false);
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [],
  );
  function reset() {
    running.current?.abort();
    mark(false);
    set(null);
    confirm(null);
    warn('');
  }
  async function submit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    reset();
    if (!data) return;
    try {
      const f = new FormData(ev.currentTarget);
      const loans = data.entries
        .filter((e) => p.capital || f.has(e.id))
        .map((e) => termsFor(e, f, p.today));
      if (p.capital) {
        confirm(loans);
        return;
      }
      const manual = loans.map((c) => amount(f.get(c.id + 'manual')));
      const extra = amount(f.get('extra'));
      const job = new AbortController();
      running.current = job;
      mark(true);
      const rows = await compareResponsive(
        loans,
        {
          today: p.today,
          start: String(f.get('start')),
          extra,
          manual,
          once: f.has('once'),
          reuse: f.has('reuse'),
        },
        job.signal,
      );
      if (!rows || job.signal.aborted) return;
      mark(false);
      set({ rows, left: extra - sum(manual) });
    } catch (e) {
      mark(false);
      warn(
        e instanceof Error && /^[А-ЯЁ]/.test(e.message)
          ? e.message
          : 'Проверьте договорные параметры, суммы и даты платежей. Сравнение недоступно.',
      );
    }
  }
  return (
    <section className="surface">
      <h2>{p.capital ? 'Чистый капитал' : 'Сравнение стратегий'}</h2>
      <div className="p4-box">
        {!data ? (
          <p>Не удалось проверить снимок.</p>
        ) : (
          <>
            {p.capital && (
              <Capital scope={p}
                data={data}
                today={p.today}
                contracts={data.entries.length ? contracts : []}
              />
            )}
            {!data.entries.length ? (
              !p.capital && <p>Нет кредитов для сравнения</p>
            ) : (
              <details open={!p.capital}>
                <summary>{p.capital ? 'Подтвердить историю долга' : 'Условия расчёта'}</summary>
                <form onSubmit={submit} onChange={reset}>
                  {!p.capital && (
                    <>
                      <p>
                        Ориентировочно на {p.today}. Сверки с банком нет. Без комиссий. Реальные
                        платежи и бюджет не меняются.
                      </p>
                      <label>
                        Дополнительно, ₽
                        <input required name="extra" inputMode="decimal" defaultValue="0" />
                      </label>
                      <label>
                        Начать после обязательных платежей, не ранее
                        <input required type="date" name="start" min={p.today} />
                      </label>
                      <label>
                        <input type="checkbox" name="once" /> Однократно вместо ежемесячного взноса
                      </label>
                      <label>
                        <input type="checkbox" name="reuse" defaultChecked /> Перенаправлять
                        высвободившуюся часть исходного минимума
                      </label>
                      <p>
                        Сокращение срока. Взнос после последнего обязательного платежа месяца. При
                        ручном распределении свободный минимум и излишек сверх долга идут на
                        наибольшую ставку.
                      </p>
                    </>
                  )}
                  {data.entries.map((e) => (
                    <Terms key={e.id} e={e} capital={!!p.capital} />
                  ))}
                  {busy && <p role="status">Сравниваем графики…</p>}
                  <button disabled={busy} className="button-primary" type="submit">
                    {p.capital ? 'Пересчитать капитал' : 'Сравнить стратегии'}
                  </button>
                </form>
              </details>
            )}
            {error && <p role="alert">{error}</p>}
            {result && <Results {...result} />}
          </>
        )}
      </div>
    </section>
  );
}
