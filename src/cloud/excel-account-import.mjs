/** #244 - the spreadsheet is parsed in memory, never staged in browser storage.
 * Reuse the authenticated snapshot and atomic, independently verified import
 * protocol. The original workbook is unchanged and is not sent to the server.
 */
import {emptyState,entryDueDate} from '../../finance.js';
import {previewImportChanges} from '../../excel-import.js';
import {captureFinanceSpace,scopeFinanceTransport} from './family-space.mjs';
import {AccountOnlineController} from './account-online-controller.mjs';
import {planVerifiedLegacyImportCandidate} from './legacy-import-manifest-candidate.mjs';
import {compareLegacyWithServer} from './legacy-merge-comparison.mjs';
import {preparePersonalMergeReviewCandidate,executeConfirmedPersonalImportCandidate}
  from './personal-import-transport-candidate.mjs';

const USER=/^[a-f0-9]{32}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/;
const RECURRENCE={none:'once',week:'weekly',month:'monthly',year:'yearly'};

function active(signal){
  if(!signal||signal.aborted)throw Error('Сеанс импорта Excel завершён');
}
function freeze(value){
  if(value&&typeof value==='object'&&!Object.isFrozen(value)){
    for(const child of Object.values(value))freeze(child);
    Object.freeze(value);
  }else if(value&&typeof value==='object'){
    for(const child of Object.values(value))freeze(child);
  }
  return value;
}

/** Match the existing Excel duplicate rules against the *server*, not the
 * empty account-only UI model. Monthly obligations already recur in the
 * import month; their original start month must not create another copy.
 * Archived exact matches are also skipped rather than silently revived.
 */
export function previewAccountExcelChanges(parsed,entities){
  if(!Array.isArray(entities)||!/^\d{4}-\d{2}-\d{2}$/.test(parsed?.asOfDate||''))
    throw Error('Не подтверждён бюджет для импорта Excel');
  const current=emptyState();
  for(const entity of entities){
    const d=entity.data;
    if(entity.kind==='obligation'){
      if(typeof d.title!=='string'||!['income','expense'].includes(d.direction)||
         !Number.isSafeInteger(d.amount_minor)||d.amount_minor<0||
         !/^\d{4}-\d{2}-\d{2}$/.test(d.starts_on||'')||
         !Object.hasOwn(RECURRENCE,d.recurrence_unit)||
         !Number.isSafeInteger(d.recurrence_every)||d.recurrence_every<1||d.recurrence_every>120)
        throw Error('Не удалось сверить существующее обязательство');
      const base={id:entity.id,title:d.title,kind:d.direction,amountCents:d.amount_minor,
        date:d.starts_on,recurrence:RECURRENCE[d.recurrence_unit],recurrenceEvery:d.recurrence_every,category:d.category,note:d.note};
      current.entries.push(base);
      const candidateMonths=new Set(parsed.entries.filter(row=>row.recurrence===base.recurrence&&
        (row.recurrenceEvery??1)===base.recurrenceEvery).map(row=>row.date.slice(0,7)));
      if(base.recurrence!=='once')for(const month of candidateMonths){
        const date=entryDueDate(base,month);
        if(date&&date!==base.date)current.entries.push({...base,date});
      }
      if(typeof d.category==='string'&&!current.categories.includes(d.category))current.categories.push(d.category);
    }else if(entity.kind==='loan'){
      if(typeof d.title!=='string'||!Number.isSafeInteger(d.opening_minor)||d.opening_minor<0||
         !Number.isSafeInteger(d.payment_minor)||d.payment_minor<0||
         !Number.isSafeInteger(d.apr_basis_points)||d.apr_basis_points<0)
        throw Error('Не удалось сверить существующий кредит');
      current.loans.push({id:entity.id,title:d.title,openingCents:d.opening_minor,
        paymentCents:d.payment_minor,apr:d.apr_basis_points/100});
    }
  }
  // Also compare loans added earlier in this workbook, as for obligations.
  const references=[],referenceWarnings=[];
  let referenceDuplicates=0;
  for(const reference of parsed.creditReferences??[]){
    const match=[...current.entries,...references].find(row=>row.category==='Кредитные лимиты'&&
      row.title===reference.title&&row.amountCents===0);
    if(match){
      referenceDuplicates++;
      if(match.note!==reference.note)referenceWarnings.push({source:reference.source,
        message:'Кредитный лимит уже сохранён с другими сведениями. Проверьте и измените справочную запись в аккаунте.'});
    }else references.push(reference);
  }
  const diff=previewImportChanges({...parsed,entries:[...parsed.entries,...references]},current);
  diff.duplicates+=referenceDuplicates;
  diff.warnings=[...diff.warnings,...referenceWarnings];
  const loans=[];
  for(const loan of diff.loans){
    const result=previewImportChanges({...parsed,entries:[],loans:[loan]},
      {...current,loans:[...current.loans,...loans]});
    if(result.loans.length)loans.push(loan);else diff.duplicates++;
  }
  const sourceSet=new Set(diff.entries.map(row=>row.source));
  const settlements=(parsed.settlements??[]).filter(row=>{
    if(sourceSet.has(row.entrySource))return true;
    diff.warnings.push({source:row.source,message:'Расход уже существует. Новая оплата не добавлена; проверьте историю оплаты этой записи в аккаунте.'});
    return false;
  });
  return {...diff,loans,settlements};
}

