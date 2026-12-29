import { CategoryBreakdown } from '../MonthlyActivity';
import {exportBlocked} from '../Privacy';
import {LoanStudy} from './LoanStudy'
import { MonthCompare } from './MonthCompare';
/** #41, owner-approved B: read-only reporting over the selected finance scope. */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Icon } from '../Calendar';
import { buildServerAnalyticsReport } from '../../domain/analytics/server-report.ts';
import { buildGuestAnalyticsReport } from '../../domain/analytics/guest.mjs';
import { analyticsServerAsOf } from '../../domain/analytics/history.ts';
import { buildAnalyticsTextAlternatives, formatKopecks } from '../../domain/analytics/text-alternatives.ts';
import { exportAnalyticsCsv } from '../../domain/analytics/csv.ts';
import type { AnalyticsReport, AnalyticsSnapshot, AnalyticsTransaction, ChangeSummary } from '../../domain/analytics/types.ts';
import { horizons, presetPeriod, summarizeAnalyticsBudgets, validatePeriod, type AnalyticsPeriod, type Horizon } from './analytics-view-model.ts';
import './analytics.css';

type Entity = {id:string; kind:string; entity_revision:number; data:unknown};
export type ReportPosition={scope:string;section:number;horizon:Horizon;offset:number;custom:AnalyticsPeriod|null};
export type AnalyticsWorkspaceProps = {asOfDate:string;canExport?:boolean;position?:React.RefObject<ReportPosition|null>} & (
  {mode:'guest';guestState:unknown} |
  {mode:'account';writable?:boolean;opening?:string|null;daily?:ReturnType<typeof import('../DailyTemplates').useDaily>;parts?:import('../../domain/portions').Parts;profileId:string;actor:string;revision:number;entities:readonly Entity[];
    serverAt:string|null;stale:boolean;blocked:boolean;onRefresh:()=>void}
);
type ReportData = ReturnType<typeof buildServerAnalyticsReport> & {guestExpenses?:readonly AnalyticsTransaction[]};
const money = formatKopecks;
const labelMonth = (m:string) => new Intl.DateTimeFormat('ru-RU',{month:'short',year:'2-digit',timeZone:'UTC'})
  .format(new Date(m+'-01T00:00:00Z'));
const labelDate = (d:string) => d.slice(8,10)+'.'+d.slice(5,7)+'.'+d.slice(0,4);
const percent = (v:number|null) => v===null?'Нет данных':new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(v)+'%';
const signed = (v:number) => (v>0?'+':'')+money(v);
const changeLabel = (v:ChangeSummary) => signed(v.deltaMinor)+' · '+(v.changeBps===null?'Нет базы':(v.changeBps>0?'+':'')+percent(v.changeBps/100));
function Panel({title,subtitle,children,id}:{title:string;subtitle?:string;children:ReactNode;id?:string}) {
  return <section className="surface fh-an-panel" id={id}>
    <h2>{title}</h2>{subtitle&&<p className="fh-an-sub">{subtitle}</p>}{children}
  </section>;
}
function Metric({title,value,change,net=false,maximum}:{maximum?:number;title:string;value:number|null;change?:ChangeSummary;net?:boolean}) {
  return <div className="surface fh-an-metric"><span>{title}</span>
    <strong className={net&&value!==null?(value<0?'neg':'pos'):undefined}>{money(value)}</strong>
    {maximum!==undefined && value!==null && <progress aria-label={title+" · величина"} max={maximum} value={Math.abs(value)}/>}<small>{change?changeLabel(change)+' к пред. периоду':'Нет сопоставимой истории'}</small>
  </div>;
}
function Track({value,max}:{value:number;max:number}) {
  return <div className="fh-an-track" aria-hidden="true"><span style={{width:Math.max(0,Math.min(100,max>0?value/max*100:0))+'%'}}/></div>;
}

