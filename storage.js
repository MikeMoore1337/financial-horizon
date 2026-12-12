import {emptyState,validateState} from './finance.js';
import {migrateState,downgradeStateForRollback} from './state-migrations.js';
const DB='financial-horizon-browser-v1', STORE='finance', KEY='state';
const CLAIM_KEY='legacy-account-claim-v2', GUEST_KEY='guest-state-v2';
const RESET_PREFIX='account-reset-generation-v1:';
const RESET_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Every legacy writer rejects this fence. The explicit #238 connection
// may install a distinct archive-only format; encrypted cutover and reset
// fences retain their original fail-closed behavior.
const FENCE_PREFIX='encrypted-cutover-fence-v1:';
const LINK_FORMAT='account-sync-linked-v1';
const FENCED_MESSAGE='Локальная база заблокирована для перехода на защищённое хранение. Перезагрузите приложение.';
const REVOKED_MESSAGE='Локальный финансовый профиль изменён. Обновите страницу и повторите вход.';
let dbPromise,activeKey=KEY,scopeEpoch=0,scopeController=new AbortController(),activeResetGeneration=0;

// Revoke a previous account synchronously before any async validation/open.
function beginScopeSelection(){
 scopeEpoch++;
 scopeController.abort();
 scopeController=new AbortController();
 activeKey=null;activeResetGeneration=0;
 return {epoch:scopeEpoch,signal:scopeController.signal};
}
/** Explicit logout/session-revocation hook: drop the legacy scope immediately. */
export function revokeStateScope(){
 beginScopeSelection();
}
function assertScope(epoch,key){
 if(key===null||epoch!==scopeEpoch||key!==activeKey)
  throw Error(REVOKED_MESSAGE);
}
function currentScope(){
 const key=activeKey,epoch=scopeEpoch,signal=scopeController.signal;
 assertScope(epoch,key);
 return {key,epoch,signal};
}
/** Pin the currently selected scope for async work that runs outside IDB. */
export function captureStateScope(){
 const {key,epoch}=currentScope();
 return ()=>assertScope(epoch,key);
}
function resetMarker(value){
 if(value===undefined)return null;
 if(!value||!Number.isSafeInteger(value.generation)||value.generation<1||
    !RESET_UUID.test(value.profileId||'')||typeof value.complete!=='boolean')
  throw Error('Повреждена отметка сброса аккаунта');
 return value;
}
function linkedArchive(fence,key,generation){
 if(fence===undefined||fence?.format!==LINK_FORMAT)return null;
 if(!key.startsWith('account-state-v2:')||fence.actor!==key.slice('account-state-v2:'.length)||
    !RESET_UUID.test(fence.profileId||'')||fence.generation!==generation||
    !Number.isSafeInteger(fence.sourceRevision)||fence.sourceRevision<0||
    fence.disposition!=='keep-cloud')throw Error('Повреждена привязка бюджета аккаунта');
 return fence;
}
function resetMarkerRequest(object,key){
 return key.startsWith('account-state-v2:')?object.get(RESET_PREFIX+key.slice('account-state-v2:'.length)):null;
}
function assertActiveResetMarker(request){
 const marker=resetMarker(request?.result);
 if((marker?.generation??0)!==activeResetGeneration||marker?.complete===false)
  throw Error(REVOKED_MESSAGE);
}
function abortOnScopeChange(tx,signal){
 const stop=()=>{try{tx.abort();}catch{}};
 signal.addEventListener('abort',stop,{once:true});
 if(signal.aborted)stop();
 return ()=>signal.removeEventListener('abort',stop);
}


// Apply the append-only guard to every writer in the current storage module,
// including replacement from a legacy backup, not only to the goals screen.
function assertGuestHistory(before,after){
 const canonical=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
 const goals=new Map((after.guestGoals?.goals??[]).map(g=>[g.id,g]));
 for(const old of before.guestGoals?.goals??[]){
  const next=goals.get(old.id);
  if(!next||next.data.account_id!==old.data.account_id||next.entity_revision<old.entity_revision||
     old.data.event_log.some((e,i)=>canonical(e)!==canonical(next.data.event_log[i])))
   throw Error('История финансовых целей не может быть удалена или изменена при восстановлении');
 }
}

