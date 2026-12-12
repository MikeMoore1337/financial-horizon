/** #240: exceptional one-time retirement of existing browser finance data.
 * This module never creates a database. Ordinary account reads/writes do not
 * use any of these stores. All removal is actor-scoped and compare-and-swap
 * guarded, after an explicit user choice or confirmed account reset.
 */
import {migrateState} from '../../state-migrations.js';
import {sameFinancialJSON} from '../security/protected-staging.ts';

const USER=/^[a-f0-9]{32}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LEGACY='financial-horizon-browser-v1';
const STORE='finance';
const FENCE='encrypted-cutover-fence-v1:';
const CLAIM='legacy-account-claim-v2';
const RETIRED='account-online-only-retired-v1';
const ENCRYPTED=[
 ['financial-horizon-encrypted-atomic-candidate-v1','bundles'],
 ['financial-horizon-protected-staging-v1','records'],
];
function account(actor,status){
 if(!USER.test(actor||'')||!UUID.test(status?.profileId||'')||
    !Number.isSafeInteger(status?.generation)||status.generation<0)
  throw Error('Финансовый профиль не подтверждён');
 return 'account-state-v2:'+actor;
}
function active(signal){if(signal?.aborted)throw Error('Сеанс аккаунта изменился');}
function same(a,b){return a===undefined||b===undefined?a===b:sameFinancialJSON(a,b);}
function openExisting(name,stores){
 if(!globalThis.indexedDB)return Promise.resolve(null);
 return new Promise((resolve,reject)=>{
  const request=indexedDB.open(name);
  let missing=false,finished=false;
  const fail=error=>{if(!finished){finished=true;reject(error);}};
  request.onupgradeneeded=()=>{
   missing=true;
   request.transaction?.abort();
  };
  request.onerror=()=>{
   if(missing){if(!finished){finished=true;resolve(null);}return;}
   fail(request.error||Error('Не удалось проверить прежние данные'));
  };
  request.onblocked=()=>fail(Error('Закройте прежние вкладки приложения'));
  request.onsuccess=()=>{
   const db=request.result;
   if(finished){db.close();return;}
   if(db.version!==1||stores.some(store=>!db.objectStoreNames.contains(store))){
    db.close();fail(Error('Неподдерживаемая версия прежнего хранилища'));return;
   }
   finished=true;
   db.onversionchange=()=>db.close();
   resolve(db);
  };
 });
}
function transaction(db,stores,mode,signal,work){
 active(signal);
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(stores,mode);
  let value,cause;
  const cancel=error=>{cause=error;try{tx.abort();}catch{}};
  const stop=()=>cancel(Error('Сеанс аккаунта изменился'));
  signal?.addEventListener('abort',stop,{once:true});
  const cleanup=()=>signal?.removeEventListener('abort',stop);
  tx.oncomplete=()=>{cleanup();try{active(signal);resolve(value);}catch(error){reject(error);}};
  tx.onabort=()=>{cleanup();reject(cause||tx.error||Error('Проверка прежних данных прервана'));};
  tx.onerror=()=>{cause=cause||tx.error||Error('Ошибка проверки прежних данных');};
  try{work(tx,result=>{value=result;},cancel);}catch(error){cancel(error);}
  if(signal?.aborted)stop();
 });
}
function legacyRows(tx,actor,key,done){
 const store=tx.objectStore(STORE);
 const keys=[key,'online-payment-pending-v1:'+actor,FENCE+key,'account-reset-generation-v1:'+actor,CLAIM];
 const requests=keys.map(k=>store.get(k));
 requests.at(-1).onsuccess=()=>{
  const values=requests.map(req=>req.result);
  const claim=values[4];
  if(claim!==undefined&&!USER.test(claim||'')){done(null,Error('Повреждена привязка прежних данных'));return;}
  if(claim===actor){
   const old=store.get('state'),fence=store.get(FENCE+'state');
   fence.onsuccess=()=>done({values,original:old.result,originalFence:fence.result});
  }else done({values,original:undefined,originalFence:undefined});
 };
}
async function legacyRead(actor,key,signal){
 const db=await openExisting(LEGACY,[STORE]);
 if(!db)return null;
 try{return await transaction(db,[STORE],'readonly',signal,(tx,finish,cancel)=>{
  legacyRows(tx,actor,key,(rows,error)=>error?cancel(error):finish(rows));
 });}finally{db.close();}
}
async function encryptedRead(name,store,scope,signal){
 const db=await openExisting(name,['keysets',store]);
 if(!db)return null;
 try{return await transaction(db,['keysets',store],'readonly',signal,(tx,finish)=>{
  const key=tx.objectStore('keysets').get(scope),row=tx.objectStore(store).get(scope);
  row.onsuccess=()=>finish([key.result,row.result]);
 });}finally{db.close();}
}
function hasPair(pair){return Boolean(pair?.some(value=>value!==undefined));}
function selectedSource(actor,status,rows){
 if(!rows)return null;
 const [raw,pending,fence,reset]=rows.values;
 if(raw===undefined)return null; // Never claim an unowned/guest original.
 if(pending!==undefined)throw Error('Сначала проверьте прежнюю неподтверждённую оплату');
 if(status.generation===0?reset!==undefined:
    !reset||reset.complete!==true||reset.generation!==status.generation||reset.profileId!==status.profileId)
  throw Error('Прежние записи относятся к другой версии аккаунта. Перенос запрещён.');
 const snapshot=migrateState(structuredClone(raw));
 if(fence!==undefined&&(!fence||fence.format!=='account-sync-linked-v1'||
    fence.actor!==actor||fence.profileId!==status.profileId||fence.generation!==status.generation||
    fence.sourceRevision!==snapshot.revision))
  throw Error('Прежние записи уже закрыты для переноса');
 return {scope:'account:'+actor,sourceKey:'account-state-v2:'+actor,
  sourceRevision:snapshot.revision,snapshot,backupVersion:1,directAccountSource:true};
}
export async function inspectAccountOnlyLegacy(actor,status,signal){
 const key=account(actor,status);
 active(signal);
 const [legacy,...pairs]=await Promise.all([
  legacyRead(actor,key,signal),
  ...ENCRYPTED.map(([name,store])=>encryptedRead(name,store,'account:'+actor,signal)),
 ]);
 active(signal);
 let canTransfer=false;
 try{canTransfer=Boolean(selectedSource(actor,status,legacy));}catch{/* stale/pending: keep source untouched */}
 return {
  legacy:Boolean(legacy&&(legacy.values[0]!==undefined||legacy.original!==undefined)),
  pendingPayment:legacy?.values[1]!==undefined,
  encrypted:hasPair(pairs[0]),staging:hasPair(pairs[1]),canTransfer,
 };
}
function verifiedPendingPayment(actor,status,rows){
 const pending=rows?.values[1];
 if(pending===undefined)return null;
 const reset=rows.values[3];
 if((status.generation===0?reset!==undefined:
     !reset||reset.complete!==true||reset.generation!==status.generation||reset.profileId!==status.profileId)||
    !pending||pending.actor!==actor||pending.profile!==status.profileId||
    !UUID.test(pending.mutationId||'')||pending.body?.client_mutation_id!==pending.mutationId||
    pending.body.schema_version!==2||!['settlement.payment.record','settlement.payment.void'].includes(pending.body.action)||
    !pending.body.payload||typeof pending.body.payload!=='object')
  throw Error('Прежняя оплата не соответствует текущему аккаунту');
 return structuredClone(pending);
}
export async function readAccountOnlyPendingPayment(actor,status,signal){
 const key=account(actor,status);
 return verifiedPendingPayment(actor,status,await legacyRead(actor,key,signal));
}
export async function acknowledgeAccountOnlyPendingPayment(actor,status,expected,signal){
 const key=account(actor,status),db=await openExisting(LEGACY,[STORE]);
 if(!db)throw Error('Прежняя оплата недоступна');
 try{return await transaction(db,[STORE],'readwrite',signal,(tx,finish,cancel)=>{
  legacyRows(tx,actor,key,(rows,error)=>{
   if(error){cancel(error);return;}
   try{
    if(!sameFinancialJSON(verifiedPendingPayment(actor,status,rows),expected))
     throw Error('Прежняя операция изменилась');
    tx.objectStore(STORE).delete('online-payment-pending-v1:'+actor);
    finish(true);
   }catch(error){cancel(error);}
  });
 });}finally{db.close();}
}
/** A genuine read-only source proof, no fabricated external backup consent. */
export async function readAccountOnlySource(actor,status,signal){
 const key=account(actor,status);
 const rows=await legacyRead(actor,key,signal);
 active(signal);
 const source=selectedSource(actor,status,rows);
 if(!source)throw Error('Для этого аккаунта нет прежних записей на устройстве');
 return source;
}
/** Hold the exact prior source under an IndexedDB writer lock while a reviewed
 * server import is performed. It is not edited, copied or removed. */
