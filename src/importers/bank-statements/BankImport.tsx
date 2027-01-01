import {take,statementSheet} from '../../excel/unified.mjs';
import {useEffect,useMemo,useRef,useState,type ChangeEvent} from 'react';
import {useDaily} from '../../react/DailyTemplates';
import {BankRules} from '../../react/BankRules';
import {suggestions} from '../../excel/suggestions.mjs';
import {Icon} from '../../react/Calendar';
import {formatRubMinor,formatSummaryMinor,parseRubMinor} from '../../react/accounts-view-model';
import {projectServerPaymentPlanner} from '../../react/reserves-finance-gateway';
import {snapshotMessage} from '../../cloud/complete-snapshot.mjs';
import {statementSchedule,validStatementBindings} from './occurrences.ts';
import {readBankStatementFile,suggestColumnMapping,normalizeBankStatement,
  reconcileBankStatement,draftBankImportBatch} from './index.ts';
import {loadSignedBankSnapshot,loadOlderSignedBankHistory,type SignedBankSnapshot} from './server.ts';
import {buildBankCommitRequest,buildBankUndoRequest,
  commitConfirmedBankBatch,undoConfirmedBankBatch} from './save.ts';
import {emptyGuestBankLedger,guestBankMovements,guestBankBalance} from './guest-ledger.js';
import type {BankStatementTable,BankImportPreview,ColumnMapping,MappableField,
  ReconciliationResult,ImportBatchPlan} from './types.ts';
import type {GuestBankLedger} from '../../types/finance.ts';
import './bank-import.css';
import {captureFinanceSpace,scopeFinanceTransport} from '../../cloud/family-space.mjs';

