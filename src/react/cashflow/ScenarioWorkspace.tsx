import { useMemo, useRef, useState, type FormEvent } from 'react';
import { compareScenario, editableScenarioFlows, scenarioLoanSignature, type ScenarioBasis, type ScenarioEdit, type LoanEdit } from '../../domain/cashflow/scenarios.ts';
import { dayNumber, isoDay, addMonthsAnchored } from '../../domain/cashflow/calendar.ts';
import { calculateGoal } from '../../domain/goals/engine.ts';
import type { LoanTerms, DayCount, Rounding, ScheduleType } from '../../domain/loans/types.ts';
import type { CashflowResult } from '../../domain/cashflow/types.ts';
import { formatRubMinor } from '../accounts-view-model';
import './scenarios.css';

type Saved=import('../DailyTemplates').SavedScenario;
type Archive={daily:ReturnType<typeof import('../DailyTemplates').useDaily>;write:boolean;revision:number;day:string;horizon:Saved['horizon'];setHorizon:(n:Saved['horizon'])=>void};
type Item={id:number;stamp:string;saved?:Saved;name:string;edits:ScenarioEdit[]};
const kinds=['income','expense','change','reserve','goal','loan'] as const;
type Kind=typeof kinds[number];
const labels:Record<Kind,string>={income:'Дополнительный доход',expense:'Дополнительный расход',
  change:'Изменить доход или расход',reserve:'Дополнительное резервирование',goal:'Финансовая цель',loan:'Кредит'};
const money=(value:number|null)=>value===null?'Нет данных':formatRubMinor(value);
const date=(value:string|null)=>value===null?'Не определена':value.split('-').reverse().join('.');
const delta=(a:number,b:number)=>{const d=BigInt(a)-BigInt(b);if(d>BigInt(Number.MAX_SAFE_INTEGER)||d<BigInt(Number.MIN_SAFE_INTEGER))return 'Вне диапазона';return (d>0n?'+':'')+money(Number(d));};
const amount=(value:string)=>{const m=/^([+-]?)(\d{1,13})(?:[,.](\d{1,2}))?$/.exec(value.trim());
  if(!m)throw Error('amount');const n=(BigInt(m[2]!)*100n+BigInt((m[3]??'').padEnd(2,'0')))*(m[1]==='-'? -1n:1n);
  if(n>1_000_000_000_000n||n< -1_000_000_000_000n)throw Error('amount');return Number(n);};
const rate=(value:string)=>{const m=/^(\d{1,4})(?:[,.](\d{1,6}))?$/.exec(value.trim());if(!m)throw Error('rate');return Number(m[1])*1_000_000+Number((m[2]??'').padEnd(6,'0'));};
const integer=(value:string,min:number,max:number)=>{if(!/^\d+$/.test(value))throw Error('integer');const n=Number(value);if(!Number.isSafeInteger(n)||n<min||n>max)throw Error('integer');return n;};
const rub=(n:number|undefined|null)=>n===undefined||n===null?'':String(n/100);
const nextDay=(value:string)=>isoDay(dayNumber(value)+1);