export async function withStableAccountOnlySource(actor,status,expected,operation,signal){
 const key=account(actor,status),db=await openExisting(LEGACY,[STORE]);
 if(!db||typeof operation!=='function'||!signal)throw Error('Исходные записи недоступны');
 try{
  const result=await transaction(db,[STORE],'readwrite',signal,(tx,finish,cancel)=>{
   let finished=false;
   const controller=new AbortController();
   const stop=()=>controller.abort();
   signal.addEventListener('abort',stop,{once:true});
   const timer=setTimeout(()=>{stop();cancel(Error('Сверка прервана; проверьте результат переноса'));},45000);
   const clear=()=>{clearTimeout(timer);signal.removeEventListener('abort',stop);};
   tx.addEventListener('abort',()=>{stop();clear();},{once:true});
   tx.addEventListener('complete',()=>{if(!finished)stop();clear();},{once:true});
   legacyRows(tx,actor,key,(rows,error)=>{
    if(error){cancel(error);return;}
    try{
     active(signal);
     const source=selectedSource(actor,status,rows);
     if(!source||!sameFinancialJSON(source.snapshot,expected))
      throw Error('Прежние данные изменились. Подготовьте новый просмотр.');
     const keepAlive=()=>{
      if(finished)return;
      const request=tx.objectStore(STORE).get(FENCE+key);
      request.onsuccess=keepAlive;
     };
     keepAlive();
     Promise.resolve().then(()=>operation(controller.signal)).then(result=>{
      active(signal);finished=true;finish(result);
     }).catch(error=>{finished=true;stop();cancel(error);});
    }catch(error){cancel(error);}
   });
  });
  if(result===undefined)throw Error('Сверка прервана до завершения; проверьте результат');
  return result;
 }finally{db.close();}
}
export async function prepareAccountOnlyRetirement(actor,status,signal){
 const key=account(actor,status);
 const [legacy,...pairs]=await Promise.all([
  legacyRead(actor,key,signal),
  ...ENCRYPTED.map(([name,store])=>encryptedRead(name,store,'account:'+actor,signal)),
 ]);
 active(signal);
 return {actor,profileId:status.profileId,generation:status.generation,legacy,pairs};
}
/** Delete ONLY a previously reviewed account's old records, never a whole DB.
 * Preserve old-writer fences and the claim; stale versions fail closed.
 * A partial cleanup can be inspected again, but is never reported as complete. */
