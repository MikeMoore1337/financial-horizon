import {randomUUID} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {test,expect} from '@playwright/test';
import {ORIGIN,observe,view,addEntry,visitGuest,scopedState,currentUser,loginViaUi} from './helpers.mjs';

// Valid synthetic 1px PNG with an ancillary text chunk. The file is exactly
// 192 KiB, so real browser upload exercises the full legacy attachment limit.
function legacySizeQr(){
 const chunk=(type,data)=>{
  const length=Buffer.alloc(4);length.writeUInt32BE(data.length);
  const payload=Buffer.concat([Buffer.from(type,'ascii'),data]);
  let crc=0xffffffff;
  for(const byte of payload){
   crc^=byte;
   for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
  }
  const tail=Buffer.alloc(4);tail.writeUInt32BE((crc^0xffffffff)>>>0);
  return Buffer.concat([length,payload,tail]);
 };
 const dimensions=Buffer.alloc(13);dimensions.writeUInt32BE(1,0);dimensions.writeUInt32BE(1,4);
 dimensions[8]=8;dimensions[9]=6;
 const prefix=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',dimensions),
  chunk('IDAT',deflateSync(Buffer.from([0,0,0,0,255])))]);
 const end=chunk('IEND',Buffer.alloc(0));
 const text=Buffer.alloc(192*1024-prefix.length-end.length-12,65);
 Buffer.from('Synthetic\0').copy(text);
 return Buffer.concat([prefix,chunk('tEXt',text),end]);
}