function CashChart({report}:{report:AnalyticsReport}) {
  const rows=report.charts.cashflow;
  if (!report.totals.hasActual) return <p className="fh-an-empty">Нет подтверждённых доходов и расходов за выбранный период.</p>;
  const values=rows.flatMap(r=>[r.incomeMinor,r.expenseMinor]).filter((v):v is number=>v!==null);
  const min=Math.min(0,...values),max=Math.max(0,...values);
  const range=max-min||1;
  const y=(v:number)=>18+(max-v)/range*142;
  const zero=y(0),w=480/rows.length,bar=Math.min(21,w/3);
  return <>
    <div className="fh-an-legend"><span><i className="income"/>Доходы</span><span><i className="expense"/>Расходы</span></div>
    <svg className="fh-an-chart" viewBox="0 0 560 205" aria-hidden="true" focusable="false">
      {[0,.25,.5,.75,1].map(t=>{
        const n=max-range*t;
        return <g key={t}><line x1="66" x2="546" y1={y(n)} y2={y(n)} className="fh-an-gridline"/>
          <text x="62" y={y(n)+4} textAnchor="end">{new Intl.NumberFormat('ru-RU',{notation:'compact',maximumFractionDigits:1}).format(n/100)}</text></g>;
      })}
      <line x1="66" x2="546" y1={zero} y2={zero} className="fh-an-zero"/>
      {rows.map((row,i)=>{
        const cx=66+w*(i+.5);
        return <g key={row.month}>
          {row.incomeMinor===null?<text x={cx} y="90" textAnchor="middle">—</text>:
            <rect x={cx-bar-2} y={Math.min(zero,y(row.incomeMinor))} width={bar} height={Math.max(1,Math.abs(zero-y(row.incomeMinor)))} rx="2" className="fh-an-income"/>}
          {row.expenseMinor!==null&&<rect x={cx+2} y={Math.min(zero,y(row.expenseMinor))} width={bar} height={Math.max(1,Math.abs(zero-y(row.expenseMinor)))} rx="2" className="fh-an-expense"/>}
          <text x={cx} y="184" textAnchor="middle">{row.month.slice(5)+'.'+row.month.slice(2,4)}</text>
        </g>;
      })}
    </svg>
    <p className="fh-an-note">Суммы в рублях. Отрицательные расходы отражают компенсации; прочерк — отсутствие подтверждённых операций.</p>
    <a className="fh-an-link" href="#fh-an-months">Данные таблицей ↓</a>
  </>;
}

function BalanceChart({title,points}:{title:string;points:readonly AnalyticsSnapshot[]}) {
  const last=points.at(-1);
  const max=Math.max(1,...points.map(p=>p.balanceMinor));
  const coordinates=points.map((p,i)=>[points.length===1?60:4+i*112/(points.length-1),29-p.balanceMinor/max*25]);
  return <div className="fh-an-balance"><span className="fh-an-sub">{title}</span><strong>{money(last?.balanceMinor??null)}</strong>
    {last?<><svg viewBox="0 0 120 34" className="fh-an-spark" aria-hidden="true" focusable="false">
      {coordinates.map((p,i)=><circle key={i} cx={p[0]} cy={p[1]} r="2" className="fh-an-dot"/>)}
      {coordinates.length>1&&<polyline points={coordinates.map(p=>p.join(',')).join(' ')} className="fh-an-trend"/>}
    </svg><small>На {labelDate(last.date)}{points.length>1?' · '+signed(last.balanceMinor-points[0]!.balanceMinor)+' за период':''}</small>
    <details><summary>Данные таблицей</summary><dl className="fh-an-pairs">{points.map(p=><div key={p.date}><dt>{labelDate(p.date)}</dt><dd>{money(p.balanceMinor)}</dd></div>)}</dl></details>
    </>:<small>Нет подтверждённой истории</small>}
  </div>;
}