function openDb(){
 if(!dbPromise){
  dbPromise=new Promise((resolve,reject)=>{
   if(!('indexedDB' in globalThis)){
    reject(new Error('В этом браузере недоступно локальное хранилище IndexedDB'));return;
   }
   // Keep the IndexedDB structure at 1: only the stored financial state evolves.
   const request=indexedDB.open(DB,1);
   request.onupgradeneeded=()=>{
    if(!request.result.objectStoreNames.contains(STORE))request.result.createObjectStore(STORE);
   };
   request.onsuccess=()=>{
    const db=request.result;
    db.onversionchange=()=>{db.close();dbPromise=null;};
    resolve(db);
   };
   request.onerror=()=>reject(request.error||new Error('Не удалось открыть хранилище'));
   request.onblocked=()=>reject(new Error('Закройте другие вкладки приложения для обновления хранилища'));
  });
  dbPromise.catch(()=>{dbPromise=null;});
 }
 return dbPromise;
}

/* The first verified account alone may claim a copy of the original local ledger.
   The legacy key is not deleted or rewritten during the claim. */
export async function selectStateScope(userId=null){
 const {epoch,signal}=beginScopeSelection();
 if(userId!==null&&(typeof userId!=='string'||!/^[a-f0-9]{32}$/.test(userId)))
  throw Error('Невозможно определить подтверждённый аккаунт');
 const db=await openDb();
 if(epoch!==scopeEpoch)throw Error(REVOKED_MESSAGE);
 if(userId===null){
  const owner=await new Promise((resolve,reject)=>{
   const tx=db.transaction(STORE,'readonly'),req=tx.objectStore(STORE).get(CLAIM_KEY);
   const cleanup=abortOnScopeChange(tx,signal);
   let result=null;
   req.onsuccess=()=>{result=req.result;};
   tx.oncomplete=()=>{
    cleanup();
    epoch===scopeEpoch?resolve(result):reject(Error(REVOKED_MESSAGE));
   };
   tx.onerror=()=>{cleanup();reject(tx.error||Error('Не удалось проверить локальную бухгалтерию'));};
   tx.onabort=()=>{cleanup();reject(Error(REVOKED_MESSAGE));};
  });
  if(epoch!==scopeEpoch)throw Error(REVOKED_MESSAGE);
  activeKey=owner?GUEST_KEY:KEY;
  return activeKey;
 }
 const key='account-state-v2:'+userId;
 let selectedResetGeneration=0;
 await new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const cleanup=abortOnScopeChange(tx,signal);
  let invalid=null;
  const fail=error=>{invalid=error;try{tx.abort();}catch{}};
  const claim=object.get(CLAIM_KEY),accountFence=object.get(FENCE_PREFIX+key),reset=resetMarkerRequest(object,key);
  claim.onsuccess=()=>{
   if(epoch!==scopeEpoch){fail(Error(REVOKED_MESSAGE));return;}
   const owner=claim.result,existing=object.get(key);
   existing.onsuccess=()=>{
    if(epoch!==scopeEpoch){fail(Error(REVOKED_MESSAGE));return;}
    try{
     const marker=resetMarker(reset.result);
     if(marker?.complete===false)throw Error(REVOKED_MESSAGE);
     selectedResetGeneration=marker?.generation??0;
     const link=linkedArchive(accountFence.result,key,selectedResetGeneration);
     if(accountFence.result!==undefined&&!link)throw Error(FENCED_MESSAGE);
     if(link){
      if(!existing.result||existing.result.revision!==link.sourceRevision||
         (marker&&marker.profileId!==link.profileId))throw Error('Локальный архив изменился. Требуется сверка.');
      // Do not migrate, claim or overwrite a frozen local archive.
      return;
     }
    }catch(error){fail(error);return;}
    if(existing.result!==undefined){
     try{
      const migrated=migrateState(existing.result);
      if(migrated!==existing.result)object.put(migrated,key);
      if(!owner&&!selectedResetGeneration)object.put(userId,CLAIM_KEY);
     }catch(error){fail(error);}
     return;
    }
    if(selectedResetGeneration){object.put(emptyState(),key);return;}
    if(owner&&owner!==userId)return;
    const legacyFence=object.get(FENCE_PREFIX+KEY),legacy=object.get(KEY);
    legacy.onsuccess=()=>{
     try{
      if(epoch!==scopeEpoch)throw Error(REVOKED_MESSAGE);
      if(legacyFence.result!==undefined)throw Error(FENCED_MESSAGE);
      if(legacy.result!==undefined){
       const migrated=migrateState(legacy.result);
       if(migrated.guestGoals?.goals?.length){
        // Preserve the entire guest ledger under the guest key. Do not claim
        // goal history into a signed-in account without an explicit import.
        const guest=object.get(GUEST_KEY);
        guest.onsuccess=()=>{
         try{
          if(epoch!==scopeEpoch)throw Error(REVOKED_MESSAGE);
          if(guest.result!==undefined)throw Error('Существующий гостевой профиль требует ручной сверки');
          object.put(migrated,GUEST_KEY);
          object.put(emptyState(),key);
         }catch(error){fail(error);}
        };
       }else object.put(migrated,key);
      }
      if(!owner)object.put(userId,CLAIM_KEY);
     }catch(error){fail(error);}
    };
   };
  };
  tx.oncomplete=()=>{
   cleanup();
   epoch===scopeEpoch?resolve():reject(Error(REVOKED_MESSAGE));
  };
  tx.onerror=()=>{cleanup();reject(invalid||tx.error||Error('Не удалось переключить аккаунт'));};
  tx.onabort=()=>{cleanup();reject(invalid||tx.error||Error(REVOKED_MESSAGE));};
 });
 if(epoch!==scopeEpoch)throw Error(REVOKED_MESSAGE);
 activeKey=key;activeResetGeneration=selectedResetGeneration;
 return key;
}

