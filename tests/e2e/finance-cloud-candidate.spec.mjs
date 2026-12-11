import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

// #68 feature-OFF contract E2E. Uses real Web Crypto and native IndexedDB in
// Chromium/WebKit, but only synthetic finance data and no production network.
// It does NOT activate cloud finance in app.js or change existing guest data.
const transpile = source => ts.transpileModule(
  readFileSync(new URL(source, import.meta.url), 'utf8'),
  {compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022}},
).outputText;
const load = source => readFileSync(new URL(source, import.meta.url), 'utf8');
const urls = {
  vault: '/__e2e_cloud68_vault__.js',
  session: '/__e2e_cloud68_session__.js',
  atomic: '/__e2e_cloud68_atomic__.js',
  delta: '/__e2e_cloud68_delta__.js',
  cache: '/__e2e_cloud68_cache__.js',
  outbox: '/__e2e_cloud68_outbox__.js',
  dispatch: '/__e2e_cloud68_dispatch__.js',
  budgetIndex: '/__e2e_cloud68_budget_index__.js',
  budgetRules: '/__e2e_cloud68_budget_rules__.js',
  budgetSnapshot: '/__e2e_cloud68_budget_snapshot__.js',
  goalCalendar: '/__e2e_cloud68_goal_calendar__.js',
  goalEngine: '/__e2e_cloud68_goal_engine__.js',
  goalSnapshot: '/__e2e_cloud68_goal_snapshot__.js',
  goalCommand: '/__e2e_cloud68_goal_command__.js',
  plannerPreferences: '/__e2e_cloud68_planner_preferences__.js',
  finance: '/__e2e_cloud68_finance__.js',
  plannerPaymentMethods: '/__e2e_cloud68_planner_payment_methods__.js',
};
const sources = new Map([
  [urls.plannerPreferences, load('../../src/domain/planner/preferences.mjs')],
  [urls.finance, load('../../finance.js')],
  [urls.plannerPaymentMethods, load('../../src/domain/planner/payment-methods.mjs')
    .replaceAll("'../../../finance.js'", JSON.stringify(urls.finance))],
  [urls.vault, transpile('../../src/security/local-vault.ts')],
  [urls.session, transpile('../../src/security/local-budget-session.ts')
    .replaceAll("'./local-vault.ts'", JSON.stringify(urls.vault))],
  [urls.atomic, transpile('../../src/security/protected-atomic-candidate.ts')
    .replaceAll("'./local-vault.ts'", JSON.stringify(urls.vault))],
  [urls.budgetIndex, transpile('../../src/domain/budgets/index.ts')],
  [urls.budgetRules, transpile('../../src/domain/budgets/rules.ts')
    .replaceAll("'./index.ts'", JSON.stringify(urls.budgetIndex))],
  [urls.budgetSnapshot, transpile('../../src/domain/budgets/server-snapshot.ts')
    .replaceAll("'./index.ts'", JSON.stringify(urls.budgetIndex))
    .replaceAll("'./rules.ts'", JSON.stringify(urls.budgetRules))],
  [urls.goalCalendar, transpile('../../src/domain/goals/calendar.ts')],
  [urls.goalEngine, transpile('../../src/domain/goals/engine.ts')
    .replaceAll("'./calendar.ts'", JSON.stringify(urls.goalCalendar))],
  [urls.goalSnapshot, transpile('../../src/domain/goals/server-goals.ts')
    .replaceAll("'./engine.ts'", JSON.stringify(urls.goalEngine))],
  [urls.goalCommand, load('../../src/domain/goals/goal-command-candidate.mjs')
    .replaceAll("'./engine.ts'", JSON.stringify(urls.goalEngine))
    .replaceAll("'./calendar.ts'", JSON.stringify(urls.goalCalendar))
    .replaceAll("'./server-goals.ts'", JSON.stringify(urls.goalSnapshot))],
  [urls.delta, load('../../src/cloud/verified-delta-candidate.mjs')
    .replaceAll("'../domain/planner/preferences.mjs'", JSON.stringify(urls.plannerPreferences))
    .replaceAll("'../domain/planner/payment-methods.mjs'", JSON.stringify(urls.plannerPaymentMethods))
    .replaceAll("'../domain/goals/server-goals.ts'", JSON.stringify(urls.goalSnapshot))
    .replaceAll("'../domain/budgets/server-snapshot.ts'", JSON.stringify(urls.budgetSnapshot))],
  [urls.cache, load('../../src/cloud/encrypted-cloud-cache-candidate.mjs')
    .replaceAll("'../domain/goals/server-goals.ts'", JSON.stringify(urls.goalSnapshot))
    .replaceAll("'../security/protected-atomic-candidate.ts'", JSON.stringify(urls.atomic))
    .replaceAll("'./verified-delta-candidate.mjs'", JSON.stringify(urls.delta))],
  [urls.outbox, load('../../src/cloud/encrypted-command-outbox-candidate.mjs')
    .replaceAll("'../domain/planner/preferences.mjs'", JSON.stringify(urls.plannerPreferences))
    .replaceAll("'../domain/planner/payment-methods.mjs'", JSON.stringify(urls.plannerPaymentMethods))
    .replaceAll("'../domain/goals/goal-command-candidate.mjs'", JSON.stringify(urls.goalCommand))
    .replaceAll("'../security/protected-atomic-candidate.ts'", JSON.stringify(urls.atomic))
    .replaceAll("'./verified-delta-candidate.mjs'", JSON.stringify(urls.delta))],
  [urls.dispatch, load('../../src/cloud/finance-offline-dispatch-candidate.mjs')
    .replaceAll("'../security/protected-atomic-candidate.ts'", JSON.stringify(urls.atomic))
    .replaceAll("'./encrypted-command-outbox-candidate.mjs'", JSON.stringify(urls.outbox))],
]);
// Catch missing browser dependencies before running the native IndexedDB cases.
for (const [path, code] of sources) {
  if (!/^\/__e2e_cloud68_[a-z_]+__\.js$/.test(path) || typeof code !== 'string')
    throw Error('Invalid cloud test module registration: ' + path);
  for (const match of code.matchAll(/(?:from\s+|import\s*)['"](\/__e2e_cloud68_[^'"]+\.js)['"]/g)) {
    if (!sources.has(match[1])) throw Error('Missing cloud test dependency: ' + match[1]);
  }
}
const PROFILE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOURCE = 'b0000000-0000-4000-8000-000000000001';
const CREATED = 'c0000000-0000-4000-8000-000000000002';
const MUTATION = 'd0000000-0000-4000-8000-000000000003';

