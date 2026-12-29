import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountOnlineController } from '../src/cloud/account-online-controller.mjs';
import { boundedJson, readSnapshotPages, snapshotIdentity, snapshotMessage } from '../src/cloud/complete-snapshot.mjs';
import { ReservesFinanceGateway } from '../src/react/reserves-finance-gateway.ts';
import { loadSignedBankSnapshot } from '../src/importers/bank-statements/server.ts';
import { compareScenario } from '../src/domain/cashflow/scenarios.ts';
import { simulate } from '../src/domain/cashflow/assistant.ts';
import { purchase, risk } from '../src/domain/cashflow/planning.ts';
import { selectFinanceSpace, clearFinanceSpace } from '../src/cloud/family-space.mjs';

const actor = 'a'.repeat(32), origin = 'https://fh.example', day = '2026-12-29';
test('#354 incomplete data, oversized snapshots, conflicts, access and connectivity have distinct messages', () => {
  for (const [failure,expected] of [
    [{kind:'error',serverCode:'snapshot_too_large'},'Бюджет слишком большой'],
    [{kind:'conflict',serverCode:'stale_revision'},'Бюджет изменился'],
    [{code:'invalid_snapshot'},'Не удалось получить весь бюджет'],
    [{kind:'locked'},'Доступ к бюджету изменился'],
    [{code:'offline'},'Нет связи с сервером'],
  ]) assert.ok(snapshotMessage(failure).startsWith(expected));
  assert.equal(snapshotMessage({message:'private'}),snapshotMessage({code:'invalid_snapshot'}));
});
const uuid = n => '11111111-2222-4333-8444-' + String(n).padStart(12, '0');
const profile = uuid(0), account = uuid(1);
globalThis.window ??= {location:{origin}};
const tag = revision => '"fh.1.' + revision + '.abcdef1234567890"';
const reply = (body, status = 200, etag = tag(1)) =>
  Response.json(body, { status, headers: { etag } });
const session = { ok:true, profile_id:profile, sync_allowed_v1:true, payment_guard_v1:true,
  sync_profile_fence_v1:true, sync_cancel_fence_v1:true, planner_commands_v1:true };

function snapshot(n) {
  const balance = 5000000 - 100 * (n - 1);
  return { schema_version:1, profile_id:profile, currency:'RUB', revision:1, entities:[
    {kind:'account',id:account,entity_revision:1,data:{
      name:'Карта',type:'card',currency:'RUB',opening_minor:5000000,balance_minor:balance,
      available_minor:balance,reserved_minor:0,archived_at:null,
    }},
    ...Array.from({length:n-1}, (_,i)=>({
      kind:'transaction',id:uuid(i+2),entity_revision:1,data:{
        kind:'expense',occurred_on:day,note:null,reversed_transaction_id:null,
        postings:[{account_id:account,signed_minor:-100}],
      },
    })),
  ]};
}