async function snapshot(context){
 const response=await context.request.get('/api/finance/v1/state?limit_entities=5000');
 expect(response.status()).toBe(200);
 return {body:await response.json(),etag:response.headers().etag};
}
async function bootstrap(context){
 const response=await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}});
 expect(response.status()).toBe(200);
 return (await response.json()).profile_id;
}
// Linking writes the durable marker and reloads the document asynchronously.
// Absence of a card on the old Settings screen is not proof of completion.
async function confirmLinkAndWait(page,actor,profile){
 await Promise.all([
  page.waitForEvent('framenavigated',{predicate:frame=>frame===page.mainFrame(),timeout:30_000}),
  page.locator('#confirm-yes').click(),
 ]);
 await expect(page.locator('#toolbar-title')).toHaveText('Обзор',{timeout:20_000});
 await expect(page.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30_000});
 const fence='encrypted-cutover-fence-v1:account-state-v2:'+actor;
 expect(await scopedState(page,fence)).toMatchObject({format:'account-sync-linked-v1',profileId:profile});
}
async function seedEncryptedStaging(page,actor){
 await page.evaluate(async actor=>{
  const scope='account:'+actor;
  const db=await new Promise((resolve,reject)=>{
   const request=indexedDB.open('financial-horizon-protected-staging-v1',1);
   request.onupgradeneeded=()=>{request.result.createObjectStore('keysets');request.result.createObjectStore('records');};
   request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
  try{await new Promise((resolve,reject)=>{
   const tx=db.transaction(['keysets','records'],'readwrite');
   for(const name of ['keysets','records']){
    tx.objectStore(name).put({synthetic:true},scope);
    tx.objectStore(name).put({syntheticGuest:true},'guest:preserved');
   }
   tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
 },actor);
}
async function protectedKeys(page,name,store){
 return page.evaluate(async({name,store})=>{
  const db=await new Promise((resolve,reject)=>{
   const request=indexedDB.open(name);
   request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
  try{return await new Promise((resolve,reject)=>{
   const tx=db.transaction(store,'readonly'),request=tx.objectStore(store).getAllKeys();
   tx.oncomplete=()=>resolve(request.result);tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
 },{name,store});
}
const atomic='financial-horizon-encrypted-atomic-candidate-v1';
const staging='financial-horizon-protected-staging-v1';

test('#236 typed reset clears server, local ledger and stale offline queue without logging out',async({page,context,browser},testInfo)=>{
 test.setTimeout(150_000);
 if(process.env.FH_E2E_REAL_FINANCE!=='yes'||process.env.FH_E2E_ACCOUNT_RESET!=='yes')test.skip();
 const watcher=await observe(context,page);
 const session=await context.request.post('/__e2e__/personal-session');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 const key='account-state-v2:'+actor.id,scope='account:'+actor.id;
 const marker='account-reset-generation-v1:'+actor.id;
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
 await addEntry(page,'Synthetic local before reset');
 const guest=await context.newPage();
 await visitGuest(guest);
 await addEntry(guest,'Synthetic independent guest ledger');
 const guestBefore=await scopedState(guest,'guest-state-v2');
 await guest.close();
 await seedEncryptedStaging(page,actor.id);
 const oldProfile=await bootstrap(context);
 const first=await snapshot(context);
 const account=randomUUID(),mutation=randomUUID();
 const created=await context.request.post('/api/finance/v2/commands',{
  headers:{Origin:ORIGIN,'If-Match':first.etag,'Idempotency-Key':mutation},
  data:{schema_version:2,client_mutation_id:mutation,base_revision:first.body.revision,
   action:'account.create',expected_entity_revisions:{},
   payload:{id:account,name:'Synthetic before reset',kind:'cash',currency:'RUB',opening_minor:12345}},
 });
 expect(created.status()).toBe(201);
 const before=await snapshot(context);
 const other=await browser.newContext({baseURL:ORIGIN});
 const otherPage=await other.newPage();
 const errors=[];otherPage.on('pageerror',error=>errors.push(error.message));
 try{
  await observe(other,otherPage);
  await loginViaUi(otherPage,actor.email);
  await addEntry(otherPage,'Synthetic other device local');
  await view(otherPage,'settings');
  await otherPage.locator('[data-settings-card="finance-accounts"] [data-view="accounts-connected"]').click();
  await otherPage.getByRole('button',{name:'Офлайн-синхронизация'}).click();
  await otherPage.getByLabel('Парольная фраза',{exact:true}).fill('synthetic reset test phrase');
  await otherPage.getByRole('button',{name:'Создать копию'}).click();
  await otherPage.getByLabel('Я сохранил ключ вне браузера').check();
  await otherPage.getByRole('button',{name:'Разблокировать'}).click();
  await expect(otherPage.getByText('Синхронизировано',{exact:true})).toBeVisible();
  expect(await protectedKeys(otherPage,atomic,'bundles')).toContain(scope);
  await other.setOffline(true);
  await otherPage.getByText('Создать обязательство',{exact:true}).click();
  const form=otherPage.locator('details').filter({has:otherPage.getByText('Создать обязательство',{exact:true})});
  await form.getByLabel('Название обязательства').fill('Synthetic stale queued obligation');
  await form.getByLabel('Сумма обязательства, ₽').fill('12');
  await form.getByLabel('Дата начала обязательства').fill('2026-11-12');
  await form.getByLabel('Повторение обязательства').selectOption('month');
  await form.getByRole('button',{name:'Сохранить обязательство в очередь'}).click();
  await expect(otherPage.getByText('Ожидает отправки',{exact:true})).toBeVisible();

  await view(page,'settings');
  const reset=page.getByRole('button',{name:'Сбросить данные аккаунта'});
  await expect(reset).toBeVisible();
  let posts=0;
  page.on('request',req=>{if(req.method()==='POST'&&new URL(req.url()).pathname==='/api/auth/email/finance/reset')posts++;});
  await reset.click();
  await expect(page.locator('#confirmation-dialog')).toBeVisible();
  await expect(page.locator('#confirm-yes')).toBeDisabled();
  await page.locator('#confirmation-phrase').fill('сбросить');
  await expect(page.locator('#confirm-yes')).toBeDisabled();
  await page.locator('#confirm-cancel').click();
  await expect(page.locator('#confirmation-dialog')).not.toBeVisible();
  expect(posts).toBe(0);
  expect((await snapshot(context)).body.entities).toEqual(before.body.entities);
  expect((await scopedState(page,key)).entries).toHaveLength(1);
  await reset.click();
  await page.locator('#confirmation-phrase').fill('СБРОСИТЬ');
  await expect(page.locator('#confirm-yes')).toBeEnabled();
  await page.screenshot({path:testInfo.outputPath('synthetic-reset-confirmation.png')});
  await page.locator('#confirm-yes').click();
  await expect(page.locator('#toolbar-title')).toHaveText('Обзор',{timeout:20_000});
  await expect.poll(async()=> (await scopedState(page,marker))?.complete).toBe(true);
  expect(posts).toBe(1);
  expect((await currentUser(page)).id).toBe(actor.id);
  const after=await snapshot(context);
  expect(after.body.profile_id).not.toBe(oldProfile);
  expect(after.body.revision).toBe(0);
  expect(after.body.entities).toEqual([]);
  expect((await scopedState(page,key)).entries).toEqual([]);
  expect(await scopedState(page,'guest-state-v2')).toEqual(guestBefore);
  expect(await protectedKeys(page,staging,'keysets')).not.toContain(scope);
  expect(await protectedKeys(page,staging,'records')).not.toContain(scope);
  expect(await protectedKeys(page,staging,'keysets')).toContain('guest:preserved');
  expect(await protectedKeys(page,staging,'records')).toContain('guest:preserved');

  // Reconnection already starts real session/profile revalidation. Wait
  // for its navigation instead of cancelling its fetch with a competing goto.
  const navigation=otherPage.waitForEvent('framenavigated',{
   predicate:frame=>frame===otherPage.mainFrame(),timeout:30_000,
  });
  await other.setOffline(false);
  await navigation;
  await otherPage.waitForLoadState('networkidle');
  if(new URL(otherPage.url()).pathname==='/account.html'){
   await otherPage.goto('/');
  }
  await expect(otherPage.locator('#toolbar-title')).toHaveText('Обзор',{timeout:20_000});
  await expect.poll(async()=> (await scopedState(otherPage,marker))?.complete).toBe(true);
  expect((await scopedState(otherPage,key)).entries).toEqual([]);
  expect(await protectedKeys(otherPage,atomic,'keysets')).not.toContain(scope);
  expect(await protectedKeys(otherPage,atomic,'bundles')).not.toContain(scope);
  expect((await snapshot(context)).body.entities).toEqual([]);
  expect((await currentUser(otherPage)).id).toBe(actor.id);

  await addEntry(page,'Synthetic created after reset');
  await page.reload();
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  expect((await scopedState(page,key)).entries[0].title).toBe('Synthetic created after reset');
  expect(await scopedState(page,'guest-state-v2')).toEqual(guestBefore);
  expect(errors).toEqual([]);
  watcher.assertClean();
 }finally{await other.setOffline(false);await other.close();}
});


test('#236 first online entry after reset reconciles stale records even with accounts UI hidden',async({page,context,browser})=>{
 test.setTimeout(90_000);
 if(process.env.FH_E2E_REAL_FINANCE!=='yes'||process.env.FH_E2E_ACCOUNT_RESET!=='yes')test.skip();
 const watcher=await observe(context,page);
 const session=await context.request.post('/__e2e__/personal-session');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 const key='account-state-v2:'+actor.id,marker='account-reset-generation-v1:'+actor.id;
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const stalePage=await other.newPage();
  const staleWatcher=await observe(other,stalePage);
  await loginViaUi(stalePage,actor.email);
  await addEntry(stalePage,'Synthetic stale records on inactive device');
  expect((await scopedState(stalePage,key)).entries).toHaveLength(1);
  expect(await scopedState(stalePage,marker)).toBeNull();
  staleWatcher.assertClean();
  await stalePage.close();
  await view(page,'settings');
  await page.getByRole('button',{name:'Сбросить данные аккаунта'}).click();
  await page.locator('#confirmation-phrase').fill('СБРОСИТЬ');
  await page.locator('#confirm-yes').click();
  await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
  await expect.poll(async()=> (await scopedState(page,marker))?.complete).toBe(true);
  const reopened=await other.newPage();
  const reopenedWatcher=await observe(other,reopened);
  await reopened.goto('/?fh_reset_accounts_off_e2e=1');
  await expect(reopened.locator('#save-indicator')).toHaveText('Локальная база готова');
  await expect(reopened.locator('meta[name="fh-finance-accounts"]')).toHaveAttribute('content','disabled');
  expect((await scopedState(reopened,key)).entries).toEqual([]);
  expect((await scopedState(reopened,marker)).complete).toBe(true);
  expect((await currentUser(reopened)).id).toBe(actor.id);
  await view(reopened,'settings');
  await expect(reopened.getByRole('button',{name:'Сбросить данные аккаунта'})).toHaveCount(0);
  reopenedWatcher.assertClean();
  watcher.assertClean();
 }finally{await other.close();}
});


test('#238 encrypted planner CRUD persists offline and converges after reload and reconnect',async({page,context,browser})=>{
 test.setTimeout(150_000);
 if(process.env.FH_E2E_REAL_FINANCE!=='yes'||process.env.FH_E2E_ACCOUNT_RESET!=='yes')test.skip();
 const created=await context.request.post('/__e2e__/personal-session');
 expect(created.status()).toBe(200);
 const actor=(await created.json()).user;
 const other=await browser.newContext({baseURL:ORIGIN});
 const otherPage=await other.newPage();
 try{
  await loginViaUi(otherPage,actor.email);
  const profile=await bootstrap(context);
  expect(await bootstrap(other)).toBe(profile);
  await page.goto('/');
  const openSync=async target=>{
   await view(target,'settings');
   await target.locator('[data-settings-card="finance-accounts"] [data-view="accounts-connected"]').click();
   await target.getByRole('button',{name:'Офлайн-синхронизация'}).click();
  };
  await openSync(page);
  await page.getByLabel('Парольная фраза',{exact:true}).fill('synthetic FH238 planner phrase');
  await page.getByRole('button',{name:'Создать копию'}).click();
  await page.getByLabel('Я сохранил ключ вне браузера').check();
  await page.getByRole('button',{name:'Разблокировать'}).click();
  const region=page.getByRole('region',{name:'Планировщик аккаунта'});
  await expect(region).toBeVisible();
  await page.evaluate(()=>navigator.serviceWorker.ready);
  await context.setOffline(true);
  await region.getByRole('button',{name:'Новое обязательство'}).click();
  const form=region.getByRole('form',{name:'Редактор планировщика'});
  await form.getByLabel('Название записи').fill('Synthetic FH238 offline planner rent');
  await form.getByLabel('Сумма, ₽',{exact:true}).fill('50');
  await form.getByLabel('Дата начала').fill('2026-11-12');
  await form.getByRole('button',{name:'Сохранить в очередь'}).click();
  await expect(page.getByText('Ожидает отправки',{exact:true})).toBeVisible();
  expect((await snapshot(other)).body.entities).toEqual([]);
  await page.reload();
  await expect(page.getByText(/Доступна только локальная зашифрованная копия/)).toBeVisible();
  await page.getByLabel('Парольная фраза',{exact:true}).fill('synthetic FH238 planner phrase');
  await page.getByRole('button',{name:'Разблокировать'}).click();
  await expect(page.getByText('Ожидает отправки',{exact:true})).toBeVisible();
  await context.setOffline(false);
  await expect.poll(async()=> (await snapshot(other)).body.entities.filter(e=>e.kind==='obligation').length,
   {timeout:30000}).toBe(1);
  const initial=(await snapshot(other)).body.entities[0];
  expect(initial.data.amount_minor).toBe(5000);
  await expect(region.getByRole('heading',{name:'Synthetic FH238 offline planner rent'})).toBeVisible({timeout:30000});
  expect((await snapshot(other)).body.entities).toHaveLength(1);
  const card=region.locator('article').filter({hasText:'Synthetic FH238 offline planner rent'});
  await card.getByRole('button',{name:'Изменить запись'}).click();
  await form.getByLabel('Название записи').fill('Synthetic FH238 edited rent');
  await form.getByRole('button',{name:'Сохранить в очередь'}).click();
  const updated=region.locator('article').filter({hasText:'Synthetic FH238 edited rent'});
  await expect(updated).toBeVisible({timeout:30000});
  await updated.getByRole('button',{name:'Архивировать запись'}).click();
  await form.getByRole('button',{name:'Сохранить в очередь'}).click();
  await expect(updated.getByRole('button',{name:'Восстановить запись'})).toBeVisible({timeout:30000});
  await updated.getByRole('button',{name:'Восстановить запись'}).click();
  await form.getByRole('button',{name:'Сохранить в очередь'}).click();
  await expect(updated.getByRole('button',{name:'Изменить запись'})).toBeVisible({timeout:30000});
  const final=(await snapshot(other)).body;
  expect(final.entities).toHaveLength(1);
  expect(final.entities[0]).toMatchObject({id:initial.id,entity_revision:4,
    data:{title:'Synthetic FH238 edited rent',deleted_at:null,amount_minor:5000}});
 }finally{await context.setOffline(false);await other.close();}
});


test('#238 explicit device link preserves legacy archive and routes ordinary screens to the same SQL budget',async({page,context,browser})=>{
 test.setTimeout(150_000);
 if(process.env.FH_E2E_REAL_FINANCE!=='yes'||process.env.FH_E2E_ACCOUNT_RESET!=='yes')test.skip();
 const created=await context.request.post('/__e2e__/personal-session');
 expect(created.status()).toBe(200);
 const actor=(await created.json()).user;
 const key='account-state-v2:'+actor.id,fence='encrypted-cutover-fence-v1:'+key;
 await page.goto('/');
 await addEntry(page,'Synthetic FH238 preserved legacy');
 await view(page,'obligations');
 const desktop=page.locator('.records-table tr').filter({hasText:'Synthetic FH238 preserved legacy'}).locator('[data-action="edit-entry"]');
 const mobile=page.locator('.record-mobile-row').filter({hasText:'Synthetic FH238 preserved legacy'}).locator('[data-action="edit-entry"]');
 await (await desktop.isVisible()?desktop:mobile).click();
 await page.locator('[data-action="open-payment-methods"]').click();
 const localMethod=page.locator('#payment-method-form');
 await localMethod.locator('[name="type"]').selectOption('requisites');
 await localMethod.locator('[name="label"]').fill('Synthetic FH238 archived reference');
 await localMethod.locator('[name="value"]').fill('Synthetic reference 123');
 await localMethod.locator('button[type="submit"]').click();
 await expect.poll(async()=> (await scopedState(page,key)).entries[0].paymentMethods?.length).toBe(1);
 await page.locator('#payment-methods-dialog [data-action="close-payment-methods"]').first().click();
 await page.locator('#entry-form button[value="cancel"]').first().click();
 const before=await scopedState(page,key);
 const profile=await bootstrap(context);
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const otherPage=await other.newPage();
  await loginViaUi(otherPage,actor.email);
  expect(await bootstrap(other)).toBe(profile);
  const connect=async target=>{
   await target.goto('/?fh_reserves_e2e=1');
   await expect(target.getByRole('region',{name:'Подключение бюджета'})).toBeVisible();
   await view(target,'settings');
   await target.getByRole('button',{name:'Подключить устройство'}).click();
   await expect(target.locator('#confirmation-dialog')).toBeVisible();
  };
  await connect(page);
  await expect(page.locator('#confirmation-dialog')).toContainText('На устройстве: 1');
  await page.locator('#confirm-cancel').click();
  expect(await scopedState(page,fence)).toBeNull();
  expect(await scopedState(page,key)).toEqual(before);
  expect((await snapshot(context)).body.entities).toEqual([]);
  await page.getByRole('button',{name:'Подключить устройство'}).click();
  await expect(page.locator('#confirmation-dialog')).toBeVisible();
  await confirmLinkAndWait(page,actor.id,profile);
  expect((await scopedState(page,fence))?.format).toBe('account-sync-linked-v1');
  await expect(page.getByRole('group',{name:'Источник обзора'})).toHaveCount(0);
  await expect(page.getByRole('region',{name:'Подключение бюджета'})).toHaveCount(0);
  expect(await scopedState(page,key)).toEqual(before);
  const rejected=await page.evaluate(async actor=>{
   const storage=await import('/storage.js?fh238-linked-writer');
   await storage.selectStateScope(actor);
   try{await storage.updateState(s=>{s.entries[0].title='Must not write';});return false;}
   catch{return true;}
  },actor.id);
  expect(rejected).toBe(true);
  await view(page,'obligations');
  await expect(page.getByRole('heading',{name:'Обязательства аккаунта'})).toBeVisible();
  await page.getByLabel('Парольная фраза',{exact:true}).fill('synthetic FH238 linked device phrase');
  await page.getByRole('button',{name:'Создать копию'}).click();
  await page.getByLabel('Я сохранил ключ вне браузера').check();
  await page.getByRole('button',{name:'Разблокировать'}).click();
  const region=page.getByRole('region',{name:'Планировщик аккаунта'});
  await region.getByRole('button',{name:'Новое обязательство'}).click();
  const form=region.getByRole('form',{name:'Редактор планировщика'});
  await form.getByLabel('Название записи').fill('Synthetic FH238 connected rent');
  await form.getByLabel('Сумма, ₽',{exact:true}).fill('50');
  await form.getByLabel('Дата начала').fill('2026-11-15');
  await form.getByRole('button',{name:'Сохранить в очередь'}).click();
  await expect(region.getByRole('heading',{name:'Synthetic FH238 connected rent'})).toBeVisible({timeout:30000});
  const payment=region.getByRole('region',{name:'Способы оплаты'});
  const serverBeforeMethods=(await snapshot(context)).body.entities[0];
  await payment.getByRole('button',{name:'Изменить способы оплаты'}).click();
  const methodEditor=payment.getByRole('form',{name:'Редактор способов оплаты'});
  const archived=before.entries[0].paymentMethods[0];
  await methodEditor.getByLabel('Способ из локального архива').selectOption(JSON.stringify([before.entries[0].id,archived.id]));
  await methodEditor.getByRole('button',{name:'Добавить из архива в черновик'}).click();
  await expect(methodEditor.getByLabel('Сведения для оплаты')).toHaveValue(archived.value);
  expect((await snapshot(context)).body.entities[0]).toEqual(serverBeforeMethods);
  await methodEditor.getByRole('button',{name:'Отмена',exact:true}).click();
  expect(await scopedState(page,key)).toEqual(before);
  await payment.getByRole('button',{name:'Изменить способы оплаты'}).click();
  await methodEditor.getByLabel('Способ из локального архива').selectOption(JSON.stringify([before.entries[0].id,archived.id]));
  await methodEditor.getByRole('button',{name:'Добавить из архива в черновик'}).click();
  await methodEditor.getByRole('button',{name:'Сохранить способы оплаты'}).click();
  await expect(methodEditor).toHaveCount(0);
  await expect.poll(async()=> (await snapshot(context)).body.entities.find(e=>e.id===serverBeforeMethods.id)?.data.payment_methods,
   {timeout:30000}).toEqual([archived]);
  await expect(payment.locator('p').filter({hasText:'Synthetic reference 123'})).toBeVisible({timeout:30000});
  expect(await scopedState(page,key)).toEqual(before);
  await connect(otherPage);
  await confirmLinkAndWait(otherPage,actor.id,profile);
  expect((await scopedState(otherPage,fence))?.profileId).toBe(profile);
  await expect(otherPage.getByRole('region',{name:'Подключение бюджета'})).toHaveCount(0);
  await view(otherPage,'loans');
  await expect(otherPage.getByRole('heading',{name:'Кредиты аккаунта'})).toBeVisible();
  await otherPage.getByLabel('Парольная фраза',{exact:true}).fill('synthetic FH238 second device phrase');
  await otherPage.getByRole('button',{name:'Создать копию'}).click();
  await otherPage.getByLabel('Я сохранил ключ вне браузера').check();
  await otherPage.getByRole('button',{name:'Разблокировать'}).click();
  const secondRegion=otherPage.getByRole('region',{name:'Планировщик аккаунта'});
  await secondRegion.getByRole('button',{name:'Новый кредит'}).click();
  const credit=secondRegion.getByRole('form',{name:'Редактор планировщика'});
  await credit.getByLabel('Название записи').fill('Synthetic FH238 connected loan');
  await credit.getByLabel('Остаток долга, ₽').fill('10000');
  await credit.getByLabel('Ежемесячный платёж, ₽').fill('1000');
  await credit.getByLabel('Годовая ставка, %').fill('9');
  await credit.getByLabel('Дата начала').fill('2026-11-01');
  await credit.getByRole('button',{name:'Сохранить в очередь'}).click();
  await expect(secondRegion.getByRole('heading',{name:'Synthetic FH238 connected loan'})).toBeVisible({timeout:30000});
  await view(otherPage,'obligations');
  const remotePayment=secondRegion.getByRole('region',{name:'Способы оплаты'});
  await expect(remotePayment.getByText('Synthetic reference 123',{exact:true})).toBeVisible({timeout:30000});
  await remotePayment.getByRole('button',{name:'Изменить способы оплаты'}).click();
  const remoteEditor=remotePayment.getByRole('form',{name:'Редактор способов оплаты'});
  await expect(remoteEditor.getByLabel('Способ из локального архива')).toHaveCount(0);
  await remoteEditor.getByRole('button',{name:'Добавить способ',exact:true}).click();
  await remoteEditor.getByLabel('Название способа оплаты').last().fill('Synthetic second device instruction');
  await remoteEditor.getByLabel('Сведения для оплаты').last().fill('Synthetic additional instructions');
  await remoteEditor.getByRole('button',{name:'Добавить способ',exact:true}).click();
  await remoteEditor.getByLabel('Тип способа оплаты').last().selectOption('qr_image');
  await remoteEditor.getByLabel('Название способа оплаты').last().fill('Synthetic full-size QR');
  const qr=legacySizeQr();
  expect(qr.length).toBe(192*1024);
  await remoteEditor.getByLabel('QR-изображение').setInputFiles({name:'synthetic-qr.png',mimeType:'image/png',buffer:qr});
  await remoteEditor.getByRole('button',{name:'Сохранить способы оплаты'}).click();
  await expect(remoteEditor).toHaveCount(0);
  const qrData='data:image/png;base64,'+qr.toString('base64');
  await expect.poll(async()=> (await snapshot(other)).body.entities.find(e=>e.id===serverBeforeMethods.id)?.data.payment_methods?.map(m=>m.imageData??m.value),
   {timeout:30000}).toEqual([archived.value,'Synthetic additional instructions',qrData]);
  await expect(remotePayment.locator('p').filter({hasText:'Synthetic additional instructions'})).toBeVisible({timeout:30000});
  await page.getByRole('button',{name:'Синхронизировать',exact:true}).click();
  await expect(payment.locator('p').filter({hasText:'Synthetic additional instructions'})).toBeVisible({timeout:30000});
  await payment.getByText('Показать QR',{exact:true}).click();
  const remoteImage=payment.getByRole('img',{name:'Synthetic full-size QR'});
  await expect(remoteImage).toBeVisible();
  expect(await remoteImage.getAttribute('src')).toBe(qrData);
  await expect.poll(()=>remoteImage.evaluate(img=>img.naturalWidth)).toBe(1);
  await view(page,'loans');
  await page.getByRole('button',{name:'Синхронизировать',exact:true}).click();
  await expect(region.getByRole('heading',{name:'Synthetic FH238 connected loan'})).toBeVisible({timeout:30000});
  const final=(await snapshot(other)).body.entities;
  expect(final.map(e=>e.kind).sort()).toEqual(['loan','obligation']);
  expect(final.find(e=>e.kind==='obligation').data.amount_minor).toBe(5000);
  expect(final.find(e=>e.kind==='obligation').data.payment_methods).toEqual([
   archived,expect.objectContaining({type:'instructions',label:'Synthetic second device instruction',value:'Synthetic additional instructions',primary:false}),
   expect.objectContaining({type:'qr_image',label:'Synthetic full-size QR',imageData:qrData,primary:false}),
  ]);
  expect(final.find(e=>e.kind==='loan').data.opening_minor).toBe(1000000);
  expect(await scopedState(page,key)).toEqual(before);
  await view(page,'settings');
  await expect(page.getByRole('heading',{name:'Архив прежних локальных записей'})).toBeVisible();
  await expect(page.locator('[data-action="restore"],[data-action="clear"],[data-action="excel-import"]')).toHaveCount(0);
 }finally{await other.close();}
});


test('#238 planner settings converge across two browsers and disappear after reset',async({page,context,browser})=>{
 test.setTimeout(150_000);
 if(process.env.FH_E2E_REAL_FINANCE!=='yes'||process.env.FH_E2E_ACCOUNT_RESET!=='yes')test.skip();
 const created=await context.request.post('/__e2e__/personal-session');
 expect(created.status()).toBe(200);
 const actor=(await created.json()).user;
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const second=await other.newPage();
  await loginViaUi(second,actor.email);
  const profile=await bootstrap(context);
  expect(await bootstrap(other)).toBe(profile);
  const key='account-state-v2:'+actor.id;
  await page.goto('/?fh_reserves_e2e=1');
  await expect(page.getByRole('region',{name:'Подключение бюджета'})).toBeVisible();
  await view(page,'settings');
  for(const name of ['Synthetic FH238 household','Synthetic FH238 travel']){
   const categoryForm=page.locator('#category-form');
   await categoryForm.getByLabel('Новая категория').fill(name);
   await categoryForm.getByRole('button',{name:'Добавить',exact:true}).click();
   await expect.poll(async()=> (await scopedState(page,key)).categories).toContain(name);
  }
  const archived=await scopedState(page,key);
  const open=async target=>{
   await target.goto('/?fh_reserves_e2e=1');
   await view(target,'settings');
   await target.getByRole('button',{name:'Подключить устройство'}).click();
   await expect(target.locator('#confirmation-dialog')).toBeVisible();
   await confirmLinkAndWait(target,actor.id,profile);
   await expect(target.getByRole('region',{name:'Подключение бюджета'})).toHaveCount(0);
   await view(target,'obligations');
   await target.getByLabel('Парольная фраза',{exact:true}).fill('synthetic preference test phrase');
   await target.getByRole('button',{name:'Создать копию'}).click();
   await target.getByLabel('Я сохранил ключ вне браузера').check();
   await target.getByRole('button',{name:'Разблокировать'}).click();
   await expect(target.getByText('Синхронизировано',{exact:true})).toBeVisible();
  };
  await open(page);
  await open(second);
  const first=page.getByRole('region',{name:'Настройки бюджета аккаунта'});
  const remote=second.getByRole('region',{name:'Настройки бюджета аккаунта'});
  const prepare=first.getByRole('button',{name:'Подготовить настройки из архива'});
  await prepare.click();
  const form=first.getByRole('form',{name:'Редактор настроек бюджета'});
  await expect(form.getByLabel('Категории (по одной на строку)')).toHaveValue(archived.categories.join('\n'));
  expect((await snapshot(context)).body.entities).toEqual([]);
  await form.getByRole('button',{name:'Отмена',exact:true}).click();
  expect(await scopedState(page,key)).toEqual(archived);
  await prepare.click();
  await expect(form.getByLabel('Категории (по одной на строку)')).toHaveValue(archived.categories.join('\n'));
  await form.getByLabel('Включить напоминания об оплате').uncheck();
  await form.getByRole('button',{name:'Сохранить настройки в очередь'}).click();
  await expect(first.getByText(/Напоминания: выключены/)).toBeVisible({timeout:30000});
  await second.getByRole('button',{name:'Синхронизировать',exact:true}).click();
  await expect(remote.getByText(archived.categories.join(', '),{exact:true})).toBeVisible();
  await expect(remote.getByText(/Напоминания: выключены/)).toBeVisible();
  await remote.getByRole('button',{name:'Изменить настройки бюджета'}).click();
  const secondForm=remote.getByRole('form',{name:'Редактор настроек бюджета'});
  await secondForm.getByLabel('Включить напоминания об оплате').check();
  await secondForm.getByLabel('За 1 дн.').uncheck();
  await secondForm.getByLabel('За 7 дн.').uncheck();
  await secondForm.getByRole('button',{name:'Сохранить настройки в очередь'}).click();
  await expect(remote.getByText(/Напоминания: включены/)).toBeVisible({timeout:30000});
  await page.getByRole('button',{name:'Синхронизировать',exact:true}).click();
  await expect(first.getByText(/За 3 дн\./)).toBeVisible();
  const current=(await snapshot(context)).body;
  expect(current.entities).toHaveLength(1);
  expect(current.entities[0]).toMatchObject({kind:'planner_preferences',entity_revision:2,
    data:{categories:archived.categories,
      payment_reminders:{enabled:true,daysBefore:[3]}}});
  expect(await scopedState(page,key)).toEqual(archived);
  await view(page,'settings');
  await page.getByRole('button',{name:'Сбросить данные аккаунта'}).click();
  await page.locator('#confirmation-phrase').fill('СБРОСИТЬ');
  await page.locator('#confirm-yes').click();
  await expect(page.locator('#toolbar-title')).toHaveText('Обзор',{timeout:20000});
  await expect.poll(async()=> (await snapshot(context)).body.entities.length).toBe(0);
  expect((await snapshot(other)).body.profile_id).not.toBe(profile);
  expect((await snapshot(other)).body.entities).toEqual([]);
 }finally{await other.close();}
});


test('#238 guided merge connects the verified import and retains the original local ledger',async({page,context})=>{
 test.setTimeout(120_000);
 if(process.env.FH_E2E_REAL_FINANCE!=='yes'||process.env.FH_E2E_ACCOUNT_RESET!=='yes')test.skip();
 const created=await context.request.post('/__e2e__/personal-session');
 expect(created.status()).toBe(200);
 const actor=(await created.json()).user;
 await page.goto('/');
 await addEntry(page,'Synthetic FH238 local merge source',{amount:'42.50'});
 const key='account-state-v2:'+actor.id,fence='encrypted-cutover-fence-v1:'+key;
 const original=await scopedState(page,key);
 const profile=await bootstrap(context);
 const before=await snapshot(context);
 const account=randomUUID(),mutation=randomUUID();
 const posted=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,
   'If-Match':before.etag,'Idempotency-Key':mutation},data:{schema_version:2,client_mutation_id:mutation,
   base_revision:before.body.revision,action:'account.create',expected_entity_revisions:{},
   payload:{id:account,name:'Synthetic FH238 preserved account',kind:'cash',currency:'RUB',opening_minor:12345}}});
 expect(posted.status()).toBe(201);
 const populated=await snapshot(context);
 await page.goto('/?fh_reserves_e2e=1');
 await view(page,'settings');
 await page.locator('[data-action="backup"]').click();
 await page.locator('#password-form [name="password"]').fill('Synthetic FH238 encrypted source phrase');
 const download=page.waitForEvent('download');
 await page.locator('#password-form button[type="submit"]').click();
 const saved=await download;
 await page.getByRole('button',{name:'Объединить данные',exact:true}).click();
 await page.locator('#cloud-import-file').setInputFiles(await saved.path());
 await page.locator('#password-form [name="password"]').fill('Synthetic FH238 encrypted source phrase');
 await page.locator('#password-form button[type="submit"]').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Проверка профилей');
 await page.locator('#cloud-import-comparison summary').first().click();
 await page.locator('select[data-merge-kind]').first().selectOption('add');
 await page.locator('[data-action="prepare-cloud-merge"]').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Проверьте план переноса');
 expect((await snapshot(context)).body.entities).toEqual(populated.body.entities);
 expect(await scopedState(page,fence)).toBeNull();
 await page.locator('#cloud-import-final-consent').check();
 await page.locator('[data-action="confirm-cloud-import"]').click();
 await expect(page.getByRole('button',{name:'Подключить к объединённому бюджету'})).toBeVisible({timeout:30000});
 const after=await snapshot(context);
 expect(after.body.entities.find(e=>e.id===account)).toEqual(populated.body.entities.find(e=>e.id===account));
 expect(after.body.entities.filter(e=>e.kind==='obligation')).toHaveLength(1);
 expect(after.body.entities.find(e=>e.kind==='obligation').data.amount_minor).toBe(4250);
 expect(await scopedState(page,key)).toEqual(original);
 await page.getByRole('button',{name:'Подключить к объединённому бюджету'}).click();
 await expect(page.locator('#confirmation-dialog')).toBeVisible();
 await confirmLinkAndWait(page,actor.id,profile);
 expect((await scopedState(page,fence))?.profileId).toBe(profile);
 expect(await scopedState(page,key)).toEqual(original);
 expect((await snapshot(context)).body.entities).toEqual(after.body.entities);
});