test('native snapshot recovery retains the original encrypted pending command', async ({page, context}) => {
  await context.route('**/__e2e_cloud68_*.js', route => route.fulfill({
    status: 200, contentType: 'text/javascript',
    body: sources.get(new URL(route.request().url()).pathname),
    headers: {'Cache-Control': 'no-store'},
  }));
  await page.goto('/__e2e__/ready');
  await page.evaluate(async ({profile, created, mutation}) => {
    const atomic = await import('/__e2e_cloud68_atomic__.js');
    const {LocalBudgetSession} = await import('/__e2e_cloud68_session__.js');
    const cache = await import('/__e2e_cloud68_cache__.js');
    const outbox = await import('/__e2e_cloud68_outbox__.js');
    const scope = 'account:' + 'a'.repeat(32);
    const passphrase = 'independent encrypted cloud 68 phrase 2026';
    await atomic.createAtomicEncryptedCandidate(scope, passphrase, {
      snapshot: {version: 2, revision: 0}, outbox: [], conflicts: [],
    }, 2);
    const session = new LocalBudgetSession(); session.selectScope(scope);
    await session.unlock(await atomic.getAtomicEncryptedKeyset(scope), {passphrase});
    const identity = {scope, profileId: profile, generation: session.lifecycleVersion,
      epoch: 'e'.repeat(32), signal: session.lifecycleSignal};
    const pages = revision => [{cursorSent: null, body: {schema_version: 1,
      profile_id: profile, currency: 'RUB', revision, entities: []}}];
    await cache.initializeEncryptedCloudCacheCandidate({scope, session, identity,
      pages: pages(0), etag: '"fh.1.0.0123456789abcdef"', expectedEpoch: 0,
      confirmedAccountCacheInitialization: true});
    await outbox.enqueueEncryptedFinanceCommandCandidate({scope, session, identity,
      expectedEpoch: 1, ifMatch: '"fh.1.0.0123456789abcdef"',
      command: {schema_version: 2, client_mutation_id: mutation, base_revision: 0,
        action: 'account.create', expected_entity_revisions: {},
        payload: {id: created, name: 'synthetic account', kind: 'cash',
          currency: 'RUB', opening_minor: 100}}});
    await cache.refreshEncryptedCloudSnapshot({scope, session, identity,
      pages: pages(1), etag: '"fh.1.1.0123456789abcdef"', expectedEpoch: 2});
    session.logout();
  }, {profile: PROFILE, created: CREATED, mutation: MUTATION});
  await page.reload();
  const saved = await page.evaluate(async () => {
    const atomic = await import('/__e2e_cloud68_atomic__.js');
    const {LocalBudgetSession} = await import('/__e2e_cloud68_session__.js');
    const scope = 'account:' + 'a'.repeat(32);
    const session = new LocalBudgetSession(); session.selectScope(scope);
    await session.unlock(await atomic.getAtomicEncryptedKeyset(scope),
      {passphrase: 'independent encrypted cloud 68 phrase 2026'});
    const value = await atomic.readAtomicEncryptedCandidate(scope, session);
    const result = {revision: value.snapshot.cloudFinance.revision,
      etag: value.snapshot.cloudFinance.serverEtag, pending: value.outbox.length,
      mutation: value.outbox[0].mutationId, originalEtag: value.outbox[0].ifMatch};
    session.logout();
    return result;
  });
  expect(saved).toEqual({revision: 1, etag: '"fh.1.1.0123456789abcdef"',
    pending: 1, mutation: MUTATION, originalEtag: '"fh.1.0.0123456789abcdef"'});
});