export async function retireAccountOnlyData(actor,status,prepared,explicitConsent,signal){
 const key=account(actor,status);
 if(explicitConsent!==true||prepared?.actor!==actor||prepared.profileId!==status.profileId||
    prepared.generation!==status.generation||!Array.isArray(prepared.pairs)||prepared.pairs.length!==2)
  throw Error('Удаление прежних данных не подтверждено');
 active(signal);
 const legacy=await openExisting(LEGACY,[STORE]);
 if(legacy){
  try{await transaction(legacy,[STORE],'readwrite',signal,(tx,finish,cancel)=>{
   legacyRows(tx,actor,key,(rows,error)=>{
    if(error){cancel(error);return;}
    try{
     active(signal);
     const before=prepared.legacy;
     if(!before||!rows.values.every((value,i)=>same(value,before.values[i]))||
        !same(rows.original,before.original)||!same(rows.originalFence,before.originalFence))
      throw Error('Прежние записи изменились в другой вкладке');
     const store=tx.objectStore(STORE);
     if(rows.values[0]!==undefined||rows.values[1]!==undefined||rows.values[2]!==undefined||rows.values[4]===actor){
      store.delete(key);
      store.delete('online-payment-pending-v1:'+actor);
      if(status.generation>0)store.put({generation:status.generation,profileId:status.profileId,complete:true},'account-reset-generation-v1:'+actor);
      store.put({format:RETIRED,actor,profileId:status.profileId,generation:status.generation},FENCE+key);
     }
     if(rows.values[4]===actor){
      store.delete('state');
      store.put({format:RETIRED,actor,profileId:status.profileId,generation:status.generation},FENCE+'state');
     }
     finish(true);
    }catch(error){cancel(error);}
   });
  });}finally{legacy.close();}
 }else if(prepared.legacy)throw Error('Прежнее хранилище изменилось');
 for(let i=0;i<ENCRYPTED.length;i++){
  active(signal);
  const [name,store]=ENCRYPTED[i],scope='account:'+actor;
  const db=await openExisting(name,['keysets',store]),before=prepared.pairs[i];
  if(!db){if(hasPair(before))throw Error('Прежняя защищённая копия изменилась');continue;}
  try{await transaction(db,['keysets',store],'readwrite',signal,(tx,finish,cancel)=>{
   const keys=tx.objectStore('keysets'),records=tx.objectStore(store);
   const keyReq=keys.get(scope),rowReq=records.get(scope);
   rowReq.onsuccess=()=>{
    try{
     active(signal);
     if(!same(keyReq.result,before?.[0])||!same(rowReq.result,before?.[1]))
      throw Error('Прежние операции изменились. Проверьте их ещё раз.');
     keys.delete(scope);records.delete(scope);
     finish(true);
    }catch(error){cancel(error);}
   };
  });}finally{db.close();}
 }
 active(signal);
 const remaining=await inspectAccountOnlyLegacy(actor,status,signal);
 if(remaining.legacy||remaining.pendingPayment||remaining.encrypted||remaining.staging)
  throw Error('Часть прежних данных осталась. Повторите проверку.');
 return remaining;
}