function api(state, other = {}) {
  return async (input, init) => {
    const url = new URL(input,origin);
    if(url.pathname.endsWith('/session')) return reply(session);
    if(url.pathname.endsWith('/me')) return reply({authenticated:true,user:{id:actor}});
    if(url.pathname.endsWith('/state')) return state(url.searchParams.get('cursor'),new Headers(init.headers));
    if(url.pathname.endsWith('/rows')) return other.rows?.() ?? reply({schema_version:1,revision:1,rows:[]});
    if(url.pathname.endsWith('/batches')) return other.history?.() ?? reply({schema_version:1,revision:1,batches:[],has_more:false,next_cursor:null});
    throw Error('Unexpected request ' + input);
  };
}
const readers = {
  overview: async (fetch, signal) => new ReservesFinanceGateway(fetch,origin).open(actor,day,signal),
  bank: async (fetch, signal) => loadSignedBankSnapshot(actor,fetch,signal),
  journal: async fetch => {
    const controller = new AccountOnlineController({verifiedActorUserId:actor,origin,fetchImpl:fetch});
    try { return (await controller.open()).cloud; } finally { controller.close(); }
  },
};
const cursor = '1:account:' + account;
const page = () => reply({...snapshot(1),next_cursor:cursor},206);
const empty = () => ({...snapshot(1),entities:[]});
test('#354 only marked state pages share the bounded payment metadata allowance across all readers',async()=>{
  // Keep eight images inside the profile-wide QR cap, while the complete
  // HTTP response (including the obligations) exceeds the ordinary page cap.
  const image=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(187_440-8)]);
  const imageData='data:image/png;base64,'+image.toString('base64');
  assert.ok(imageData.length*8<=2_000_000);
  const data=snapshot(1);
  for(let i=0;i<8;i++) data.entities.push({
    id:uuid(2+i),kind:'obligation',entity_revision:1,data:{
      title:'Synthetic monthly expense',direction:'expense',amount_minor:1200,
      starts_on:'2026-11-12',timezone:'UTC',recurrence_unit:'month',recurrence_every:1,
      category:'Housing',deleted_at:null,payment_methods:[{id:'qr'+i,type:'qr_image',
        label:'Synthetic QR',primary:true,imageData}],
    },
  });
  const next_cursor='1:obligation:'+uuid(9);
  const large=JSON.stringify({...data,next_cursor});
  assert.ok(Buffer.byteLength(JSON.stringify(data))>2_000_000);
  const marked=(body,status=200,extra={})=>new Response(body,{status,headers:{
    'Content-Type':'application/json',ETag:tag(1),'X-FH-State-Payment-Metadata':'1',...extra,
  }});
  for(const [name,read] of Object.entries(readers)){
    const calls=[];
    const result=await read(api(next=>{
      calls.push(next);
      return next ? reply(empty()) : marked(large,206);
    }));
    assert.deepEqual(calls,[null,next_cursor],name);
    assert.equal(result.revision,1,name);
    if(name==='bank') assert.equal(result.plannerEntities.length,8);
    assert.equal((await read(api(()=>marked(JSON.stringify(data))))).revision,1,name);
    for (const invalid of [()=>reply(data),()=>marked(large,206,{'X-FH-State-Payment-Metadata':'0'}),
      ()=>marked(JSON.stringify(snapshot(1)),200,{'Content-Length':'8000001'})]){
      await assert.rejects(read(api(invalid)),
        e=>(e.serverCode??e.code)==='snapshot_too_large',name);
    }
  }
  for (const key of ['rows','history']){
    const extra=()=>marked('{}',200,{'Content-Length':'2000001'});
    await assert.rejects(readers.bank(api(()=>reply(snapshot(1)),{[key]:extra})),{code:'snapshot_too_large'});
  }
});
for (const [name,read] of Object.entries(readers)) {
  test('#354 ' + name + ' discards stale pages and never retries more than once',async()=>{
    for (const conflict of [412,409,'changed','repeated']) {
      const repeatConflict = conflict==='repeated';
      const calls = [];
      const result = read(api(next=>{
        calls.push(next);
        if (next && conflict==='changed') return reply({...empty(),revision:2},200,tag(2));
        if (next) return reply({code:'stale_revision'},conflict===409 ? 409 : 412);
        if (repeatConflict || calls.length===1) return page();
        return reply({...snapshot(2),revision:2},200,tag(2));
      },{
        rows:()=>reply({schema_version:1,revision:2,rows:[]},200,tag(2)),
        history:()=>reply({schema_version:1,revision:2,batches:[],has_more:false,next_cursor:null},200,tag(2)),
      }));
      if (repeatConflict) await assert.rejects(result);
      else {
        const view = await result;
        assert.equal(view.revision,2);
        assert.equal(view.availableMinor ?? view.accounts?.[0].balanceMinor ?? view.entities[0].data.balance_minor,4999900);
      }
      assert.deepEqual(calls,repeatConflict?[null,cursor,null,cursor]:[null,cursor,null]);
    }
  });
  test('#354 ' + name + ' stops when a profile is selected during an unscoped first read',async()=>{
    let count=0;
    try {
      await assert.rejects(read(api(()=>{
        count++;
        if (count===1) {
          selectFinanceSpace(actor,{profile_id:uuid(77),type:'family',role:'viewer'},session);
          return page();
        }
        return reply(empty());
      })));
      assert.equal(count,1);
    } finally {clearFinanceSpace();}
  });
  test('#354 ' + name + ' rejects missing, incorrect, repeated cursors, duplicates, tag and identity mismatch',async()=>{
    for(const [first,last] of [
      [()=>reply(snapshot(1),206)], [()=>reply({...snapshot(1),next_cursor:'bad'},206)],
      [()=>reply({...snapshot(1),next_cursor:cursor})], [()=>reply(snapshot(1),200,tag(2))],
      [()=>reply({...snapshot(1),profile_id:uuid(4)})], [()=>reply({...snapshot(1),actor_user_id:'b'.repeat(32)})],
      [page,page], [page,()=>reply(snapshot(1))],
      [page,()=>reply({...empty(),profile_id:uuid(4)})],
      [page,()=>reply(empty(),200,'"fh.1.1.0000000000000000"')],
      [page,()=>reply({},401)],[page,()=>reply({},403)],
    ]){
      let calls = 0;
      await assert.rejects(read(api(()=>++calls === 1 ? first() : last?.() ?? reply(empty()))));
      assert.equal(calls,last?2:1,first.toString());
    }
  });
  test('#354 ' + name + ' family cursor is scoped, a space change stops all subsequent reads',async()=>{
    const family = {profile_id:profile,type:'family',role:'owner'};
    const select=()=>selectFinanceSpace(actor,family,{...session,profile_id:uuid(42)});
    try {
      select();
      const calls = [];
      const first=()=>reply({...snapshot(1),next_cursor:profile+':'+cursor},206);
      await read(api((next,headers)=>{
        calls.push([next,headers.get('X-FH-Expected-Actor'),headers.get('X-FH-Expected-Profile'),headers.get('X-FH-Family-Profile')]);
        return next ? reply(empty()) : first();
      }));
      assert.deepEqual(calls,[[null,actor,profile,profile],[profile+':'+cursor,actor,profile,profile]]);
      for (const change of [clearFinanceSpace,select]){
        select();
        let count=0;
        await assert.rejects(read(api(()=>{count++; change(); return first();})));
        assert.equal(count,1);
      }
    } finally {clearFinanceSpace();}
  });
}
for(const name of ['bank','overview']){
  test('#354 '+name+' distinguishes size failures from a lost connection and never retries either',async()=>{
    for (const [fail,expected] of [
      [()=>reply({code:'snapshot_too_large'},503),'snapshot_too_large'],
      [()=>reply({code:'service_unavailable'},503),'offline'],
      [()=>{throw new TypeError('network');},'offline'],
      [()=>reply({...snapshot(1),next_cursor:'bad'},206),'invalid_snapshot'],
    ]) {
      let calls=0;
      await assert.rejects(readers[name](api(()=>{calls++;return fail();})),
        error=>(error.serverCode ?? error.kind ?? error.code)===expected);
      assert.equal(calls,1);
    }
  });
  test('#354 '+name+' cancellation stops paging',async()=>{
    const c=new AbortController();
    let count=0;
    await assert.rejects(readers[name](api(()=>{count++; c.abort(); return page();}),c.signal));
    assert.equal(count,1);
  });
}
test('#354 journal distinguishes an oversized snapshot from a network failure',async()=>{
  await assert.rejects(readers.journal(api(()=>reply({code:'snapshot_too_large'},503))),{code:'snapshot_too_large'});
  await assert.rejects(readers.journal(api(()=>reply({code:'service_unavailable'},503))),{code:'ACCOUNT_NETWORK'});
});
test('#354 incomplete bank rows and history cannot be used even at matching revision',async()=>{
  for (const status of [200,206]) {
    const rows=()=>reply({schema_version:1,revision:1,rows:[],has_more:true,next_cursor:1},status);
    await assert.rejects(readers.bank(api(()=>reply(snapshot(1)),{rows})));
  }
  const rows=()=>reply({code:'snapshot_too_large'},503);
  await assert.rejects(readers.bank(api(()=>reply(snapshot(1)),{rows})),{code:'snapshot_too_large'});
  const row={transaction_id:uuid(2),account_id:account,source_key:'a'.repeat(64),fingerprint:'b'.repeat(64),
    amount_minor:100,occurred_on:day,kind:'expense',target_account_id:null,external_id:null,description:'',
    status:'committed',category:null};
  for (const wrong of [{occurred_on:'2026-12-30'},{source_key:''},{target_account_id:uuid(7)},
    {transaction_id:uuid(8)},{fingerprint:null},{amount_minor:99}]) {
    const invalid=()=>reply({schema_version:1,revision:1,rows:[{...row,...wrong}]});
    await assert.rejects(readers.bank(api(()=>reply(snapshot(2)),{rows:invalid})),{code:'invalid_snapshot'});
  }
});
test('#354 history conflict shares a single retry with the state pages', async () => {
  for (const conflictAt of ['rows','history']) {
    const calls=[];
    const result=readers.bank(api(next=>{
      calls.push(next);
      if (calls.length===1) return reply(snapshot(1));
      return next ? reply({code:'stale_revision'},412) : page();
    },{[conflictAt]:()=>reply({schema_version:1,revision:2,rows:[],batches:[],has_more:false,next_cursor:null},200,tag(2))}));
    await assert.rejects(result,{code:'stale_revision'});
    assert.deepEqual(calls,[null,null,cursor]);
  }
});
test('#354 a wrong profile on refresh invalidates the journal and prevents another request', async () => {
  let count=0;
  const c=new AccountOnlineController({verifiedActorUserId:actor,origin,
    fetchImpl:api(()=>reply({...snapshot(1),profile_id:++count===1?profile:uuid(8)}))});
  try {
    await c.open();
    await assert.rejects(c.refresh());
    assert.throws(()=>c.read());
    await assert.rejects(c.refresh());
    assert.equal(count,2);
  } finally {c.close();}
});
test('#354 a stale gateway is immediately read-only after switching spaces',async()=>{
  let count=0;
  const gateway=new ReservesFinanceGateway(api(()=>{count++;return reply(snapshot(1));}),origin);
  try {
    await gateway.open(actor,day);
    assert.equal(gateway.writeBlocked,false);
    selectFinanceSpace(actor,{profile_id:uuid(77),type:'family',role:'owner'},session);
    assert.equal(gateway.writeBlocked,true);
    await assert.rejects(gateway.refresh(actor,day),{kind:'locked'});
    assert.equal(count,1);
  } finally {gateway.invalidate();clearFinanceSpace();}
});
test('#354 a rejected second page drops the previous view and stops refreshing without another bootstrap',async()=>{
  let count=0;
  const gateway=new ReservesFinanceGateway(api(()=>[()=>reply(snapshot(1)),page,()=>reply({},403)][count++]()),origin);
  await gateway.open(actor,day);
  assert.equal(gateway.writeBlocked,false);
  await assert.rejects(gateway.refresh(actor,day),{kind:'locked'});
  assert.equal(gateway.writeBlocked,true);
  await assert.rejects(gateway.refresh(actor,day),{kind:'locked'});
  assert.equal(count,3);
});
test('#354 streamed bytes, page count, aggregate byte and consumer entity caps stop reading', async () => {
  const identity=snapshotIdentity(actor,profile,false);
  const large={code:'snapshot_too_large'};
  await assert.rejects(boundedJson(Response.json('Я'),3),large);
  await assert.rejects(boundedJson(new Response(new Uint8Array([255]),{
    headers:{'content-type':'application/json'},
  }),5),{code:'invalid_snapshot'});
  for (const [bytes,limit,expected] of [[1,100000,25],[2000000,100000,6],[1,2,3]]) {
    let calls=0;
    await assert.rejects(readSnapshotPages(identity,()=>{},async()=>{
      const id=uuid(++calls);
      const body=snapshot(1);
      body.entities[0].id=id;
      body.next_cursor='1:account:'+id;
      return {status:206,etag:tag(1),size:bytes,body};
    },limit),large);
    assert.equal(calls,expected);
  }
});
test('#354 an apparently terminal full page is not proof of completeness', async () => {
  const data=snapshot(5000);
  for(const read of Object.values(readers)) await assert.rejects(read(api(()=>reply(data))));
});
for (const [n, expected] of [[4999,4500200],[5000,4500100],[5001,4500000]]) {
  for (const [name,read] of Object.entries(readers)) {
    test('#354/#357 ' + name + ' · ' + n, async () => {
      const data = snapshot(n), calls = [];
      const next = '1:transaction:' + uuid(5000);
      const result = await read(api(cursor=>{
        calls.push(cursor);
        if (cursor === null && n >= 5000)
          return reply({...data,entities:data.entities.slice(0,5000),next_cursor:next},206);
        return reply({...data,entities:data.entities.slice(cursor ? 5000 : 0)});
      }));
      assert.deepEqual(calls, n < 5000 ? [null] : [null,next]);
      if (name === 'bank') {
        assert.equal(result.movements.length,n-1);
        assert.equal(result.accounts[0].balanceMinor,expected);
      } else {
        const entities = name === 'journal' ? result.entities : result.planningSnapshot().entities;
        assert.equal(entities.length,n);
        assert.equal(entities[0].data.available_minor,expected);
        if (name === 'overview') assert.equal(result.availableMinor,expected);
      }
    });
  }
}