export async function prepareAccountExcelImportCandidate({
  parsed,fileBytes,sheetIndex=0,verifiedActorUserId,profileId,origin,fetchImpl,signal,
}){
  active(signal);
  if(!USER.test(verifiedActorUserId||'')||!UUID.test(profileId||'')||
     !(fileBytes instanceof ArrayBuffer)||fileBytes.byteLength<1||fileBytes.byteLength>4_000_000||
     typeof fetchImpl!=='function')throw Error('Не подтверждён аккаунт или файл XLSX');
  const pinned=structuredClone(parsed);
  if(pinned.reviewRows?.length||pinned.paymentReviewRows?.length)throw Error('Подтвердите неоднозначные строки и оплаты Excel до подготовки импорта');
  if(!Number.isSafeInteger(sheetIndex)||sheetIndex<0)throw Error('Некорректный лист');
  const sourceBytes=sheetIndex?await new Blob([fileBytes,'#sheet='+sheetIndex]).arrayBuffer():fileBytes;
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',sourceBytes))]
    .map(x=>x.toString(16).padStart(2,'0')).join('');
  active(signal);
  const controller=new AccountOnlineController({verifiedActorUserId,origin,fetchImpl});
  const stop=()=>controller.close();
  signal.addEventListener('abort',stop,{once:true});
  let cloud;
  try{
    active(signal);
    cloud=(await controller.open()).cloud;
  }finally{
    signal.removeEventListener('abort',stop);
    controller.close();
  }
  active(signal);
  if(cloud.profileId!==profileId)throw Error('Финансовый профиль изменился');
  const diff=previewAccountExcelChanges(pinned,cloud.entities);
  const count=diff.entries.length+diff.loans.length+diff.settlements.length;
  if(count===0)return freeze({diff,prepared:null});
  // The existing post-commit verification requires a complete single page.
  if(cloud.entities.length+count>5000)
    throw Error('Бюджет превышает предел полного проверяемого импорта Excel');
  const snapshot=emptyState();
  const record=({source,...data})=>{
    if(!/^[AI]\d{1,4}$/.test(source||''))throw Error('Не удалось определить исходную строку Excel');
    // Stable provenance for the same workbook/row even after a lost response,
    // a later calendar month or a user edit. The server independently checks
    // this ID inside its scoped transaction, never trusting it as an actor.
    return {...data,id:'xlsx:'+digest+':'+source};
  };
  snapshot.entries=diff.entries.map(record);
  snapshot.loans=diff.loans.map(record);
  const entryIds=new Map(diff.entries.map((row,i)=>[row.source,snapshot.entries[i].id]));
  snapshot.settlements=diff.settlements.map(({source,entrySource,...data})=>{
    const entryId=entryIds.get(entrySource);
    if(!/^I\d{1,4}$/.test(source)||!entryId)throw Error('Не найдена исходная запись оплаты');
    return {...data,entryId,id:'xlsx:'+digest+':'+source+':paid'};
  });
  snapshot.categories=[...new Set([...snapshot.categories,...diff.entries.map(x=>x.category)])];
  const scope='account:'+verifiedActorUserId;
  // Direct-source means the selected file stays unchanged until verification;
  // no external backup is claimed and no legacy IndexedDB source is read.
  const verified={scope,sourceKey:'xlsx:'+digest,sourceRevision:0,snapshot,
    backupVersion:1,directAccountSource:true};
  const preview=await planVerifiedLegacyImportCandidate({
    verified,target:{accountScope:scope,profileId,serverRevision:cloud.revision,
      hasRemoteRecords:true,preserveZeroAccountId:null},
    consent:{sourceRetainedUntilVerified:true,externalEncryptedBackupVerified:false,
      confirmedTargetAccount:true,previewRequested:true},signal,
  });
  const comparison=compareLegacyWithServer(snapshot,cloud.entities);
  const decisions=['entries','loans','settlements'].flatMap(kind=>snapshot[kind]
    .map(row=>({kind,sourceId:row.id,action:'add'})));
  const prepared=await preparePersonalMergeReviewCandidate({
    prepared:{actor:verifiedActorUserId,profileId,revision:cloud.revision,etag:cloud.serverEtag,
      origin,snapshot,serverEntities:cloud.entities,preview,comparison},
    verifiedActorUserId,currentLocalSnapshotMatches:true,decisions,signal,
  });
  active(signal);
  return freeze({diff,prepared});
}

export async function executeAccountExcelImportCandidate({
  prepared,verifiedActorUserId,profileId,explicitConsent,fetchImpl,signal,
}){
  active(signal);
  if(!prepared||prepared.profileId!==profileId||prepared.actor!==verifiedActorUserId||
     explicitConsent!==true||!prepared.preview?.sourceKey?.startsWith('xlsx:')||
     !Object.isFrozen(prepared.snapshot)||!Object.isFrozen(prepared.payload?.manifest?.rows))
    throw Error('Подтвердите неизменённый предпросмотр Excel в текущем аккаунте');
  return executeConfirmedPersonalImportCandidate({
    prepared,verifiedActorUserId,currentLocalSnapshotMatches:true,
    explicitFinalConsent:true,fetchImpl:scopeFinanceTransport(fetchImpl,captureFinanceSpace()),signal,
  });
}