test('native encrypted cloud cache+outbox+server ACK survive reload with exact cash', async({page,context})=>{
  const errors=[];
  page.on('pageerror', error=>errors.push(error.message));
  await context.route('**/__e2e_cloud68_*.js', route=>route.fulfill({
    status:200, contentType:'text/javascript',
    body:sources.get(new URL(route.request().url()).pathname),
    headers:{'Cache-Control':'no-store'},
  }));
  await page.goto('/__e2e__/ready');
  const first=await page.evaluate(async ({profile,source,created,mutation})=>{
    const atomic=await import('/__e2e_cloud68_atomic__.js');
    const {LocalBudgetSession}=await import('/__e2e_cloud68_session__.js');
    const {initializeEncryptedCloudCacheCandidate}=await import('/__e2e_cloud68_cache__.js');
    const {enqueueEncryptedFinanceCommandCandidate}=await import('/__e2e_cloud68_outbox__.js');
    const scope='account:'+'a'.repeat(32);
    const passphrase='independent encrypted cloud 68 phrase 2026';
    const starting={
      version:2,revision:0,title:'SECRET_LEGACY_FINANCES_UNTOUCHED',
      amountCents:4211337,
    };
    const account={
      id:source,kind:'account',entity_revision:1,
      data:{name:'REAL_SERVER_OLD_BALANCE',type:'bank',currency:'RUB',
        opening_minor:10000,balance_minor:10000,
        reserved_minor:0,available_minor:10000,archived_at:null},
    };
    await atomic.createAtomicEncryptedCandidate(scope,passphrase,{
      snapshot:starting,outbox:[],conflicts:[],
    },2);
    const session=new LocalBudgetSession();session.selectScope(scope);
    await session.unlock(await atomic.getAtomicEncryptedKeyset(scope),{passphrase});
    const identity={scope,profileId:profile,generation:session.lifecycleVersion,
      epoch:'e'.repeat(32),signal:session.lifecycleSignal};
    const pages=[{cursorSent:null,body:{schema_version:1,profile_id:profile,
      currency:'RUB',revision:0,entities:[account]}}];
    const prepared=await initializeEncryptedCloudCacheCandidate({
      scope,session,identity,pages,expectedEpoch:0,
      confirmedAccountCacheInitialization:true,
    });
    const command={schema_version:2,client_mutation_id:mutation,base_revision:0,
      action:'account.create',expected_entity_revisions:{},
      payload:{id:created,name:'SECRET_PENDING_ACCOUNT',
        kind:'cash',currency:'RUB',opening_minor:2000}};
    const queued=await enqueueEncryptedFinanceCommandCandidate({
      scope,session,identity,command,ifMatch:'"synthetic-strong-etag"',
      expectedEpoch:prepared.bundleEpoch,
    });
    const saved=await atomic.readAtomicEncryptedCandidate(scope,session);
    const db=await new Promise((resolve,reject)=>{
      const r=indexedDB.open(atomic.ATOMIC_ENCRYPTED_DB,1);
      r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
    const encrypted=await new Promise((resolve,reject)=>{
      const tx=db.transaction(['keysets','bundles'],'readonly');
      const key=tx.objectStore('keysets').getAll();
      const bodies=tx.objectStore('bundles').getAll();
      tx.oncomplete=()=>resolve(JSON.stringify([key.result,bodies.result]));
      tx.onerror=()=>reject(tx.error);
    });
    db.close();session.logout();
    return {epoch:saved.epoch,revision:saved.snapshot.cloudFinance.revision,
      originalTitle:saved.snapshot.title,legacyAmount:saved.snapshot.amountCents,
      pending:saved.outbox.length,queuedId:saved.outbox[0].mutationId,
      originalBalance:saved.snapshot.cloudFinance.entities[0].data.balance_minor,
      encrypted:!['SECRET_PENDING_ACCOUNT','SECRET_LEGACY_FINANCES_UNTOUCHED',
        'REAL_SERVER_OLD_BALANCE',passphrase,mutation,created,'4211337']
        .some(secret=>encrypted.includes(secret)),
      blocked:session.state==='unselected',sent:queued.sent};
  },{profile:PROFILE,source:SOURCE,created:CREATED,mutation:MUTATION});
  expect(first).toEqual({epoch:2,revision:0,
    originalTitle:'SECRET_LEGACY_FINANCES_UNTOUCHED',
    legacyAmount:4211337,pending:1,queuedId:MUTATION,originalBalance:10000,
    encrypted:true,blocked:true,sent:false});

  // Re-open the real encrypted browser data in a fresh JS/vault lifecycle.
  await page.reload();
  await page.evaluate(async()=>{
    globalThis.__cloud68={
      atomic:await import('/__e2e_cloud68_atomic__.js'),
      session:await import('/__e2e_cloud68_session__.js'),
      outbox:await import('/__e2e_cloud68_outbox__.js'),
    };
  });
  await context.setOffline(true);
  try{
    const beforeAck=await page.evaluate(async ()=>{
      const {atomic,session:sessionModule}=globalThis.__cloud68;
      const scope='account:'+'a'.repeat(32);
      const s=new sessionModule.LocalBudgetSession();s.selectScope(scope);
      const passphrase='independent encrypted cloud 68 phrase 2026';
      await s.unlock(await atomic.getAtomicEncryptedKeyset(scope),{passphrase});
      const before=await atomic.readAtomicEncryptedCandidate(scope,s);
      globalThis.__cloud68.active=s;
      return {offline:!navigator.onLine,revision:before.snapshot.cloudFinance.revision,
        balance:before.snapshot.cloudFinance.entities[0].data.balance_minor,
        pending:before.outbox.length,uuid:before.outbox[0].mutationId,
        legacy:before.snapshot.title};
    });
    expect(beforeAck).toEqual({offline:true,revision:0,balance:10000,
      pending:1,uuid:MUTATION,legacy:'SECRET_LEGACY_FINANCES_UNTOUCHED'});
  }finally{await context.setOffline(false);}

  const second=await page.evaluate(async ({created,mutation,source})=>{
    const {atomic,outbox,active:s}=globalThis.__cloud68;
    const scope='account:'+'a'.repeat(32);
    const identity={scope,profileId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      generation:s.lifecycleVersion,epoch:'e'.repeat(32),signal:s.lifecycleSignal};
    const newAccount={id:created,kind:'account',entity_revision:1,
      data:{name:'SECRET_PENDING_ACCOUNT',type:'cash',
        currency:'RUB',opening_minor:2000,balance_minor:2000,
        reserved_minor:0,available_minor:2000,archived_at:null}};
    const change={revision:1,ordinal:0,kind:'upsert',
      entity_id:created,entity_revision:1,payload:{entity:newAccount}};
    const receipt={schema_version:2,client_mutation_id:mutation,
      revision:1,replayed:false,changes:[change]};
    const deltaPage={schema_version:1,from_revision:0,to_revision:1,
      next_since_revision:1,has_more:false,changes:[change]};
    // These are TWO independent synthetic response bodies, not a real
    // PostgreSQL authorization. The production route is still feature OFF.
    const result=await outbox.persistAuthenticatedFinanceReceiptCandidate({
      scope,session:s,identity,expectedEpoch:2,receipt,deltaPage,
      commandHttpStatus:201,deltaHttpStatus:200,
    });
    const saved=await atomic.readAtomicEncryptedCandidate(scope,s);
    const replay=await outbox.enqueueEncryptedFinanceCommandCandidate({
      scope,session:s,identity,expectedEpoch:3,
      command:{schema_version:2,client_mutation_id:mutation,base_revision:0,
        action:'account.create',expected_entity_revisions:{},
        payload:{id:created,name:'SECRET_PENDING_ACCOUNT',
          kind:'cash',currency:'RUB',opening_minor:2000}},
      ifMatch:'"synthetic-strong-etag"',
    });
    const values={status:result.status,revision:saved.snapshot.cloudFinance.revision,
      pending:saved.outbox.length,proof:saved.snapshot.cloudFinance.appliedReceipts.length,
      originalBalance:saved.snapshot.cloudFinance.entities.find(x=>x.id===source).data.balance_minor,
      newBalance:saved.snapshot.cloudFinance.entities.find(x=>x.id===created).data.balance_minor,
      legacy:saved.snapshot.title,replay:replay.status};
    s.logout();
    return values;
  },{created:CREATED,mutation:MUTATION,source:SOURCE});
  expect(second).toEqual({status:'DURABLY_CONFIRMED',revision:1,pending:0,
    proof:1,originalBalance:10000,newBalance:2000,
    legacy:'SECRET_LEGACY_FINANCES_UNTOUCHED',replay:'ALREADY_CONFIRMED'});
  expect(errors).toEqual([]);
});


test('two real browser tabs never send the same finance mutation while Web Lock is held', async({page,context})=>{
  // HTTPS is essential: production finance sends are HTTPS-only. This
  // synthetic origin is completely intercepted; no outside network/PII.
  const ORIGIN='https://synthetic-finance.invalid';
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await context.route(ORIGIN+'/**',async route=>{
    const pathname=new URL(route.request().url()).pathname;
    if(pathname==='/'){
      return route.fulfill({status:200,contentType:'text/html',
        body:'<!doctype html><meta charset="utf-8"><title>Financial synthetic locks</title>',
        headers:{'Cache-Control':'no-store'}});
    }
    if(sources.has(pathname)){
      return route.fulfill({status:200,contentType:'text/javascript',
        body:sources.get(pathname),headers:{'Cache-Control':'no-store'}});
    }
    return route.fulfill({status:404,body:'not found'});
  });
  await page.goto(ORIGIN+'/');
  expect(await page.evaluate(()=>typeof navigator.locks?.request==='function')).toBe(true);
  const setup=await page.evaluate(async()=>{
    const atomic=await import('/__e2e_cloud68_atomic__.js');
    const {LocalBudgetSession}=await import('/__e2e_cloud68_session__.js');
    const {initializeEncryptedCloudCacheCandidate}=await import('/__e2e_cloud68_cache__.js');
    const {enqueueEncryptedFinanceCommandCandidate}=await import('/__e2e_cloud68_outbox__.js');
    const scope='account:'+'a'.repeat(32);
    const profileId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const accountId='b0000000-0000-4000-8000-000000000001';
    const targetId='c0000000-0000-4000-8000-000000000002';
    const mutationId='d0000000-0000-4000-8000-000000000003';
    const secret='private native two tabs 68 2026';
    await atomic.createAtomicEncryptedCandidate(scope,secret,{
      snapshot:{version:2,revision:0,title:'NEVER_LEAK_OLD_BUDGET'},
      outbox:[],conflicts:[],
    },2);
    const session=new LocalBudgetSession();session.selectScope(scope);
    await session.unlock(await atomic.getAtomicEncryptedKeyset(scope),
      {passphrase:secret});
    const identity={scope,profileId,generation:session.lifecycleVersion,
      epoch:'e'.repeat(32),signal:session.lifecycleSignal};
    const account={id:accountId,kind:'account',entity_revision:1,
      data:{name:'Existing',type:'cash',currency:'RUB',opening_minor:10000,
        balance_minor:10000,reserved_minor:0,available_minor:10000,
        archived_at:null}};
    await initializeEncryptedCloudCacheCandidate({
      scope,session,identity,expectedEpoch:0,
      pages:[{cursorSent:null,body:{schema_version:1,revision:0,
        profile_id:profileId,currency:'RUB',entities:[account]}}],
      confirmedAccountCacheInitialization:true,
    });
    const command={schema_version:2,client_mutation_id:mutationId,
      base_revision:0,action:'account.create',expected_entity_revisions:{},
      payload:{id:targetId,name:'Later confirmed',kind:'cash',currency:'RUB',
        opening_minor:2000}};
    const queued=await enqueueEncryptedFinanceCommandCandidate({
      scope,session,identity,command,ifMatch:'"verified-etag-synthetic"',
      expectedEpoch:1,
    });
    globalThis.__fhLocked68={atomic,session,identity,scope,profileId,
      accountId,targetId,mutationId,command,received:0};
    return {queue:queued.status,epoch:queued.bundleEpoch};
  });
  expect(setup).toEqual({queue:'QUEUED_ENCRYPTED',epoch:2});

  const other=await context.newPage();
  other.on('pageerror',e=>errors.push(e.message));
  await other.goto(ORIGIN+'/');
  await other.evaluate(async()=>{
    const atomic=await import('/__e2e_cloud68_atomic__.js');
    const {LocalBudgetSession}=await import('/__e2e_cloud68_session__.js');
    const scope='account:'+'a'.repeat(32);
    const session=new LocalBudgetSession();session.selectScope(scope);
    await session.unlock(await atomic.getAtomicEncryptedKeyset(scope),
      {passphrase:'private native two tabs 68 2026'});
    globalThis.__fhOther68={scope,session,
      identity:{scope,profileId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        generation:session.lifecycleVersion,epoch:'e'.repeat(32),
        signal:session.lifecycleSignal}};
  });

  const firstPending=page.evaluate(async()=>{
    const {dispatchOneEncryptedFinanceCommandCandidate}=
      await import('/__e2e_cloud68_dispatch__.js');
    const session=globalThis.__fhLocked68;
    const responseHeaders={'Content-Type':'application/json'};
    const nextAccount={id:session.targetId,kind:'account',entity_revision:1,
      data:{name:'Later confirmed',type:'cash',currency:'RUB',
        opening_minor:2000,balance_minor:2000,reserved_minor:0,
        available_minor:2000,archived_at:null}};
    const event={revision:1,ordinal:0,kind:'upsert',entity_id:session.targetId,
      entity_revision:1,payload:{entity:nextAccount}};
    const receipt={schema_version:2,client_mutation_id:session.mutationId,
      revision:1,replayed:false,changes:[event]};
    const delta={schema_version:1,from_revision:0,to_revision:1,
      next_since_revision:1,has_more:false,changes:[event]};
    return dispatchOneEncryptedFinanceCommandCandidate({
      scope:session.scope,session:session.session,identity:session.identity,
      expectedEpoch:2,origin:location.origin,explicitNetworkCandidateConsent:true,
      fetchImpl:async(url,options)=>{
        session.received++;
        if(url.endsWith('/api/finance/v2/commands')){
          globalThis.__fh68Started=true;
          await new Promise(resolve=>{globalThis.__fh68Release=resolve;});
          return new Response(JSON.stringify(receipt),{status:201,headers:responseHeaders});
        }
        if(url.includes('/api/finance/v1/changes?since_revision=0')){
          return new Response(JSON.stringify(delta),{status:200,headers:responseHeaders});
        }
        throw Error('Unexpected third financial request');
      },
    });
  });
  try{
    await expect.poll(()=>page.evaluate(()=>globalThis.__fh68Started===true),
      {timeout:10000}).toBe(true);
    const contender=await other.evaluate(async()=>{
      const {dispatchOneEncryptedFinanceCommandCandidate}=
        await import('/__e2e_cloud68_dispatch__.js');
      const s=globalThis.__fhOther68;
      let sent=0;
      const value=await dispatchOneEncryptedFinanceCommandCandidate({
        scope:s.scope,session:s.session,identity:s.identity,expectedEpoch:2,
        origin:location.origin,explicitNetworkCandidateConsent:true,
        fetchImpl:async()=>{sent++;throw Error('A competing tab must not POST');},
      });
      const atomic=await import('/__e2e_cloud68_atomic__.js');
      const before=await atomic.readAtomicEncryptedCandidate(s.scope,s.session);
      return {status:value.status,sent,locked:value.sentByThisCall===false,
        pending:before.outbox.length,revision:before.snapshot.cloudFinance.revision};
    });
    expect(contender).toEqual({status:'LEASE_BUSY',sent:0,locked:true,
      pending:1,revision:0});
  }finally{
    await page.evaluate(()=>globalThis.__fh68Release?.());
  }
  const winning=await firstPending;
  expect(winning.status).toBe('DURABLY_CONFIRMED');
  expect(winning.sentByThisCall).toBe(true);
  const settled=await page.evaluate(async()=>{
    const s=globalThis.__fhLocked68;
    const bundle=await s.atomic.readAtomicEncryptedCandidate(s.scope,s.session);
    const account=s.accountId, created=s.targetId;
    const r={sent:s.received,pending:bundle.outbox.length,
      revision:bundle.snapshot.cloudFinance.revision,
      proof:bundle.snapshot.cloudFinance.appliedReceipts.length,
      balances:Object.fromEntries(bundle.snapshot.cloudFinance.entities
        .filter(x=>x.kind==='account').map(x=>[x.id,x.data.balance_minor])),
      legacy:bundle.snapshot.title};
    s.session.logout();
    return r;
  });
  expect(settled).toEqual({sent:2,pending:0,revision:1,proof:1,
    balances:{[SOURCE]:10000,[CREATED]:2000},
    legacy:'NEVER_LEAK_OLD_BUDGET'});
  await other.evaluate(()=>globalThis.__fhOther68.session.logout());
  await other.close();
  expect(errors).toEqual([]);
});
