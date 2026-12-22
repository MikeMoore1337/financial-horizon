import test from 'node:test';
import assert from 'node:assert/strict';
import {selectFinanceSpace,clearFinanceSpace} from '../src/cloud/family-space.mjs';
import {AccountOnlineController} from '../src/cloud/account-online-controller.mjs';

const origin='https://fin-horizon.mikemoore.top';
const actor='a'.repeat(32);
const profile='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const id='11111111-1111-4111-8111-111111111111';
const mutation='22222222-2222-4222-8222-222222222222';
const tag=revision=>'"fh.1.'+revision+'.0123456789abcdef"';
const command=(revision=0,changes={})=>({
  schema_version:2,client_mutation_id:mutation,base_revision:revision,action:'account.create',
  expected_entity_revisions:{},payload:{id,name:'Synthetic account',kind:'cash',currency:'RUB',opening_minor:1200},
  ...changes,
});
function entity(dto) {
  return {id:dto.payload.id,kind:'account',entity_revision:1,data:{
    name:dto.payload.name,type:dto.payload.kind,currency:'RUB',
    opening_minor:dto.payload.opening_minor,balance_minor:dto.payload.opening_minor,
    reserved_minor:0,available_minor:dto.payload.opening_minor,archived_at:null,
  }};
}
function reply(body,status=200,etag=undefined) {
  return new Response(JSON.stringify(body),{status,headers:{
    'Content-Type':'application/json',...(etag ? {ETag:etag} : {}),
  }});
}
function fixture() {
  const mock={revision:0,entities:[],actor,profile,posts:[],calls:[],
    lostBefore:false,lostAfter:false,badJournal:false,wrongAmount:false,
    receipts:new Map(),cancelled:new Set()};
  mock.fetch=async (url,options)=>{
    const u=new URL(url), path=u.pathname, headers=new Headers(options.headers);
    mock.calls.push({path,method:options.method,headers});
    assert.equal(u.origin,origin);
    assert.equal(options.credentials,'same-origin');
    assert.equal(options.cache,'no-store');
    assert.equal(options.redirect,'error');
    if(path==='/api/auth/email/me') return reply({authenticated:true,user:{id:mock.actor}});
    if(path==='/api/auth/email/finance/session') {
      assert.equal(headers.get('X-FH-Expected-Actor'),actor);
      return reply({ok:true,profile_id:mock.profile,sync_allowed_v1:true,
        payment_guard_v1:true,sync_profile_fence_v1:true,sync_cancel_fence_v1:true,
        planner_commands_v1:true,budget_commands_v1:true,goal_commands_v1:true});
    }
    if(headers.get('X-FH-Expected-Profile')!==mock.profile) return reply({code:'forbidden'},403);
    if(path==='/api/finance/v1/state') return reply({schema_version:1,profile_id:mock.profile,
      currency:'RUB',revision:mock.revision,entities:structuredClone(mock.entities),next_cursor:null,
      server_at:'2026-12-12T10:00:00Z'},200,tag(mock.revision));
    if(path.endsWith('/commands/cancel')) {
      const dto=JSON.parse(options.body), key=dto.client_mutation_id;
      if(mock.receipts.has(key)) return reply({code:'command_already_committed'},409);
      mock.cancelled.add(key);
      return reply({code:'command_cancelled',schema_version:dto.schema_version,
        client_mutation_id:key,base_revision:dto.base_revision},200,tag(mock.revision));
    }
    if(path==='/api/finance/v2/commands') {
      const dto=JSON.parse(options.body),key=dto.client_mutation_id;
      mock.posts.push({dto,etag:headers.get('If-Match'),idem:headers.get('Idempotency-Key')});
      assert.equal(headers.get('X-FH-Offline-Sync'),'1');
      assert.equal(headers.get('Idempotency-Key'),key);
      if(mock.lostBefore){mock.lostBefore=false;throw Error('Network failed before commit');}
      if(mock.receipts.has(key)) {
        const previous=mock.receipts.get(key);
        assert.deepEqual(dto,previous.dto);
        assert.equal(headers.get('If-Match'),tag(dto.base_revision));
        return reply({...previous.ack,replayed:true},200,tag(previous.ack.revision));
      }
      if(mock.cancelled.has(key)) return reply({code:'command_cancelled'},409);
      if(headers.get('If-Match')!==tag(mock.revision)) return reply({code:'stale_revision',server_revision:mock.revision},412);
      const created=entity(dto);
      if(mock.wrongAmount) created.data.opening_minor=created.data.balance_minor=created.data.available_minor=999;
      mock.revision++;
      mock.entities.push(created);
      mock.entities.sort((a,b)=>a.id.localeCompare(b.id));
      const ack={schema_version:2,client_mutation_id:key,revision:mock.revision,replayed:false,
        changes:[{revision:mock.revision,ordinal:0,kind:'upsert',entity_id:created.id,entity_revision:1,payload:{entity:created}}]};
      mock.receipts.set(key,{dto,ack});
      if(mock.lostAfter){mock.lostAfter=false;throw Error('Network failed after commit');}
      return reply(ack,201,tag(ack.revision));
    }
    const match=/^\/api\/finance\/v1\/commands\/([a-f0-9-]+)\/changes$/.exec(path);
    if(match) {
      const ack=mock.receipts.get(match[1])?.ack;
      if(!ack) return reply({code:'snapshot_required'},410);
      const changes=structuredClone(ack.changes);
      if(mock.badJournal) changes[0].payload.entity.data.name='Different fact';
      return reply({schema_version:1,from_revision:ack.revision-1,to_revision:ack.revision,
        next_since_revision:ack.revision,has_more:false,changes},200,tag(ack.revision));
    }
    throw Error('Unexpected request: '+path);
  };
  return mock;
}
function controller(t,mock) {
  const c=new AccountOnlineController({verifiedActorUserId:actor,origin,fetchImpl:mock.fetch});
  t.after(()=>c.close());
  return c;
}