// The caller must obtain this generation from the authenticated reset status,
// never from a broadcast, local input, or unconfirmed network request.
function validatedResetIdentity(userId,status){
 if(typeof userId!=='string'||!/^[a-f0-9]{32}$/.test(userId)||
    !status||!Number.isSafeInteger(status.generation)||status.generation<1||
    !RESET_UUID.test(status.profileId||''))
  throw Error('Сброс финансового аккаунта не подтверждён');
 return {key:'account-state-v2:'+userId,markerKey:RESET_PREFIX+userId,
  generation:status.generation,profileId:status.profileId};
}
export async function readLocalAccountResetMarker(userId){
 if(typeof userId!=='string'||!/^[a-f0-9]{32}$/.test(userId))throw Error(REVOKED_MESSAGE);
 const db=await openDb();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readonly'),request=tx.objectStore(STORE).get(RESET_PREFIX+userId);
  tx.oncomplete=()=>{try{resolve(resetMarker(request.result));}catch(error){reject(error);}};
  tx.onerror=()=>reject(tx.error||Error('Не удалось проверить сброс аккаунта'));
  tx.onabort=()=>reject(tx.error||Error('Проверка сброса аккаунта отменена'));
 });
}
export async function beginConfirmedLocalAccountReset(userId,status){
 const {key,markerKey,generation,profileId}=validatedResetIdentity(userId,status);
 const db=await openDb();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const markerReq=object.get(markerKey),claim=object.get(CLAIM_KEY),prior=object.get(key);
  let pending=false,failure=null;
  prior.onsuccess=()=>{
   try{
    const marker=resetMarker(markerReq.result);
    if(marker&&(marker.generation>generation||
       (marker.generation===generation&&marker.profileId!==profileId)))throw Error(REVOKED_MESSAGE);
    if(marker?.generation===generation){pending=!marker.complete;return;}
    const owner=claim.result;
    if(owner!==undefined&&(typeof owner!=='string'||!/^[a-f0-9]{32}$/.test(owner)))
     throw Error('Повреждена привязка исходного аккаунта');
    const empty=emptyState(),revision=prior.result?.revision;
    // Keep stale local forms from matching the new revision. The independent
    // generation marker also fences every upgraded writer and import reader.
    empty.revision=Number.isSafeInteger(revision)&&revision>=0&&revision<Number.MAX_SAFE_INTEGER
     ?revision+1:1;
    object.put(empty,key);
    object.delete('online-payment-pending-v1:'+userId);
    // A legacy copy already claimed by this account cannot repopulate it.
    // Unclaimed guest data and the separate guest ledger are untouched.
    if(owner===userId){object.delete(KEY);object.delete(FENCE_PREFIX+KEY);}
    object.put({format:'account-reset-pending',generation},FENCE_PREFIX+key);
    object.put({generation,profileId,complete:false},markerKey);
    pending=true;
   }catch(error){failure=error;try{tx.abort();}catch{}}
  };
  tx.oncomplete=()=>resolve(pending);
  tx.onerror=()=>reject(failure||tx.error||Error('Не удалось очистить локальный аккаунт'));
  tx.onabort=()=>reject(failure||tx.error||Error('Очистка локального аккаунта отменена'));
 });
}
export async function finishConfirmedLocalAccountReset(userId,status){
 const {key,markerKey,generation,profileId}=validatedResetIdentity(userId,status);
 const db=await openDb();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const markerReq=object.get(markerKey),fence=object.get(FENCE_PREFIX+key);
  let failure=null;
  fence.onsuccess=()=>{
   try{
    const marker=resetMarker(markerReq.result);
    if(!marker||marker.generation!==generation||marker.profileId!==profileId)throw Error(REVOKED_MESSAGE);
    if(marker.complete)return;
    if(fence.result?.format!=='account-reset-pending'||fence.result.generation!==generation)
     throw Error('Локальный сброс требует повторной проверки');
    object.delete(FENCE_PREFIX+key);
    object.put({generation,profileId,complete:true},markerKey);
   }catch(error){failure=error;try{tx.abort();}catch{}}
  };
  tx.oncomplete=()=>resolve();
  tx.onerror=()=>reject(failure||tx.error||Error('Не удалось завершить локальный сброс'));
  tx.onabort=()=>reject(failure||tx.error||Error('Локальный сброс отменён'));
 });
}