test('#356/#357 the known shortfall precedes the unavailable daily limit in both views', () => {
  const basis = { cashflow:{ openingDate:day,asOfDate:day,horizonMonths:3,reserves:[],
    accounts:[{id:'a',currency:'RUB',openingBalanceCents:100000}],
    plans:[{id:'pay',kind:'income',dueDate:'2027-01-08',amountCents:5000000}],actuals:[] },
    flows:[],goals:[],loans:[],loanFacts:[] };
  const r = compareScenario(basis,[]).baseline;
  const copy = structuredClone({r,basis});
  const date = '2027-01-09';
  const home = simulate(r,basis,['pay'],date,6000000,0,0);
  const forecast = purchase(basis,date,6000000,0);
  assert.equal(r.endDate,'2027-03-29');
  assert.equal(home.n,0);
  assert.equal(home.first,date);
  assert.equal(forecast.first,date);
  assert.equal(home.minimum,-900000);
  assert.equal(forecast.deficit,900000);
  assert.deepEqual({r,basis},copy);
  assert.match(home.status,/не хватит|дефицит/i);
  assert.deepEqual(home.decision,forecast.decision);
  assert.equal(home.decision.kind,'new');
  assert.equal(home.decision.date,date);
  assert.equal(home.decision.shortfall,900000);
});