test('#240 same server budget across two controllers without any browser storage access',async t=>{
  // Fail on even an attempted access, including a read of a storage global.
  for(const name of ['indexedDB','localStorage','sessionStorage','caches']) {
    const prior=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,get(){throw Error('Storage access: '+name);}});
    t.after(()=>{if(prior)Object.defineProperty(globalThis,name,prior);else delete globalThis[name];});
  }
  const m=fixture(),a=controller(t,m),b=controller(t,m);
  const initial=await a.open();
  assert.equal(initial.status,'SYNCHRONIZED');
  assert.equal(initial.cloud.revision,0);
  await b.open();
  const result=await a.submit(command());
  assert.equal(result.status,'CONFIRMED');
  assert.equal(a.read().cloud.entities[0].data.balance_minor,1200);
  assert.equal(b.read().cloud.revision,0);
  assert.deepEqual((await b.refresh()).cloud.entities,a.read().cloud.entities);
  const second=command(1,{client_mutation_id:'33333333-3333-4333-8333-333333333333',
    payload:{id:'44444444-4444-4444-8444-444444444444',name:'Synthetic second',kind:'cash',currency:'RUB',opening_minor:500}});
  assert.equal((await b.submit(second)).status,'CONFIRMED');
  assert.equal((await a.refresh()).cloud.revision,2);
  assert.equal(a.read().cloud.entities.length,2);
  assert.equal(m.posts.length,2);
});

test('#240 lost response keeps exact intent in RAM and retries the same UUID only',async t=>{
  const m=fixture(),c=controller(t,m);
  await c.open();
  m.lostAfter=true;
  const original=command();
  await assert.rejects(c.submit(original),/не подтвердил результат/);
  assert.equal(c.read().status,'UNCONFIRMED');
  assert.equal(c.read().cloud.revision,0);
  assert.equal(m.revision,1);
  original.payload.opening_minor=9900;
  await assert.rejects(c.submit(command()),/обновите|подтверждена/i);
  await assert.rejects(c.refresh(),/Сначала проверьте/);
  assert.equal((await c.retryPending()).status,'CONFIRMED');
  assert.deepEqual(m.posts[0],m.posts[1]);
  assert.equal(m.revision,1);
  assert.equal(c.read().cloud.entities[0].data.balance_minor,1200);
});

test('#240 mismatched independent journal cannot confirm a successful POST',async t=>{
  const m=fixture(),c=controller(t,m);
  await c.open();
  m.badJournal=true;
  await assert.rejects(c.submit(command()),/Квитанция не совпадает/);
  assert.equal(c.read().status,'UNCONFIRMED');
  assert.equal(c.read().cloud.entities.length,0);
  m.badJournal=false;
  assert.equal((await c.retryPending()).status,'CONFIRMED');
  assert.equal(m.revision,1);
});

test('#240 agreeing receipt and journal cannot attest a different monetary intent',async t=>{
  const m=fixture(),c=controller(t,m);
  await c.open();
  m.wrongAmount=true;
  await assert.rejects(c.submit(command()),/Созданный счёт не соответствует/);
  assert.equal(c.read().cloud.entities.length,0);
  assert.equal(c.read().status,'UNCONFIRMED');
  await assert.rejects(c.cancelPending(true),/уже проведена/);
  assert.equal(c.read().status,'UNCONFIRMED');
});

