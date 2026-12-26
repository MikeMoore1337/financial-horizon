import {useDaily} from '../DailyTemplates';
import {warnings,ratio,shareDifference} from '../../domain/analytics/condition.ts';
import {addMonthsAnchored} from '../../domain/cashflow/calendar.ts';
import { contributions } from '../../domain/analytics/insights.ts';
import './insights.css';
import { useState, useMemo,useEffect } from 'react';
import { DailyJournal,journalRows } from '../DailyJournal';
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
    (a > 0 && b >= 0
      ? ' · ' +
        (n > 0 ? '+' : '') +
        ratio(n,a)?.toLocaleString('ru', { maximumFractionDigits: 2 }) +
        '%'
      : '')
  );
}
export function MonthCompare({ source: s, today,periods }: { source: Props; today: string; periods?:(dates:string[])=>void }) {
  const max = today.slice(0, 7);
  const [a, A] = useState(() =>
    new Date(Date.parse(max + '-01') - 86400000).toISOString().slice(0, 7),
  );
  const [b, B] = useState(max);
  const [base, setBase] = useState(false);
  const [category, C] = useState('');
  const [range,R]=useState('months');
  const fallback=useDaily(s.actor,s.daily?'':s.profileId,s.revision);
  const preferences=s.daily??fallback;
  const [local,setLocal]=useState<{hidden:string[],muted:boolean}>({hidden:[],muted:false});
  const settings=preferences.value?.signals;
  const ignored=(s.writable?settings?.hidden:local.hidden)??[];
  const off=(s.writable?settings?.muted:local.muted)??false;
  function save(hidden:string[],muted:boolean){
    if(!s.writable){setLocal({hidden,muted});return}
    void preferences.load({kind:'signals',revision:s.revision,version:settings?.version??0,hidden:hidden.slice(-100),muted});
  }
  const ignore=(keys:string[])=>save(keys,off);
  const mute=(flag:boolean)=>save(ignored,flag);
  const pairKey=(a:string,b:string)=>[a,b].sort().join(':');
  const records=useMemo(()=>journalRows([...s.entities]),[s.entities]);
  const analysis=useMemo(()=>warnings(records.filter(r=>!s.parts?.[r.id]&&!r.related&&(r.kind==='Расход'||(r.kind==='Оплата'&&r.source?.kind==='obligation'))&&r.amount<0&&r.parts.length===1).map(r=>({
    id:r.id,date:r.date,amount:-r.amount,note:r.note||r.title,...(r.source?.kind==='obligation'?{series:r.source.id}:{}),category:r.categoryId??'',account:r.parts[0]!.account_id
  })),today),[records,today,s.parts]);
  const pair = useMemo(() => {
    if ((range==='months'&&(!a || !b || a >= b || b > max)) || s.blocked) return null;
    try {
      const partial = range==='months'&&end(b) > today;
      const first=max+'-01';
      function bounds(m:string,prev:boolean){
        if(range==='quarter'){
          const from=addMonthsAnchored(first,prev?-6:-3);
          const to=end(addMonthsAnchored(from,2).slice(0,7));
          return {from,to};
        }
        if(range==='year'){
          const to=prev?addMonthsAnchored(today,-12):today;
          return {from:to.slice(0,4)+'-01-01',to};
        }
        return {from:m+'-01',to:partial?m+'-'+day:end(m)};
      }
      const day = [today, end(a||max), end(b||max)].map((x) => x.slice(8)).sort()[0];
      const get = (m: string,prev:boolean) =>
        buildServerAnalyticsReport({
          parts: s.parts,
          expectedProfileId: s.profileId,
          verifiedActorUserId: s.actor,
          ...bounds(m,prev),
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
      const left = get(a,true),
        right = get(b,false);
      return { left, right, partial, day, changes: contributions(left.report, right.report) };
    } catch {
      return null;
    }
  }, [s, a, b, max, today,range]);
  const dates=pair?[pair.left,pair.right].flatMap(({report:{period}})=>[new Date(Date.parse(period.from)-86400000).toISOString().slice(0,10),period.to]).join(','):'';
  useEffect(()=>{periods?.(dates?dates.split(','):[])},[dates,periods]);
  const fields = (
    <div className="header-tools">
      <label>Интервал<select value={range} onChange={e=>{R(e.target.value);C('')}}>
      <option value="months">По месяцам</option><option value="quarter">Последние три завершённых месяца</option><option value="year">С начала года</option></select></label>
      {range==='months'&&<><label>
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
      </label></>}
    </div>
  );
  if (!pair)
    return (
      <section className="surface fh-condition">
        {fields}
        <p role="status">
          {range==='months'&&(!a || !b || a >= b || b > max)
            ? 'Выберите два месяца по порядку до текущего включительно'
            : 'Не удалось получить подтверждённые данные'}
        </p>
      </section>
    );
  const { left, right, partial, day } = pair;
  const reports = [left, right];
  const incomplete=reports.map(({report})=>!s.opening||s.opening>report.period.from);
  const loanIds=new Set(s.entities.filter(e=>e.kind==='transaction'&&(e.data as {payment_link?:{loan_payment_id?:string}}).payment_link?.loan_payment_id).map(e=>e.id));
  const credit=reports.map(({report})=>s.entities.some(e=>{
    if(e.kind!=='transaction')return false;
    const tx=e.data as {occurred_on:string;reversed_transaction_id?:string};
    if(tx.occurred_on<report.period.from||tx.occurred_on>report.period.to)return false;
    return loanIds.has(e.id)||!!tx.reversed_transaction_id&&loanIds.has(tx.reversed_transaction_id)
  }));
  const values = (key: 'incomeMinor' | 'expenseMinor' | 'netMinor') =>
    reports.map((x,i) => (x.report.totals.hasActual && !(credit[i]&&key==='expenseMinor') ? x.report.totals[key] : null));
  const [x, y] = values('netMinor');
  const labels=reports.map(({report})=>report.period.from+' - '+report.period.to);
  const savings=reports.map(({report},i)=>incomplete[i]||credit[i]||!report.totals.hasActual?null:report.totals.netMinor);
  const pp=savings[0]!=null&&savings[1]!=null?shareDifference(savings[0],left.report.totals.incomeMinor,savings[1],right.report.totals.incomeMinor):null;
  const rates=savings.map((v,i)=>v===null?null:ratio(v,reports[i]!.report.totals.incomeMinor));
  const scale = Math.max(1, Math.abs(x ?? 0), Math.abs(y ?? 0));
  const { rows } = pair.changes;
  const maxChange = Math.max(1, Math.abs(rows[0]?.change ?? 0));
  const period = (base ? left : right).report.period;
  const facts = rows.filter((r) => r.change !== 0).slice(0, 3);
  const growth=savings[0]!=null&&savings[1]!=null&&Number.isSafeInteger(savings[1]-savings[0])?savings[1]-savings[0]:null;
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
        <b>{incomplete.some(Boolean)?'Неполная история':delta(first,last)}</b>
      </div>
    );
  }
  return (
    <section className="surface fh-condition">
      <div className="fh-condition-intro">
        <span>{labels.join(' → ')}</span>
        <h2>{growth===null?'Что изменилось в финансах':growth===0?'Сбережения не изменились':'Сбережения '+(growth>0?'выросли':'снизились')+' на '+money(Math.abs(growth))}</h2>
        <p>{range==='months'?(partial?'Неполный месяц · сравниваем дни с 1 по '+day:'Два полных месяца'):range==='year'?'С начала года':'Три завершённых месяца'} · Только факт</p>
      </div>
      <details><summary>Сравнение месяцев · изменить периоды</summary>{fields}</details>
      {incomplete.some(Boolean)&&<p role="status">Начало учёта не подтверждено для всего интервала. Показаны только операции журнала, оценка сбережений ограничена.</p>}
      {credit.some(Boolean)&&<p>Кредитный платёж входит в денежный поток. Без подтверждённой разбивки тела и процентов расходы и сбережения за этот период не рассчитаны.</p>}
      {row('Доходы',values('incomeMinor'))}{row('Расходы',values('expenseMinor'))}
      {row('Сбережения',savings)}
      <p>Доля сбережений · {rates.map(v=>v===null?'нет оценки':v.toLocaleString('ru')+'%').join(' → ')}
      {pp!==null?' · '+pp.toLocaleString('ru')+' п.п.':''}</p>
      <small>Сбережения = фактические доходы минус расходы.</small>
      <details><summary>Расшифровка расходов и графики</summary>
      {credit.some(Boolean)||incomplete.some(Boolean)?<div>
      <h3>Изменение расходов</h3><p>Нет сопоставимых данных. Проверьте дату начала учёта и состав кредитных платежей.</p>
      </div>:<div className="p4-grid">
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
              {!partial && range==='months' &&
                r.id &&
                reports.map((rep, i) => {
                  const q = rep.budgetComparison.months[0]?.categoryBudgets.find(
                    (v) => v.categoryId === r.id,
                  );
                  return (
                    <small key={i}>
                      {labels[i]} ·{' '}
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
      </div>}
      <h3>Чистый денежный поток</h3>
      <strong className="amount-medium">{y == null ? 'Нет данных' : money(y)}</strong> ·{' '}
      {!incomplete.some(Boolean)&&delta(x, y)}
      {[x, y].map((n, i) => (
        <div key={i}>
          {labels[i]} · {n == null ? 'Нет данных' : money(n)}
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
              <th>{labels[0]}</th>
              <th>{labels[1]}</th>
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
                  <td>{incomplete.some(Boolean)?'—':delta(l,r)}</td>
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
      {partial || range!=='months' ? (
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
      </details>
      <details><summary>Проверить списания · {today.slice(0,7)}</summary>
      <p>Сигналы не меняют журнал. {s.writable?'Решения сохраняются в текущем бюджете для вашего профиля.':'Только просмотр. Настройки действуют до выхода из отчёта.'}</p>
      {preferences.error&&<p role="alert">{preferences.error}<button type="button" onClick={()=>void preferences.load()}>Обновить</button></p>}
      <label><input type="checkbox" checked={off} onChange={()=>mute(!off)}/>Скрыть анализ</label>
      {!off&&<>
      <p>Дни 1-{analysis.day}, месяцы {analysis.months.join(', ')}. Сравниваем с медианой трёх месяцев при наличии трёх покупок в каждом. Порог +30% и +1 000 ₽.</p>
      {analysis.unusual.filter(x=>!ignored.includes(x.row.id)).slice(0,10).map(({row:r,title,base,threshold,sample})=><details key={r.id}>
        <summary>{title} · {r.note||r.date} · {money(base)} → {money(r.amount)} (+{ratio(r.amount-base,base)}%)</summary>
        <p>{r.date} · +{money(r.amount-base)} · порог {threshold}. Сравнение с медианой {sample.length} операций.</p>
        {sample.slice(0,20).map(x=><p key={x.id}>{x.date} · {x.note} · {money(x.amount)}</p>)}
        <button type="button" onClick={()=>ignore([...ignored,r.id])}>Скрыть</button></details>)}
      {analysis.signals.filter(v=>!ignored.includes(v.category+':'+today.slice(0,7))).map(v=><details key={v.category}><summary>{right.categories.find(x=>x.id===v.category)?.name} · {money(v.base)} → {money(v.current)} · +{money(v.change)} (+{ratio(v.change,v.base)}%)</summary>
      {v.frequency>0&&<p>Покупок больше обычного на {v.frequency}</p>}{v.rows.slice(0,50).map(r=><p key={r.id}>{r.date} · {r.note} · {money(r.amount)}</p>)}
      <button type="button" onClick={()=>ignore([...ignored,v.category+':'+today.slice(0,7)])}>Это нормально</button></details>)}
      {analysis.pairs.filter(([u,v])=>!ignored.includes(pairKey(u.id,v.id))).slice(0,20).map(([u,v])=><details key={v.id}>
      <summary>Похожие списания · {v.date} · {money(v.amount)}</summary>
      <p>Совпали счёт, дата, категория, сумма и описание. Проверьте обе записи в журнале.</p>
      {[u,v].map(r=><p key={r.id}>{r.note} · {money(r.amount)} · запись …{r.id.slice(-6)} {s.writable&&<button type="button" className="button-text" onClick={()=>window.dispatchEvent(new CustomEvent('fh-quick',{detail:{source:r.id,revision:s.revision,edit:true,favorite:false}}))}>Редактировать</button>}</p>)}
      <button type="button" onClick={()=>ignore([...ignored,pairKey(u.id,v.id)])}>Разные покупки</button></details>)}
      {!analysis.unusual.length&&!analysis.signals.length&&!analysis.pairs.length&&<p>Нет сигналов или недостаточно данных.</p>}
      {!!ignored.length&&<button type="button" onClick={()=>ignore([])}>Вернуть скрытые</button>}</>}
      </details>
      {category && (
        <>
          <button type="button" className="button-secondary" onClick={() => C('')}>
            Закрыть журнал
          </button>
          <button type="button" className="button-text" onClick={() => setBase(!base)}>
            Показать {base ? labels[1] : labels[0]}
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