type Draft=Record<string,string>;
function initial(basis:ScenarioBasis,edit:ScenarioEdit|null):Draft {
  const d:Draft={kind:'income',date:nextDay(basis.cashflow.asOfDate),amount:'',monthly:'no',
    source:'',operation:'amount',series:'no',target:'',targetDate:'',monthlyAmount:'',savedDelta:'',
    loanAction:'extra',principal:'',term:'',apr:'',firstDue:'',dueDay:'',dayCount:'',rounding:'',
    schedule:'',installment:'',newRate:'',newDate:'',newDay:'',strategy:'shorten-term',confirmed:'no'};
  if(!edit)return d;
  if(edit.kind==='add-flow')return {...d,kind:edit.direction,date:edit.date,amount:rub(edit.amountCents),monthly:edit.monthly?'yes':'no'};
  if(edit.kind==='reserve')return {...d,kind:'reserve',date:edit.date,amount:rub(edit.amountCents),monthly:edit.monthly?'yes':'no'};
  if(edit.kind==='change-flow')return {...d,kind:'change',source:edit.sourceId,operation:edit.cancelled?'cancel':edit.date&&edit.amountCents!==undefined?'both':edit.date?'date':'amount',
    date:edit.date??edit.anchor,amount:rub(edit.amountCents),series:edit.series?'yes':'no'};
  if(edit.kind==='goal')return {...d,kind:'goal',source:edit.goalId,target:rub(edit.changes.targetCents),targetDate:edit.changes.targetDate??'',
    monthlyAmount:edit.changes.monthlyCents===null?'auto':rub(edit.changes.monthlyCents),savedDelta:rub(edit.savedDeltaCents)};
  return {...d,kind:'loan',source:edit.loanId,loanAction:edit.change.kind,principal:rub(edit.terms.principalCents),
    term:String(edit.terms.termMonths),apr:String(edit.terms.annualRateMicroPercent/1_000_000),
    firstDue:edit.terms.firstDueDate,dueDay:String(edit.terms.dueDayAnchor??Number(edit.terms.firstDueDate.slice(-2))),
    dayCount:edit.terms.dayCount,rounding:edit.terms.rounding,schedule:edit.terms.scheduleType,
    installment:rub(edit.terms.paymentCents),amount:edit.change.kind==='extra'||edit.change.kind==='payment'?rub(edit.change.amountCents):'',
    strategy:edit.change.kind==='extra'?edit.change.strategy:'shorten-term',
    newRate:edit.change.kind==='rate'?String(edit.change.annualRateMicroPercent/1_000_000):'',
    newDate:edit.change.kind==='date'?edit.change.firstDueDate:'',
    newDay:edit.change.kind==='date'?String(edit.change.dueDayAnchor):'',confirmed:'no'};
}
function Editor({basis,existing,onSave,onCancel}:{basis:ScenarioBasis;existing:ScenarioEdit|null;onSave:(edit:ScenarioEdit)=>void;onCancel:()=>void}) {
  const [d,setDraft]=useState<Draft>(()=>initial(basis,existing));
  const [error,setError]=useState(false);
  const set=(key:string,value:string)=>{setDraft(old=>({...old,[key]:value}));setError(false);};
  const v=(key:string)=>d[key]??'';
  const flows=editableScenarioFlows(basis);
  const goals=basis.goals.map(g=>calculateGoal(g.record,basis.cashflow.asOfDate)).filter(g=>g.status==='active');
  const kind=v('kind') as Kind;
  const tomorrow=nextDay(basis.cashflow.asOfDate);
  const input=(key:string,label:string,opts:{type?:string;required?:boolean;placeholder?:string;min?:string;inputMode?:'decimal'|'numeric'}={})=>
    <label className="field"><span>{label}</span><input aria-label={label} type={opts.type??'text'} required={opts.required??true}
      min={opts.min} inputMode={opts.inputMode} autoComplete="off" placeholder={opts.placeholder}
      maxLength={24} value={v(key)} onChange={e=>set(key,e.target.value)}/></label>;
  const select=(key:string,label:string,options:readonly {value:string;label:string}[],required=true)=>
    <label className="field"><span>{label}</span><select aria-label={label} required={required} value={v(key)} onChange={e=>set(key,e.target.value)}>
      {options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select></label>;
  const choices=(pairs:readonly (readonly [string,string])[])=>pairs.map(([value,label])=>({value,label}));
  const repeat=()=>select('monthly','Повторение',choices([['no','Разово'],['yes','Каждый месяц']]));
  const submit=(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();setError(false);
    try {
      let edit:ScenarioEdit;
      if(kind==='income'||kind==='expense')edit={kind:'add-flow',direction:kind,amountCents:amount(v('amount')),date:v('date'),monthly:v('monthly')==='yes'};
      else if(kind==='reserve')edit={kind:'reserve',amountCents:amount(v('amount')),date:v('date'),monthly:v('monthly')==='yes'};
      else if(kind==='change'){
        const source=flows.find(f=>f.id===v('source'));if(!source)throw Error('source');
        const op=v('operation');
        edit={kind:'change-flow',sourceId:source.id,anchor:source.plan.dueDate,series:v('series')==='yes',
          ...(op==='amount'||op==='both'?{amountCents:amount(v('amount'))}:{}),
          ...(op==='date'||op==='both'?{date:v('date')}:{}),...(op==='cancel'?{cancelled:true}:{})};
      }else if(kind==='goal'){
        const changes:Extract<ScenarioEdit,{kind:'goal'}>['changes']={};
        if(v('target'))changes.targetCents=amount(v('target'));
        if(v('targetDate'))changes.targetDate=v('targetDate');
        if(v('monthlyAmount'))changes.monthlyCents=v('monthlyAmount')==='auto'?null:amount(v('monthlyAmount'));
        edit={kind:'goal',goalId:v('source'),changes,...(v('savedDelta')?{savedDeltaCents:amount(v('savedDelta'))}:{})};
      }else{
        if(v('confirmed')!=='yes'||!v('dayCount')||!v('rounding')||!v('schedule'))throw Error('terms');
        const schedule=v('schedule') as ScheduleType;
        const terms:LoanTerms={principalCents:amount(v('principal')),startDate:basis.cashflow.asOfDate,firstDueDate:v('firstDue'),
          dueDayAnchor:integer(v('dueDay'),1,31),termMonths:integer(v('term'),1,1200),
          annualRateMicroPercent:rate(v('apr')),dayCount:v('dayCount') as DayCount,rounding:v('rounding') as Rounding,
          scheduleType:schedule,maxExtensionMonths:0,...(schedule==='annuity'&&v('installment')?{paymentCents:amount(v('installment'))}:{})};
        let change:LoanEdit['change'];
        if(v('loanAction')==='extra')change={kind:'extra',amountCents:amount(v('amount')),strategy:v('strategy')==='reduce-payment'?'reduce-payment':'shorten-term'};
        else if(v('loanAction')==='rate')change={kind:'rate',annualRateMicroPercent:rate(v('newRate'))};
        else if(v('loanAction')==='payment')change={kind:'payment',amountCents:amount(v('amount'))};
        else change={kind:'date',firstDueDate:v('newDate'),dueDayAnchor:integer(v('newDay'),1,31)};
        edit={kind:'loan',loanId:v('source'),sourceSignature:scenarioLoanSignature(basis,v('source')),terms,confirmed:true,change};
      }
      onSave(edit);
    }catch{setError(true);}
  };
  return <form className="fh-sc-form" aria-label="Параметры изменения" onSubmit={submit}>
    {select('kind','Тип изменения',kinds.map(k=>({value:k,label:labels[k]})))}
    {(kind==='income'||kind==='expense'||kind==='reserve')&&<>
      {input('amount','Сумма, ₽',{inputMode:'decimal'})}
      {input('date','Дата',{type:'date',min:kind==='reserve'?basis.cashflow.asOfDate:tomorrow})}{repeat()}
      {kind==='reserve'&&<p className="small-hint">Дополнительное выделение средств уменьшает доступную сумму, но не остаток на счетах.</p>}
    </>}
    {kind==='change'&&<>
      {select('source','Плановая запись', [{value:'',label:'Выберите запись'},...flows.map(f=>({value:f.id,label:f.title+' · '+date(f.plan.dueDate)+' · '+money(f.plan.amountCents)}))])}
      {!flows.length&&<p className="small-hint">Нет доступных будущих записей без связанных оплат и резервов.</p>}
      {select('operation','Изменение',choices([['amount','Новая сумма'],['date','Перенос даты'],['both','Сумма и дата'],['cancel','Отмена']]))}
      {(v('operation')==='amount'||v('operation')==='both')&&input('amount','Новая сумма, ₽',{inputMode:'decimal'})}
      {(v('operation')==='date'||v('operation')==='both')&&input('date','Новая дата',{type:'date',min:tomorrow})}
      {select('series','Применить к',choices([['no','Только выбранной записи'],['yes','Выбранной и следующим повторениям']]))}
      <p className="small-hint">При переносе серии одинаковое число дней прибавляется ко всем её будущим датам. Записи с подтверждёнными оплатами и связанными резервами не изменяются.</p>
    </>}
    {kind==='goal'&&<>
      {select('source','Цель',[{value:'',label:'Выберите цель'},...goals.map(g=>({value:g.id,label:g.title+' · '+money(g.savedCents)+' из '+money(g.targetCents)}))])}
      {input('target','Новая целевая сумма, ₽',{inputMode:'decimal',required:false})}
      {input('targetDate','Новая дата цели',{type:'date',required:false})}
      {input('monthlyAmount','Новый ежемесячный взнос, ₽',{required:false,placeholder:'Сумма или auto'})}
      {input('savedDelta','Изменение накоплений, ₽ (+/−)',{inputMode:'decimal',required:false})}
      <p className="small-hint">Оставьте неизменяемые поля пустыми. «auto» - автоматический размер взноса. Изменение накоплений означает виртуальное выделение или освобождение уже имеющихся денег, не новый доход.</p>
    </>}
    {kind==='loan'&&<>
      {select('source','Кредит',[{value:'',label:'Выберите кредит'},...basis.loans.map(l=>({value:l.loan.id,label:l.title}))])}
      <p className="small-hint">Для сравнения по дневной модели введите условия оставшегося долга на дату расчёта. Это отдельная условная база для обеих линий, а не банковский график. Неоплаченные прошлые платежи и предоплаты блокируют замену графика.</p>
      {input('principal','Подтверждённый основной долг, ₽',{inputMode:'decimal'})}
      {input('term','Оставшийся срок, мес.',{inputMode:'numeric'})}
      {input('apr','Действующая годовая ставка, %',{inputMode:'decimal'})}
      {input('firstDue','Дата следующего платежа',{type:'date',min:tomorrow})}
      {input('dueDay','Договорный день месяца',{inputMode:'numeric'})}
      {select('dayCount','Расчёт дней',choices([['','Выберите правило'],['ACT/365F','ACT/365F'],['ACT/360','ACT/360'],['ACT/ACT-ISDA','ACT/ACT-ISDA'],['30E/360','30E/360']]))}
      {select('rounding','Округление',choices([['','Выберите правило'],['HALF_UP','HALF_UP'],['HALF_EVEN','HALF_EVEN']]))}
      {select('schedule','Тип графика',choices([['','Выберите тип'],['annuity','Аннуитетный'],['differentiated','Дифференцированный']]))}
      {v('schedule')==='annuity'&&input('installment','Текущий фиксированный платёж, ₽',{inputMode:'decimal',required:false,placeholder:'Пусто - рассчитать'})}
      <label className="fh-cf-confirm"><input type="checkbox" checked={v('confirmed')==='yes'} onChange={e=>set('confirmed',e.target.checked?'yes':'no')}/>
        Подтверждаю исходный основной долг на дату расчёта, правила графика и отсутствие непогашенных процентов, комиссий и иных задолженностей.</label>
      {select('loanAction','Изменение кредита',choices([['extra','Досрочное погашение сегодня'],['rate','Новая ставка'],['payment','Новый платёж'],['date','Новая дата платежа']]))}
      {(v('loanAction')==='extra'||v('loanAction')==='payment')&&input('amount','Сумма, ₽',{inputMode:'decimal'})}
      {v('loanAction')==='extra'&&select('strategy','Стратегия',choices([['shorten-term','Уменьшить срок'],['reduce-payment','Уменьшить платёж']]))}
      {v('loanAction')==='rate'&&input('newRate','Новая годовая ставка, %',{inputMode:'decimal'})}
      {v('loanAction')==='date'&&<>{input('newDate','Новая дата следующего платежа',{type:'date',min:tomorrow})}{input('newDay','Новый договорный день',{inputMode:'numeric'})}</>}
    </>}
    {error&&<p role="alert" className="neg">Не удалось рассчитать изменение. Проверьте сумму, даты, полноту исходных условий и отсутствие конфликтующих изменений.</p>}
    <div className="fh-sc-actions"><button type="submit" className="button-primary">{existing?'Сохранить изменение':'Добавить изменение'}</button>
      <button type="button" className="button-secondary" onClick={onCancel}>Отмена</button></div>
  </form>;
}
function summary(basis:ScenarioBasis,edit:ScenarioEdit):string{
  if(edit.kind==='add-flow')return labels[edit.direction]+' · '+money(edit.amountCents)+' · '+date(edit.date)+(edit.monthly?' · ежемесячно':'');
  if(edit.kind==='reserve')return labels.reserve+' · '+money(edit.amountCents)+' · '+date(edit.date)+(edit.monthly?' · ежемесячно':'');
  if(edit.kind==='change-flow')return (basis.flows.find(f=>f.id===edit.sourceId)?.title??'Исходная запись отсутствует')+' · '+date(edit.anchor)+' · '+(edit.cancelled?'Отмена':[
    edit.amountCents!==undefined?money(edit.amountCents):'',edit.date?'Перенос на '+date(edit.date):''].filter(Boolean).join(' · '))+(edit.series?' · серия':'');
  if(edit.kind==='goal')return 'Цель: '+(basis.goals.find(g=>g.record.id===edit.goalId)?.record.events.find(e=>e.type==='create')?.title??'Исходная запись отсутствует');
  return 'Кредит: '+(basis.loans.find(l=>l.loan.id===edit.loanId)?.title??'Исходная запись отсутствует')+' · '+({extra:'Досрочное погашение',rate:'Новая ставка',payment:'Новый платёж',date:'Новая дата'}[edit.change.kind]);
}
function Chart({baseline,scenario}:{baseline:CashflowResult;scenario:CashflowResult}){
  const b=baseline.days.filter(d=>d.date>=baseline.asOfDate),a=scenario.days.filter(d=>d.date>=scenario.asOfDate);
  const values=[0,...b.map(d=>d.expectedAvailableCents),...a.map(d=>d.expectedAvailableCents)];
  const min=Math.min(...values),max=Math.max(...values),span=Math.max(1,max-min);
  const x=(i:number)=>68+i*632/Math.max(1,b.length-1),y=(n:number)=>16+(max-n)*174/span;
  const path=(rows:CashflowResult['days'])=>rows.map((d,i)=>i===0?'M'+x(i)+' '+y(d.expectedAvailableCents):'H'+x(i)+'V'+y(d.expectedAvailableCents)).join(' ');
  return <article className="surface fh-sc-chart"><h2>Доступные средства</h2>
    <div className="fh-sc-legend"><span>Базовый план</span><span>Сценарий</span></div>
    <svg viewBox="0 0 720 224" role="img" aria-label={'Доступные средства: базовый минимум '+money(baseline.minimumExpectedAvailableCents)+', минимум сценария '+money(scenario.minimumExpectedAvailableCents)+'. Полное сравнение ниже.'}>
      {[0,.25,.5,.75,1].map(f=>{const n=Math.round(max-span*f);return <g key={f}><line x1="68" x2="700" y1={y(n)} y2={y(n)} className="fh-sc-gridline"/><text x="60" y={y(n)+4} textAnchor="end">{new Intl.NumberFormat('ru-RU',{notation:'compact',maximumFractionDigits:1}).format(n/100)}</text></g>;})}
      <line x1="68" x2="700" y1={y(0)} y2={y(0)} className="fh-sc-zero"/>
      <path d={path(b)} className="fh-sc-base"/><path d={path(a)} className="fh-sc-variant"/>
      <text x="68" y="214">{baseline.asOfDate.slice(5).split('-').reverse().join('.')}</text>
      <text x="700" y="214" textAnchor="end">{baseline.endDate.slice(5).split('-').reverse().join('.')}</text>
    </svg>
    <p className="small-hint">Суммы по дням, после вычета зарезервированных средств. График не отражает внутридневной порядок операций.</p>
  </article>;
}
function metricTotal(r:CashflowResult,kind:'income'|'expense'){
  const n=r.days.reduce((sum,d)=>sum+BigInt(kind==='income'?d.projectedIncomeCents:d.projectedExpenseCents),0n);
  return n>BigInt(Number.MAX_SAFE_INTEGER)?null:Number(n);
}
function IncomeChange({basis,apply}:{basis:ScenarioBasis;apply:(edits:ScenarioEdit[])=>void}){
  const sources=editableScenarioFlows(basis).filter(f=>f.plan.kind==='income');
  const [id,pick]=useState('');
  const [percent,change]=useState(20);
  const [duration,months]=useState(3);
  const first=sources.find(f=>f.id===id)??sources[0];
  if(!first)return <p>Для снижения дохода нужна будущая зарплата в плане.</p>;
  const end=addMonthsAnchored(first.plan.dueDate,duration);
  const horizon=addMonthsAnchored(basis.cashflow.asOfDate,basis.cashflow.horizonMonths);
  const affected=sources.filter(f=>f.seriesId===first.seriesId&&f.plan.dueDate>=first.plan.dueDate&&f.plan.dueDate<end&&f.plan.dueDate<=horizon);
  return <details><summary>Что будет, если доход уменьшится?</summary>
    <label className="field">Первое поступление<select value={first.id} onChange={e=>pick(e.target.value)}>{sources.map(f=><option value={f.id} key={f.id}>{f.title} · {f.plan.dueDate}</option>)}</select></label>
    <label className="field">Снижение на {percent}%<input type="range" min={1} max={100} value={percent} onChange={e=>change(+e.target.value)}/></label>
    <button type="button" onClick={()=>{change(100);months(3)}}>Пауза на три месяца</button>
    <label className="field">Срок в месяцах<select value={duration} onChange={e=>months(+e.target.value)}>{[1,3,6,12].map(n=><option key={n}>{n}</option>)}</select></label>
    <p>Меняются только запланированные поступления этой серии до {end} (исключая границу) в пределах прогноза. Найдено: {affected.length}.</p>
    <button type="button" className="button-secondary" disabled={!affected.length||affected.length>100} onClick={()=>apply(affected.map(f=>({kind:'change-flow',sourceId:f.id,series:false,anchor:f.plan.dueDate,...(percent===100?{cancelled:true}:{amountCents:Number((BigInt(f.plan.amountCents)*BigInt(100-percent)+50n)/100n)})})))}>Рассчитать снижение</button>
  </details>
}
export function ScenarioWorkspace({basis,visible,archive}:{archive?:Archive;basis:ScenarioBasis|null;visible:boolean}){
  const next=useRef(1);
  const [invalid,setInvalid]=useState('');
  const [items,setItems]=useState<Item[]>([]);
  const [active,setActive]=useState(0);
  const [editIndex,setEditIndex]=useState<number|null>(null);
  const [formVersion,setFormVersion]=useState(0);
  const stamp=archive?archive.revision+':'+archive.day:'';

  const item=items.find(i=>i.id===active);
  const stale=!!item?.edits.length&&!!stamp&&stamp!==item?.stamp;
  const comparison=useMemo(()=>{
    if(!basis||!visible||stale)return null;
    try{return compareScenario(basis,item?.edits??[]);}catch{return null;}
  },[basis,visible,item,stale]);
  const choose=(id:number)=>{setActive(id);setEditIndex(null);};
  const update=(patch:Partial<Pick<Item,'name'|'edits'|'stamp'>>)=>setItems(list=>list.map(i=>i.id===active?{...i,...patch}:i));
  const create=()=>{const id=next.current++;setItems(list=>[...list,{id,stamp,name:'Сценарий '+id,edits:[]}]);choose(id);};
  const open=(index:number)=>{setEditIndex(index);setFormVersion(n=>n+1);};
  if(!visible)return null;
  if(!basis)return <p className="surface small-hint" role="status">Для моделирования подтвердите начальные остатки и актуальный финансовый снимок. Временные изменения остаются в открытом разделе, но расчёт скрыт до сверки.</p>;
  if(stale)return <section className="surface"><p role="status">Бюджет изменился. Старый результат скрыт.</p><button type="button" onClick={()=>update({stamp})}>Пересчитать на новых данных</button><button type="button" onClick={()=>choose(0)}>К базовому прогнозу</button></section>;
  const c=comparison;
  const saved=item?.saved;
  function restore(row:Saved){
    if(!basis)return;try{compareScenario(basis,row.edits)}catch{setInvalid(row.name);return}setInvalid("");const id=next.current++;setItems(list=>[...list,{id,stamp,name:row.name,edits:row.edits,saved:row}]);archive?.setHorizon(row.horizon);choose(id);
  }
  async function persist(copy:boolean){
    if(!archive?.write||!item||!comparison||!item.name.trim())return;
    const id=copy||!saved?crypto.randomUUID():saved.id;
    const row:Saved={id,kind:'scenario',version:copy?0:saved?.version??0,name:copy?item.name.trim().slice(0,51)+' (копия)':item.name.trim(),edits:item.edits,baseline_date:archive.day,horizon:archive.horizon,revision:archive.revision,archived:false};
    if(await archive.daily.load(row)){
      if(!copy)setItems(list=>list.map(i=>i.id===item.id?{...i,saved:{...row,version:row.version+1}}:i));
    }
  }
  const a=c?.baseline,b=c?.scenario;
  const gap=(r:CashflowResult)=>r.firstCashGap?date(r.firstCashGap.date)+' · '+money(r.firstCashGap.shortfallCents):'Нет';
  const rows:aRow[]=a&&b&&c?[
    ['Начальный подтверждённый остаток',money(a.confirmedAsOfBalanceCents),money(b.confirmedAsOfBalanceCents)],
    ['Ожидаемые доходы',money(metricTotal(a,'income')),money(metricTotal(b,'income'))],
    ['Ожидаемые расходы',money(metricTotal(a,'expense')),money(metricTotal(b,'expense'))],
    ['Итоговый остаток на счетах',money(a.expectedClosingBalanceCents),money(b.expectedClosingBalanceCents)],
    ['Итог доступных средств',money(a.expectedClosingAvailableCents),money(b.expectedClosingAvailableCents)],
    ['Максимальная нехватка',money(Math.max(0,-a.minimumExpectedAvailableCents)),money(Math.max(0,-b.minimumExpectedAvailableCents))],
    ['Минимум доступных средств',money(a.minimumExpectedAvailableCents),money(b.minimumExpectedAvailableCents)],
    ['Первый кассовый разрыв',gap(a),gap(b)],
    ['Итоговая задолженность (оценка)',money(c.baselineDebtCents),money(c.scenarioDebtCents)],
    ['Резервы и накопления к концу периода',money(a.expectedClosingReservedCents),money(b.expectedClosingReservedCents)]
  ]:[];
  type aRow=[string,string,string];
  return <div className="fh-sc-workspace">
    <div className="surface fh-sc-notice"><strong>Режим моделирования</strong><p>Изменения не затрагивают реальный бюджет, счета, историю платежей или резервные копии. {archive?'Сохраняются только выбранные параметры. Несохранённые изменения пропадут при выходе.':'Сценарии временные: при выходе из раздела или перезапуске они удаляются.'}</p></div>
    {archive&&<section className="surface"><h2>Сохранённые сценарии</h2>
{invalid&&<p role="alert">{invalid} · Параметры несовместимы с текущим планом. Проверьте даты и доступность исходных записей.</p>}
{archive.daily.error&&<p role="alert">{archive.daily.error} <button type="button" className="button-secondary" onClick={()=>void archive.daily.load()}>Обновить</button></p>}
{archive.daily.busy&&<p role="status">Обновляем данные…</p>}
{archive.daily.value&&!archive.daily.value.scenarios?.length&&<p>Пока нет сохранённых сценариев.</p>}
{archive.daily.value?.scenarios?.map(row=><div key={row.id} className="fh-sc-tabs"><span>{row.name} · {row.baseline_date} · {row.horizon} мес. {row.archived?'· Архив':''}</span>
<button type="button" className="button-secondary" disabled={items.length>=20} onClick={()=>restore(row)}>{row.revision!==archive.revision||row.baseline_date!==archive.day?'План изменился · открыть и пересчитать':'Открыть'}</button>
{archive.write&&!row.archived&&<button type="button" className="button-secondary" disabled={archive.daily.busy} onClick={()=>void archive.daily.load({...row,kind:'scenario',archived:true})}>В архив</button>}</div>)}
{saved&&(saved.revision!==archive.revision||saved.baseline_date!==archive.day)&&<p role="status">Исходный план устарел. Сравнение использует текущий прогноз. Проверьте параметры.</p>}
{!archive.write?<p>Только просмотр</p>:item&&<div className="fh-sc-tabs"><button type="button" className="button-primary" disabled={!!saved?.archived||!c||!item.edits.length||archive.daily.busy||!item.name.trim()||editIndex!==null} onClick={()=>void persist(false)}>Сохранить сценарий</button><button type="button" className="button-secondary" disabled={!c||!item.edits.length||archive.daily.busy||!item.name.trim()||editIndex!==null} onClick={()=>void persist(true)}>Создать копию</button></div>}</section>}
<div className="surface fh-sc-tabs" role="group" aria-label="Сценарии">
      <button type="button" className="button-secondary" aria-pressed={active===0} onClick={()=>choose(0)}>Базовый план</button>
      {items.map(i=><button type="button" className="button-secondary" key={i.id} aria-pressed={active===i.id} onClick={()=>choose(i.id)}>{i.name.trim()||'Без названия'}</button>)}
      <button type="button" className="button-primary" disabled={items.length>=20} onClick={create}>Создать сценарий</button>
    </div>
    {a&&b&&<div className="fh-cf-summary" aria-live="polite">
      {[
        ['Итог доступных средств',money(b.expectedClosingAvailableCents),'К базе: '+delta(b.expectedClosingAvailableCents,a.expectedClosingAvailableCents)],
        ['Минимум за период',money(b.minimumExpectedAvailableCents),'К базе: '+delta(b.minimumExpectedAvailableCents,a.minimumExpectedAvailableCents)],
        ['Кассовый разрыв',b.firstCashGap?money(b.firstCashGap.shortfallCents):'Нет',b.firstCashGap?date(b.firstCashGap.date):'Дефицит не прогнозируется'],
        ['Резервы к концу периода',money(b.expectedClosingReservedCents),'К базе: '+delta(b.expectedClosingReservedCents,a.expectedClosingReservedCents)]
      ].map(([label,value,note])=><article key={label} className="surface fh-cf-metric"><span>{label}</span><strong>{value}</strong><small>{note}</small></article>)}
    </div>}
    {!c&&<p className="surface neg" role="alert">Сценарий больше не согласуется с исходным планом или содержит неподдерживаемые условия. Предыдущий результат скрыт. Проверьте или удалите изменения.</p>}
    <div className="fh-sc-columns">
      {a&&b?<Chart baseline={a} scenario={b}/>:<div className="surface"><h2>Прогноз недоступен</h2><p className="small-hint">Исправьте параметры сценария.</p></div>}
      <article className="surface fh-sc-editor"><h2>Параметры сценария</h2>
        {!item?<p className="small-hint">Выберите или создайте сценарий. Базовый план доступен только для чтения.</p>:<>
          <label className="field"><span>Название сценария</span><input maxLength={60} value={item.name} onChange={e=>update({name:e.target.value})}/></label>
          {item.edits.length===0&&editIndex===null&&<IncomeChange basis={basis} apply={edits=>update({edits})}/>}
          {item.edits.length===0&&<p className="small-hint">Изменений пока нет. Сценарий совпадает с базовым планом.</p>}
          {item.edits.map((e,i)=><div className="fh-sc-edit-row" key={i}><span>{summary(basis,e)}</span>
            <div className="fh-sc-actions"><button type="button" className="button-secondary" aria-label={'Изменить параметр '+(i+1)} onClick={()=>open(i)}>Изменить</button>
              <button type="button" className="button-secondary" aria-label={'Удалить параметр '+(i+1)} onClick={()=>{update({edits:item.edits.filter((_,j)=>i!==j)});setEditIndex(null);}}>Удалить</button></div></div>)}
          {editIndex===null?<button type="button" className="button-primary" disabled={item.edits.length>=100} onClick={()=>open(item.edits.length)}>Добавить параметр</button>:
            <Editor key={item.id+':'+formVersion} basis={basis} existing={item.edits[editIndex]??null} onCancel={()=>setEditIndex(null)}
              onSave={edit=>{const edits=[...item.edits];edits[editIndex]=edit;compareScenario(basis,edits);update({edits});setEditIndex(null);}}/>}
          <div className="fh-sc-actions"><button type="button" className="button-secondary" onClick={()=>{update({edits:[]});setEditIndex(null);}}>Сбросить сценарий</button>
            <button type="button" className="button-secondary" onClick={()=>{setItems(list=>list.filter(i=>i.id!==active));choose(0);}}>{saved?'Закрыть черновик':'Удалить сценарий'}</button></div>
        </>}
      </article>
    </div>
    {a&&b&&c&&<article className="surface fh-sc-comparison"><h2>Сравнение с базовым планом</h2>
      {c.loanBasisChanged&&<p className="small-hint" role="status">Обе линии пересчитаны по введённым условиям оставшегося кредита. База может отличаться от обычного прогноза; разные договорные допущения между сценариями нельзя сравнивать напрямую.</p>}
      <table aria-label="Сравнение финансовых результатов"><thead><tr><th scope="col">Показатель</th><th scope="col">База</th><th scope="col">Сценарий</th></tr></thead><tbody>
        {rows.map(([label,base,variant])=><tr key={label}><th scope="row">{label}</th><td>{base}</td><td>{variant}</td></tr>)}
        {c.goals.map(g=><tr key={g.id}><th scope="row">Цель: {g.title} · срок</th><td>{date(g.baselineDate)}</td><td>{date(g.scenarioDate)}</td></tr>)}
      </tbody></table>
      <p className="small-hint">Кредитные расчёты приблизительные. Банковская точность не подтверждена. Срок цели рассчитан по плану накоплений, не гарантирует наличия свободных средств.</p>
      <p className="small-hint">Перенос или отмена резервируемого обязательства требует согласованного пересчёта его платежа и резерва. Такие операции защищены от независимого редактирования.</p>
    </article>}
  </div>;
}