function CategoryPanel({report,detail,initial='expense',focused=false}:{report:AnalyticsReport;detail?:ReactNode;initial?:'income'|'expense';focused?:boolean}) {
  const [direction,setDirection]=useState<'expense'|'income'>(initial);
  const rows=report.categories.filter(c=>c.hasActual&&(direction==='income'?c.incomeMinor!==0:c.expenseMinor!==0))
    .map(c=>({id:c.categoryId,name:c.name,archived:c.archived,amount:direction==='income'?c.incomeMinor:c.expenseMinor,share:direction==='expense'?c.expenseShareBps:null}))
    .sort((a,b)=>b.amount-a.amount);
  const single=direction==='expense'&&rows.filter(c=>c.amount>0).length===1;
  const max=Math.max(1,...rows.map(c=>Math.abs(c.amount)));
  return <Panel title="Категории расходов и доходов" subtitle={single&&rows.length===1?'':'Категорий · '+rows.length+' / '+money(report.totals.hasActual?(direction==='expense'?report.totals.expenseMinor:report.totals.incomeMinor):null)}>
    {!focused&&<div className="fh-an-segment fh-an-direction" role="group" aria-label="Вид операций">
      <button type="button" aria-pressed={direction==='expense'} onClick={()=>setDirection('expense')}>Расходы</button>
      <button type="button" aria-pressed={direction==='income'} onClick={()=>setDirection('income')}>Доходы</button>
    </div>}
    {direction==='expense'&&detail}
    {!rows.length?<p className="fh-an-empty">Нет подтверждённых сумм по категориям.</p>:
      <div className="fh-an-categories">{rows.filter(c=>!single||c.amount<0).map(c=><div className="fh-an-category" key={c.id??'uncategorized'}>
        <span>{c.name}{c.archived?' (архив)':''}</span><b>{money(c.amount)}{c.share!==null?' · '+percent(c.share/100):''}</b>
        <Track value={Math.abs(c.amount)} max={max}/>
      </div>)}</div>}
    {direction==='expense'&&!single&&<p className="fh-an-note">Доли — по положительным итогам. Возвраты со знаком минус.</p>}
  </Panel>;
}
function BudgetPanel({data}:{data:ReportData}) {
  const b=summarizeAnalyticsBudgets(data.budgetComparison);
  return <Panel title="План / факт по бюджетам" subtitle={'Полных месяцев в отчёте · '+b.months+' из '+b.selectedMonths}>
    <div className="fh-an-budgetline"><strong>{money(b.spent)}</strong><span className="fh-an-sub">{b.limit===null?(b.months?'Нет полного общего лимита':'Нет сопоставимых месяцев'):'из '+money(b.limit)}</span></div>
    {b.limit!==null&&b.limit>0&&b.spent!==null&&<Track value={b.spent} max={b.limit}/>}
    <div className="fh-an-budgetline fh-an-note"><span>Исполнение: {percent(b.percent)}</span><span className={b.remaining!==null&&b.remaining<0?'neg':'pos'}>{b.remaining===null?'Остаток неизвестен':(b.remaining<0?'Перерасход ':'Осталось ')+money(Math.abs(b.remaining))}</span></div>
    <div className="fh-an-mini"><div><span>Перерасход категорий</span><strong className={b.categoryOverrun?'neg':undefined}>{money(b.categoryOverrun)}</strong></div>
      <div><span>Категории с лимитом</span><strong>{b.months?b.categories.length:'Нет данных'}</strong></div></div>
    {b.planned!==null&&<p className="fh-an-note">По плану событий · {money(b.planned)}</p>}
    <details>
      <summary>Как сравниваем</summary>
      <p className="fh-an-note">Сравниваем только полные месяцы. Возвраты учитываем по правилам бюджета.</p>
      <p className="fh-an-note">{b.planned===null?'Нет данных о запланированных событиях. ':'Суммы событий и лимиты могут отличаться. '}Лимит задаётся в бюджетах.</p>
    </details>
  </Panel>;
}
function Details({data}:{data:ReportData}) {
  const {report,budgetComparison}=data;
  const text=buildAnalyticsTextAlternatives(report);
  const b=summarizeAnalyticsBudgets(budgetComparison);
  const names=new Map(data.categories.map(c=>[c.id,c.name]));
  return <>
    <Panel title="Помесячная детализация" subtitle="Текстовая альтернатива диаграммы" id="fh-an-months">
      <div className="fh-an-table-wrap"><table className="fh-an-table"><caption className="fh-an-sr">Подтверждённый денежный поток</caption>
        <thead><tr><th scope="col">Месяц</th><th scope="col">Доходы</th><th scope="col">Расходы</th><th scope="col">Поток</th></tr></thead>
        <tbody>{text.cashflow.rows.map(row=><tr key={row.month}><th scope="row">{labelMonth(row.month)}</th><td>{row.income}</td><td>{row.expense}</td><td>{row.result}</td></tr>)}</tbody>
      </table></div>
    </Panel>
    <Panel title="Бюджеты по категориям" subtitle="Действующие лимиты в полных месяцах выбранного периода">
      {!b.categories.length?<p className="fh-an-empty">Нет сопоставимых лимитов по категориям.</p>:
        <div className="fh-an-table-wrap"><table className="fh-an-table"><caption className="fh-an-sr">Исполнение бюджетов по категориям</caption><thead><tr><th scope="col">Категория</th><th scope="col">Лимит</th><th scope="col">Факт</th><th scope="col">Остаток</th></tr></thead>
          <tbody>{b.categories.map(c=><tr key={c.categoryId}><th scope="row">{names.get(c.categoryId)??'Неизвестная категория'}<small>{c.months} мес.</small></th><td>{money(c.limitMinor)}</td><td>{money(c.spentMinor)}</td><td className={c.remainingMinor<0?'neg':undefined}>{money(c.remainingMinor)}</td></tr>)}</tbody>
        </table></div>}
      <details><summary>План / факт по месяцам</summary><div className="fh-an-table-wrap"><table className="fh-an-table"><caption className="fh-an-sr">Месячные бюджетные лимиты</caption>
        <thead><tr><th scope="col">Месяц</th><th scope="col">Лимит</th><th scope="col">Факт</th><th scope="col">Статус</th></tr></thead>
        <tbody>{budgetComparison.months.map(m=><tr key={m.month}><th scope="row">{labelMonth(m.month)}</th><td>{money(m.limitMinor)}</td><td>{money(m.budgetSpentMinor)}</td><td>{m.status==='complete'?'Полный месяц':m.status==='partial'?'Неполный месяц':'Нет данных'}</td></tr>)}</tbody></table></div></details>
    </Panel>
  </>;
}