// One in-flight online payment per signed-in account. It is a recovery
// record for an already requested server command, not an offline payment ledger.
export async function pendingOnlinePayment(userId,action,value){
 const {key,epoch,signal}=currentScope();
 if(typeof userId!=='string'||!/^[a-f0-9]{32}$/.test(userId)||key!=='account-state-v2:'+userId)
  throw Error('Финансовый аккаунт изменился');
 if(!['read','create','clear'].includes(action))throw Error('Неверное действие');
 const db=await openDb();assertScope(epoch,key);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const cleanup=abortOnScopeChange(tx,signal);
  const pendingKey='online-payment-pending-v1:'+userId;
  const fence=object.get(FENCE_PREFIX+key),reset=resetMarkerRequest(object,key),request=object.get(pendingKey);
  let result=null,failure=null;
  request.onsuccess=()=>{
   try{
    assertScope(epoch,key);
    if(fence.result!==undefined)throw Error(FENCED_MESSAGE);
    assertActiveResetMarker(reset);
    const prior=request.result;
    if(action==='read'){result=prior??null;return;}
    if(action==='create'){
     if(prior!==undefined)throw Error('Предыдущая оплата ожидает сверки');
     if(!value||typeof value!=='object')throw Error('Нет данных операции для сверки');
     object.add(structuredClone(value),pendingKey);result=value;return;
    }
    if(!prior||typeof value!=='string'||prior.mutationId!==value)
     throw Error('Ожидающая оплата изменилась');
    object.delete(pendingKey);
   }catch(error){failure=error;try{tx.abort();}catch{}}
  };
  tx.oncomplete=()=>{cleanup();try{assertScope(epoch,key);resolve(result);}catch(error){reject(error);}};
  tx.onerror=()=>{cleanup();reject(failure||tx.error||Error('Не удалось сохранить проверку оплаты'));};
  tx.onabort=()=>{cleanup();reject(failure||tx.error||Error(REVOKED_MESSAGE));};
 });
}

