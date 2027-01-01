import { metrics } from '../../domain/metric-labels.mjs';
/** Owner-approved #36 read-only screen. Checkpoint and reconciliation choices
 * stay in the mounted, scoped component; no writes, network, or vault changes.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { validateState } from '../../../finance.js';
import { readGuestBankLedger, guestBankMovements } from '../../importers/bank-statements/guest-ledger.js';
import { projectAuthorizedCashflow } from '../../domain/cashflow/server-projection.ts';
import { projectGuestCashflow, type GuestPaymentLink } from '../../domain/cashflow/guest-projection.ts';
import { addMonthsAnchored, dayNumber, isoDay } from '../../domain/cashflow/calendar.ts';
import type { CashflowResult, HorizonMonths } from '../../domain/cashflow/types.ts';
import type { FinanceStateV2 } from '../../types/finance.ts';
import { formatRubMinor } from '../accounts-view-model';
import { Icon } from '../Calendar';
import './cashflow.css';
import {Planning,PlanBoundary} from './Planning';
import {allowance} from '../../domain/cashflow/planning.ts';
import { ScenarioWorkspace } from './ScenarioWorkspace';
import {clearForecastPreview,publishForecastPreview} from './forecast-preview';
import type { ScenarioBasis } from '../../domain/cashflow/scenarios.ts';

type Entity = { id: string; kind: string; entity_revision: number; data: unknown };
type Account = { id: string; name: string };
type GuestMovement = {id:string; date:string; amountCents:number; kind:string;
  accountId:string; description:string; voidedAt:string|null};
type Match = { key:string; kind:GuestPaymentLink['kind']; factId:string; title:string;
  date:string; amount:number; candidates:GuestMovement[] };
export type CashflowWorkspaceProps = {onCommand?:React.ComponentProps<typeof import('../PlannerRecords').PlannerRecords>['onCommand'];asOfDate:string;daily?:ReturnType<typeof import('../DailyTemplates').useDaily>;writable?:boolean} & (
  {mode:'guest'; guestState:unknown} |
  {mode:'account'; transfer?:(x:import('../Accounts').AccountTransfer)=>unknown; profileId:string; actor:string; revision:number; entities:readonly Entity[];
    accounts:readonly Account[]; stale:boolean; blocked:boolean}
);
type Historical = {id:string;title:string;date:string;amount:number};
type Model = {revision:number; accounts:readonly Account[]; matches:readonly Match[];
  historical?:readonly Historical[];
  titles:Map<string,string>; reason?:string};
type Confirmation = {revision:number; date:string;
  accounts:readonly {id:string;currency:'RUB';openingBalanceCents:number}[];
  links:readonly GuestPaymentLink[];historicalSettlementIds?:readonly string[]};
const money = formatRubMinor;
const dateLabel = (date:string) => new Intl.DateTimeFormat('ru-RU',{
  day:'numeric',month:'short',year:'numeric',timeZone:'UTC',
}).format(new Date(date+'T12:00:00Z'));
const monthLabel = (date:string) => new Intl.DateTimeFormat('ru-RU',{
  month:'long',year:'numeric',timeZone:'UTC',
}).format(new Date(date.slice(0,7)+'-01T12:00:00Z'));
const horizons:readonly HorizonMonths[] = [1,3,6,12];
const factKey = (kind:string,id:string) => JSON.stringify([kind,id]);

// Checkpoints are aggregated account balances, not individual postings.
function parseAmount(text:string):number {
  const m=/^(-?)(\d+)(?:[,.](\d{1,2}))?$/.exec(text.trim());
  if(!m) throw Error('invalid amount');
  const n=BigInt(m[2]!)*100n+BigInt((m[3]||'').padEnd(2,'0'));
  if(n>BigInt(Number.MAX_SAFE_INTEGER)) throw Error('overflow');
  return Number(m[1]==='-'?-n:n);
}

function model(props:CashflowWorkspaceProps):Model {
  if(props.mode==='account') {
    const titles=new Map<string,string>();
    for(const e of props.entities) {
      const d=e.data as {title?:unknown}|null;
      if((e.kind==='obligation'||e.kind==='loan')&&typeof d?.title==='string')
        titles.set(e.kind==='loan'?'loan:'+e.id:e.id,d.title);
    }
    const linked=new Set(props.entities.filter(e=>e.kind==='transaction').map(e=>
      (e.data as {payment_link?:{settlement_id?:string}})?.payment_link?.settlement_id));
    const historical=props.entities.flatMap(e=>{
      if(e.kind!=='settlement'||linked.has(e.id))return [];
      const d=e.data as {obligation_id:string;paid_on:string;amount_minor:number;voided_at:unknown;expense_transaction_id?:string};
      if(d.voided_at!==null||d.expense_transaction_id)return [];
      return [{id:e.id,title:titles.get(d.obligation_id)||'Оплата',date:d.paid_on,amount:d.amount_minor}];
    });
    return {revision:props.revision,accounts:props.accounts,matches:[],titles,historical};
  }
  try {
    const s=validateState(props.guestState) as FinanceStateV2;
    if(s.version!==2) return {revision:0,accounts:[],matches:[],titles:new Map(),
      reason:'Для прогноза нужна актуальная локальная база. Старую копию можно восстановить в настройках.'};
    const bank=readGuestBankLedger(s);
    const accounts:Account[]=bank.accounts.map((a:Account)=>({id:a.id,name:a.name}));
    const movements:GuestMovement[]=guestBankMovements(bank).filter((m:GuestMovement)=>m.voidedAt===null);
    const entries=new Map(s.entries.map(e=>[e.id as string,e]));
    const loans=new Map(s.loans.map(l=>[l.id as string,l]));
    const titles=new Map<string,string>([
      ...s.entries.map(e=>[e.id as string,e.title] as const),
      ...s.loans.map(l=>['loan:'+l.id,l.title] as const),
    ]);
    const matches:Match[]=[];
    // Date/amount filter is only a list of candidates. No automatic selection.
    const candidates=(date:string,amount:number,kind:string)=>movements.filter(m=>
      m.date===date&&m.amountCents===amount&&m.kind===kind);
    for(const f of s.settlements) {
      if(f.voidedAt) continue;
      dayNumber(f.date);
      const e=entries.get(f.entryId);
      matches.push({key:factKey('settlement',f.id),kind:'settlement',factId:f.id,
        title:e?.title||'Оплата',date:f.date,amount:f.amountCents,
        candidates:candidates(f.date,f.amountCents,e?.kind||'')});
    }
    for(const f of s.loanPayments) {
      if(f.voidedAt) continue;
      dayNumber(f.date);
      matches.push({key:factKey('loan-payment',f.id),kind:'loan-payment',factId:f.id,
        title:loans.get(f.loanId)?.title||'Кредит',date:f.date,amount:f.amountCents,
        candidates:candidates(f.date,f.amountCents,'expense')});
    }
    return {revision:s.revision,accounts,matches,titles};
  } catch {
    return {revision:0,accounts:[],matches:[],titles:new Map(),
      reason:'Локальная база не прошла проверку. Прогноз недоступен.'};
  }
}

type Calculation = {allocations?:import('../../domain/cashflow/planning.ts').Allocation[];funded?:Record<string,number>;result:CashflowResult; loanEstimated:boolean; scenarioBasis:ScenarioBasis};
function calculate(props:CashflowWorkspaceProps,m:Model,c:Confirmation,horizon:HorizonMonths):Calculation {
  if(m.reason||c.revision>m.revision||!m.accounts.length) throw Error('snapshot changed');
  // The previously owner-confirmed date and amounts may be reused ONLY if
  // replay against each newly verified revision still reconciles exactly.
  const common={revision:m.revision,openingDate:c.date,accounts:c.accounts};
  if(props.mode==='guest') {
    const p=projectGuestCashflow(props.guestState,'guest-state-v2',
      {...common,scope:'guest-state-v2',paymentLinks:c.links},props.asOfDate,horizon);
    if(p.status!=='ready') throw Error('guest reconciliation required');
    return {result:p.result,loanEstimated:p.loanProjection!=='none',scenarioBasis:p.scenarioBasis};
  }
  if(props.blocked) throw Error('snapshot not ready');
  const raw={schema_version:1,profile_id:props.profileId,currency:'RUB',revision:props.revision,
    entities:props.entities,next_cursor:null};
  const p=projectAuthorizedCashflow(raw,props.profileId,props.actor,
    {...common,profileId:props.profileId,historicalSettlementIds:c.historicalSettlementIds},props.asOfDate,horizon);
  return {result:p.result,loanEstimated:p.loanProjection!=='none',scenarioBasis:p.scenarioBasis,allocations:p.allocations,funded:p.funded};
}

function Metric({label,value,note,negative=false}:{label:string;value:string;note:string;negative?:boolean}) {
  return <article className="surface fh-cf-metric">
    <span>{label}</span><strong className={negative?'neg':''}>{value}</strong><small>{note}</small>
  </article>;
}
function Plot({result,selected,onSelect}:{result:CashflowResult;selected:string;onSelect:(date:string)=>void}) {
  const rows=result.days, w=720,h=260,left=86,right=12,top=18,bottom=30;
  const values=rows.flatMap(d=>[d.expectedBalanceCents,d.expectedAvailableCents,
    ...(d.confirmedBalanceCents===null?[]:[d.confirmedBalanceCents])]);
  const min=Math.min(0,...values),max=Math.max(0,...values);
  const range=Math.max(1,max-min);
  const x=(i:number)=>left+i*(w-left-right)/Math.max(1,rows.length-1);
  const y=(v:number)=>top+(max-v)*(h-top-bottom)/range;
  const path=(points:readonly {i:number;v:number}[])=>points.map((p,i)=>
    i===0?'M'+x(p.i)+' '+y(p.v):'H'+x(p.i)+'V'+y(p.v)).join(' ');
  const past=rows.flatMap((d,i)=>d.confirmedBalanceCents===null?[]:[{i,v:d.confirmedBalanceCents}]);
  const pivot=rows.findIndex(d=>d.date===result.asOfDate);
  const forecast=rows.flatMap((d,i)=>i<pivot?[]:[{i,v:d.expectedBalanceCents}]);
  const available=rows.flatMap((d,i)=>i<pivot?[]:[{i,v:d.expectedAvailableCents}]);
  if(pivot>=0) {
    forecast.unshift({i:pivot,v:result.confirmedAsOfBalanceCents});
    available.unshift({i:pivot,v:result.confirmedAsOfBalanceCents-result.confirmedAsOfReservedCents});
  }
  const selection=Math.max(0,rows.findIndex(d=>d.date===selected));
  return <svg className="fh-cf-plot" viewBox={'0 0 '+w+' '+h}
    role="img" aria-label="Динамика подтверждённого и прогнозного остатка. Для выбора даты используйте календарь или поле даты."
    onClick={e=>{
      const r=e.currentTarget.getBoundingClientRect();
      const position=(e.clientX-r.left)/Math.max(1,r.width)*w;
      const index=Math.max(0,Math.min(rows.length-1,Math.round((position-left)/(w-left-right)*(rows.length-1))));
      onSelect(rows[index]!.date);
    }}>
    {[0,.25,.5,.75,1].map(f=>{
      const v=Math.round(max-range*f);
      return <g key={f}><line x1={left} x2={w-right} y1={y(v)} y2={y(v)} className="fh-cf-gridline"/>
        <text x={left-6} y={y(v)+4} textAnchor="end">{new Intl.NumberFormat('ru-RU',{notation:'compact',maximumFractionDigits:1}).format(v/100)} ₽</text></g>;
    })}
    {min<0&&<rect x={left} width={w-left-right} y={y(0)} height={Math.max(0,y(min)-y(0))} className="fh-cf-negative-zone"/>}
    <line x1={left} x2={w-right} y1={y(0)} y2={y(0)} className="fh-cf-zero"/>
    <path d={path(past)} className="fh-cf-past"/><path d={path(forecast)} className="fh-cf-projected"/>
    <path d={path(available)} className="fh-cf-available"/>
    <line x1={x(selection)} x2={x(selection)} y1={top} y2={h-bottom} className="fh-cf-selection"/>
    {result.firstCashGap&&<circle cx={x(rows.findIndex(d=>d.date===result.firstCashGap!.date))}
      cy={y(rows.find(d=>d.date===result.firstCashGap!.date)!.expectedAvailableCents)} r="5" className="fh-cf-gap-point"/>}
    <text x={left} y={h-8}>{result.openingDate.slice(5)}</text>
    <text x={w-right} y={h-8} textAnchor="end">{result.endDate.slice(5)}</text>
  </svg>;
}
function titleFor(id:string,titles:Map<string,string>):string {
  try {
    const pair=JSON.parse(id.slice(id.indexOf(':')+1)) as unknown;
    if(Array.isArray(pair)&&typeof pair[0]==='string') {
      const key=id.startsWith('guest-loan:')?'loan:'+pair[0]:pair[0];
      return titles.get(key)||'Плановая операция';
    }
  } catch { /* No raw identifiers in rendered error states. */ }
  return 'Плановая операция';
}
function DailyCalendar({result,selected,select,titles}:{result:CashflowResult;selected:string;
  select:(date:string)=>void;titles:Map<string,string>}) {
  const byDate=new Map(result.days.map(d=>[d.date,d]));
  const first=selected.slice(0,7)+'-01';
  const next=addMonthsAnchored(first,1);
  const previous=addMonthsAnchored(first,-1);
  const monthStart=dayNumber(first);
  const offset=(new Date(first+'T00:00:00Z').getUTCDay()+6)%7;
  const row=byDate.get(selected)!;
  const onMonth=(date:string)=>select(date<result.openingDate?result.openingDate:date);
  const amounts:readonly [string,number][]=[
    ['Доходы · факт',row.actualIncomeCents],['Расходы · факт',row.actualExpenseCents],
    ['Корректировка остатка · факт',row.actualAdjustmentCents],
    ['Доходы · ожидается',row.projectedIncomeCents],[metrics.expenses,row.projectedExpenseCents],
    ['Резервирование · факт',row.actualReserveDeltaCents],['Резервирование · план',row.projectedReserveDeltaCents],
  ];
  const occurrences=result.occurrences.filter(o=>o.date===selected||
    (selected===result.asOfDate&&o.overdue&&o.kind!=='income'&&o.remainingCents>0&&o.date<selected));
  return <article className="surface fh-cf-calendar">
    <div className="fh-cf-head"><h2>Календарь</h2><div className="fh-cf-month">
      <button type="button" className="mini-action fh-cf-prev" aria-label="Предыдущий месяц"
        disabled={first<=result.openingDate.slice(0,7)+'-01'} onClick={()=>onMonth(previous)}><Icon name="chevron"/></button>
      <strong>{monthLabel(first)}</strong>
      <button type="button" className="mini-action" aria-label="Следующий месяц"
        disabled={next>result.endDate} onClick={()=>onMonth(next)}><Icon name="chevron"/></button>
    </div></div>
    <div className="fh-cf-days" role="group" aria-label="Выбор дня">
      {['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map(d=><small key={d}>{d}</small>)}
      {Array.from({length:offset},(_,i)=><span key={'blank'+i}/>)}
      {Array.from({length:dayNumber(next)-monthStart},(_,i)=>{
        const day=isoDay(monthStart+i),d=byDate.get(day);
        return <button type="button" key={day} disabled={!d} aria-pressed={day===selected}
          className={d&&d.expectedAvailableCents<0&&day>=result.asOfDate?'fh-cf-day-gap':''}
          aria-label={dateLabel(day)+(d&&d.expectedAvailableCents<0&&day>=result.asOfDate?', дефицит':'')}
          onClick={()=>select(day)}>{i+1}<span className="fh-cf-dots" aria-hidden="true">
          {d&&(d.projectedIncomeCents!==0||d.actualIncomeCents!==0)&&<i className="income"/>}
          {d&&(d.projectedExpenseCents!==0||d.actualExpenseCents!==0)&&<i className="expense"/>}
          {d&&(d.projectedReserveDeltaCents!==0||d.actualReserveDeltaCents!==0)&&<i className="reserve"/>}
        </span></button>;
      })}
    </div>
    <div className="fh-cf-detail" aria-live="polite">
      <div className="fh-cf-head"><strong>{dateLabel(selected)}</strong>
        <span className="pill">{selected<result.asOfDate?'Факт':selected===result.asOfDate?'Факт и прогноз':'Прогноз'}</span></div>
      {occurrences.map(o=><div className="fh-cf-event" key={o.planId+'@'+o.occurrenceDate}>
        <span>{titleFor(o.planId,titles)}<small>{o.overdue?'Просрочено · ':''}{dateLabel(o.date)} · план</small></span>
        <b>{money(o.amountCents)}<small>Осталось {money(o.remainingCents)}</small></b>
      </div>)}
      {amounts.filter(([,v])=>v!==0).map(([label,v])=><div className="fh-cf-event" key={label}><span>{label}</span><b>{money(v)}</b></div>)}
      {!occurrences.length&&amounts.every(([,v])=>v===0)&&<p className="small-hint">Нет событий в этот день.</p>}
      <dl className="fh-cf-values">
        {row.confirmedBalanceCents!==null&&<><dt>Подтверждённый остаток</dt><dd>{money(row.confirmedBalanceCents)}</dd></>}
        <dt>{row.confirmedBalanceCents!==null&&selected<result.asOfDate?'Остаток на счетах':'Ожидаемый остаток'}</dt><dd>{money(row.expectedBalanceCents)}</dd>
        <dt>{metrics.reserved}</dt><dd>{money(row.expectedReservedCents)}</dd>
        <dt>{selected<result.asOfDate?'Было доступно':metrics.closing}</dt><dd className={row.expectedAvailableCents<0?'neg':''}>{money(row.expectedAvailableCents)}</dd>
      </dl>
    </div>
  </article>;
}

export function CashflowWorkspace(props:CashflowWorkspaceProps) {
  const m=useMemo(()=>model(props),[props]);
  const [horizon,setHorizon]=useState<HorizonMonths>(1);
  const [scenarioMode,setScenarioMode]=useState(false);
  const [date,setDate]=useState(props.asOfDate.slice(0,7)+'-01');
  const [draft,setDraft]=useState<Record<string,string>>({});
  const [links,setLinks]=useState<Record<string,string>>({});
  const [checked,setChecked]=useState(false);
  const [historicalConfirmed,setHistoricalConfirmed]=useState(false);
  const [confirmed,setConfirmed]=useState<Confirmation|null>(null);
  const [editing,setEditing]=useState(true);
  const [error,setError]=useState(false);
  const [selected,setSelected]=useState(props.asOfDate);
  const blocked=props.mode==='account'&&props.blocked;
  const savedRules=props.daily?.value?.ruleset
  useEffect(()=>{
    if(props.mode!=='account'||blocked||props.stale||confirmed||!savedRules?.opening||!savedRules.balances||!savedRules.incomes.length||m.historical?.length)return
    const proof:Confirmation={revision:savedRules.revision,date:savedRules.opening,links:[],accounts:Object.entries(savedRules.balances).map(([id,openingBalanceCents])=>({id,currency:'RUB',openingBalanceCents}))}
    try{calculate(props,m,proof,horizon);setConfirmed(proof);setEditing(false)}catch{ /* Require a new explicit confirmation. */ }
  },[savedRules,blocked,props,confirmed,m,horizon])
  const {projection,invalid}=useMemo(()=>{
    if(!confirmed||editing||blocked) return {projection:null,invalid:false};
    try { return {projection:calculate(props,m,confirmed,horizon),invalid:false}; }
    catch { return {projection:null,invalid:true}; }
  },[props,m,confirmed,editing,blocked,horizon]);
  useEffect(()=>{
    if(props.mode!=='account')return;
    clearForecastPreview();
    if(props.stale||blocked||editing||!confirmed||!projection)return;
    try {
      const one=horizon===1?projection:calculate(props,m,confirmed,1);
      publishForecastPreview({actor:props.actor,profileId:props.profileId,revision:props.revision,asOfDate:props.asOfDate},one.result,one.loanEstimated,
      !props.daily?.error&&props.daily?.value?.ruleset?allowance(one.result,one.scenarioBasis,props.daily.value.ruleset.incomes,props.daily.value.ruleset.floor):null);
    } catch { clearForecastPreview(); }
  },[props,m,blocked,editing,confirmed,projection,horizon]);
  const submit=(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();setError(false);
    try {
      if(!checked||blocked||!m.accounts.length||(m.historical?.length&&!historicalConfirmed)) throw Error('confirmation required');
      dayNumber(date);
      const proof:Confirmation={revision:m.revision,date,accounts:m.accounts.map(a=>({
        id:a.id,currency:'RUB',openingBalanceCents:parseAmount(draft[a.id]??''),
      })),links:m.matches.map(f=>({kind:f.kind,factId:f.factId,movementId:links[f.key]??''})),
        historicalSettlementIds:m.historical?.map(f=>f.id)};
      if(proof.links.some(l=>!l.movementId)) throw Error('link required');
      // Calculate before accepting. No guessed initial amount, no mutation.
      calculate(props,m,proof,horizon);
      setConfirmed(proof);setEditing(false);setSelected(props.asOfDate);
    } catch { setError(true); }
  };
  const scenarioBasis=useMemo(()=>{
    if(!scenarioMode||!projection||!confirmed)return null;
    // Keep source anchors across all supported horizons. A moved occurrence
    // must not disappear merely because its original date was outside the selected interval.
    try{
      const full=horizon===12?projection.scenarioBasis:calculate(props,m,confirmed,12).scenarioBasis;
      return {...full,cashflow:{...full.cashflow,horizonMonths:horizon}};
    }catch{return null;}
  },[scenarioMode,projection,confirmed,horizon,props,m]);
  const r=projection?.result;
  const chosen=r?(selected<r.openingDate||selected>r.endDate?r.asOfDate:selected):props.asOfDate;
  return <section className="fh-cashflow" aria-label="Прогноз денежных потоков">
    <header className="page-header">
      <div><div className="eyebrow">Планирование</div><h1>{scenarioMode?'Что будет, если?':'Прогноз денежных потоков'}</h1>
        <p className="subtitle">Расчёт на {dateLabel(props.asOfDate)} · RUB</p><details><summary>Диагностика</summary>Версия состояния: {m.revision}</details></div>
      <button type="button" className="button-secondary" aria-pressed={scenarioMode} onClick={()=>setScenarioMode(v=>!v)}>{scenarioMode?'К реальному прогнозу':'Что будет, если?'}</button>
      <div className="fh-cf-horizons" role="group" aria-label="Горизонт прогноза">
        {horizons.map(h=><button type="button" key={h} aria-pressed={h===horizon} onClick={()=>setHorizon(h)}>{h} мес.</button>)}
      </div>
    </header>
    {props.mode==='account'&&props.stale&&<p className="small-hint" role="status">
      Офлайн или без актуальной проверки сессии. Показаны последние подтверждённые данные; дата получения снимка не сохранена, изменения на сервере могут быть не учтены. Дата расчёта не является датой актуальности банковского остатка.
    </p>}
    {blocked?<div className="surface" role="status"><h2>Прогноз временно недоступен</h2>
      <p>Сначала завершите проверку сессии, обновление снимка или сверку ожидающих операций.</p></div>:
      m.reason||!m.accounts.length?<div className="surface" role="status"><h2>Недостаточно данных</h2>
        <p>{m.reason||'Создайте или импортируйте счёт, чтобы подтвердить начальный остаток. Нулевой остаток не предполагается.'}</p>
        {props.mode==='account'&&!m.accounts.length&&props.writable&&!props.stale&&<button type="button" className="button-primary" data-view="accounts-connected">Перейти к созданию счёта</button>}
        {props.mode==='guest'&&<button type="button" className="button-secondary" data-view="bank-import">Импорт выписки</button>}
      </div>:
      editing||invalid||!r?<form className="surface fh-cf-checkpoint" aria-label="Подтверждение начального остатка" onSubmit={submit}>
        <h2>Подтвердите начальные остатки</h2>
        <p className="small-hint">Укажите остаток каждого счёта в начале выбранного дня по известным вам данным. Он будет сверен с текущими проводками. Сначала вы увидите расчёт без сохранения. План не входит в остаток.</p>
        {props.mode==='account'&&<p className="small-hint">Затем выберите доходы и страховой минимум. Правила сохраняются отдельно. <button type="button" className="button-secondary" data-view="overview">Позже</button></p>}
        {invalid&&<p role="alert" className="neg">Снимок изменился или содержит неподдерживаемую историю. Проверьте начальные остатки и связи. Предыдущий прогноз скрыт.</p>}
        <label className="field"><span>Дата начального остатка</span><input type="date" required max={props.asOfDate}
          value={date} onChange={e=>{setDate(e.target.value);setChecked(false);}}/></label>
        <div className="fh-cf-checkpoint-accounts">
          {m.accounts.map(a=><label className="field" key={a.id}><span>{a.name} · ₽</span>
            <input inputMode="decimal" autoComplete="off" placeholder="Введите остаток" required
              value={draft[a.id]??''} onChange={e=>{setDraft(v=>({...v,[a.id]:e.target.value}));setChecked(false);}}/></label>)}
        </div>
        {m.matches.length>0&&<div className="fh-cf-links"><h3>Сверка ранее отмеченных оплат</h3>
          <p className="small-hint">Совпадение даты и суммы не доказывает, что это одна операция. Выберите соответствующую проводку вручную.</p>
          {m.matches.map(f=><label className="field" key={f.key}><span>{f.title} · {dateLabel(f.date)} · {money(f.amount)}</span>
            <select required value={links[f.key]??''} onChange={e=>{setLinks(v=>({...v,[f.key]:e.target.value}));setChecked(false);}}>
              <option value="">Выберите проводку</option>
              {f.candidates.map(c=><option key={c.id} value={c.id}>{m.accounts.find(a=>a.id===c.accountId)?.name||'Счёт'} · {c.description||'Операция'} · {money(c.amountCents)} · {c.id.slice(-8)}</option>)}
            </select>{!f.candidates.length&&<small className="neg">Нет подходящей проводки. Необходимо сверить исходные данные.</small>}</label>)}
        </div>}
        {Boolean(m.historical?.length)&&<div className="fh-cf-links">
          <h3>Исторические оплаты без проводки</h3>
          {m.historical?.map(f=><p key={f.id}>{f.title} · {dateLabel(f.date)} · {money(f.amount)}</p>)}
          <label className="fh-cf-confirm"><input type="checkbox" checked={historicalConfirmed}
            onChange={e=>{setHistoricalConfirmed(e.target.checked);setChecked(false);}}/>
            Подтверждаю, что эти оплаты не нужно повторно списывать со счетов.
            Они уменьшают оставшиеся обязательства, но не изменяют банковские остатки.</label>
        </div>}
        <label className="fh-cf-confirm"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/>
          Я подтверждаю указанные остатки на начало дня и выбранные связи оплат.</label>
        {error&&<p role="alert" className="neg">Не удалось сверить данные. Проверьте суммы, даты, связи и полноту журнала. Прогноз не рассчитан.</p>}
        <button type="submit" className="button-primary" disabled={!checked||Boolean(m.historical?.length&&!historicalConfirmed)}>Сверить и рассчитать</button>
      </form>:scenarioMode?null:<>
      <div className="fh-cf-confirmed"><span className="small-hint">Начальные остатки подтверждены на {dateLabel(r.openingDate)}</span>
        <button type="button" className="button-secondary" onClick={()=>{setEditing(true);setChecked(false);setHistoricalConfirmed(false);setError(false);}}>Изменить остатки</button></div>
      {props.mode==='account'&&!props.stale&&!blocked&&projection&&props.daily&&
      <PlanBoundary key={[props.revision,props.asOfDate,horizon,props.daily.value?.ruleset?.version??0].join(':')}>
      <Planning assignments={props.entities.filter(e=>e.kind==='budget_assignment').map(e=>e.data as {transaction_id:string;category_id:string})} projectYear={()=>confirmed?calculate(props,m,confirmed,12).result:null} archive={async id=>{
        const item=props.entities.find(e=>e.id===id&&e.kind==='obligation');
        if(!item||!props.onCommand||!props.writable||props.stale||blocked)throw Error();
        await props.onCommand({schema_version:2,client_mutation_id:crypto.randomUUID(),base_revision:props.revision,action:'planner.obligation.archive',expected_entity_revisions:{[id]:item.entity_revision},payload:{id}})
      }} r={r} b={projection.scenarioBasis} moves={projection.allocations??[]} funded={projection.funded??{}}
      titles={new Map(props.entities.flatMap(e=>{
        const d=e.data as {deleted_at?:string|null;title?:string}
        return (e.kind==='obligation'||e.kind==='loan')&&d.deleted_at===null&&d.title?[[e.kind==='loan'?'loan:'+e.id:e.id,d.title] as const]:[]
      }))} revision={props.revision} daily={props.daily} saved={props.daily.value?.ruleset}
      write={!!props.writable} transfer={props.transfer}
      wallets={props.entities.flatMap(e=>{
        if(e.kind!=='account')return []
        const a=e.data as {name:string;available_minor:number;archived_at:string|null}
        return a.archived_at===null?[{id:e.id,name:a.name,available:a.available_minor,revision:e.entity_revision}]:[]
      })}
      loans={new Set(props.entities.filter(e=>e.kind==='transaction'&&(e.data as {payment_link?:{loan_payment_id?:string}}).payment_link?.loan_payment_id).map(e=>e.id))}/>
      </PlanBoundary>}
      <div className="fh-cf-summary">
        <Metric label={metrics.balance} value={money(r.confirmedAsOfBalanceCents)} note={props.mode==='account'&&props.stale?'Последние подтверждённые данные; дата снимка неизвестна':'По журналу на '+dateLabel(r.asOfDate)}/>
        <Metric label="На счетах к концу периода" value={money(r.expectedClosingBalanceCents)} note={'На '+dateLabel(r.endDate)} negative={r.expectedClosingBalanceCents<0}/>
        <Metric label={metrics.closing} value={money(r.expectedClosingAvailableCents)} note={'Зарезервировано '+money(r.expectedClosingReservedCents)} negative={r.expectedClosingAvailableCents<0}/>
        <Metric label="Минимум доступных средств" value={money(r.minimumExpectedAvailableCents)} note="За выбранный горизонт" negative={r.minimumExpectedAvailableCents<0}/>
      </div>
      {r.firstCashGap?<div className="fh-cf-warning" role="status"><div>
        <h3>Кассовый разрыв: {money(r.firstCashGap.shortfallCents)}</h3>
        <p>{dateLabel(r.firstCashGap.date)} · ожидается недостаток доступных средств.</p></div>
        <button type="button" className="button-secondary" onClick={()=>setSelected(r.firstCashGap!.date)}>Посмотреть день <Icon name="chevron"/></button></div>:
        <p className="surface small-hint" role="status">В выбранном горизонте отрицательный доступный остаток не прогнозируется.</p>}
      <div className="fh-cf-workspace">
        <article className="surface fh-cf-chart">
          <div className="fh-cf-head"><h2>Динамика остатка</h2><small>{dateLabel(r.openingDate)} - {dateLabel(r.endDate)}</small></div>
          <div className="fh-cf-legend"><span className="past">Факт</span><span className="projected">На счетах · прогноз</span><span className="available">Доступно · прогноз</span></div>
          <Plot result={r} selected={chosen} onSelect={setSelected}/>
          <label className="fh-cf-date"><span>Дата детализации</span><input type="date" value={chosen} min={r.openingDate} max={r.endDate}
            onChange={e=>{if(e.target.value>=r.openingDate&&e.target.value<=r.endDate)setSelected(e.target.value);}}/></label>
        </article>
        <DailyCalendar result={r} selected={chosen} select={setSelected} titles={m.titles}/>
      </div>
      <div className="fh-cf-planfact">
        <Metric label="Доходы · план / факт" value={money(r.planVsActual.plannedIncomeCents)+' / '+money(r.planVsActual.actualIncomeCents)} note="До даты расчёта"/>
        <Metric label="Расходы · план / факт" value={money(r.planVsActual.plannedExpenseCents)+' / '+money(r.planVsActual.actualExpenseCents)} note="До даты расчёта"/>
        <Metric label="Отклонение · факт минус план" value={money(r.planVsActual.varianceCents)} note="Без переводов и корректировок остатка" negative={r.planVsActual.varianceCents<0}/>
      </div>
      <div className="surface fh-cf-assumptions"><h3>Допущения расчёта</h3>
        <p>Прогноз не является банковским остатком. Будущие поступления и платежи - оценки. Резервирование не является расходом. Расчёт по дням, без внутридневной последовательности платежей.</p>
        <p>Ожидаемые доходы: {money(r.totalEstimatedFutureIncomeCents)} · просроченные расходы: {money(r.totalOverdueExpenseCents)} · не полученные в срок доходы: {money(r.totalUnrealizedIncomeCents)}.</p>
        {projection?.loanEstimated&&<p>Кредитный календарь ориентировочный. Точность по условиям банка не подтверждена.</p>}
        <p>Будущие циклы резервов рассчитаны при неизменной цели и периодичности. Операции из очереди синхронизации не включены.</p>
      </div>
    </>}
    <ScenarioWorkspace key={props.mode==='guest'?'guest':JSON.stringify([props.actor,props.profileId])} visible={scenarioMode} basis={scenarioBasis} archive={props.mode==='account' && props.daily && !props.stale && !blocked ? {daily:props.daily,write:!!props.writable,revision:props.revision,day:props.asOfDate,horizon,setHorizon}:undefined}/>
  </section>;
}
