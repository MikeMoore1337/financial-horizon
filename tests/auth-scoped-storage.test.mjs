import test from 'node:test';
import assert from 'node:assert/strict';

function browserDatabase(){
 const table=new Map();
 const db={
  objectStoreNames:{contains:()=>true},
  createObjectStore:()=>{},
  transaction(){
   let pending=0,aborted=false;
   const tx={oncomplete:null,onerror:null,onabort:null,error:null,
    abort(){aborted=true;queueMicrotask(()=>tx.onabort?.());},
    objectStore:()=>({
     get(key){
      const req={onsuccess:null,onerror:null,result:undefined,error:null};
      schedule(()=>{req.result=structuredClone(table.get(key));req.onsuccess?.();});
      return req;
     },
     put(value,key){
      const snapshot=structuredClone(value);
      schedule(()=>table.set(key,snapshot));
     },
     delete(key){schedule(()=>table.delete(key));}
    })
   };
   function schedule(callback){
    pending++;
    queueMicrotask(()=>{
     if(aborted)return;
     try{callback();}
     catch(error){aborted=true;tx.error=error;tx.onerror?.();}
     finally{
      pending--;
      if(pending===0&&!aborted)queueMicrotask(()=>{if(pending===0&&!aborted)tx.oncomplete?.();});
     }
    });
   }
   return tx;
  }
 };
 return {table,open(){
  const req={onsuccess:null,onerror:null};
  queueMicrotask(()=>{req.result=db;req.onsuccess?.();});
  return req;
 }};
}

const accountA='a'.repeat(32),accountB='b'.repeat(32);
const entry=title=>({
 id:'entry-'+title,kind:'expense',title,amountCents:12345,
 date:'2026-11-06',recurrence:'once',category:'Другое'
});

test('guest legacy ledger is migrated once to the verified account, without deleting original',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?auth-scope-suite');

 assert.equal((await s.selectStateScope(null)),'state');
 await s.updateState(value=>value.entries.push(entry('existing')));
 assert.equal((await s.readState()).entries[0].title,'existing');

 assert.equal(await s.selectStateScope(accountA),'account-state-v2:'+accountA);
 assert.equal((await s.readState()).entries[0].title,'existing');
 assert.equal(mock.table.get('state').entries[0].title,'existing');
 assert.equal(mock.table.get('legacy-account-claim-v2'),accountA);

 // Guest mode must not reveal the claimed account records.
 assert.equal(await s.selectStateScope(null),'guest-state-v2');
 assert.equal((await s.readState()).entries.length,0);
 await s.updateState(value=>value.entries.push(entry('guest-only')));
 assert.equal((await s.readState()).entries[0].title,'guest-only');

 assert.equal(await s.selectStateScope(accountA),'account-state-v2:'+accountA);
 assert.equal((await s.readState()).entries[0].title,'existing');
 assert.equal((await s.readState()).entries.length,1);

 // A second account cannot claim A's historical data.
 await s.selectStateScope(accountB);
 assert.equal((await s.readState()).entries.length,0);
 await s.updateState(value=>value.entries.push(entry('other-user')));
 assert.equal((await s.readState()).entries[0].title,'other-user');

 await s.selectStateScope(accountA);
 assert.equal((await s.readState()).entries[0].title,'existing');
 await s.selectStateScope(null);
 assert.equal((await s.readState()).entries[0].title,'guest-only');

 // Re-running migration and switching accounts cannot alter the original.
 assert.equal(mock.table.get('state').entries[0].title,'existing');
 assert.equal(mock.table.get('legacy-account-claim-v2'),accountA);
});

test('invalid, missing or unverified user identity is not accepted as an account scope',async()=>{
 const s=await import('../storage.js?auth-scope-suite');
 await assert.rejects(()=>s.selectStateScope('attacker@example.com'),/подтверждённый аккаунт/);
 await assert.rejects(()=>s.selectStateScope('123'),/подтверждённый аккаунт/);
});

test('no legacy data means a fresh account ledger with a committed owner marker',async()=>{
 const mock=browserDatabase();
 // Fresh module instance is required because storage.js caches the database object.
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?auth-scope-empty');
 await s.selectStateScope(accountA);
 assert.equal((await s.readState()).entries.length,0);
 assert.equal(mock.table.get('legacy-account-claim-v2'),accountA);
 await s.selectStateScope(accountB);
 assert.equal((await s.readState()).entries.length,0);
 await s.selectStateScope(null);
 assert.equal((await s.readState()).entries.length,0);
});

test('failed account selection irrevocably drops the previously selected account',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?scope-revocation-invalid');
 await s.selectStateScope(accountA);
 await s.updateState(value=>value.entries.push(entry('account-A-private')));
 assert.equal((await s.readState()).entries[0].title,'account-A-private');
 await assert.rejects(()=>s.selectStateScope('not-a-verified-id'),/подтверждённый аккаунт/);
 await assert.rejects(()=>s.readState(),/профиль изменён/);
 await assert.rejects(()=>s.updateState(()=>{}),/профиль изменён/);
 await s.selectStateScope(accountB);
 assert.equal((await s.readState()).entries.length,0);
 await s.selectStateScope(accountA);
 assert.equal((await s.readState()).entries[0].title,'account-A-private');
});