export interface BankImportProps {
  mode:'guest'|'account';
  verifiedActorUserId:string|null;
  guestLedger:GuestBankLedger|null;
  guestRevision:number;
  onBack:()=>void;
  onOpenAccounts:()=>void;
  onGuestAddAccount:(name:string,openingMinor:number,revision:number)=>Promise<void>;
  onGuestCommit:(plan:ImportBatchPlan,digest:string,revision:number)=>Promise<void>;
  onGuestUndo:(key:string,revision:number)=>Promise<void>;
}
const fields:{key:MappableField;label:string}[]=[
  {key:'date',label:'Дата'},{key:'amount',label:'Сумма'},
  {key:'income',label:'Приход'},{key:'expense',label:'Расход'},
  {key:'description',label:'Описание'},{key:'account',label:'Счёт'},
  {key:'targetAccount',label:'Счёт назначения'},{key:'kind',label:'Тип'},
  {key:'currency',label:'Валюта'},{key:'category',label:'Категория'},
  {key:'externalId',label:'Банковский ID'},
];
const money=(minor:number)=>formatRubMinor(minor);
function formatAmount(value:number,kind:string){
  return (kind==='income'?'+':kind==='expense'||kind==='transfer'?'−':'')+money(value);
}
export function BankImport({mode,verifiedActorUserId,guestLedger,guestRevision,
  onBack,onOpenAccounts,onGuestAddAccount,onGuestCommit,onGuestUndo}:BankImportProps){
  const scope=useMemo(captureFinanceSpace,[]);
  const transport=useMemo(()=>scopeFinanceTransport(fetch,scope),[scope]);
  const bytes=useRef<Uint8Array|null>(null);
  const locked=useRef(false);
  const [filename,setFilename]=useState('');
  const [table,setTable]=useState<BankStatementTable|null>(null);
  const [mapping,setMapping]=useState<ColumnMapping>({});
  const [defaultAccount,setDefaultAccount]=useState('');
  const [codec,setCodec]=useState('auto');
  const [separator,setSeparator]=useState('auto');
  const [sheet,setSheet]=useState('');
  const [header,setHeader]=useState('');
  const [order,setOrder]=useState<'DMY'|'MDY'>('DMY');
  const [numberFormat,setNumberFormat]=useState<'auto'|'dot-decimal'|'comma-decimal'>('auto');
  const [transferDirection,setTransferDirection]=useState<'signed-source'|'from-to'>('signed-source');
  const [decisions,setDecisions]=useState<Record<string,'include'|'skip'|'reviewed'>>({});
  const [server,setServer]=useState<SignedBankSnapshot|null>(null);
  const [serverBusy,setServerBusy]=useState(false);
  const [historyBusy,setHistoryBusy]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [accountName,setAccountName]=useState('');
  const [opening,setOpening]=useState('0');

  const guest=useMemo(()=>guestLedger||emptyGuestBankLedger(),[guestLedger]);
  useEffect(()=>{
    if(mode==='guest'){setServer(null);setServerBusy(false);return;}
    const controller=new AbortController();
    setServer(null);
    if(!verifiedActorUserId||scope!==captureFinanceSpace()||scope?.signal.aborted){
      setServerBusy(false);setError(snapshotMessage({code:'locked'}));return;
    }
    const invalidate=()=>{
      controller.abort();setServer(null);setServerBusy(false);
      setError(snapshotMessage({code:'locked'}));
    };
    scope?.signal.addEventListener('abort',invalidate);
    setServerBusy(true);
    void loadSignedBankSnapshot(verifiedActorUserId,fetch,controller.signal).then(view=>{
      if(!controller.signal.aborted){setServer(view);setError('');setServerBusy(false);}
    }).catch(reason=>{
      if(!controller.signal.aborted){
        setServerBusy(false);setError(snapshotMessage(reason));
      }
    });
    return ()=>{controller.abort();scope?.signal.removeEventListener('abort',invalidate);};
  },[mode,verifiedActorUserId,refresh,scope]);

  // Paging the audit must not recreate financial selectors or clear the
  // user's exclusion/review decisions for already-visible statement rows.
  // Only a NEW authoritative account/movement snapshot may re-run reconciliation.
  const serverAccounts=server?.accounts;
  const serverMovements=server?.movements;
  const accounts=useMemo(()=>mode==='guest'
    ?guest.accounts.map(a=>({id:a.id,name:a.name,currency:'RUB' as const}))
    :(serverAccounts||[]).map(a=>({id:a.id,name:a.name,currency:'RUB' as const})),
    [mode,guest,serverAccounts]);
  const existing=useMemo<import('./types').ExistingBankMovement[]>(()=>mode==='guest'
    ?guestBankMovements(guest):serverMovements||[],[mode,guest,serverMovements]);

  // Never reconcile an earlier preview with a new ledger, even for one render
  // before the normalization effect runs. A refresh has no accounts in flight.
  const input=useMemo(()=>table&&accounts.length?{
    table,options:{mapping,accounts,defaultAccountId:defaultAccount||undefined,
      dateOrder:order,numberFormat,transferDirection},
  }:null,[table,mapping,accounts,defaultAccount,order,numberFormat,transferDirection]);
  const [normalized,setPreview]=useState<{input:NonNullable<typeof input>;data:BankImportPreview}|null>(null);
  const preview=normalized?.input===input?normalized.data:null;
  useEffect(()=>{
    if(!input){setPreview(null);return;}
    let active=true;
    void normalizeBankStatement(input.table,input.options).then(data=>{
      if(active)setPreview({input,data});
    }).catch(()=>{if(active)setError('Не удалось распознать строки');});
    return ()=>{active=false;};
  },[input]);
  const daily=useDaily(verifiedActorUserId||'',mode==='account'?server?.profileId||'':'',server?.revision||0);
  function describePayment(id:string){
    const paid=daily.value?.payments?.find(p=>p.transaction_id===id);
    const plan=daily.value?.obligations?.find(p=>p.id===paid?.obligation_id);
    return plan&&paid?plan.title+' · '+paid.occurrence_on:'Платёж · '+id.slice(-6);
  }
  const [bindings,bind]=useState<Record<string,string>>({});
  const candidates=useMemo(()=>{
    try{
      return statementSchedule(projectServerPaymentPlanner(server?.plannerEntities??[]),server?.reservedPlans);
    }catch{return null;}
  },[server?.plannerEntities,server?.reservedPlans]);
  const paid=useMemo(()=>new Set(existing.filter(m=>m.linkedPaymentId&&!m.sourceKey&&!m.voidedAt)
    .map(m=>m.id)),[existing]);
  const describe=(c:{due:string;left:number;title:string})=>
    c.due.split('-').reverse().join('.')+' · '+formatSummaryMinor(c.left)+' · '+c.title;
  const [picked,pick]=useState<Record<string,string>>({});
  useEffect(()=>pick({}),[preview,server?.revision,daily.value]);
  const original:ReconciliationResult|null=useMemo(()=>
    preview?reconcileBankStatement(preview,existing):null,[preview,existing]);
  const compared=useMemo(()=>{
    if(!original||!preview||mode!=='account')return original;
    const updated=reconcileBankStatement({...preview,rows:preview.rows.map(row=>{
      const op=row.operation;
      if(!op||op.kind!=='expense')return row;
      const category=daily.value?.categories?.find(c=>c.id===picked[op.sourceKey]);
      return category?{...row,operation:{...op,category:category.name}}:row;
    })},existing);
    return {...updated,rows:updated.rows.map((row,i)=>{
      const before=original.rows[i]!;
      if(before.status==='duplicate'||before.status==='invalid')return before;
      if(before.status==='possible-duplicate'&&row.status==='ready')return {...row,status:before.status,warnings:before.warnings};
      return row;
    })};
  },[original,preview,picked,daily.value,existing,mode]);
  // A stale revision must not silently turn an intended payment into a new debit.
  useEffect(()=>{setDecisions({});bind({})},
    [table,mapping,defaultAccount,order,numberFormat,transferDirection,verifiedActorUserId,mode]);
  const allRows=compared?.rows||[];
  const selected=allRows.filter(row=>row.operation&&(
    row.status==='ready'&&decisions[row.operation.sourceKey]!=='skip'||
    row.status==='possible-duplicate'&&decisions[row.operation.sourceKey]==='reviewed'
  ));
  const keys=selected.map(row=>row.operation!.sourceKey);
  const allowed=selected.filter(row=>row.status==='possible-duplicate').map(row=>row.operation!.sourceKey);
  const summary=selected.reduce((acc,row)=>{
    const op=row.operation!;
    if(op.kind==='income')acc.income+=op.amountCents;
    else if(op.kind==='expense'){if(!bindings[op.sourceKey]?.startsWith('paid|'))acc.expense+=op.amountCents;}
    else acc.transfer+=op.amountCents;
    return acc;
  },{income:0,expense:0,transfer:0});
  const validLinks=!!candidates&&validStatementBindings(selected,bindings,candidates,paid);
  const canSave=validLinks&&scope?.writable!==false&&!!table&&!!compared&&selected.length>0&&selected.length<=1000&&
    !busy&&!daily.busy&&!serverBusy&&(mode==='guest'||!!server);

  async function parse(options:{sheet?:string;header?:number;codec?:string;separator?:string;name?:string}={}){
    if(!bytes.current)return;
    setBusy(true);setError('');setPreview(null);
    try{
      const next=await readBankStatementFile(bytes.current,{
        filename:options.name||filename,
        sheetName:options.sheet||undefined,headerRowNumber:options.header,
        csvEncoding:(options.codec&&options.codec!=='auto'?options.codec:'auto') as
          'auto'|'utf-8'|'windows-1251'|'windows-1252'|'ibm866'|'utf-16le'|'utf-16be',
        csvDelimiter:(options.separator&&options.separator!=='auto'?options.separator:undefined) as
          ','|';'|'\t'|'|'|undefined,
      });
      setTable(next);setSheet(next.sheetName||'');
      setMapping(suggestColumnMapping(next.headers).mapping);
    }catch{setTable(null);setError('Файл повреждён, превышает лимит или выбран неверный формат.');}
    finally{setBusy(false);}
  }
  async function chooseFile(event:ChangeEvent<HTMLInputElement>){
    const file=event.target.files?.[0];event.target.value='';
    if(file)await loadFile(file);
  }
  useEffect(()=>{
   if(mode==='account'&&server?.profileId&&scope?.writable!==false){
    const file=take('bank',verifiedActorUserId,server.profileId);
    if(file)void loadFile(file)
   }
  },[mode,verifiedActorUserId,server?.profileId,scope?.writable]);
  async function loadFile(file:File){
    if(!/\.(csv|xlsx)$/i.test(file.name)||file.size===0||
      file.size>(/\.csv$/i.test(file.name)?4_000_000:6_000_000)){
      setError('Выберите CSV до 4 МБ или XLSX до 6 МБ');return;
    }
    // Hide the previous file's choices before the asynchronous XLSX reader starts.
    setBusy(true);setTable(null);setPreview(null);bytes.current=null;
    try{bytes.current=new Uint8Array(await file.arrayBuffer());}
    catch{setError('Не удалось прочитать файл.');setBusy(false);return;}
    setFilename(file.name.slice(0,160));setCodec('auto');setSeparator('auto');
    setHeader('');setDecisions({});setNotice('');
    await parse({name:file.name,sheet:statementSheet(file)});
  }
  async function save(){
    if(!canSave||!table||!compared||locked.current)return;
    locked.current=true;setBusy(true);setError('');setNotice('');
    try{
      const plan=await draftBankImportBatch(compared,keys,allowed);
      if(mode==='guest')await onGuestCommit(plan,table.fileDigest,guestRevision);
      else{
        if(!server)throw Error('Нет серверного подтверждения');
        const request=buildBankCommitRequest(plan,compared,table.fileDigest,{
          revision:server.revision,etag:server.etag,clientMutationId:crypto.randomUUID(),
          categoryIds:Object.fromEntries(Object.entries(picked).filter(([,id])=>daily.value?.categories?.some(c=>c.id===id))),
          accountEntityRevisions:Object.fromEntries(server.accounts.map(a=>[a.id,a.entityRevision])),
        });
        for(const row of request.operations){
          const value=bindings[row.source_key];
          if(!value)continue;
          const [id,date]=value.split('|');
          Object.assign(row,{match:id==='paid'?{payment:date}:{plan:id,due:date},category:null});
          Reflect.deleteProperty(row,'category_id');
        }
        await commitConfirmedBankBatch(request,server.etag,transport);
        setRefresh(v=>v+1);
      }
      setNotice('Импорт подтверждён: '+plan.operations.length+' операций');
      bytes.current=null;setTable(null);setPreview(null);
    }catch{
      setError('Сохранение не подтверждено. Прежде чем повторять, обновите сверку и историю.');
      if(mode==='account')setRefresh(v=>v+1);
    }finally{locked.current=false;setBusy(false);}
  }
  async function undo(batchKey:string){
    if(scope?.writable===false||locked.current||busy||!window.confirm(
      'Отменить всю партию? Операции останутся в истории с отметкой об отмене.'))return;
    locked.current=true;setBusy(true);setError('');setNotice('');
    try{
      if(mode==='guest')await onGuestUndo(batchKey,guestRevision);
      else{
        if(!server)throw Error('Нет подтверждённого сервера');
        const request=buildBankUndoRequest(batchKey,'Отмена по подтверждению владельца',{
          revision:server.revision,etag:server.etag,clientMutationId:crypto.randomUUID(),
          accountEntityRevisions:{},
        });
        await undoConfirmedBankBatch(request,server.etag,transport);
        setRefresh(x=>x+1);
      }
      setNotice('Отмена партии подтверждена');
    }catch{
      setError('Отмена отклонена. Проверьте последующие изменения и ревизию профиля.');
      if(mode==='account')setRefresh(x=>x+1);
    }finally{locked.current=false;setBusy(false);}
  }
  async function loadOlderHistory(){
    if(mode!=='account'||!server||server.historyNextCursor===null||
      historyBusy||busy)return;
    setHistoryBusy(true);setError('');
    try{
      const current=server;
      const page=await loadOlderSignedBankHistory(current,transport);
      // Validation must be pure: never set React error state from inside a
      // state updater, which StrictMode can replay during concurrent rendering.
      if(page.batches.some(batch=>
        current.batches.some(existing=>existing.batch_id===batch.batch_id))){
        throw Error('Повторная страница истории; обновите финансовую сверку.');
      }
      setServer(previous=>{
        if(!previous||previous.revision!==current.revision||
          previous.profileId!==current.profileId||previous.actor!==current.actor||
          previous.etag!==current.etag||
          previous.historyNextCursor!==current.historyNextCursor)return previous;
        return {...previous,batches:[...previous.batches,...page.batches],
          historyNextCursor:page.historyNextCursor};
      });
    }catch(reason){
      if((reason as {code?:string})?.code==='locked'){
        setServer(null);setError(snapshotMessage(reason));
      }else setError('Не удалось проверить предыдущую страницу истории. Обновите сверку.');
    }finally{setHistoryBusy(false);}
  }
  async function addAccount(){
    if(busy||!accountName.trim())return;
    setBusy(true);setError('');
    try{
      await onGuestAddAccount(accountName,parseRubMinor(opening,true),guestRevision);
      setAccountName('');setOpening('0');setNotice('Счёт создан');
    }catch{setError('Не удалось создать счёт. Проверьте данные и актуальность профиля.');}
    finally{setBusy(false);}
  }
  const history=mode==='guest'?guest.batches.map(b=>({
    key:b.batchKey,id:b.batchKey,label:'Ревизия '+b.committedStateRevision,
    count:b.operationCount,status:b.cancelledStateRevision===null?'committed':'cancelled',
    canUndo:b.cancelledStateRevision===null&&guestRevision===b.committedStateRevision,
  })).reverse():(server?.batches||[]).map(b=>({
    key:b.batch_key,id:b.batch_id,label:new Date(b.committed_at).toLocaleDateString('ru-RU'),
    count:b.operation_count,status:b.status,
    canUndo:b.status==='committed'&&b.committed_revision===server?.revision,
  }));
  return <section className="fh-bank-screen">
    <header className="page-header fh-bank-header"><div>
      <div className="eyebrow">БАНКОВСКИЕ ОПЕРАЦИИ</div><h1>Импорт выписки</h1>
      <p className="subtitle">Загрузите CSV или XLSX. Проверьте совпадения до сохранения.</p>
    </div><div className="header-tools">
      <button type="button" className="button-secondary" onClick={()=>
        document.getElementById('fh-bank-history')?.scrollIntoView({behavior:'smooth'})}>
        <Icon name="archive"/> История партий
      </button>
      <button type="button" className="button-secondary" onClick={onBack}>К счетам</button>
    </div></header>
    <nav className="surface fh-bank-steps" aria-label="Этапы импорта">
      {['Файл','Колонки','Сверка','Результат'].map((label,index)=>
        <span key={label} className={index===2&&table?'current':''}>
          <b>{index+1}</b>{label}</span>)}
    </nav>
    {error&&<p className="fh-bank-error" role="alert">{error}</p>}
    {notice&&<p className="fh-bank-notice" role="status">{notice}</p>}
    {!candidates&&<p className="fh-bank-error" role="alert">{snapshotMessage(null)}</p>}
    {mode==='account'&&server?.profileId&&scope?.writable!==false&&<BankRules key={server.profileId} daily={daily} blocked={busy||serverBusy}/>}
    <div className="fh-bank-columns"><div className="fh-bank-main">
      <section className="surface fh-bank-panel">
        <h2>Выбранная выписка</h2>
        <p className="small-hint">Исходный файл остаётся на устройстве и не отправляется на сервер.</p>
        <div className="fh-bank-file"><Icon name="sheet"/><span>
          <strong>{filename||'Файл не выбран'}</strong>
          <small>{table?table.rows.length+' строк · '+table.format.toUpperCase():
            'CSV или XLSX, до 6 МБ'}</small>
        </span><label className="button-secondary">Выбрать файл
          <input type="file" accept=".csv,.xlsx" aria-label="Банковская выписка"
            onChange={e=>void chooseFile(e)} disabled={busy||scope?.writable===false}/>
        </label></div>
        {table&&<div className="fh-bank-format">
          {table.format==='xlsx'&&(table.availableSheets?.length||0)>1&&
            <label className="field">Лист XLSX<select value={sheet}
              onChange={e=>setSheet(e.target.value)}>
              {table.availableSheets!.map(name=><option key={name}>{name}</option>)}
            </select></label>}
          {table.format==='csv'&&<>
            <label className="field">Кодировка<select value={codec} onChange={e=>setCodec(e.target.value)}>
              {['auto','utf-8','windows-1251','windows-1252','ibm866','utf-16le','utf-16be']
                .map(name=><option key={name}>{name}</option>)}</select></label>
            <label className="field">Разделитель<select value={separator}
              onChange={e=>setSeparator(e.target.value)}>
              {[['auto','Автоматически'],[';', ';'],[',',','],['\t','Табуляция'],['|','|']]
                .map(([value,label])=><option key={value} value={value}>{label}</option>)}
            </select></label>
          </>}
          <label className="field">Строка заголовка (1-100)
            <input type="number" min="1" max="100" value={header}
              placeholder={String(table.headerRowNumber)}
              onChange={e=>setHeader(e.target.value)}/></label>
          <button type="button" className="button-secondary" disabled={busy}
            onClick={()=>void parse({sheet,header:header?Number(header):undefined,codec,separator})}>
            Применить формат</button>
        </div>}
      </section>
      {mode==='guest'&&<section className="surface fh-bank-panel">
        <h2>Локальные банковские счета</h2>
        <p className="small-hint">Начальный остаток задаётся явно, отдельно от плановых платежей.</p>
        {!!guest.accounts.length&&<div className="fh-bank-account-list" aria-label="Остатки банковских счетов">
          {guest.accounts.map(a=><div key={a.id} className="fh-bank-account">
            <strong>{a.name}</strong>
            <span>{money(guestBankBalance(guest,a.id))}</span>
          </div>)}
        </div>}
        <div className="fh-bank-fields">
          <label className="field">Название<input maxLength={160} value={accountName}
            onChange={e=>setAccountName(e.target.value)}/></label>
          <label className="field">Начальный остаток, ₽<input value={opening} inputMode="decimal"
            onChange={e=>setOpening(e.target.value)}/></label>
          <button type="button" className="button-primary" disabled={busy||!accountName.trim()}
            onClick={()=>void addAccount()}>Добавить счёт</button>
        </div>
      </section>}
      {mode==='account'&&serverBusy&&<p role="status">Получаем финансовый снимок…</p>}
      {mode==='account'&&server&&!accounts.length&&<section className="surface fh-bank-panel">
        <p>Нет доступных счетов.</p><button type="button" className="button-primary"
          disabled={scope?.writable===false} onClick={onOpenAccounts}>Создать счёт</button></section>}
      {table&&!!accounts.length&&<section className="surface fh-bank-panel">
        <h2>Сопоставление колонок</h2>
        <p className="small-hint">Автоматические предложения можно изменить вручную.</p>
        <div className="fh-bank-fields">
          <label className="field">Счёт по умолчанию
            <select value={defaultAccount} onChange={e=>setDefaultAccount(e.target.value)}>
              <option value="">Не выбран</option>
              {accounts.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
            </select></label>
          {fields.map(field=><label className="field" key={field.key}>{field.label}
            <select value={mapping[field.key]??''} onChange={e=>setMapping(old=>{
              const next={...old};
              if(!e.target.value)delete next[field.key];
              else next[field.key]=Number(e.target.value);
              return next;
            })}>
              <option value="">Не используется</option>
              {table.headers.map((name,index)=><option key={index} value={index}>
                {name||'Колонка '+(index+1)}</option>)}
            </select></label>)}
          <label className="field">Формат даты<select value={order}
            onChange={e=>setOrder(e.target.value as 'DMY'|'MDY')}>
            <option value="DMY">День / месяц / год</option>
            <option value="MDY">Месяц / день / год</option>
          </select></label>
          <label className="field">Числовой формат<select value={numberFormat}
            onChange={e=>setNumberFormat(e.target.value as typeof numberFormat)}>
            <option value="auto">Автоматически</option>
            <option value="comma-decimal">Запятая</option>
            <option value="dot-decimal">Точка</option>
          </select></label>
          <label className="field">Положительный перевод<select value={transferDirection}
            onChange={e=>setTransferDirection(e.target.value as typeof transferDirection)}>
            <option value="signed-source">Получен на этот счёт</option>
            <option value="from-to">Отправлен с этого счёта</option>
          </select></label>
        </div>
      </section>}
      {table&&compared&&!!accounts.length&&<section className="surface fh-bank-panel">
        <h2>Предварительный просмотр</h2>
        <p className="small-hint">Спорные совпадения нельзя импортировать без явного решения.</p>
        <div className="fh-bank-stats">
          {[[allRows.length,'Всего строк'],[compared.ready,'Новые'],
            [compared.possibleDuplicates+compared.duplicates,'Совпадения'],
            [compared.invalid,'Ошибки']].map(([count,label])=>
            <div key={label}><small>{label}</small><strong>{count}</strong>{label!=='Всего строк'&&allRows.length>0&&<progress className="atlas-meter" aria-label={String(label)} max={allRows.length} value={Number(count)}/>}</div>)}
        </div>
        <div className="fh-bank-tablewrap"><table className="fh-bank-table">
          <thead><tr><th>Дата</th><th>Описание</th><th>Счёт</th>
            <th>Сумма</th><th>Решение</th></tr></thead>
          <tbody>{allRows.map((row,index)=>{
            const op=row.operation;
            const hints=suggestions(op,daily.value?.rules,daily.value?.categories);
            const options=op&&row.status==='ready'&&candidates?candidates(op):[];
            const link=op&&bindings[op.sourceKey];
            const chosen=options.find(c=>c.key===link);
            const payments=row.existingIds.filter(id=>paid.has(id));
            const stale=link&&!chosen&&!payments.some(id=>link==='paid|'+id);
            const choice=op?decisions[op.sourceKey]||
              (row.status==='ready'?'include':'skip'):'skip';
            return <tr key={op?.sourceKey||'invalid-'+index}>
              <td>{op?.date||'Строка '+row.rowNumber}</td>
              <td><b>{op?.description||'Некорректная строка'}</b>
                {mode==='account'&&op?.kind==='expense'&&['ready','possible-duplicate'].includes(row.status)&&daily.value?.categories&&<>
                <select aria-label={'Связать строку '+row.rowNumber} disabled={busy||daily.busy||scope?.writable===false}
                  value={bindings[op.sourceKey]||''} onChange={e=>{
                    const value=e.target.value;
                    bind({...bindings,[op.sourceKey]:value});
                    setDecisions(old=>({...old,[op.sourceKey]:row.status==='ready'?'include':value?'reviewed':'skip'}));
                  }}>
                  <option value="">Независимая операция</option>
                  {stale&&<option disabled value={link}>Платёж изменился. Выберите связь снова.</option>}
                  {options.map(c=><option key={c.key} value={c.key}>{describe(c)}</option>)}
                  {payments.map(id=><option key={id} value={'paid|'+id}>
                    Уже оплачено · {describePayment(id)} · {existing.find(m=>m.id===id)?.date} · списание 0 ₽
                  </option>)}
                </select>
                {chosen&&<small>{describe(chosen)}</small>}
                {link&&!stale&&<small>{link.startsWith('paid|')
                  ? 'Списание уже учтено. После импорта расход будет защищён от изменений.'
                  : 'Связь будет подтверждена вместе с импортом. Отмена оплаты через журнал.'}</small>}
                {!bindings[op.sourceKey]&&<>
                {new Set(hints.map(h=>h.name)).size>1&&<small>Несколько совпадений. Выберите категорию вручную.</small>}
                {hints.map((h,i)=><small key={i}>{h.name} · {h.reason}</small>)}
                <select aria-label={'Категория строки '+row.rowNumber} disabled={busy||daily.busy||scope?.writable===false}
                 value={picked[op.sourceKey]||''} onChange={e=>pick({...picked,[op.sourceKey]:e.target.value})}>
                 <option value="">Из файла · {original?.rows[index]?.operation?.category||'без категории'}</option>
                 <option value="reject">Отклонить подсказку</option>
                 {daily.value.categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
                </select></>}</>}
                {row.warnings.length>0&&<small>{row.warnings[0]?.message}</small>}</td>
              <td>{accounts.find(a=>a.id===op?.accountId)?.name||'—'}</td>
              <td className="fh-bank-money">{op?formatAmount(op.amountCents,op.kind):'—'}</td>
              <td>{op&&['ready','possible-duplicate'].includes(row.status)?
                <select aria-label={'Решение строки '+row.rowNumber} value={choice}
                  onChange={e=>setDecisions(old=>({
                    ...old,[op.sourceKey]:e.target.value as 'include'|'skip'|'reviewed',
                  }))}>
                  <option value="skip">Исключить</option>
                  {row.status==='ready'&&<option value="include">{bindings[op.sourceKey]?'Связать':'Новая'}</option>}
                  {row.status==='possible-duplicate'&&
                    <option value="reviewed">{bindings[op.sourceKey]?'Подтверждаю связь':'Подтверждаю отдельный импорт'}</option>}
                </select>:<small>{row.status==='invalid'?'Ошибка':'Уже учтена'}</small>}</td>
            </tr>;
          })}</tbody></table></div>
      </section>}
    </div><aside className="fh-bank-aside">
      <section className="surface fh-bank-panel">
        <h2>Требует решения</h2>
        <p className="small-hint">Платежи по обязательствам и кредиты не должны списываться дважды.</p>
        <strong>{compared?.possibleDuplicates||0} спорных совпадений</strong>
        <p className="small-hint">Сервер повторно проверит выбранные операции перед записью.</p>
      </section>
      <section className="surface fh-bank-panel">
        <h2>Итог партии</h2>
        <p className="small-hint">Только выбранные операции.</p>
        <dl className="fh-bank-summary">
          <div><dt>Новых операций</dt><dd>{keys.length}</dd></div>
          <div><dt>Исключено</dt><dd>{allRows.length-keys.length}</dd></div>
          <div><dt>Поступления</dt><dd>{money(summary.income)}</dd></div>
          <div><dt>Расходы</dt><dd>{money(-summary.expense)}</dd></div>
          <div><dt>Переводы</dt><dd>{money(summary.transfer)}</dd></div>
          <div className="total"><dt>Изменение остатка</dt><dd>
            {money(summary.income-summary.expense)}</dd></div>
        </dl>
        {candidates&&!validLinks&&<p role="alert" className="fh-bank-error">
          Сумма строк больше остатка платежа. Измените связь или исключите строку.</p>}
        <button type="button" className="button-primary fh-bank-submit"
          disabled={!canSave} onClick={()=>void save()}>Подтвердить импорт {keys.length} операций</button>
        {keys.length>1000&&<p role="alert" className="fh-bank-error">
          Одна атомарная партия не может превышать 1000 операций.</p>}
      </section>
      <section className="surface fh-bank-panel" id="fh-bank-history">
        <h2>История импорта</h2>
        {mode==='account'&&<button type="button" className="button-text"
          onClick={()=>setRefresh(x=>x+1)} disabled={busy}>Обновить</button>}
        {history.length===0&&<p className="small-hint">Партии пока отсутствуют.</p>}
        {history.map(batch=><div className="fh-bank-history" key={batch.id}>
          <div><b>{batch.label}</b><small>{batch.count} операций · {
            batch.status==='cancelled'?'Отменено':'Сохранено'}</small></div>
          {batch.canUndo&&scope?.writable!==false&&<button type="button" className="button-secondary"
            onClick={()=>void undo(batch.key)} disabled={busy}>Отменить</button>}
        </div>)}
        {mode==='account'&&server?.historyNextCursor!==null&&server&&
          <button type="button" className="button-secondary"
            disabled={busy||historyBusy||serverBusy}
            onClick={()=>void loadOlderHistory()}>
            {historyBusy?'Проверка истории…':'Загрузить более ранние партии'}
          </button>}
      </section>
    </aside></div>
  </section>;
}
