import {test,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {selectFinanceSpace,clearFinanceSpace,scopeFinanceTransport} from '../src/cloud/family-space.mjs';

const actor='a'.repeat(32);
const family={profile_id:'11111111-1111-4111-8111-111111111111',type:'family',role:'owner',name:'Семья'};
const personal={profile_id:'22222222-2222-4222-8222-222222222222',type:'personal',role:'owner'};
afterEach(clearFinanceSpace);

test('selected family adds all three fences and no-store to every finance request',async()=>{
  selectFinanceSpace(actor,family);
  const wrapped=scopeFinanceTransport(async (url,init)=>{
    assert.equal(url,'/api/finance/v1/state');
    assert.equal(init.headers.get('X-FH-Family-Profile'),family.profile_id);
    assert.equal(init.headers.get('X-FH-Expected-Profile'),family.profile_id);
    assert.equal(init.headers.get('X-FH-Expected-Actor'),actor);
    assert.equal(init.cache,'no-store');
    return new Response('{}');
  });
  assert.equal((await wrapped('/api/finance/v1/state')).status,200);
});

test('viewer and archived scopes cannot write or retry against personal',async()=>{
  for(const scope of [{...family,role:'viewer'},{...family,archived_at:'2026-12-17'}]){
    selectFinanceSpace(actor,scope);
    let requests=0;
    const wrapped=scopeFinanceTransport(async()=>{requests++;return new Response('{}')});
    await assert.rejects(wrapped('/api/finance/v2/commands',{method:'POST'}),/чтение/);
    await assert.rejects(wrapped('/api/finance/v1/state',{headers:{'X-FH-Expected-Profile':personal.profile_id}}),/пространство/);
    assert.equal(requests,0);
    const action=name=>wrapped('/api/finance/v2/automation',{method:'POST',body:JSON.stringify({action:name})});
    await assert.rejects(action('expenseLink'),/чтение/);
    await assert.rejects(action('quickSave'),/чтение/);
    await wrapped('/api/finance/v1/state');
    await action('paymentOptions');
    assert.equal(requests,2);
  }
});

test('switch aborts the captured transport and rejects late responses',async()=>{
  selectFinanceSpace(actor,family);
  let resolve;
  let signal;
  const wrapped=scopeFinanceTransport(async (_url,init)=>{
    signal=init.signal;
    return new Promise(done=>{resolve=done;});
  });
  const result=wrapped('/api/finance/v1/state');
  selectFinanceSpace(actor,personal);
  assert.equal(signal.aborted,true);
  resolve(new Response('{"private":true}'));
  await assert.rejects(result,/пространство/);
  await assert.rejects(wrapped('/api/finance/v1/state'),/пространство/);
  const next=scopeFinanceTransport(async (_url,init)=>{
    assert.equal(init.headers.get('X-FH-Family-Profile'),null);
    assert.equal(init.headers.get('X-FH-Expected-Profile'),personal.profile_id);
    return new Response('{}');
  });
  assert.equal((await next('/api/finance/v1/state')).status,200);
});

test('mismatched actor cannot establish a finance session or post a command',async()=>{
  selectFinanceSpace(actor,family);
  const wrapped=scopeFinanceTransport(async()=>assert.fail('request must not be sent'));
  const init={method:'POST',headers:{'X-FH-Expected-Actor':'b'.repeat(32)}};
  await assert.rejects(wrapped('/api/auth/email/finance/session',init),/Аккаунт/);
  await assert.rejects(wrapped('/api/finance/v2/commands',init),/пространство/);
});


test('scope tracks a financial write until the server response returns',async()=>{
  const scope=selectFinanceSpace(actor,family);
  let resolve;
  const wrapped=scopeFinanceTransport(async()=>new Promise(done=>{resolve=done;}));
  const result=wrapped('/api/finance/v2/commands',{method:'POST'});
  assert.equal(scope.hasPendingWrite(),true);
  resolve(new Response('{}'));
  await result;
  assert.equal(scope.hasPendingWrite(),false);
});

test('Request objects preserve their method and reject conflicting family headers',async()=>{
  selectFinanceSpace(actor,{...family,role:'viewer'});
  const wrapped=scopeFinanceTransport(async()=>assert.fail('request must not be sent'));
  await assert.rejects(wrapped(new Request('http://127.0.0.1/api/finance/v2/commands',{method:'POST'})),/чтение/);
  await assert.rejects(wrapped(new Request('http://127.0.0.1/api/finance/v1/state',{
    headers:{'X-FH-Family-Profile':personal.profile_id}
  })),/пространство/);
});

test('verified bootstrap capability is pinned without cookies or financial state',()=>{
  const bootstrap={ok:true,profile_id:personal.profile_id,planner_commands_v1:true,
    payment_guard_v1:true,unknownCredential:'not copied'};
  const scope=selectFinanceSpace(actor,family,bootstrap);
  assert.equal(scope.session.planner_commands_v1,true);
  assert.equal(scope.session.unknownCredential,undefined);
  bootstrap.planner_commands_v1=false;
  assert.equal(scope.session.planner_commands_v1,true);
  assert.equal(Object.isFrozen(scope.session),true);
  assert.throws(()=>selectFinanceSpace(actor,personal,{...bootstrap,profile_id:family.profile_id}),/сессия/);
  assert.equal(scope.signal.aborted,false);
});

test('only the scoped family report read is exempt from the pending share write fence',async()=>{
  const scope=selectFinanceSpace(actor,family);
  const responses=[];
  const request=scopeFinanceTransport(async(_,init)=>new Promise(resolve=>responses.push({resolve,signal:init.signal})));
  const post=action=>request('/api/finance/v2/automation',{method:'POST',body:JSON.stringify({action})});
  const read=post('familyActivity');
  assert.equal(scope.hasPendingWrite(),false);
  const save=post('shareSave');
  assert.equal(scope.hasPendingWrite(),true);
  responses[0].resolve(new Response('{}'));
  await read;
  assert.equal(scope.hasPendingWrite(),true);
  responses[1].resolve(new Response('{}'));
  await save;
  assert.equal(scope.hasPendingWrite(),false);
  const late=post('familyActivity');
  selectFinanceSpace(actor,personal);
  assert.equal(responses[2].signal.aborted,true);
  responses[2].resolve(new Response('{}'));
  await assert.rejects(late,/пространство/);
});