test('fenced target account cannot leave the previously viewed ledger accessible',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?scope-revocation-fenced');
 await s.selectStateScope(accountA);
 await s.updateState(value=>value.entries.push(entry('private-A')));
 const keyB='account-state-v2:'+accountB;
 mock.table.set('encrypted-cutover-fence-v1:'+keyB,{version:1,format:'test-marker'});
 await assert.rejects(()=>s.selectStateScope(accountB),/заблокирована для перехода/);
 await assert.rejects(()=>s.readState(),/профиль изменён/);
 await assert.rejects(()=>s.updateState(()=>{}),/профиль изменён/);
 mock.table.delete('encrypted-cutover-fence-v1:'+keyB);
 await s.selectStateScope(accountB);
 assert.equal((await s.readState()).entries.length,0);
 await s.selectStateScope(accountA);
 assert.equal((await s.readState()).entries[0].title,'private-A');
});

test('two overlapping account selections cannot install a stale identity',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?scope-revocation-overlap');
 const slow=s.selectStateScope(accountA);
 const winner=s.selectStateScope(accountB);
 await assert.rejects(slow,/профиль изменён/);
 assert.equal(await winner,'account-state-v2:'+accountB);
 await s.updateState(value=>value.entries.push(entry('B-only')));
 assert.equal((await s.readState()).entries[0].title,'B-only');
 assert.equal(mock.table.has('account-state-v2:'+accountA),false);
});

test('scope revocation during a synchronous finance mutation aborts its transaction',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?scope-revocation-atomic');
 await s.selectStateScope(accountA);
 await s.updateState(value=>value.entries.push(entry('original')));
 const source=structuredClone(mock.table.get('account-state-v2:'+accountA));
 let switchToB=null;
 await assert.rejects(()=>s.updateState(value=>{
  value.entries[0].title='FORBIDDEN_PENDING_PAYMENT';
  switchToB=s.selectStateScope(accountB);
 }),/профиль изменён|Операция отменена|transaction|aborted/i);
 assert.equal(await switchToB,'account-state-v2:'+accountB);
 assert.deepEqual(mock.table.get('account-state-v2:'+accountA),source);
 assert.equal((await s.readState()).entries.length,0);
});

test('explicit session-loss or logout revocation blocks the old legacy budget until new selection',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?scope-revocation-logout');
 await s.selectStateScope(accountA);
 await s.updateState(value=>value.entries.push(entry('private-before-logout')));
 s.revokeStateScope();
 await assert.rejects(()=>s.readState(),/профиль изменён/);
 await assert.rejects(()=>s.updateState(()=>{}),/профиль изменён/);
 await s.selectStateScope(accountB);
 assert.equal((await s.readState()).entries.length,0);
 await s.selectStateScope(accountA);
 assert.equal((await s.readState()).entries[0].title,'private-before-logout');
});

test('a captured scope lease is revoked even by reselection of the same account',async()=>{
 const mock=browserDatabase();globalThis.indexedDB=mock;
 const s=await import('../storage.js?scope-lease-reselection');
 await s.selectStateScope(accountA);
 const lease=s.captureStateScope();assert.doesNotThrow(lease);
 await s.selectStateScope(accountA);
 assert.throws(lease,/профиль изменён/);
 assert.doesNotThrow(s.captureStateScope());
});


test('confirmed reset only clears the selected account and fences stale tabs',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const first=await import('../storage.js?account-reset-first');
 const stale=await import('../storage.js?account-reset-stale');
 await first.selectStateScope(null);
 await first.updateState(value=>value.entries.push(entry('claimed-legacy')));
 await first.selectStateScope(accountA);
 await stale.selectStateScope(accountA);
 await first.selectStateScope(null);
 await first.updateState(value=>value.entries.push(entry('guest-preserved')));
 await first.selectStateScope(accountB);
 await first.updateState(value=>value.entries.push(entry('other-preserved')));
 await first.selectStateScope(accountA);
 const before=await first.readState();
 mock.table.set('online-payment-pending-v1:'+accountA,{mutationId:'old'});
 const status={generation:1,profileId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'};
 first.revokeStateScope();
 assert.equal(await first.beginConfirmedLocalAccountReset(accountA,status),true);
 await assert.rejects(()=>stale.updateState(value=>value.entries.push(entry('stale'))),/заблокирована|профиль изменён/);
 await assert.rejects(()=>first.selectStateScope(accountA),/заблокирована|профиль изменён/);
 assert.equal(await first.beginConfirmedLocalAccountReset(accountA,status),true);
 await first.finishConfirmedLocalAccountReset(accountA,status);
 assert.deepEqual(await first.readLocalAccountResetMarker(accountA),{...status,complete:true});
 await first.selectStateScope(accountA);
 assert.equal((await first.readState()).entries.length,0);
 assert.ok((await first.readState()).revision>before.revision);
 await assert.rejects(()=>stale.readState(),/профиль изменён/);
 await first.updateState(value=>value.entries.push(entry('new-after-reset')));
 assert.equal(await first.beginConfirmedLocalAccountReset(accountA,status),false);
 await first.finishConfirmedLocalAccountReset(accountA,status);
 assert.equal((await first.readState()).entries[0].title,'new-after-reset');
 assert.equal(mock.table.has('online-payment-pending-v1:'+accountA),false);
 assert.equal(mock.table.has('state'),false);
 await first.selectStateScope(accountB);
 assert.equal((await first.readState()).entries[0].title,'other-preserved');
 await first.selectStateScope(null);
 assert.equal((await first.readState()).entries[0].title,'guest-preserved');
});

