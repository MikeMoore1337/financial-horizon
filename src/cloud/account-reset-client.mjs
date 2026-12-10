/** Same-origin, owner-pinned account reset and crash-recoverable local cleanup. */
import {beginConfirmedLocalAccountReset,finishConfirmedLocalAccountReset,
  readLocalAccountResetMarker} from '../../storage.js?rev=auth-scopes-v18';
import {forgetOfflineActor} from './offline-access-hint.mjs';

const USER=/^[a-f0-9]{32}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ETAG=/^"fh\.1\.(0|[1-9][0-9]*)\.[0-9a-f]{16}"$/;
const STATUS='/api/auth/email/finance/reset-status';
const RESET='/api/auth/email/finance/reset';
function requireActor(actor){
  if(typeof actor!=='string'||!USER.test(actor))throw Error('Аккаунт не подтверждён');
}
function validGeneration(value){return Number.isSafeInteger(value)&&value>=0;}
function resetMetadata(body){
  if(!body||!UUID.test(body.profile_id||'')||!validGeneration(body.reset_generation)||
    (body.reset_generation===0?body.last_reset_request_id!==null:!UUID.test(body.last_reset_request_id||'')))
    throw Error('Сервер не подтвердил поколение финансового профиля');
  return {profileId:body.profile_id,generation:body.reset_generation,requestId:body.last_reset_request_id};
}
async function request(fetchImpl,actor,path,init={}){
  requireActor(actor);
  const response=await fetchImpl(path,{...init,credentials:'same-origin',mode:'same-origin',
    redirect:'error',cache:'no-store',referrerPolicy:'same-origin',
    headers:{Accept:'application/json','X-FH-Expected-Actor':actor,...init.headers}});
  if(response.redirected||(response.url&&globalThis.location?.origin&&
      new URL(response.url).origin!==globalThis.location.origin))throw Error('Недопустимый ответ сервера');
  return response;
}
async function json(response,max=4096){
  if(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')
    throw Error('Некорректный ответ финансового сервера');
  const raw=await response.text();
  if(raw.length>max)throw Error('Ответ финансового сервера превышает лимит');
  return JSON.parse(raw);
}
function statusError(response){
  const messages={401:'Войдите в аккаунт повторно',403:'Аккаунт изменился или сброс недоступен',
    412:'Данные изменились. Подготовьте новое подтверждение',422:'Некорректное подтверждение',
    429:'Слишком много запросов. Повторите позже'};
  return Object.assign(Error(messages[response.status]||'Финансовый сервер временно недоступен'),{status:response.status});
}
export async function readAccountResetStatus(actor,fetchImpl=globalThis.fetch){
  const response=await request(fetchImpl,actor,STATUS);
  if(!response.ok)throw statusError(response);
  const body=await json(response),metadata=resetMetadata(body);
  if(typeof body.can_reset!=='boolean'||(body.revision===null?
      body.etag!==null:!validGeneration(body.revision)||
      !ETAG.test(body.etag||'')||!body.etag.startsWith('"fh.1.'+body.revision+'.')))
    throw Error('Сервер не подтвердил версию финансового профиля');
  return Object.freeze({...metadata,revision:body.revision,etag:body.etag,canReset:body.can_reset});
}
export async function prepareAccountReset(actor,fetchImpl=globalThis.fetch){
  const bootstrap=await request(fetchImpl,actor,'/api/auth/email/finance/session',{
    method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  if(!bootstrap.ok)throw statusError(bootstrap);
  const body=await json(bootstrap);
  const status=await readAccountResetStatus(actor,fetchImpl);
  if(body.ok!==true||body.profile_id!==status.profileId||status.revision===null||!status.canReset)
    throw Error('Сброс финансового профиля сейчас недоступен');
  return status;
}
function confirmedReceipt(metadata,preview,requestId){
  return metadata.requestId===requestId&&metadata.profileId!==preview.profileId&&
    metadata.generation===preview.generation+1;
}
/** Never automatically repeat a destructive request after loss of its response. */
export async function executeAccountReset(actor,preview,requestId,fetchImpl=globalThis.fetch){
  requireActor(actor);
  if(!preview?.canReset||!UUID.test(preview.profileId||'')||!validGeneration(preview.generation)||
    !validGeneration(preview.revision)||!ETAG.test(preview.etag||'')||!UUID.test(requestId||''))
    throw Error('Не подготовлено подтверждение сброса');
  let response=null,receipt=null;
  try{
    response=await request(fetchImpl,actor,RESET,{
      method:'POST',headers:{'Content-Type':'application/json','X-FH-Expected-Profile':preview.profileId,
        'If-Match':preview.etag,'Idempotency-Key':requestId},
      body:JSON.stringify({profile_id:preview.profileId,revision:preview.revision,confirmation:'СБРОСИТЬ'})});
  }catch{/* A lost response is not proof of failure. Reconcile read-only below. */}
  if(response?.status>=400&&response.status<500)throw statusError(response);
  if(response?.ok){
    try{
      const body=await json(response),metadata=resetMetadata(body);
      if(body.ok===true&&confirmedReceipt(metadata,preview,requestId))receipt=metadata;
    }catch{/* Do not trust an ambiguous success body. */}
  }
  if(!receipt){
    try{
      const status=await readAccountResetStatus(actor,fetchImpl);
      if(confirmedReceipt(status,preview,requestId))receipt=status;
    }catch{/* Do not pretend the mutation is known. */}
  }
  if(!receipt)throw Object.assign(Error('Результат сброса не подтверждён. Обновите страницу для проверки.'),{code:'RESET_UNCONFIRMED'});
  let emptyVerified=false;
  try{
    const snapshot=await request(fetchImpl,actor,'/api/finance/v1/state?limit_entities=1',{
      headers:{'X-FH-Expected-Profile':receipt.profileId}});
    if(snapshot.status===200){
      const body=await json(snapshot,2_000_000);
      emptyVerified=body.schema_version===1&&body.profile_id===receipt.profileId&&body.revision===0&&
        body.currency==='RUB'&&Array.isArray(body.entities)&&body.entities.length===0&&body.next_cursor==null&&
        ETAG.test(snapshot.headers.get('etag')||'');
    }
  }catch{/* Server receipt is known, but the full empty snapshot is not. */}
  return Object.freeze({status:receipt,emptyVerified});
}

function openKnownDb(name,stores){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(name,1);let settled=false;
    const fail=error=>{if(!settled){settled=true;reject(error);}};
    req.onupgradeneeded=()=>{for(const store of stores)if(!req.result.objectStoreNames.contains(store))
      req.result.createObjectStore(store);};
    req.onblocked=()=>fail(Error('Закройте другие вкладки для завершения сброса'));
    req.onerror=()=>fail(req.error||Error('Не удалось открыть защищённую копию'));
    req.onsuccess=()=>{if(settled){req.result.close();return;}settled=true;resolve(req.result);};
  });
}
async function reconcileEncryptedStore(name,recordStore,actor,status){
  const scope='account:'+actor,markerKey='account-reset-generation-v1:'+scope;
  const db=await openKnownDb(name,['keysets',recordStore]);
  try{
    await new Promise((resolve,reject)=>{
      const tx=db.transaction(['keysets',recordStore],'readwrite'),records=tx.objectStore(recordStore);
      const marker=records.get(markerKey);let cause=null;
      marker.onsuccess=()=>{
        try{
          const previous=marker.result;
          if(previous!==undefined&&(!previous||!validGeneration(previous.generation)||
              !UUID.test(previous.profileId||'')||previous.generation>status.generation||
              (previous.generation===status.generation&&previous.profileId!==status.profileId)))
            throw Error('Защищённая копия относится к другой версии аккаунта');
          if(previous?.generation===status.generation)return;
          // Only the confirmed account's envelope and encrypted data. No
          // deletion of a database, other scope, guest ledger or user backup.
          tx.objectStore('keysets').delete(scope);
          records.delete(scope);
          records.put({generation:status.generation,profileId:status.profileId},markerKey);
        }catch(error){cause=error;try{tx.abort();}catch{}}
      };
      tx.oncomplete=()=>resolve();
      tx.onerror=()=>reject(cause||tx.error||Error('Не удалось очистить защищённую копию'));
      tx.onabort=()=>reject(cause||tx.error||Error('Очистка защищённой копии отменена'));
    });
  }finally{db.close();}
}
/** Resume interrupted cleanup on the next verified online session. Each
 * database records its own generation atomically with the scoped deletion,
 * so retrying the same generation does not remove newly created data. */
export async function reconcileLocalAccountReset(actor,status){
  requireActor(actor);
  const previous=await readLocalAccountResetMarker(actor);
  if(!status){
    if(previous)throw Error('Сервер не подтвердил ранее сброшенный аккаунт');
    return false;
  }
  if(!validGeneration(status.generation)||!UUID.test(status.profileId||'')||
    (previous&&(status.generation<previous.generation||
      status.generation===previous.generation&&status.profileId!==previous.profileId)))
    throw Error('Финансовый профиль изменился. Обновите страницу.');
  if(status.generation===0)return false;
  const pending=await beginConfirmedLocalAccountReset(actor,status);
  if(!pending)return false;
  forgetOfflineActor(actor);
  await reconcileEncryptedStore('financial-horizon-encrypted-atomic-candidate-v1','bundles',actor,status);
  await reconcileEncryptedStore('financial-horizon-protected-staging-v1','records',actor,status);
  await finishConfirmedLocalAccountReset(actor,status);
  return true;
}