// Every migration and its version marker commit in ONE IndexedDB transaction.
// Never resolve a migration before the transaction has actually committed.
export async function readState(){
 const {key,epoch,signal}=currentScope();
 const db=await openDb();
 assertScope(epoch,key);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const cleanup=abortOnScopeChange(tx,signal);
  // Ordered requests in ONE IndexedDB transaction: a marker cannot slip
  // between the guard and a legacy read or automatic schema rewrite.
  const fence=object.get(FENCE_PREFIX+key),reset=resetMarkerRequest(object,key),req=object.get(key);
  let value=null,failure=null;
  req.onsuccess=()=>{
   try{
    assertScope(epoch,key);
    assertActiveResetMarker(reset);
    const link=linkedArchive(fence.result,key,activeResetGeneration);
    if(fence.result!==undefined&&!link)throw Error(FENCED_MESSAGE);
    if(link){
     if(!req.result||req.result.revision!==link.sourceRevision)
      throw Error('Локальный архив изменился. Требуется сверка.');
     value=structuredClone(req.result);
     validateState(value);
     return;
    }
    if(req.result===undefined){value=emptyState();return;}
    value=migrateState(req.result);
    if(value!==req.result)object.put(value,key);
   }catch(error){failure=error;try{tx.abort();}catch{}}
  };
  // A read must not return plaintext before its native transaction commits.
  tx.oncomplete=()=>{
   cleanup();
   try{assertScope(epoch,key);resolve(value);}catch(error){reject(error);}
  };
  tx.onerror=()=>{cleanup();reject(failure||tx.error||new Error('Ошибка чтения финансовой базы'));};
  tx.onabort=()=>{cleanup();reject(failure||(signal.aborted?Error(REVOKED_MESSAGE):null)||
   tx.error||new Error('Миграция отменена: исходные данные сохранены'));};
 });
}

/** Read only the connection metadata of the already selected verified account. */
export async function readAccountSyncLink(actor){
 const {key,epoch,signal}=currentScope();
 if(typeof actor!=='string'||key!=='account-state-v2:'+actor)throw Error(REVOKED_MESSAGE);
 const db=await openDb();assertScope(epoch,key);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readonly'),object=tx.objectStore(STORE);
  const cleanup=abortOnScopeChange(tx,signal);
  const reset=resetMarkerRequest(object,key),fence=object.get(FENCE_PREFIX+key);
  tx.oncomplete=()=>{
   cleanup();
   try{
    assertScope(epoch,key);assertActiveResetMarker(reset);
    const link=linkedArchive(fence.result,key,activeResetGeneration);
    if(fence.result!==undefined&&!link)throw Error(FENCED_MESSAGE);
    resolve(link?structuredClone(link):null);
   }catch(error){reject(error);}
  };
  tx.onerror=()=>{cleanup();reject(tx.error||Error('Не удалось проверить подключение'));};
  tx.onabort=()=>{cleanup();reject(Error(REVOKED_MESSAGE));};
 });
}

/** Freeze the exact legacy source, never copy it to the cloud or delete it.
 * The caller obtains a fresh authenticated profile and explicit user consent.
 * The shared existing fence also blocks older app versions and other tabs.
 */
export async function confirmAccountSyncLink(actor,status,sourceRevision,explicitConsent){
 const {key,epoch,signal}=currentScope();
 if(typeof actor!=='string'||key!=='account-state-v2:'+actor||explicitConsent!==true||
    !status||!RESET_UUID.test(status.profileId||'')||status.generation!==activeResetGeneration||
    !Number.isSafeInteger(status.revision)||status.revision<0||
    !Number.isSafeInteger(sourceRevision)||sourceRevision<0)
  throw Error('Подключение аккаунта не подтверждено');
 const db=await openDb();assertScope(epoch,key);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const cleanup=abortOnScopeChange(tx,signal);
  const fence=object.get(FENCE_PREFIX+key),reset=resetMarkerRequest(object,key);
  const pending=object.get('online-payment-pending-v1:'+actor),source=object.get(key);
  let link=null,failure=null;
  source.onsuccess=()=>{
   try{
    assertScope(epoch,key);assertActiveResetMarker(reset);
    const marker=resetMarker(reset.result);
    if(marker&&marker.profileId!==status.profileId)throw Error(REVOKED_MESSAGE);
    if(fence.result!==undefined)throw Error(FENCED_MESSAGE);
    if(pending.result!==undefined)throw Error('Сначала завершите сверку последней оплаты');
    const base=source.result===undefined?emptyState():migrateState(source.result);
    if(base.revision!==sourceRevision)throw Error('Локальные данные изменились. Подготовьте новое сравнение.');
    validateState(base);
    // Persist only the existing unchanged source (or its existing schema
    // migration) and the typed fence in a single native transaction.
    if(source.result===undefined||source.result!==base)object.put(base,key);
    link={format:LINK_FORMAT,actor,profileId:status.profileId,generation:status.generation,
      sourceRevision,disposition:'keep-cloud'};
    object.put(link,FENCE_PREFIX+key);
   }catch(error){failure=error;try{tx.abort();}catch{}}
  };
  tx.oncomplete=()=>{
   cleanup();try{assertScope(epoch,key);resolve(structuredClone(link));}catch(error){reject(error);}
  };
  tx.onerror=()=>{cleanup();reject(failure||tx.error||Error('Подключение не сохранено'));};
  tx.onabort=()=>{cleanup();reject(failure||Error('Подключение отменено'));};
 });
}