export function AnalyticsWorkspace(props:AnalyticsWorkspaceProps) {
  const observation=props.mode==='account'?analyticsServerAsOf({server_at:props.serverAt}):props.asOfDate;
  const asOf=observation&&observation<props.asOfDate?observation:props.asOfDate;
  const [intervals,setIntervals]=useState<string[]>([]);
  const scope=props.mode==='account'?props.actor+':'+props.profileId:'guest';
  const position=props.position;
  const previous=position?.current?.scope===scope?position.current:null;
  const [section,changeSection]=useState(previous?.section??0);
  const [horizon,setHorizon]=useState<Horizon>(previous?.horizon??3);
  const [offset,setOffset]=useState(previous?.offset??0);
  const [custom,setCustom]=useState<AnalyticsPeriod|null>(previous?.custom??null);
  useEffect(()=>{
    if(position)position.current={scope,section,horizon,offset,custom};
  },[position,scope,section,horizon,offset,custom]);
  const [error,setError]=useState('');
  const [exportError,setExportError]=useState('');
  const urls=useRef(new Set<string>());
  useEffect(()=>()=>{for(const url of urls.current)URL.revokeObjectURL(url);urls.current.clear();},[]);
  const calculation=useMemo(()=>{
    try {
      const period=validatePeriod(custom??presetPeriod(asOf,horizon,offset),asOf);
      if(props.mode==='account'&&props.blocked)return {period,data:null,message:'Дождитесь подтверждения синхронизации или разрешите конфликт. Неподтверждённые операции не включены в отчёт.'};
      const data:ReportData=props.mode==='guest'
        ? buildGuestAnalyticsReport(props.guestState,period.from,period.to,props.asOfDate) as unknown as ReportData
        : buildServerAnalyticsReport({parts:props.parts,expectedProfileId:props.profileId,verifiedActorUserId:props.actor,...period,
            raw:{schema_version:1,profile_id:props.profileId,currency:'RUB',revision:props.revision,
              entities:props.entities,next_cursor:null,server_at:props.serverAt}});
      return {period,data,message:null};
    } catch {
      return {period:null,data:null,message:'Не удалось подготовить отчёт. Проверьте период и целостность финансовых данных.'};
    }
  },[props,asOf,horizon,offset,custom]);
  const {data,period,message}=calculation;
  const active=period??presetPeriod(asOf,3);
  function changePeriod(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields=new FormData(event.currentTarget);
    try {
      setCustom(validatePeriod({from:String(fields.get('from')),to:String(fields.get('to'))},asOf));
      setError('');setExportError('');
    } catch {setError('Укажите корректные даты в пределах 12 календарных месяцев, не позже даты отчёта.');}
  }
  function choose(value:Horizon,nextOffset=0) {
    try {presetPeriod(asOf,value,nextOffset);setHorizon(value);setOffset(nextOffset);setCustom(null);setError('');setExportError('');}
    catch {setError('Достигнута граница доступного календаря.');}
  }
  function download() {
    if(props.canExport===false||exportBlocked())return;
    if(!data||!period||(props.mode==='account'&&props.blocked))return;
    try{
      const csv=exportAnalyticsCsv(data.report,{budget:data.budgetComparison,categories:data.categories});
      const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));urls.current.add(url);
      const link=document.createElement('a');link.href=url;link.download='finhorizon-analytics-'+period.from+'_'+period.to+'.csv';
      document.body.append(link);try{link.click();}finally{link.remove();}
      setTimeout(()=>{URL.revokeObjectURL(url);urls.current.delete(url);},1500);setExportError('');
    }catch{setExportError('Не удалось сформировать CSV.');}
  }
  const totals=data?.report.totals;
  const compare=data?.comparison.values;
  const detail=data&&<CategoryBreakdown guestExpenses={data.guestExpenses} canExport={props.canExport} key={[active.from,active.to,props.mode==='account'?props.revision:'guest'].join(':')} report={data.report} entities={props.mode==='account'?props.entities:undefined} parts={props.mode==='account'?props.parts:undefined} categories={data.categories}/>;
  const exportButton=props.canExport===false?null:<details className="report-actions"><summary>Действия отчёта</summary><button type="button" className={props.mode==='account'?'button-secondary':'button-primary'} aria-label="Экспортировать CSV" onClick={download} disabled={!data}><Icon name="download"/> Экспортировать CSV</button></details>;
  return <div className="fh-analytics">
    {props.mode==='guest'?<header className="page-header">
      <div><h1>Аналитика</h1><p className="subtitle">Движение средств, бюджеты и накопления</p></div>
      {exportButton}
    </header>:<>
      <h1 className="visually-hidden">Аналитика</h1>
      <div className="setting-actions" role="group" aria-label="Раздел отчёта" data-reports="">
        {['Обзор','Доходы','Расходы','Кредиты'].map((title,i)=><button type="button" className={section===i?'button-primary':'button-secondary'} key={title} aria-pressed={section===i} onClick={()=>changeSection(i)}>{title}</button>)}
      </div>
      {exportButton}
    </>}
    <div className="fh-an-filters">
      <div className="fh-an-segment" role="group" aria-label="Интервал">{horizons.map(n=><button type="button" key={n} aria-pressed={!custom&&horizon===n} onClick={()=>choose(n)}>{n} мес.</button>)}</div>
      <div className="fh-an-period">
        <button type="button" className="mini-action fh-an-prev" aria-label="Предыдущий период" onClick={()=>choose(horizon,offset+1)} disabled={custom!==null}><Icon name="chevron"/></button>
        <strong aria-live="polite">{labelDate(active.from)} – {labelDate(active.to)}</strong>
        <button type="button" className="mini-action" aria-label="Следующий период" onClick={()=>choose(horizon,offset-1)} disabled={offset===0||custom!==null}><Icon name="chevron"/></button>
      </div>
      <details className="fh-an-custom"><summary>Другой период</summary>
        <form key={active.from+active.to} onSubmit={changePeriod}>
          <label className="field">Начало<input name="from" type="date" defaultValue={active.from} min="1900-01-01" max={asOf} required/></label>
          <label className="field">Конец<input name="to" type="date" defaultValue={active.to} min="1900-01-01" max={asOf} required/></label>
          <button type="submit" className="button-secondary">Применить</button>
        </form>
      </details>
    </div>
    {error&&<p role="alert" className="fh-an-note neg">{error}</p>}
    {exportError&&<p role="alert" className="fh-an-note neg">{exportError}</p>}
    {props.mode==='account'&&!props.stale&&!observation&&<p role="status" className="fh-an-notice">Дата снимка неизвестна; история остатков и сравнение недоступны. Обновите данные с сервера.</p>}
    {props.mode==='account'&&props.stale&&<p role="status" className="fh-an-notice">Офлайн или нет подтверждения сети: показан последний доступный подтверждённый снимок. {observation?'Дата снимка: '+labelDate(observation)+'.':'Дата снимка неизвестна; история остатков и сравнение недоступны.'}</p>}
    {message&&<section className="surface fh-an-empty" role="status"><h2>Отчёт недоступен</h2><p>{message}</p>
      {props.mode==='account'&&<button type="button" className="button-secondary" disabled={props.stale} onClick={props.onRefresh}>Обновить с сервера</button>}</section>}
    {data&&(section===1||section===2)&&<CategoryPanel detail={detail} key={section} report={data.report} focused initial={section===1?'income':'expense'}/>}
    {section===3&&props.mode==='account'&&<>
    <button className="button-text" data-view="loans">Управлять кредитами</button>
    {!props.blocked&&!props.stale&&analyticsServerAsOf({server_at:props.serverAt})?<LoanStudy key={props.actor+':'+props.profileId+':'+props.revision+':'+asOf} {...props} today={asOf} capital/>:<p>Обновите данные для анализа кредитов.</p>}</>}
    {section===0&&data&&totals&&<>
      {!totals.hasActual&&<p role="status" className="fh-an-notice">Нет подтверждённых доходов и расходов за выбранный период. Плановые записи не являются фактическими операциями.</p>}
      <div className="fh-an-grid"><CategoryPanel detail={detail} report={data.report}/><BudgetPanel data={data}/></div>
      <section className="fh-an-metrics" aria-label="Итоги периода">
        <Metric maximum={Math.max(1,Math.abs(totals.incomeMinor),Math.abs(totals.expenseMinor))} title="Доходы" value={totals.hasActual?totals.incomeMinor:null} change={compare?.income}/>
        <Metric maximum={Math.max(1,Math.abs(totals.incomeMinor),Math.abs(totals.expenseMinor))} title="Расходы" value={totals.hasActual?totals.expenseMinor:null} change={compare?.expense}/>
        <Metric title="Чистый поток" value={totals.hasActual?totals.netMinor:null} change={compare?.net} net/>
      </section>
       {props.mode==="account" && !props.blocked && !props.stale && analyticsServerAsOf({server_at:props.serverAt}) && <>
<MonthCompare key={'compare'+props.profileId+props.actor} source={props} today={asOf} periods={setIntervals}/>
<LoanStudy intervals={intervals} key={props.actor+':'+props.profileId+':'+props.revision+':'+asOf} {...props} today={asOf} capital/>
</>}


      <div className="fh-an-grid">
        <Panel title="Динамика денежных потоков" subtitle="Фактические операции, без внутренних переводов"><CashChart report={data.report}/></Panel>
        <Panel title="Накопления и задолженность" subtitle="Подтверждённая история">
          <div className="fh-an-history"><BalanceChart title="Финансовые цели" points={data.report.savings}/><BalanceChart title="Обязательные резервы" points={data.report.reserves}/></div>
          <div className="fh-an-debt"><BalanceChart title="Задолженность" points={data.report.debt}/></div>
          <p className="fh-an-note">Для истории резерва нужен журнал.</p>
          {data.history.goals.length>0&&<details><summary>Прогресс целей</summary><dl className="fh-an-pairs">{data.history.goals.map(g=><div key={g.goalId}><dt>{g.title}</dt><dd>{money(g.end.savedMinor)} / {money(g.end.targetMinor)} · {percent(g.end.progressBps/100)}</dd></div>)}</dl></details>}
        </Panel>
      </div>
      <Panel title="Сравнение с предыдущим периодом" subtitle={labelDate(data.comparison.period.from)+' – '+labelDate(data.comparison.period.to)}>
        {compare?<div className="fh-an-compare">{([['Доходы',compare.income],['Расходы',compare.expense],['Чистый поток',compare.net]] as const).map(([title,change])=>
          <div key={title}><span>{title}</span><strong>{changeLabel(change)}</strong><span>{money(change.previousMinor)} → {money(change.currentMinor)}</span></div>)}</div>
          :<p className="fh-an-empty">Для сравнения нужны два равных периода с полными месяцами и операциями.</p>}
      </Panel>
      <Details data={data}/>
    </>}
  </div>;
}