test('#240 stale ETag never silently rebases or retries another mutation',async t=>{
  const m=fixture(),a=controller(t,m),b=controller(t,m);
  await a.open();await b.open();
  await a.submit(command());
  const stale=command(0,{client_mutation_id:'33333333-3333-4333-8333-333333333333',
    payload:{id:'44444444-4444-4444-8444-444444444444',name:'Stale form',kind:'cash',currency:'RUB',opening_minor:5}});
  await assert.rejects(b.submit(stale),error=>error.code==='ACCOUNT_CONFLICT'&&error.staleRevision===true);
  assert.equal(b.read().pendingMutationId,null);
  assert.equal(b.read().onlineVerified,false);
  assert.equal(m.revision,1);
  assert.equal((await b.refresh()).cloud.revision,1);
  assert.equal(m.posts.length,2);
});

test('#240 an uncertain uncommitted command is cleared only by a matching cancellation receipt',async t=>{
  const m=fixture(),c=controller(t,m);
  await c.open();
  m.lostBefore=true;
  await assert.rejects(c.submit(command()),/не подтвердил результат/);
  await assert.rejects(c.cancelPending(false),/Отмена не подтверждена/);
  assert.equal(c.read().pendingMutationId,mutation);
  assert.equal((await c.cancelPending(true)).pendingMutationId,null);
  assert.equal(m.revision,0);
  assert.equal(m.cancelled.has(mutation),true);
  await assert.rejects(c.submit(command()),/Идентификатор операции уже использован/);
});

test('#240 reset or account change discards the RAM-only state without posting',async t=>{
  const m=fixture(),a=controller(t,m);
  await a.open();
  m.profile='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await assert.rejects(a.refresh(),error=>error.code==='ACCOUNT_AUTH');
  assert.throws(()=>a.read(),/Войдите/);
  assert.equal(m.posts.length,0);
  const n=fixture(),b=controller(t,n);
  await b.open();
  n.actor='b'.repeat(32);
  await assert.rejects(b.submit(command()),error=>error.code==='ACCOUNT_AUTH');
  assert.throws(()=>b.read(),/Войдите/);
  assert.equal(n.posts.length,0);
});

test('#240 no offline writes and reconnect requires a fresh server snapshot',async t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  const network={onLine:true};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:network});
  t.after(()=>{if(prior)Object.defineProperty(globalThis,'navigator',prior);else delete globalThis.navigator;});
  const m=fixture(),c=controller(t,m);
  await c.open();
  network.onLine=false;c.markOffline();
  await assert.rejects(c.submit(command()),error=>error.code==='ACCOUNT_NETWORK');
  assert.equal(m.posts.length,0);
  network.onLine=true;
  await assert.rejects(c.submit(command()),/обновите бюджет/);
  await c.refresh();
  assert.equal((await c.submit(command())).status,'CONFIRMED');
});


test('family switch reuses verified public capabilities while still requesting actor and scoped state',async()=>{
  const mock=fixture();
  const other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const session={ok:true,profile_id:profile,sync_allowed_v1:true,payment_guard_v1:true,
    sync_profile_fence_v1:true,sync_cancel_fence_v1:true,planner_commands_v1:true};
  try {
    for (const selected of [profile,other]) {
      mock.profile=selected;
      selectFinanceSpace(actor,{profile_id:selected,type:'family',role:'owner'},session);
      const controller=new AccountOnlineController({verifiedActorUserId:actor,origin,fetchImpl:mock.fetch});
      try {
        const result=await controller.open();
        assert.equal(result.cloud.profileId,selected);
        assert.equal(mock.calls.filter(call=>call.path==='/api/auth/email/finance/session').length,0);
        const state=mock.calls.filter(call=>call.path==='/api/finance/v1/state').at(-1);
        assert.equal(state.headers.get('X-FH-Family-Profile'),selected);
        assert.ok(mock.calls.some(call=>call.path==='/api/auth/email/me'));
      } finally {controller.close();}
    }
  } finally {clearFinanceSpace();}
});

test('cached family capabilities never allow a changed actor to read data',async()=>{
  const mock=fixture();
  const session={ok:true,profile_id:profile,sync_allowed_v1:true,payment_guard_v1:true,
    sync_profile_fence_v1:true,sync_cancel_fence_v1:true,planner_commands_v1:true};
  selectFinanceSpace(actor,{profile_id:profile,type:'family',role:'owner'},session);
  mock.actor='b'.repeat(32);
  const controller=new AccountOnlineController({verifiedActorUserId:actor,origin,fetchImpl:mock.fetch});
  try {
    await assert.rejects(controller.open(),/Сменился аккаунт/);
    assert.deepEqual(mock.calls.map(call=>call.path),['/api/auth/email/me']);
  } finally {controller.close();clearFinanceSpace();}
});
