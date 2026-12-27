import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {clearFinanceSpace} from '../src/cloud/family-space.mjs';
import {clearForecastPreview} from '../src/react/cashflow/forecast-preview.ts';
const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const start=source.indexOf('async function refreshEmailSession(){');
const end=source.indexOf('\nasync function logoutEmailAccount(){',start);
assert.ok(start>0&&end>start);
const revokeStart=source.indexOf('function revokeDisplayedLedger(){');
const revokeEnd=source.indexOf('\nconst hasData=',revokeStart);
assert.ok(revokeStart>=0&&revokeEnd>revokeStart);
const resetStart=source.indexOf('function reloadAfterObservedReset(actor){');
const resetEnd=source.indexOf('\nasync function requestAccountReset(){',resetStart);
assert.ok(resetStart>=0&&resetEnd>resetStart);
const linkStart=source.indexOf('async function refreshAccountLinkBoundary(){');
const linkEnd=source.indexOf('\nasync function connectAccountSync(){',linkStart);
assert.ok(linkStart>=0&&linkEnd>linkStart);
const handler=source.slice(linkStart,linkEnd)+'\n'+source.slice(revokeStart,revokeEnd)+'\n'+source.slice(resetStart,resetEnd)+'\n'+source.slice(start,end);
function setup(refresh){
 const events=[],user='a'.repeat(32);
 const session={busy:false,userId:user,email:'qa@example.invalid',refresh};
 const ctx={
  clearForecastPreview,clearFinanceSpace,accountOnlyMode:false,accountOnlyAbort:new AbortController(),legacyTransition:null,transitionPreferences:null,guestMode:false,activeUserId:user,sessionValidation:null,emailSession:session,
  financeAccountsEnabled:true,accountResetInProgress:false,accountResetStatus:null,accountSyncLink:null,ui:{view:'overview'},
  readAccountSyncLink:async()=>null,
  readAccountResetStatus:async()=>{throw Error('Unexpected reset status request');},
  onErrorNoStorage:error=>events.push(error.message),render:()=>events.push('render'),
  state:{entries:[{title:'local'}]},
  restoreFile:{synthetic:'backup'},pendingExcelImport:{synthetic:'import'},
  cloudImportFile:{synthetic:'backup'},pendingCloudImport:{synthetic:'plaintext'},
  cloudImportController:null,
  scheduleLoanId:'synthetic-id',lastDialogActivator:{synthetic:'modal'},
  revokeStateScope:()=>events.push('scope-revoked'),
  forgetOfflineActor:()=>events.push('offline-entry-disabled'),
  document:{querySelectorAll(selector){
   assert.equal(selector,'dialog');
   return [{open:true,close:()=>events.push('dialog-closed'),
    replaceChildren:()=>events.push('dialog-cleared')}];
  }},
  backgroundSyncRoot:{unmount:()=>events.push('background-unmount')},
  backgroundSyncHost:{remove:()=>events.push('background-removed')},offlineSyncView:false,
  screenRoot:{unmount:()=>events.push('react-unmount')},
  navRoots:{unmount:()=>events.push('nav-unmount')},
  $:()=>({style:{},replaceChildren:()=>events.push('ledger-cleared')}),
  window:{location:{replace:url=>events.push(url),reload:()=>events.push('reload')}},
  syncAccountControls:()=>events.push('sync')};
 return {check:runInNewContext(handler+'\nrefreshEmailSession',ctx),ctx,events};
}
test('revalidation is single-flight while two browser events overlap',async()=>{
 let release,calls=0;
 const s=setup(()=>{calls++;return new Promise(resolve=>{release=resolve;});});
 const a=s.check(),b=s.check();
 assert.equal(calls,1);
 release(true);
 assert.deepEqual(await Promise.all([a,b]),[true,true]);
 assert.deepEqual(s.events,['sync']);
 assert.notEqual(s.ctx.state,null);
 const again=s.check();
 assert.equal(calls,2);
 release(true);
 assert.equal(await again,true);
});
test('expired session hides the old account ledger and opens login',async()=>{
 const s=setup(async()=>false);
 assert.equal(await s.check(),false);
 assert.equal(s.ctx.state,null);
 assert.equal(s.ctx.screenRoot,null);
 assert.equal(s.ctx.navRoots,null);
  assert.equal(s.ctx.cloudImportFile,null);
  assert.equal(s.ctx.pendingCloudImport,null);
 assert.deepEqual(s.events,['offline-entry-disabled','scope-revoked','react-unmount','background-unmount','background-removed','nav-unmount','ledger-cleared','dialog-closed','dialog-cleared','./account.html']);
});
test('a different account cannot re-use previous account data',async()=>{
 const s=setup(async()=>true);s.ctx.emailSession.userId='b'.repeat(32);
 assert.equal(await s.check(),false);
 assert.equal(s.ctx.state,null);
 assert.equal(s.ctx.screenRoot,null);
 assert.equal(s.ctx.navRoots,null);
 assert.deepEqual(s.events,['offline-entry-disabled','scope-revoked','react-unmount','background-unmount','background-removed','nav-unmount','ledger-cleared','dialog-closed','dialog-cleared','./account.html']);
});
test('offline focus preserves the open ledger and does not authorize new online work',async()=>{
 let calls=0;
 const s=setup(async()=>{calls++;return false;});
 s.ctx.navigator={onLine:false};
 assert.equal(await s.check(),false);
 assert.equal(calls,0);
 assert.notEqual(s.ctx.state,null);
 assert.deepEqual(s.events,[]);
});
test('network loss during revalidation preserves the view, but HTTP and invalid replies revoke it',async()=>{
 for(const failure of ['network','unavailable','http','invalid']){
  let release;
  const s=setup(()=>new Promise(resolve=>{release=resolve;}));
  s.ctx.navigator={onLine:true};
  const pending=s.check();
  s.ctx.navigator.onLine=false;
  s.ctx.emailSession.lastRefreshFailure=failure;
  release(false);
  assert.equal(await pending,false);
  if(failure==='network'||failure==='unavailable'){
   assert.notEqual(s.ctx.state,null);
   assert.deepEqual(s.events,[]);
  }else{
   assert.equal(s.ctx.state,null);
   assert.ok(s.events.includes('./account.html'));
  }
 }
});
test('unreachable server preserves the active view even if the browser reports online',async()=>{
 const s=setup(async()=>false);
 s.ctx.navigator={onLine:true};
 s.ctx.emailSession.lastRefreshFailure='network';
 assert.equal(await s.check(),false);
 assert.notEqual(s.ctx.state,null);
 assert.deepEqual(s.events,[]);
});
test('network loss never preserves a view after the account identity changes',async()=>{
 let release;
 const s=setup(()=>new Promise(resolve=>{release=resolve;}));
 s.ctx.navigator={onLine:true};
 const pending=s.check();
 s.ctx.navigator.onLine=false;
 s.ctx.emailSession.userId='b'.repeat(32);
 s.ctx.emailSession.lastRefreshFailure='network';
 release(false);
 assert.equal(await pending,false);
 assert.equal(s.ctx.state,null);
 assert.ok(s.events.includes('./account.html'));
});
test('an already changed identity revokes the old view even when offline',async()=>{
 const s=setup(async()=>{throw Error('Must not fetch while offline');});
 s.ctx.navigator={onLine:false};
 s.ctx.emailSession.userId='b'.repeat(32);
 assert.equal(await s.check(),false);
 assert.equal(s.ctx.state,null);
 assert.ok(s.events.includes('./account.html'));
});
test('guest mode and pending logout must not run a session check',async()=>{
 const s=setup(async()=>{throw Error('Must not run');});
 s.ctx.guestMode=true;assert.equal(await s.check(),true);
 s.ctx.guestMode=false;s.ctx.emailSession.busy=true;
 assert.equal(await s.check(),true);
});
test('focus, visibility and restored pages trigger validated refresh',()=>{
 assert.match(source,/addEventListener\('focus',/);
 assert.match(source,/addEventListener\('visibilitychange',/);
 assert.match(source,/if\(!await refreshEmailSession\(\)\)return;/);
});

test('account reset generation change revokes the old view before reloading',async()=>{
 const s=setup(async()=>true);
 s.ctx.emailSession.financeResetEnabled=true;
 s.ctx.accountResetStatus={generation:0,profileId:'old',canReset:true};
 s.ctx.readAccountResetStatus=async()=>({generation:1,profileId:'new',canReset:true});
 assert.equal(await s.check(),false);
 assert.equal(s.ctx.state,null);
 assert.equal(s.events.at(-1),'reload');
 assert.ok(s.events.includes('scope-revoked'));
 assert.ok(!s.events.includes('sync'));
});
test('a reset in progress prevents session refresh and overlapping view updates',async()=>{
 const s=setup(async()=>{throw Error('Must not run during reset');});
 s.ctx.accountResetInProgress=true;
 assert.equal(await s.check(),false);
 assert.deepEqual(s.events,[]);
});
test('reset capability loss after a confirmed generation fails closed',async()=>{
 const s=setup(async()=>true);
 s.ctx.accountResetStatus={generation:1,profileId:'new',canReset:true};
 assert.equal(await s.check(),false);
 assert.equal(s.ctx.state,null);
 assert.ok(s.events.includes('scope-revoked'));
 assert.ok(!s.events.includes('sync'));
});


test('hidden accounts UI must not disable verified reset generation checks',async()=>{
 const s=setup(async()=>true);
 s.ctx.financeAccountsEnabled=false;
 s.ctx.emailSession.financeResetEnabled=true;
 s.ctx.accountResetStatus={generation:0,profileId:'old',canReset:true};
 let statusReads=0;
 s.ctx.readAccountResetStatus=async actor=>{
  assert.equal(actor,s.ctx.activeUserId);
  statusReads++;
  return {generation:1,profileId:'new',canReset:false};
 };
 assert.equal(await s.check(),false);
 assert.equal(statusReads,1);
 assert.equal(s.ctx.state,null);
 assert.equal(s.events.at(-1),'reload');
 assert.ok(s.events.includes('scope-revoked'));
 assert.ok(!s.events.includes('sync'));
});

test('initial account scope reconciles the server reset even when accounts UI is hidden',()=>{
 assert.match(source,/accountResetStatus=emailSession\.financeResetEnabled\?await readAccountResetStatus\(activeUserId\):null;\s*if\(accountOnlyMode\)\{revokeStateScope\(\);await inspectLegacyTransition\(\);\}\s*else\{await reconcileLocalAccountReset\(activeUserId,accountResetStatus\);await selectStateScope\(activeUserId\);/);
});


test('link established in another tab prevents stale local form from remaining active',async()=>{
 const s=setup(async()=>true);
 s.ctx.readAccountSyncLink=async()=>({profileId:'synthetic-linked',sourceRevision:1});
 assert.equal(await s.check(),false);
 assert.equal(s.ctx.state,null);
 assert.equal(s.events.at(-1),'reload');
 assert.ok(s.events.includes('scope-revoked'));
 assert.ok(!s.events.includes('sync'));
});

test('Settings remembers an early tap without reading a pending profile, then revalidates after startup',()=>{
 const first=source.indexOf('function navigation(');
 const last=source.indexOf('\nfunction render(){',first);
 assert.ok(first>0&&last>first);
 const calls=[];
 const ctx={
  ui:{view:'overview'},state:null,guestMode:false,accountOnlyMode:false,
  document:{querySelector:()=>null},window:{scrollTo(){}},$:()=>null,
  hideBackgroundSync(){},render(){},
  renderStorageStatus:()=>calls.push('storage'),
  refreshEmailSession:()=>calls.push('verify'),
 };
 const navigate=runInNewContext(source.slice(first,last)+'\nnavigation',ctx);
 navigate('settings');
 assert.equal(ctx.ui.view,'settings');
 assert.deepEqual(calls,[]);
 ctx.state={entries:[]};
 navigate('settings');
 assert.deepEqual(calls,['storage','verify']);
 ctx.guestMode=true;
 navigate('settings');
 assert.deepEqual(calls,['storage','verify','storage']);
});