// Serial read-modify-write + optional compare-and-swap prevent silent lost updates.
export async function updateState(change,{expectedRevision}={}){
 const {key,epoch,signal}=currentScope();
 const db=await openDb();
 assertScope(epoch,key);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const cleanup=abortOnScopeChange(tx,signal);
  const fence=object.get(FENCE_PREFIX+key),reset=resetMarkerRequest(object,key),req=object.get(key);
  let updated=null,failure=null;
  req.onsuccess=()=>{
   try{
    assertScope(epoch,key);
    if(fence.result!==undefined)throw Error(FENCED_MESSAGE);
    assertActiveResetMarker(reset);
    const base=req.result===undefined?emptyState():migrateState(req.result);
    if(expectedRevision!==undefined&&expectedRevision!==base.revision)
     throw Error('Данные изменились в другой вкладке. Обновите страницу и повторите действие.');
    if(base.revision===Number.MAX_SAFE_INTEGER)
     throw Error('Исчерпан счётчик изменений финансовой базы');
    updated=structuredClone(base);
    const outcome=change(updated);
    if(outcome&&typeof outcome.then==='function')
     throw Error('Асинхронные операции внутри транзакции IndexedDB запрещены');
    updated=migrateState(updated); // Restored v1 backup is upgraded BEFORE writing.
    updated.revision=base.revision+1;
    validateState(updated);
    if(key.startsWith('account-state-v2:')&&updated.guestGoals?.goals?.length)
     throw Error('Гостевые цели нельзя записывать в аккаунт без явного переноса');
    assertGuestHistory(base,updated);
    object.put(updated,key);
   }catch(error){failure=error;try{tx.abort();}catch{}}
  };
  tx.oncomplete=()=>{
   cleanup();
   try{assertScope(epoch,key);resolve(updated);}catch(error){reject(error);}
  };
  tx.onerror=()=>{cleanup();reject(failure||tx.error||new Error('Ошибка записи'));};
  tx.onabort=()=>{cleanup();reject(failure||(signal.aborted?Error(REVOKED_MESSAGE):null)||
   tx.error||new Error('Операция отменена'));};
 });
}
export async function replaceState(state,{expectedRevision}={}){
 const incoming=migrateState(state);
 return updateState(target=>{
  for(const key of Object.keys(target))delete target[key];
  Object.assign(target,structuredClone(incoming));
 },{expectedRevision});
}