test('first login after a remote reset does not claim unowned guest records',async()=>{
 const mock=browserDatabase();
 globalThis.indexedDB=mock;
 const s=await import('../storage.js?account-reset-unclaimed-guest');
 await s.selectStateScope(null);
 await s.updateState(value=>value.entries.push(entry('unclaimed-guest')));
 s.revokeStateScope();
 const status={generation:2,profileId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
 assert.equal(await s.beginConfirmedLocalAccountReset(accountA,status),true);
 await s.finishConfirmedLocalAccountReset(accountA,status);
 await s.selectStateScope(accountA);
 assert.equal((await s.readState()).entries.length,0);
 assert.equal(mock.table.has('legacy-account-claim-v2'),false);
 await s.selectStateScope(null);
 assert.equal((await s.readState()).entries[0].title,'unclaimed-guest');
});


test('#238 account link freezes the exact local source, including older legacy writers',async()=>{
 const mock=browserDatabase();globalThis.indexedDB=mock;
 const s=await import('../storage.js?sync-link-test');
 const profile='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 await s.selectStateScope(accountA);
 const before=await s.updateState(value=>value.entries.push(entry('preserved')));
 const status={profileId:profile,generation:0,revision:0};
 assert.equal(await s.readAccountSyncLink(accountA),null);
 await assert.rejects(()=>s.confirmAccountSyncLink(accountA,status,before.revision,false),/не подтверждено/);
 await assert.rejects(()=>s.confirmAccountSyncLink(accountA,status,before.revision+1,true),/изменились/);
 assert.equal(await s.readAccountSyncLink(accountA),null);
 const link=await s.confirmAccountSyncLink(accountA,status,before.revision,true);
 assert.equal(link.profileId,profile);
 assert.equal(mock.table.get('encrypted-cutover-fence-v1:account-state-v2:'+accountA).format,'account-sync-linked-v1');
 assert.deepEqual(await s.readState(),before);
 await assert.rejects(()=>s.updateState(value=>value.entries.push(entry('blocked'))),/заблокирована/);
 await s.selectStateScope(accountA);
 assert.deepEqual(await s.readState(),before);
 assert.deepEqual(await s.readAccountSyncLink(accountA),link);
 await s.selectStateScope(accountB);
 assert.equal(await s.readAccountSyncLink(accountB),null);
 await s.updateState(value=>value.entries.push(entry('other')));
 await s.selectStateScope(null);
 await s.updateState(value=>value.entries.push(entry('guest')));
 await s.selectStateScope(accountA);
 assert.deepEqual(await s.readState(),before);
 const reset={profileId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',generation:1,revision:0};
 await s.beginConfirmedLocalAccountReset(accountA,reset);
 await s.finishConfirmedLocalAccountReset(accountA,reset);
 await s.selectStateScope(accountA);
 assert.equal(await s.readAccountSyncLink(accountA),null);
 assert.equal((await s.readState()).entries.length,0);
 await s.selectStateScope(accountB);
 assert.equal((await s.readState()).entries[0].title,'other');
 await s.selectStateScope(null);
 assert.equal((await s.readState()).entries[0].title,'guest');
});

test('#238 link refuses a pending payment and an unrelated encrypted cutover fence',async()=>{
 const mock=browserDatabase();globalThis.indexedDB=mock;
 const s=await import('../storage.js?sync-link-fences');
 await s.selectStateScope(accountA);
 const before=await s.readState();
 const status={profileId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',generation:0,revision:0};
 const pending='online-payment-pending-v1:'+accountA;
 mock.table.set(pending,{synthetic:true});
 await assert.rejects(()=>s.confirmAccountSyncLink(accountA,status,before.revision,true),/сверку/);
 mock.table.delete(pending);
 const key='encrypted-cutover-fence-v1:account-state-v2:'+accountA;
 mock.table.set(key,{format:'existing-cutover'});
 await assert.rejects(()=>s.confirmAccountSyncLink(accountA,status,before.revision,true),/заблокирована/);
 assert.deepEqual(mock.table.get(key),{format:'existing-cutover'});
});