const income = {id:'pay',kind:'income',dueDate:'2027-01-08',amountCents:5000000};
const bill = (dueDate, amountCents) => ({id:'bill',kind:'obligation',dueDate,amountCents});
for (const [label,changes,expected] of [
  ['exact zero', {price:100000}, {kind:'ok'}],
  ['one kopeck above zero', {price:99999}, {kind:'ok'}],
  ['one kopeck short', {price:100001}, {kind:'new',date:day,shortfall:1}],
  ['no next income but known shortfall', {price:100001, plans:[]}, {kind:'new',date:day,shortfall:1}],
  ['earlier gap survives a later salary', {date:'2027-01-09',plans:[bill('2027-01-04',300000),income]},
    {kind:'existing',date:'2027-01-04',shortfall:200000}],
  ['worsening an existing projected gap', {plans:[bill('2027-01-04',300000),income]},
    {kind:'worsened',date:'2027-01-04',shortfall:300000,increase:100000}],
  ['pre-income bills on the purchase date', {date:income.dueDate,plans:[bill(income.dueDate,150000),income]},
    {kind:'existing',date:income.dueDate,shortfall:50000}],
  ['purchase only after salary arrives', {date:income.dueDate,price:5100000},
    {kind:'ok',conditional:true}],
  ['later bills still precede income', {price:50000,plans:[bill(income.dueDate,80000),income]},
    {kind:'new',date:income.dueDate,shortfall:30000}],
  ['wallet alone is short', {wallet:30000,price:50000}, {kind:'account',date:day,shortfall:20000}],
  ['whole budget takes priority over wallet and floor', {wallet:30000,price:130000,floor:20000},
    {kind:'new',date:day,shortfall:30000}],
  ['floor is distinct from cash', {floor:10000,price:90001}, {kind:'floor',date:day,shortfall:1}],
  ['reserve is counted once', {reserved:30000,price:70001}, {kind:'new',date:day,shortfall:1}],
]) {
  test('#356/#357 '+label, () => {
    const {date=day,price=100000,floor=0,plans=[income],reserved=0}=changes;
    const basis={cashflow:{openingDate:day,asOfDate:day,horizonMonths:3,
      reserves:reserved?[{id:'reserve',accountId:'a',openingReservedCents:reserved}]:[],
      accounts:[{id:'a',currency:'RUB',openingBalanceCents:100000}],plans,actuals:[]},
      flows:[],goals:[],loans:[],loanFacts:[]};
    const r=compareScenario(basis,[]).baseline;
    const wallet=changes.wallet===undefined ? undefined :
      risk(r,[{id:'a',name:'Карта',available:changes.wallet,revision:1}],{},[]).rows[0];
    const copy=structuredClone({r,basis,wallet});
    const home=simulate(r,basis,['pay'],date,price,floor,0,wallet);
    const forecast=purchase(basis,date,price,floor,wallet);
    assert.deepEqual({r,basis,wallet},copy);
    assert.deepEqual(home.decision,forecast.decision);
    assert.ok(home.decision);
    for (const [key,value] of Object.entries(expected)) assert.equal(home.decision[key],value,key);
  });
}