// Keep one native readwrite transaction open while the approved snapshot is sent.
// Other tabs, including older writers using this object store, must wait.
export async function withStableImportSnapshot(verify,operation,{signal,guestSource}={}){
 if(typeof verify!=='function'||typeof operation!=='function'||!signal||signal.aborted||
    typeof signal.addEventListener!=='function'||typeof signal.removeEventListener!=='function')
  throw Error('Проверка исходной базы недоступна');
 const {key,epoch,signal:scopeSignal}=currentScope();
 if(!key.startsWith('account-state-v2:'))throw Error('Перенос доступен только своему аккаунту');
 if(guestSource!==undefined&&(!guestSource||typeof guestSource!=='object'||
    !(guestSource.claim===null||(typeof guestSource.claim==='string'&&/^[a-f0-9]{32}$/.test(guestSource.claim)))||
    guestSource.sourceKey!==(guestSource.claim?GUEST_KEY:KEY)))throw Error('Некорректная гостевая область');
 const guestClaim=guestSource?.claim,sourceKey=guestSource?guestSource.sourceKey:key;
 const isGuest=guestSource!==undefined;
 const db=await openDb();assertScope(epoch,key);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const operationController=new AbortController();
  let failure=null,result,done=false,started=false;
  const cancel=()=>{operationController.abort();try{tx.abort();}catch{}};
  const timer=setTimeout(()=>{failure=Error('Проверка переноса прервана; результат отправки может быть неизвестен');cancel();},45000);
  scopeSignal.addEventListener('abort',cancel,{once:true});signal.addEventListener('abort',cancel,{once:true});
  const cleanup=()=>{clearTimeout(timer);scopeSignal.removeEventListener('abort',cancel);signal.removeEventListener('abort',cancel);};
  const fence=object.get(FENCE_PREFIX+key),sourceFence=isGuest?object.get(FENCE_PREFIX+sourceKey):fence;
  const reset=resetMarkerRequest(object,key),claim=isGuest?object.get(CLAIM_KEY):null,request=object.get(sourceKey);
  const keepAlive=()=>{
   if(done)return;
   const next=object.get(FENCE_PREFIX+key);
   next.onsuccess=keepAlive;
  };
  request.onsuccess=()=>{
   try{
    assertScope(epoch,key);
    if(signal.aborted||scopeSignal.aborted)throw Error(REVOKED_MESSAGE);
    if(fence.result!==undefined||sourceFence.result!==undefined)throw Error(FENCED_MESSAGE);
    assertActiveResetMarker(reset);
    if(isGuest&&((guestClaim===null&&claim.result!==undefined)||
       (guestClaim!==null&&claim.result!==guestClaim)))throw Error('Гостевой профиль изменился. Подготовьте новый просмотр.');
    if(isGuest&&request.result===undefined)throw Error('Гостевой профиль не найден');
    const current=request.result===undefined?emptyState():migrateState(request.result);
    const matched=verify(current);
    if(matched!==true)throw Error('Локальные данные изменились. Создайте новую копию и предпросмотр.');
    keepAlive();started=true;
    Promise.resolve().then(()=>operation(operationController.signal)).then(value=>{result=value;done=true;},error=>{failure=error;done=true;});
   }catch(error){failure=error;cancel();}
  };
  tx.oncomplete=()=>{
   cleanup();
   if(!started||!done){operationController.abort();reject(Error('Блокировка локальной базы прервалась; результат отправки может быть неизвестен'));return;}
   if(failure)reject(failure);else resolve(result);
  };
  tx.onerror=()=>{failure=failure||tx.error||Error('Ошибка проверки локальной базы');};
  tx.onabort=()=>{operationController.abort();cleanup();reject(failure||Error('Блокировка локальной базы отменена; результат отправки может быть неизвестен'));};
  if(signal.aborted||scopeSignal.aborted)cancel();
 });
}

// An explicit maintenance operation, not called by the app. Run only after
// quiescing all tabs and BEFORE deploying a v1-only rollback build.
export async function rollbackAllScopesToV1(){
 const db=await openDb();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(STORE,'readwrite'),object=tx.objectStore(STORE);
  const req=object.openCursor();
  let changed=0,failure=null;
  req.onsuccess=()=>{
   const cursor=req.result;
   if(!cursor)return;
   const key=cursor.key;
   // A protected cutover marker forbids ANY downgrade of the legacy database.
   // A global rollback must fail atomically even when only one scope is fenced:
   // otherwise its former plaintext snapshot could silently become active.
   // Abort reverts cursor updates that may have been staged earlier in this tx.
   if(typeof key==='string'&&key.startsWith(FENCE_PREFIX)){
    failure=Error('Откат запрещён: найден защищённый финансовый профиль. Используйте проверенное восстановление.');
    try{tx.abort();}catch{}
    return;
   }
   if(key===KEY||key===GUEST_KEY||(typeof key==='string'&&key.startsWith('account-state-v2:'))){
    try{
     const value=validateState(cursor.value);
     if(value.guestGoals?.goals?.length)throw Error('Откат запрещён: найдена история финансовых целей');
     if(value.version===2){
      cursor.update(downgradeStateForRollback(value));
      changed++;
     }
    }catch(error){failure=error;try{tx.abort();}catch{};return;}
   }
   cursor.continue();
  };
  tx.oncomplete=()=>resolve(changed);
  tx.onerror=()=>reject(failure||tx.error||new Error('Ошибка подготовки отката'));
  tx.onabort=()=>reject(failure||tx.error||new Error('Подготовка отката отменена'));
 });
}
export async function askPersistentStorage(){
 if(!navigator.storage?.persist)return false;
 try{return await navigator.storage.persist();}catch{return false;}
}
export async function storageStatus(){
 try{return {persistent:await navigator.storage?.persisted?.(),estimate:await navigator.storage?.estimate?.()};}
 catch{return {persistent:false};}
}
