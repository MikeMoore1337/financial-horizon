import {test,expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {assertBudgetReaders, openFixture, previewStatement, setupPurchase, openForecast} from './package-one.mjs';
import {ORIGIN,observe,view,loginViaUi,scopedState,mailToken,TEST_PASSWORD,logoutViaUi} from './helpers.mjs';

const enabled=process.env.FH_E2E_REAL_FINANCE==='yes'&&process.env.FH_E2E_ACCOUNT_ONLY==='yes';

for (const [size, rubles] of [[4999,45002],[5000,45001],[5001,45000]]) {
  test('#354/#357 complete budget at '+size+' entities', async({page,context})=>{
    test.skip(!enabled,'requires account-only PostgreSQL');
    test.setTimeout(120000);
    const watch=await observe(context,page);
    await assertBudgetReaders(page,context,size,rubles);
    await assertNoFinancialDatabase(page);
    watch.assertClean();
  });
}

test('#355/#357 matching a statement is explicit and reimport cannot debit twice',async({page,context},testInfo)=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const watch=await observe(context,page);
  const id=await openFixture(page,context,'bank');
  const start=await ledger(context);
  const choice=await previewStatement(page);
  await expect(choice).toHaveValue('');
  await expect(choice.locator('option').nth(1)).toHaveAttribute('value',id+'|2026-12-08');
  const options=await choice.locator('option').allTextContents();
  const xlsx=testInfo.outputPath('weekly.xlsx');
  execFileSync(process.env.FH_E2E_PYTHON,['tests/e2e/make_bank_xlsx.py',xlsx,'--weekly']);
  await page.locator('.fh-bank-file input').setInputFiles(xlsx);
  await expect(page.locator('.fh-bank-file')).toContainText('weekly.xlsx');
  await expect(page.locator('.fh-bank-file small')).toContainText('· XLSX');
  await expect(choice.locator('option')).toHaveText(options);
  await expect(choice).toHaveValue('');
  await choice.selectOption(id+'|2026-12-08');
  await expect(choice).toHaveValue(id+'|2026-12-08');
  await expect(page.locator('.fh-bank-table td small').filter({hasText:'08.12.2026'})).toContainText(/1\s?500 ₽/);
  expect((await ledger(context)).revision).toBe(start.revision);
  await page.locator('.fh-bank-submit').press('Enter');
  await expect(page.locator('.fh-bank-notice')).toContainText('Импорт подтверждён');
  const saved=await ledger(context);
  expect(saved.entities.filter(e=>e.kind==='settlement').map(e=>e.data.occurrence_on)).toEqual(['2026-12-08']);
  expect(saved.entities.find(e=>e.kind==='account').data.balance_minor).toBe(4850000);
  // Complete the post-commit snapshot and its daily read before navigating away.
  await expect(page.locator('.fh-bank-history')).toHaveCount(1);
  await expect(page.locator('.fh-bank-history')).toContainText('Сохранено');
  await expect(page.locator('summary').filter({hasText:'Правила категорий'})).toBeVisible();
  await page.reload();
  await previewStatement(page);
  await expect(page.locator('.fh-bank-table')).toContainText('Уже учтена');
  await expect(page.locator('.fh-bank-submit')).toBeDisabled();
  await page.locator('.fh-bank-file input').setInputFiles(xlsx);
  await expect(page.locator('.fh-bank-file')).toContainText('weekly.xlsx');
  await expect(page.locator('.fh-bank-file small')).toContainText('· XLSX');
  await expect(page.locator('.fh-bank-table')).toContainText('Уже учтена');
  await expect(page.locator('.fh-bank-submit')).toBeDisabled();
  expect((await ledger(context)).revision).toBe(saved.revision);
  watch.assertClean();
});

test('#356/#357 purchase has one read-only result on both screens',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const watch=await observe(context,page);
  await openFixture(page,context,'purchase');
  const dialog=await setupPurchase(page);
  const original=await ledger(context);
  const heading='9 января не хватит 9 000 ₽';
  await expect(dialog.locator('h3')).toHaveText(heading);
  await expect(dialog).toContainText('Для дневного лимита нужна следующая дата дохода');
  const buy=await openForecast(page);
  await expect(buy.locator('h3')).toHaveText(heading);
  await expect(buy).toContainText('Для дневного лимита нужна следующая дата дохода');
  await page.getByRole('button',{name:'Скрыть суммы'}).first().click();
  await expect(buy.getByText('Сначала покажите суммы.')).toBeVisible();
  await expect(buy.locator('input,h3')).toHaveCount(0);
  await expect(buy).not.toContainText(/9\s?000|51\s?000/);
  expect((await ledger(context)).entities).toEqual(original.entities);
  expect((await ledger(context)).revision).toBe(original.revision);
  watch.assertClean();
});
const databases=['financial-horizon-browser-v1','financial-horizon-encrypted-atomic-candidate-v1','financial-horizon-protected-staging-v1'];
async function assertNoFinancialDatabase(page){
 const existing=await page.evaluate(async names=>{
  const found=[];
  for(const name of names){
   const exists=await new Promise((resolve,reject)=>{
    const request=indexedDB.open(name);
    let absent=false;
    request.onupgradeneeded=()=>{absent=true;request.transaction.abort();};
    request.onerror=()=>absent?resolve(false):reject(request.error);
    request.onsuccess=()=>{request.result.close();resolve(true);};
   });
   if(exists)found.push(name);
  }
  return found;
 },databases);
 expect(existing).toEqual([]);
 const residue=await page.evaluate(async()=>({offlineHint:localStorage.getItem('fh-offline-sync-actor-v1'),
  guestHint:sessionStorage.getItem('fh-guest-session-v2'),apiCache:(await Promise.all((await caches.keys()).map(async name=>(await (await caches.open(name)).keys()).map(request=>new URL(request.url).pathname)))).flat().filter(path=>path.startsWith('/api/'))}));
 expect(residue).toEqual({offlineHint:null,guestHint:null,apiCache:[]});
}
async function records(page){
 const result=page.getByRole('region',{name:'Планировщик аккаунта'});
 await expect(result).toBeVisible({timeout:30000});
 return result;
}
async function ledger(context, legacy=false){
 const response=await context.request.get('/api/finance/v1/state?limit_entities=5000',{headers:legacy?{}:{'X-FH-Expense-Links':'1'}});
 expect(response.status()).toBe(200);
 return await response.json();
}
test('#249 guest entry is not visible in account-only mode',async({page})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 await page.goto('/account.html');
 const links=page.locator('[data-legacy-guest]');
 await expect(links).toHaveCount(2);
 for(const width of [320,393,768,1440]){
  await page.setViewportSize({width,height:852});
  for(const link of await links.all())await expect(link).toBeHidden();
  await expect(page.locator('#auth-form')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
 }
 await page.goto('/?guest=1');
 await expect(page).toHaveURL(/account\.html/);
 await expect(page.locator('#auth-form')).toBeVisible();
});

test('#240 account-only login, direct writes and reload across two devices',async({page,context,browser})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 const watch=await observe(context,page);
 // Delay only the actual browser fetch invocation, not the SQL endpoint or
 // response. Avoid Playwright route/worker lifecycle races.
 await page.addInitScript(()=>{
  const actual=window.fetch.bind(window);
  window.fetch=async (input,init)=>{
   if(window.__holdNextCommand&&init?.method==='POST'&&
      new URL(typeof input==='string'?input:input.url,location.origin).pathname==='/api/finance/v2/commands'){
    window.__holdNextCommand=false;
    window.__heldCommand=true;
    await new Promise(resolve=>{window.__releaseCommand=resolve;});
   }
   return actual(input,init);
  };
 });
 const session=await context.request.post('/__e2e__/personal-session');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 const suffix=randomUUID();
 const title='Synthetic account-only '+suffix;
 const secondTitle='Synthetic other device '+suffix;
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await expect(page.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
 await view(page,'settings');
 await expect(page.locator('[data-settings-card="account-budget"]').getByRole('heading',{name:'Справочники и напоминания'})).toBeVisible();
 for(const action of ['connect-account-sync','backup','restore','verify-backup','persist','cloud-import'])
  await expect(page.locator('[data-action="'+action+'"]')).toHaveCount(0);
 await expect(page.getByRole('heading',{name:'Прежние данные устройства'})).toHaveCount(0);
 await view(page,'obligations');
 const first=await records(page);
 await expect(page.getByText('Для доступа нужна отдельная парольная фраза.')).toHaveCount(0);
 await expect(first.getByRole('button',{name:'Новое обязательство'})).toBeEnabled();
 await first.getByRole('button',{name:'Новое обязательство'}).click();
 const form=first.getByRole('form',{name:'Редактор планировщика'});
 await form.locator('[name=title]').fill(title);
 await form.locator('[name=amount]').fill('1250');
 // Assert the synchronous unload guard before the delayed real HTTP send.
 await page.evaluate(()=>{window.__holdNextCommand=true;});
 try{
  await form.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.__heldCommand===true)).toBe(true);
  await expect(page.locator('.sync-status strong')).toHaveText('Сохраняем');
  expect(await page.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})))).toBe(true);
 }finally{await page.evaluate(()=>window.__releaseCommand?.());}
 await expect(page.getByText('Операция подтверждена сервером.',{exact:true})).toBeVisible({timeout:30000});
 expect(await page.evaluate(()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true})))).toBe(true);
 await expect(first.getByText(title,{exact:true})).toBeVisible();
 const initial=await ledger(context);
 expect(initial.entities.filter(x=>x.kind==='obligation'&&x.data.title===title)).toHaveLength(1);
 await assertNoFinancialDatabase(page);
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const second=await other.newPage();
  const secondWatch=await observe(other,second);
  await loginViaUi(second,actor.email);
  await view(second,'obligations');
  const remote=await records(second);
  await expect(remote.getByText(title,{exact:true})).toBeVisible();
  await remote.getByRole('button',{name:'Новое обязательство'}).click();
  const form2=remote.getByRole('form',{name:'Редактор планировщика'});
  await form2.locator('[name=title]').fill(secondTitle);
  await form2.locator('[name=amount]').fill('750');
  await form2.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(second.getByText('Операция подтверждена сервером.',{exact:true})).toBeVisible({timeout:30000});
  await assertNoFinancialDatabase(second);
  await page.reload();
  await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  await view(page,'obligations');
  await expect((await records(page)).getByText(secondTitle,{exact:true})).toBeVisible();
  const final=await ledger(context);
  expect(final.revision).toBe(initial.revision+1);
  expect(final.entities.filter(x=>x.kind==='obligation'&&[title,secondTitle].includes(x.data.title)).map(x=>x.data.title).sort()).toEqual([secondTitle,title].sort());
  await assertNoFinancialDatabase(page);
  secondWatch.assertClean();
 }finally{await other.close();}
 watch.assertClean();
});

test('#240 one-time owner transfer retains source until explicit removal',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 const session=await context.request.post('/__e2e__/personal-session');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 const otherKey='account-state-v2:'+'f'.repeat(32);
 const key='account-state-v2:'+actor.id;
 const title='Synthetic previous device '+randomUUID();
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await expect(page.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
 const before=await ledger(context);
 // Synthetic version-two local storage, exactly the previous application's
 // scoped format. No browser route mocking or test-only backend import grant.
 const original={version:2,revision:1,entries:[{id:randomUUID(),title,kind:'expense',
  amountCents:4275,date:'2026-11-15',recurrence:'monthly',category:'Жильё'}],
  loans:[],settlements:[],loanPayments:[],categories:['Жильё'],audit:[],settings:{currency:'RUB'}};
 const unrelated={...original,entries:[],revision:3};
 await page.evaluate(async({key,otherKey,original,unrelated})=>{
  const db=await new Promise((resolve,reject)=>{
   const request=indexedDB.open('financial-horizon-browser-v1',1);
   request.onupgradeneeded=()=>request.result.createObjectStore('finance');
   request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
  try{await new Promise((resolve,reject)=>{
   const tx=db.transaction('finance','readwrite');
   tx.objectStore('finance').put(original,key);
   tx.objectStore('finance').put(unrelated,otherKey);
   tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
 },{key,otherKey,original,unrelated});
 await page.reload();
 await view(page,'settings');
 await expect(page.getByRole('heading',{name:'Прежние данные устройства'})).toBeVisible();
 await page.getByText('Восстановление данных',{exact:true}).click();
 await page.locator('[data-action="direct-account-import"]').click();
 await page.locator('#confirm-yes').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Проверка профилей');
 await page.locator('#cloud-import-comparison summary').first().click();
 await page.locator('#cloud-import-comparison select[data-source-id="'+original.entries[0].id+'"]').selectOption('add');
 await page.locator('[data-action="prepare-cloud-merge"]').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Проверьте план переноса');
 expect((await ledger(context)).revision).toBe(before.revision);
 expect(await scopedState(page,key)).toEqual(original);
 await page.locator('#cloud-import-final-consent').check();
 await page.locator('[data-action="confirm-cloud-import"]').click();
 await expect(page.locator('#cloud-import-summary')).toContainText('Добавлено 1, сопоставлено 0',{timeout:30000});
 const after=await ledger(context);
 expect(after.revision).toBe(before.revision+1);
 expect(after.entities.filter(x=>x.kind==='obligation'&&x.data.title===title)).toHaveLength(1);
 expect(await scopedState(page,key)).toEqual(original);
 await page.locator('#cloud-import-dialog').getByRole('button',{name:'Закрыть',exact:true}).click();
 await expect(page.locator('#cloud-import-dialog')).not.toBeVisible();
 await page.locator('[data-action="retire-account-local"]').click();
 await page.locator('#confirmation-phrase').fill('УДАЛИТЬ');
 await page.locator('#confirm-yes').click();
 await expect(page.getByRole('heading',{name:'Прежние данные устройства'})).toHaveCount(0,{timeout:30000});
 expect(await scopedState(page,key)).toBeNull();
 expect(await scopedState(page,otherKey)).toEqual(unrelated);
 expect((await ledger(context)).revision).toBe(after.revision);
 await page.reload();
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await view(page,'obligations');
 await expect((await records(page)).getByText(title,{exact:true})).toBeVisible();
 expect(await scopedState(page,key)).toBeNull();
});

test('#240 reconcile one pre-existing encrypted queued operation explicitly',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 const session=await context.request.post('/__e2e__/personal-session');
 expect(session.status()).toBe(200);
 const title='Synthetic old queued '+randomUUID();
 const password='Synthetic legacy retirement phrase 2026!';
 await page.goto('/?fh_previous_version_e2e=1');
 await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
 await view(page,'settings');
 await page.locator('[data-settings-card="finance-accounts"] [data-view="accounts-connected"]').click();
 await page.getByRole('button',{name:'Офлайн-синхронизация',exact:true}).click();
 await page.getByLabel('Парольная фраза',{exact:true}).fill(password);
 await page.getByRole('button',{name:'Создать копию'}).click();
 await page.getByLabel('Я сохранил ключ вне браузера').check();
 await page.getByRole('button',{name:'Разблокировать',exact:true}).click();
 const region=await records(page),before=await ledger(context);
 await context.setOffline(true);
 try{
  await region.getByRole('button',{name:'Новое обязательство'}).click();
  const form=region.getByRole('form',{name:'Редактор планировщика'});
  await form.locator('[name=title]').fill(title);
  await form.locator('[name=amount]').fill('50');
  await form.getByRole('button',{name:'Сохранить в очередь'}).click();
  await expect(page.getByText('Ожидает отправки',{exact:true})).toBeVisible();
  await page.close();
 }finally{await context.setOffline(false);}
 const onlinePage=await context.newPage();
 await onlinePage.goto('/');
 await expect(onlinePage.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
 await view(onlinePage,'settings');
 const card=onlinePage.locator('[data-settings-card="previous-device-data"]');
 await card.getByText('Восстановление данных',{exact:true}).click();
 await card.getByText('Проверить прежние зашифрованные операции',{exact:true}).click();
 await card.getByLabel('Прежняя парольная фраза',{exact:true}).fill(password);
 await card.getByRole('button',{name:'Прочитать прежние операции'}).click();
 await expect(card.getByText('Ожидающих операций: 1',{exact:true})).toBeVisible();
 expect((await ledger(context)).revision).toBe(before.revision);
 await card.getByRole('button',{name:'Сверить и отправить первую операцию'}).click();
 await expect(card.getByText('Ожидающих операций: 0',{exact:true})).toBeVisible({timeout:30000});
 const after=await ledger(context);
 expect(after.revision).toBe(before.revision+1);
 expect(after.entities.filter(x=>x.kind==='obligation'&&x.data.title===title)).toHaveLength(1);
 await card.locator('[data-action="retire-account-local"]').click();
 await onlinePage.locator('#confirmation-phrase').fill('УДАЛИТЬ');
 await onlinePage.locator('#confirm-yes').click();
 await expect(card).toHaveCount(0,{timeout:30000});
 expect((await ledger(context)).revision).toBe(after.revision);
 await onlinePage.reload();
 await expect(onlinePage.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await view(onlinePage,'obligations');
 await expect((await records(onlinePage)).getByText(title,{exact:true})).toBeVisible();
 await onlinePage.close();
});


test('#242 a second authenticated account gets its own online budget without owner credential',async({page,context,browser})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 const ownerSession=await context.request.post('/__e2e__/personal-session');
 expect(ownerSession.status()).toBe(200);
 const owner=(await ownerSession.json()).user;
 await page.goto('/');
 await expect(page.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
 const ownerState=await ledger(context);
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const secondSession=await other.request.post('/__e2e__/personal-session?new_account=true');
  expect(secondSession.status()).toBe(200);
  const actor=(await secondSession.json()).user;
  expect(actor.id).not.toBe(owner.id);
  const me=await other.request.get('/api/auth/email/me');
  expect((await me.json()).finance_planner_link_v1).toBe(true);
  const second=await other.newPage();
  await second.goto('/');
  await expect(second.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
  const before=await ledger(other);
  expect(before.profile_id).not.toBe(ownerState.profile_id);
  expect(before.entities).toEqual([]);
  expect((await other.request.get('/api/finance/v1/state',{headers:{'X-FH-Expected-Profile':ownerState.profile_id}})).status()).toBe(403);
  expect((await other.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN,'X-FH-Expected-Actor':owner.id},data:{}})).status()).toBe(403);
  await view(second,'obligations');
  const planner=await records(second);
  const title='Synthetic isolated account '+randomUUID();
  await planner.getByRole('button',{name:'Новое обязательство'}).click();
  const form=planner.getByRole('form',{name:'Редактор планировщика'});
  await form.locator('[name=title]').fill(title);
  await form.locator('[name=amount]').fill('100');
  await form.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(second.getByText('Операция подтверждена сервером.',{exact:true})).toBeVisible({timeout:30000});
  const after=await ledger(other);
  expect(after.entities.some(x=>x.kind==='obligation'&&x.data.title===title)).toBe(true);
  expect((await ledger(context)).entities).toEqual(ownerState.entities);
  await second.reload();
  await view(second,'obligations');
  await expect((await records(second)).getByText(title,{exact:true})).toBeVisible();
  await assertNoFinancialDatabase(second);
 }finally{await other.close();}
});


test('#244 XLSX import directly into the account, append and repeat without local storage',async({page,context,browser},testInfo)=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(180000);
 const importDay=new Date('2026-12-30T12:00:00Z');
 await page.clock.setFixedTime(importDay);
 const watch=await observe(context,page);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 const py=process.env.FH_E2E_PYTHON||(process.platform==='win32'?'py':'python3');
 const prefix=process.platform==='win32'&&!process.env.FH_E2E_PYTHON?['-3']:[];
 const file=testInfo.outputPath('account-budget.xlsx'),extra=testInfo.outputPath('account-budget-extra.xlsx'),reviewFile=testInfo.outputPath('account-budget-review.xlsx');
 for(const [path,args] of [[file,[]],[extra,['--extra']],[reviewFile,['--extra','--review']]])
  execFileSync(py,[...prefix,resolve('tests/e2e/make_xlsx.py'),path,'--with-loan',...args]);
 await page.goto('/');
 await expect(page.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
 const before=await ledger(context);
 expect(before.entities).toEqual([]);
 const preview=async filename=>{
  await view(page,'settings');
  await expect(page.locator('[data-settings-card="import"]')).toBeVisible();
  await page.locator('#main [data-action="excel-import"]').click();
  await page.locator('#excel-file').setInputFiles(filename);
  await expect(page.locator('#excel-import-dialog')).toBeVisible({timeout:30000});
  await expect(page.locator('#excel-import-dialog .eyebrow')).toHaveText('Бюджет аккаунта');
 };
 const cancel=()=>page.locator('#excel-import-dialog [data-action="cancel-excel-import"]').last().click();
 await preview(file);
 await expect(page.locator('#excel-import-summary')).toContainText('4 доходов и расходов, 1 кредитов');
 expect((await ledger(context)).revision).toBe(before.revision);
 await cancel();
 expect((await ledger(context)).entities).toEqual([]);
 await preview(file);
 await page.locator('#excel-import-confirm').click();
 await expect(page.locator('#excel-import-dialog')).not.toBeVisible({timeout:30000});
 await expect(page.locator('#toast')).toHaveText('Данные из Excel сохранены в аккаунте');
 const first=await ledger(context);
 expect(first.revision).toBe(before.revision+1);
 expect(first.entities.filter(e=>e.kind==='obligation').map(e=>e.data.title).sort())
  .toEqual(['Аванс','Зарплата','Интернет E2E','Продукты E2E'].sort());
 const loans=first.entities.filter(e=>e.kind==='loan');
 expect(loans).toHaveLength(1);
 expect(loans[0].data).toMatchObject({title:'Банк E2E - Кредит',opening_minor:10000000,
  payment_minor:500000,apr_basis_points:1200});
 expect(first.entities).toHaveLength(5);
 await assertNoFinancialDatabase(page);
 await expect(page.locator('[data-p3-receipt]')).toBeVisible();
 await preview(file);
 await expect(page.locator('[data-p3-receipt]')).toHaveCount(0);
 await expect(page.locator('#excel-import-summary')).toContainText('Пропущено повторов: 5');
 await expect(page.locator('#excel-import-confirm')).toBeDisabled();
 await cancel();
 expect((await ledger(context)).revision).toBe(first.revision);
 await preview(extra);
 await expect(page.locator('#excel-import-summary')).toContainText('1 доходов и расходов, 0 кредитов');
 await page.locator('#excel-import-confirm').click();
 await expect(page.locator('#excel-import-dialog')).not.toBeVisible({timeout:30000});
 await expect(page.locator('#toast')).toHaveText('Данные из Excel сохранены в аккаунте');
 const final=await ledger(context);
 expect(final.revision).toBe(first.revision+1);
 expect(final.entities).toHaveLength(6);
 for(const entity of first.entities)expect(final.entities.find(e=>e.id===entity.id)).toEqual(entity);
 expect(final.entities.find(e=>e.data.title==='Транспорт E2E')?.data).toMatchObject({amount_minor:90000,recurrence_unit:'month',recurrence_every:3});
 expect(final.entities.some(e=>['transaction','settlement','loan_payment'].includes(e.kind))).toBe(false);
 await preview(reviewFile);
 await expect(page.locator('#excel-import-confirm')).toHaveText('Подготовить предпросмотр');
 await page.locator('[data-excel-review-source="I6"] [data-field="action"]').selectOption('keep-note');
 const payment=page.locator('[data-excel-payment-source="I7"]');
 await payment.locator('[data-field="action"]').selectOption('paid');
 await expect(payment.locator('[data-field="amount"]')).toHaveValue('300.00');
 await payment.locator('[data-field="date"]').fill(await payment.locator('[data-field="date"]').getAttribute('max'));
 await page.locator('#excel-import-confirm').click();
 await expect(page.locator('#excel-import-confirm')).toHaveText('Добавить записи');
 expect((await ledger(context)).revision).toBe(final.revision);
 await page.locator('#excel-import-confirm').click();
 await expect(page.locator('#excel-import-dialog')).not.toBeVisible({timeout:30000});
 const reviewed=await ledger(context);
 expect(reviewed.entities.find(e=>e.data.title==='Годовой расход E2E')?.data).toMatchObject({amount_minor:0,note:expect.stringContaining('уже есть')});
 expect(reviewed.entities).toHaveLength(10);
 const partial=reviewed.entities.find(e=>e.data.title==='Частичная оплата E2E');
 expect(partial.data.amount_minor).toBe(120000);
 expect(reviewed.entities.find(e=>e.kind==='settlement')?.data).toMatchObject({obligation_id:partial.id,amount_minor:30000});
 expect(reviewed.entities.find(e=>e.data.title==='Карта E2E - кредитный лимит')?.data).toMatchObject({amount_minor:0,category:'Кредитные лимиты',note:expect.stringContaining('75000')});
 expect(reviewed.entities.some(e=>['transaction','loan_payment'].includes(e.kind))).toBe(false);
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const second=await other.newPage();
  await second.clock.setFixedTime(importDay);
  const secondWatch=await observe(other,second);
  await loginViaUi(second,actor.email);
  await view(second,'obligations');
  await expect((await records(second)).getByText('Транспорт E2E',{exact:true})).toBeVisible();
  await expect((await records(second)).getByText('Годовой расход E2E',{exact:true})).toBeVisible();
  expect((await ledger(other)).entities).toEqual(reviewed.entities);
  await second.getByText('Создать резерв',{exact:true}).click();
  const reserve=second.locator('details').filter({has:second.getByText('Создать резерв',{exact:true})});
  await reserve.getByRole('button',{name:'Подготовить резерв: Годовой расход E2E'}).click();
  await expect(reserve.getByLabel('Цель резерва, ₽')).toHaveValue('8400');
  await expect(reserve.getByLabel('Период резерва, месяцев')).toHaveValue('12');
  await expect(reserve.getByLabel('Фиксированный взнос, ₽')).toHaveValue('700');
  expect((await ledger(other)).revision).toBe(reviewed.revision);
  await view(second,'overview');
  await expect(second.getByRole('region',{name:'Бюджет по поступлениям'})).toBeVisible();
  await assertNoFinancialDatabase(second);
  secondWatch.assertClean();
 }finally{await other.close();}
 await assertNoFinancialDatabase(page);
 watch.assertClean();
});


test('#51 fresh email registration provisions only its own server budget and supports repeat login',async({page,context,browser})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 // Existing owner is a synthetic fixture; the new user must use the actual
 // registration and verification form, not the E2E session bootstrap route.
 const ownerSession=await context.request.post('/__e2e__/personal-session');
 expect(ownerSession.status()).toBe(200);
 const owner=(await ownerSession.json()).user;
 await page.goto('/');
 await expect(page.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
 const ownerState=await ledger(context);
 const other=await browser.newContext({baseURL:ORIGIN});
 try{
  const fresh=await other.newPage();
  const watch=await observe(other,fresh);
  const email='public-onboarding-'+randomUUID()+'@example.invalid';
  await fresh.goto('/account.html');
  await fresh.locator('[data-mode="register"]').click();
  await expect(fresh.locator('#auth-submit')).toBeEnabled();
  await fresh.locator('#email').fill(email);
  await fresh.locator('#auth-submit').click();
  await expect(fresh.locator('#auth-feedback')).toContainText('письмо');
  const unverified=await other.request.get('/api/auth/email/me');
  expect((await unverified.json()).authenticated).toBe(false);
  expect((await other.request.get('/api/finance/v1/state')).status()).toBe(401);
  // Only the external mail transport and CAPTCHA are synthetic in this fixture.
  const token=await mailToken(other.request,email,'verify');
  await fresh.goto('/account.html?e2e=verify#verify-email='+encodeURIComponent(token));
  await expect(fresh.locator('#auth-submit')).toBeEnabled();
  await fresh.locator('#password').fill(TEST_PASSWORD);
  await fresh.locator('#auth-submit').click();
  await expect(fresh).toHaveURL(ORIGIN+'/');
  await expect(fresh.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  await expect(fresh.getByText('Подтверждённый бюджет аккаунта.',{exact:true})).toBeVisible({timeout:30000});
  const me=(await (await other.request.get('/api/auth/email/me')).json());
  expect(me.authenticated).toBe(true);
  expect(me.user.email).toBe(email);
  expect(me.user.id).not.toBe(owner.id);
  const before=await ledger(other);
  expect(before.profile_id).not.toBe(ownerState.profile_id);
  expect(before.entities).toEqual([]);
  expect((await other.request.get('/api/finance/v1/state',{headers:{'X-FH-Expected-Profile':ownerState.profile_id}})).status()).toBe(403);
  expect((await other.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN,'X-FH-Expected-Actor':owner.id},data:{}})).status()).toBe(403);
  await view(fresh,'obligations');
  const planner=await records(fresh);
  const title='Synthetic public onboarding '+randomUUID();
  await planner.getByRole('button',{name:'Новое обязательство'}).click();
  const form=planner.getByRole('form',{name:'Редактор планировщика'});
  await form.locator('[name=title]').fill(title);
  await form.locator('[name=amount]').fill('100');
  await form.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(fresh.getByText('Операция подтверждена сервером.',{exact:true})).toBeVisible({timeout:30000});
  const saved=await ledger(other);
  expect(saved.entities.filter(x=>x.kind==='obligation'&&x.data.title===title)).toHaveLength(1);
  await assertNoFinancialDatabase(fresh);
  await logoutViaUi(fresh);
  expect((await (await other.request.get('/api/auth/email/me')).json()).authenticated).toBe(false);
  expect((await other.request.get('/api/finance/v1/state')).status()).toBe(401);
  await loginViaUi(fresh,email);
  await view(fresh,'obligations');
  await expect((await records(fresh)).getByText(title,{exact:true})).toBeVisible();
  expect((await ledger(other)).profile_id).toBe(before.profile_id);
  expect((await ledger(other)).entities).toEqual(saved.entities);
  expect((await ledger(context)).entities).toEqual(ownerState.entities);
  await assertNoFinancialDatabase(fresh);
  watch.assertClean();
 }finally{await other.close();}
});

test('#248 P1 account add is read-only until submit and remains accessible in both themes',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(120000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});
 const originalViewport=page.viewportSize();
 await view(page,'accounts-connected');
 for(const [suffix,amount] of [['A','100'],['B','0']]){
  const name='Synthetic P1 transfer '+suffix+' '+randomUUID();
  await page.getByRole('button',{name:/Новый счёт/}).click();
  const editor=page.getByRole('dialog');
  await editor.getByLabel('Название').fill(name);
  await editor.getByLabel(/Начальный остаток/).fill(amount);
  await editor.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByRole('heading',{name,exact:true})).toBeVisible({timeout:30000});
 }
 await view(page,'overview');
 const before=await ledger(context);
 for(const theme of ['light','dark']){
  if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
  await expect(page.locator('body')).toHaveAttribute('data-theme',theme);
  for(const width of [320,375,393,768,1280,1440]){
   await page.setViewportSize({width,height:852});
   await page.locator('#top-add').click();
   const quick=page.locator('.quick-entry');
   await expect(quick.getByLabel('Сумма в рублях')).toBeFocused();
   expect(await quick.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
   if(width===393||width===1440){
    const checks=await new AxeBuilder({page}).include('.quick-entry').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    expect(checks.violations).toEqual([]);
   }
   await quick.getByText('Дополнительно').click();
   const more=quick.getByRole('button',{name:'Другие действия и обязательства'});
   await more.scrollIntoViewIfNeeded();
   await expect.poll(()=>more.evaluate(button=>{
     const dialog=button.closest('dialog'),save=dialog.querySelector(':scope > .button-primary');
     const rect=button.getBoundingClientRect();
     return rect.bottom<=save.getBoundingClientRect().top+1 &&
       document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.closest('button')===button;
   }),{message:'Команда дополнительных действий должна быть доступна над кнопкой сохранения'}).toBe(true);
   if(width===768&&theme==='light')await page.screenshot({path:test.info().outputPath('quick-expanded.png')});
   await more.click();
   const dialog=page.locator('.p1-add-dialog');
   await expect(dialog).toBeVisible();
   await expect(dialog.locator('.p1-add-row')).toHaveCount(6);
   const overflow=await page.evaluate(()=>({scrollWidth:document.documentElement.scrollWidth,innerWidth,elements:[...document.querySelectorAll('body *')].filter(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.right>innerWidth+1;}).slice(0,10).map(el=>el.tagName+'.'+String(el.className).slice(0,80)+' [text='+String(el.textContent).trim().slice(0,40)+']')}));
   expect(overflow.scrollWidth,JSON.stringify({theme,width,...overflow})).toBeLessThanOrEqual(overflow.innerWidth+1);
   if(width===393||width===1440){
    const report=await new AxeBuilder({page}).include('.p1-add-dialog').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    expect(report.violations).toEqual([]);
   }
   await dialog.getByRole('button',{name:'Закрыть',exact:true}).click();
   await expect(dialog).toBeHidden();
  }
 }
 if(originalViewport)await page.setViewportSize(originalViewport);
 const choose=async(index)=>{
  await page.locator('#top-add').click();
  await page.locator('.quick-entry').getByText('Дополнительно').click();
  await page.getByText('Другие действия и обязательства').click();
  await page.locator('.p1-add-dialog .p1-add-row').nth(index).click();
 };
 for(const [index,direction] of [[0,'expense'],[1,'income']]){
  await choose(index);
  const cash=page.locator('details[open]').filter({has:page.getByText('Записать доход или расход',{exact:true})});
  await expect(cash.getByLabel('Направление')).toHaveValue(direction);
  await view(page,'overview');
 }
 await choose(2);
 const transfer=page.getByRole('dialog');
 await expect(transfer.getByRole('button',{name:'Подтвердить перевод'})).toBeVisible();
 await transfer.getByRole('button',{name:'Отмена'}).click();
 await view(page,'overview');
 for(const [index,direction,recurrence] of [[3,'expense','none'],[4,'income','month']]){
  await choose(index);
  const form=(await records(page)).getByRole('form',{name:'Редактор планировщика'});
  await expect(form.locator('[name=direction]')).toHaveValue(direction);
  await expect(form.locator('[name=recurrence]')).toHaveValue(recurrence);
  await form.getByRole('button',{name:'Отмена'}).click();
  await view(page,'overview');
 }
 await choose(5);
 const loan=(await records(page)).getByRole('form',{name:'Редактор планировщика'});
 await expect(loan.locator('[name=opening]')).toBeVisible();
 await loan.getByRole('button',{name:'Отмена'}).click();
 const after=await ledger(context);
 expect(after.revision).toBe(before.revision);
 expect(after.entities).toEqual(before.entities);
 await assertNoFinancialDatabase(page);
});

test('#251 compact forecast uses the confirmed checkpoint in the current revision',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(120000);
 expect((await context.request.post('/__e2e__/personal-session?new_account=true')).status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});
 await view(page,'accounts-connected');
 await page.getByRole('button',{name:/Новый счёт/}).click();
 const accountDialog=page.getByRole('dialog');
 const name='Synthetic P1 account '+randomUUID();
 await accountDialog.getByLabel('Название').fill(name);
 await accountDialog.getByLabel(/Начальный остаток/).fill('20000');
 await accountDialog.getByRole('button',{name:'Сохранить'}).click();
 await expect(page.getByRole('heading',{name,exact:true})).toBeVisible({timeout:30000});
 const before=await ledger(context);
 await view(page,'cashflow');
 const form=page.getByRole('form',{name:'Подтверждение начального остатка'});
 const date=await page.evaluate(()=>{const d=new Date();return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');});
 await form.getByLabel('Дата начального остатка').fill(date);
 await form.getByLabel(name+' · ₽').fill('20000');
 await form.getByLabel(/Я подтверждаю/).check();
 await form.getByRole('button',{name:'Сверить и рассчитать'}).click();
 await expect(form).toBeHidden();
 const plan=page.getByRole('region',{name:'Финансовое планирование'});
 await expect(plan).toBeVisible();
 await plan.getByText('Могу ли я это купить?', {exact:true}).click();
 await plan.getByLabel('Стоимость, ₽').fill('20000.01');
 await expect(plan.getByRole('status')).toContainText('Покупка создаст дефицит');
 await plan.getByLabel('Стоимость, ₽').fill('20000');
 await expect(plan.getByRole('status')).toContainText('По выбранным данным хватает');
 await plan.getByText('Финансовая подушка',{exact:true}).click();
 await expect(plan).toContainText('Не хватает полных месяцев');
 if(process.env.FH_P2_VISUAL){
   for(const width of [360,390,430,768,1280,1440,1920]){
     await page.setViewportSize({width,height:900});
     for(const theme of ['light','dark']){
       await page.evaluate(t=>{document.documentElement.dataset.theme=t;document.body.dataset.theme=t},theme);
       await plan.evaluate(el=>el.querySelectorAll('details').forEach(d=>d.open=true));
       await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
       await plan.screenshot({path:process.env.FH_P2_VISUAL+'/'+page.context().browser().browserType().name()+'-'+width+'-'+theme+'.png'});
     }
   }
 }
 await plan.getByLabel('Страховой остаток, ₽').fill('10');
 await plan.getByRole('button',{name:'Сохранить настройки бюджета'}).click();
 await expect(plan.getByRole('button',{name:'Сохранить настройки бюджета'})).toHaveCount(0);
 await expect(plan.getByLabel('Страховой остаток, ₽')).toHaveValue('10');
 await view(page,'overview');
 const forecast=page.getByRole('region',{name:'Прогноз',exact:true});
 await expect(forecast).toContainText('Будет доступно на');
 await expect(forecast).toContainText(/20\s*000/);
 await expect(forecast).not.toContainText('Прогноз пока недоступен');
 const after=await ledger(context);
 expect(after.revision).toBe(before.revision);
 expect(after.entities).toEqual(before.entities);
 await page.reload();
 // Saved planning inputs rebuild the projection from the verified server snapshot.
 await expect(forecast).toContainText('Будет доступно на');
 await expect(forecast).toContainText(/20\s*000/);
 expect((await ledger(context)).revision).toBe(before.revision);
 await assertNoFinancialDatabase(page);
});


test('#254 #255 #257 #276 #277 scoped template fills cash form and journal without automatic spending',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(120000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});
 await view(page,'accounts-connected');
 const name='Synthetic daily '+randomUUID().slice(0,8);
 await page.getByRole('button',{name:/Новый счёт/}).click();
 const editor=page.getByRole('dialog');
 await editor.getByLabel('Название').fill(name);
 await editor.getByLabel(/Начальный остаток/).fill('100');
 await editor.getByRole('button',{name:'Сохранить'}).click();
 await expect(page.getByRole('heading',{name,exact:true})).toBeVisible({timeout:30000});
 const before=await ledger(context);
 await page.getByText('Записать доход или расход',{exact:true}).click();
 const cash=page.locator('details').filter({has:page.getByText('Записать доход или расход',{exact:true})}).last();
 await cash.getByLabel('Счёт операции').selectOption({label:name});
 await cash.getByLabel('Сумма, ₽',{exact:true}).fill('12');
 await cash.getByText(/Дата и примечание/).click();
 await cash.getByLabel('Примечание',{exact:true}).fill('synthetic groceries');
 await cash.getByText('Шаблоны операций',{exact:true}).click();
 await cash.getByLabel('Название шаблона').fill('daily');
 await cash.getByText('Создать шаблон из формы',{exact:true}).click();
 await expect(cash.getByText('Применить',{exact:true})).toBeVisible();
 await cash.getByLabel('Сумма, ₽',{exact:true}).fill('');
 await cash.getByText('Применить',{exact:true}).click();
 await expect(cash.getByLabel('Сумма, ₽',{exact:true})).toHaveValue('12.00');
 expect((await ledger(context)).entities).toEqual(before.entities);
 await cash.getByText('Сохранить операцию',{exact:true}).click();
 await expect(cash.getByLabel('Сумма, ₽',{exact:true})).toHaveValue('');
 await page.getByRole('tab',{name:'Журнал'}).click();
 const journal=page.locator('details.daily').filter({hasText:'Журнал операций'});
 await journal.getByLabel('Поиск').fill('groceries');
 await expect(journal.locator('.daily-row')).toHaveCount(1);
 await journal.locator('.daily-row').click();
 await expect(journal.locator('article')).toContainText('synthetic groceries');
 await journal.getByText('К списку',{exact:true}).click();
 for(const theme of ['light','dark']){
  if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
  for(const width of [320,393,768,1440]){
   await page.setViewportSize({width,height:852});
   expect(await journal.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
  }
 }
 await journal.getByText('Фильтры и экспорт').click();
 await journal.getByLabel('Точная сумма, ₽').fill('12,01');
 await expect(journal.locator('.daily-row')).toHaveCount(0);
 await journal.getByLabel('Точная сумма, ₽').fill('12,00');
 await journal.getByLabel('От, ₽',{exact:true}).fill('12');
 await journal.getByLabel('До, ₽',{exact:true}).fill('11');
 await expect(journal.getByRole('alert')).toBeVisible();
 await journal.getByLabel('До, ₽',{exact:true}).fill('12');
 await expect(journal.locator('.daily-row')).toHaveCount(1);
 await journal.locator('.daily-row').click();
 await journal.getByRole('button',{name:'Исправить',exact:true}).click();
 await journal.getByLabel('Новая сумма, ₽').fill('1,01');
 await journal.getByText('Подтвердить исправление').click();
 await expect.poll(async()=> (await ledger(context)).entities.filter(e=>e.kind==='transaction').length).toBe(3);
 await expect(page.getByText('Операция подтверждена сервером.',{exact:true}).first()).toBeVisible();
 await journal.getByText('Сбросить фильтры').click();
 await journal.getByRole('combobox',{name:'История',exact:true}).selectOption({label:'Исправленные'});
 await expect(journal.locator('.daily-row')).toHaveCount(3);
 await assertNoFinancialDatabase(page);
});

test('#258 #259 #260 mapped plan, scope, cancellation and safe export',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 const {workbook}=await import('../../src/excel/workbook.mjs');
 const sheet=[['Название','Сумма','Тип','Дата','Категория','Повтор','Период'],['=Дом',1250.50,'Расход','03/04/26','Дом','Ежемесячно','Аванс']];
 const buffer=Buffer.from(await workbook({'Лист 1':[['Нет данных']],'План':sheet}).arrayBuffer());
 expect((await context.request.post('/__e2e__/personal-session?new_account=true')).status()).toBe(200);
 await page.goto('/');
 const open=async()=>{
  await view(page,'settings');
  const file=page.waitForEvent('filechooser');
  await page.locator('[data-action="map-excel"]').click();
  await (await file).setFiles({name:'plan.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer});
  const d=page.locator('.p3-dialog');
  await d.getByLabel('Лист',{exact:true}).selectOption('1');
  await d.getByText('Продолжить',{exact:true}).click();
  const selects=d.locator('.p3-grid select');
  for(const [i,n] of [1,2,3,4,5,6,7].entries())await selects.nth(i).selectOption(String(n));
  await d.getByText('Проверить строки').click();
  await expect(d.getByText(/Уточните дату/)).toBeVisible();
  await d.locator('details').getByLabel('Дата',{exact:true}).fill('2026-01-01');
  return d;
 };
 await expect(page.getByText('С чего начнём?',{exact:true})).toBeVisible();
 const d=await open();
 for(const theme of ['light','dark']){
  await page.evaluate(t=>document.body.dataset.theme=t,theme);
  for(const width of [320,393,768,1440]){
   await page.setViewportSize({width,height:852});
   expect(await d.evaluate(x=>x.scrollWidth<=x.clientWidth+1)).toBeTruthy();
   if(width===393||width===1440){
    const report=await new AxeBuilder({page}).include('.p3-dialog').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    expect(report.violations).toEqual([]);
   }
  }
 }
 await d.getByText('Отмена',{exact:true}).click();
 expect((await ledger(context)).entities).toEqual([]);
 await (await open()).getByText('Сверить с бюджетом').click();
 await expect(page.locator('#excel-import-dialog')).toBeVisible();
 await page.locator('#excel-import-confirm').click();
 await expect(page.locator('[data-p3-receipt]')).toBeVisible({timeout:30000});
 const state=await ledger(context);
 expect(state.entities).toHaveLength(1);
 expect(state.entities[0].data).toMatchObject({title:'=Дом',amount_minor:125050,direction:'expense'});
 const receipt=page.locator('[data-p3-receipt]');
 await expect(receipt.getByRole('button',{name:'Настроить прогноз'})).toBeVisible();
 await receipt.getByRole('button',{name:'Готово'}).click();
 await view(page,'accounts-connected');
 await page.getByText('Экспорт в Excel',{exact:true}).click();
 const panel=page.locator('.p3-panel').filter({hasText:'Скачать XLSX'});
 await panel.locator('input[type=date]').first().fill('2026-01-01');
 await panel.locator('input[type=date]').last().fill('2026-12-31');
 const download=page.waitForEvent('download');
 await panel.getByText('Скачать XLSX').click();
 const {readFileSync}=await import('node:fs');
 const content=readFileSync(await (await download).path()).toString();
 expect(content).toContain('=Дом');
 expect(content).toContain('<v>1250.5</v>');
 expect(content).not.toContain('<f>');
 expect(content).not.toContain(state.profile_id);
});

test('#261 confirmed category survives bank import and reload',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(90000);
 page.setDefaultTimeout(10000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 const id=randomUUID();
 for(const [action,payload] of [['account.create',{id:randomUUID(),name:'Основной',kind:'cash',currency:'RUB',opening_minor:50000}],['budget.category.create',{id,name:'Еда'}]]){
  const read=await context.request.get('/api/finance/v1/state');
  const snapshot=await read.json(),mutation=randomUUID();
  const response=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':snapshot.profile_id},data:{schema_version:2,client_mutation_id:mutation,base_revision:snapshot.revision,action,expected_entity_revisions:{},payload}});
  expect(response.status(),await response.text()).toBe(201);
 }
 await page.goto('/');
 await view(page,'bank-import');
 await page.getByText(/Правила категорий ·/).click();
 await page.getByText('Новое правило',{exact:true}).click();
 await page.getByLabel('Текст',{exact:true}).fill('Пекарня');
 await page.locator('.fh-bank-screen').getByRole('combobox',{name:'Категория',exact:true}).selectOption(id);
 await page.getByText('Сохранить правило').click();
 await expect(page.locator('.fh-bank-screen').getByText('Изменить',{exact:true})).toBeVisible();
 const csv={name:'statement.csv',mimeType:'text/csv',buffer:Buffer.from('Дата;Сумма;Описание;Счёт;Тип;ID\n07.11.2026;-100,50;Пекарня;Основной;;SYN-1\n')};
 await page.locator('.fh-bank-file input').setInputFiles(csv);
 await expect(page.locator('.fh-bank-table')).toContainText('Совпадение');
 const select=page.getByLabel(/Категория строки/);
 await select.selectOption('reject');
 await select.selectOption(id);
 const before=await ledger(context);
 expect(before.entities.some(e=>e.kind==='budget_assignment')).toBe(false);
 await page.locator('.fh-bank-submit').click();
 await expect(page.locator('.fh-bank-notice')).toContainText('Импорт подтверждён');
 await page.reload();
 const after=await ledger(context);
 expect(after.revision).toBe(before.revision+1);
 expect(after.entities.filter(e=>e.kind==='budget_assignment').map(e=>e.data.category_id)).toEqual([id]);
 expect(after.entities.find(e=>e.kind==='account').data.balance_minor).toBe(39950);
});

test('Desktop v1 keeps the active section isolated across repeated navigation',async({page,context},info)=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 const desktop=info.project.name==='chromium-desktop';
 if(desktop)await page.setViewportSize({width:2560,height:1440});
 expect((await context.request.post('/__e2e__/personal-session?new_account=true')).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 const main=page.locator('#offline-sync-main');
 const review=main.getByText('Сверка месяца',{exact:true});
 for(let i=0;i<3;i++){
  await view(page,'analytics');
  await expect(review).toHaveCount(1);
  await review.click();
  await expect(main.locator('details.daily input[type=month]').first()).toBeVisible();
  await view(page,'loans');
  await expect(main.locator('.credit-list')).toBeVisible();
  await expect(main.locator('.plan-section button[hidden]')).toBeHidden();
  await expect(review).toHaveCount(0);
 }
 await view(page,'accounts-connected');
 await expect(main.locator('.fh-accounts')).toBeVisible();
 await expect(main.locator('.plan-section,.reserve-actions')).toHaveCount(0);
 const group=page.locator('[data-nav-group=accounts]:visible');
 if(desktop)await expect(page.locator('.sidebar [data-nav-group=more] + .p1-nav-destinations')).toBeVisible();
 await expect(group).toHaveAttribute('data-action','show-journal');
 await group.click();
 await expect(main.locator('#account-journal[open]')).toBeVisible();
 await expect(main.locator('#account-journal > summary')).toBeFocused();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(0);
});

test('#272 #273 #274 #275 confirmed account review, batch and partial instalment',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 page.setDefaultTimeout(8000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 const now=new Date(await page.evaluate(()=>Date.now()));
 const month=now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0');
 const items=['Интернет','Телефон'].map(title=>['planner.obligation.create',{id:randomUUID(),title,direction:'expense',amount_minor:15000,starts_on:month+'-01',timezone:'UTC',recurrence_unit:'none',recurrence_every:1,category:null}]);
 for(const [action,payload] of [
   ['account.create',{id:randomUUID(),name:'Основной',kind:'cash',currency:'RUB',opening_minor:500000}],
   ['account.create',{id:randomUUID(),name:'Мелочь',kind:'cash',currency:'RUB',opening_minor:1}],
   ...items,
   ['planner.loan.create',{id:randomUUID(),title:'Автомобиль',opening_minor:100000,payment_minor:10000,apr_basis_points:900,term_months:12,due_day:15,as_of_date:month+'-01'}]
 ]){
  const read=await context.request.get('/api/finance/v1/state');
  const snapshot=await read.json(),mutation=randomUUID();
  const response=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':snapshot.profile_id},data:{schema_version:2,client_mutation_id:mutation,base_revision:snapshot.revision,action,expected_entity_revisions:{},payload}});
  expect(response.status(),await response.text()).toBe(201);
 }

 await page.goto('/');
 await view(page,'analytics');
 const review=page.locator('#offline-sync-main details.daily').filter({hasText:'Сверка месяца'}).first();
 await expect(page.locator('#offline-sync-main .fh-sync[data-current=true]')).toBeVisible();
 await review.locator('summary').first().press('Enter');
 const monthInput=review.locator('input[type=month]').first();
 const last=new Date(now.getFullYear(),now.getMonth()-1,1);
 await monthInput.fill(last.getFullYear()+'-'+String(last.getMonth()+1).padStart(2,'0'));
 const fact=review.getByLabel('Факт · Основной');
 await fact.fill('4999,99');
 await expect(review.getByText('Отметить как сверенный')).toBeDisabled();
 await fact.fill('5000');
 await review.getByText('Отметить как сверенный').click();
 await expect(review.getByText(/Сверено /)).toBeVisible();
 await view(page,'obligations');
 const center=page.locator('section.daily[aria-label="Платежи"]');
 await center.getByLabel(/Выбрать Интернет/).check();
 await center.getByLabel(/Выбрать Телефон/).check();
 await center.getByText('Проверить и оплатить').click();
 const confirm=center.locator('section[aria-label="Подтверждение оплаты"]');
 await confirm.getByRole('combobox').selectOption({label:'Мелочь'});
 await expect(confirm.getByText(/Не хватает/)).toBeVisible();
 await confirm.getByRole('button',{name:'Отмена'}).click();
 const before=await ledger(context);
 await center.getByText('Проверить и оплатить').click();
 await confirm.getByRole('combobox').selectOption({label:'Основной'});
 await confirm.getByRole('button',{name:/Оплатить/}).click();
 await expect.poll(async()=> (await ledger(context)).revision).toBe(before.revision+1);
 await expect(center.getByLabel(/Выбрать Интернет/)).toHaveCount(0);
 await center.getByText('Оплатить кредит').first().click();
 await confirm.getByRole('combobox').selectOption({label:'Основной'});
 await confirm.getByLabel('Сумма взноса, ₽').fill('40');
 await confirm.getByRole('button',{name:/Оплатить/}).click();
 await expect.poll(async()=> (await ledger(context)).revision).toBe(before.revision+2);
 await expect(confirm).toHaveCount(0);
 const after=await ledger(context);
 expect(after.entities.filter(e=>e.kind==='settlement')).toHaveLength(2);
 expect(after.entities.find(e=>e.kind==='account'&&e.data.name==='Основной').data.balance_minor).toBe(466000);
 await view(page,'analytics');
 await expect(page.locator('.fh-analytics')).toContainText('340,00 ₽');
 await review.locator('summary').first().press('Enter');
 await monthInput.fill(last.getFullYear()+'-'+String(last.getMonth()+1).padStart(2,'0'));
 await expect(review.getByText(/Сверено /)).toBeVisible();
 await expect(review.getByText(/Повторите сверку/)).toHaveCount(0);
});

test('P5 setup, overview preferences and contextual editor stay in one account',async({page,context},testInfo)=>{
 test.skip(!enabled,'requires account-only PostgreSQL');
 test.setTimeout(150000);
 page.setDefaultTimeout(12000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 await page.goto('/');
 const main=page.locator('#main'),budget=page.locator('#offline-sync-main');
 await main.getByText('Настроить вручную',{exact:true}).click();
 await budget.getByRole('button',{name:'Пропустить',exact:true}).click();
 await expect(main.getByText('Начните с первого счёта')).toBeVisible();
 await page.reload();
 await expect(main.getByText('Начните с первого счёта')).toBeVisible();
 await expect(main.getByText('С чего начнём?')).toHaveCount(0);
 await view(page,'accounts-connected');
 await budget.getByText('Продолжить настройку',{exact:true}).click();
 await budget.getByText('Завершить и открыть обзор').click();
 await expect(main.getByText('Начните с первого счёта')).toBeVisible();
 await view(page,'accounts-connected');
 await expect(budget.getByText('Экспорт в Excel',{exact:true})).toBeVisible();
 await expect(budget.getByText('Настроить вручную',{exact:true})).toHaveCount(0);
 await view(page,'settings');
 await main.getByText('Первоначальная настройка',{exact:true}).click();
 await expect(budget.getByText('Завершить и открыть обзор')).toBeVisible();
 await budget.getByText('Завершить и открыть обзор').click();
 await expect(main.getByText('Начните с первого счёта')).toBeVisible();
 const month=await page.evaluate(()=>{const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')});
 for(const title of ['Телефон','Связь']){const id=randomUUID(),mutation=randomUUID();
 const read=await context.request.get('/api/finance/v1/state');
 const snapshot=await read.json();
 const response=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':snapshot.profile_id},data:{schema_version:2,client_mutation_id:mutation,base_revision:snapshot.revision,action:'planner.obligation.create',expected_entity_revisions:{},payload:{id,title,direction:'expense',amount_minor:110000,starts_on:month+'-01',timezone:'UTC',recurrence_unit:'month',recurrence_every:1,category:null}}});
 expect(response.status(),await response.text()).toBe(201);}
 // Exercise the visibility preference with an actual loan. Empty loan details stay hidden.
 const loanRead=await context.request.get('/api/finance/v1/state');
 const loanState=await loanRead.json(),loanMutation=randomUUID();
 const createdLoan=await context.request.post('/api/finance/v2/commands',{
  headers:{Origin:ORIGIN,'If-Match':loanRead.headers().etag,'Idempotency-Key':loanMutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':loanState.profile_id},
  data:{schema_version:2,client_mutation_id:loanMutation,base_revision:loanState.revision,action:'planner.loan.create',expected_entity_revisions:{},
   payload:{id:randomUUID(),title:'Автомобиль',opening_minor:100000,payment_minor:10000,apr_basis_points:900,term_months:12,due_day:15,as_of_date:month+'-01'}}});
 expect(createdLoan.status(),await createdLoan.text()).toBe(201);
 const before=(await ledger(context)).revision;
 await page.reload();
 await main.getByText('Вид обзора',{exact:true}).click();
 const options=main.locator('.p5-options');
 const saveLayout=async()=>{
  await options.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(options.getByText('Сохранено',{exact:true})).toBeVisible();
 };
 await options.getByText('Расширенный',{exact:true}).click();
 await saveLayout();
 await expect(main.locator('.loan-spotlight')).toBeVisible();
 await main.getByLabel('Кредиты',{exact:true}).uncheck();
 await saveLayout();
 await page.reload();
 await expect(main.locator('.month-payments')).toBeVisible();
 await expect(main.locator('.loan-spotlight')).toHaveCount(0);
 await main.getByText('Вид обзора',{exact:true}).click();
 await main.getByText('Вернуть стандартный вид').click();
 await saveLayout();
 await expect(main.locator('.loan-spotlight')).toHaveCount(0);
 await options.getByText('Расширенный',{exact:true}).click();
 await options.getByText('Предпросмотр',{exact:true}).click();
 await expect(main.locator('.loan-spotlight')).toBeVisible();
 await main.getByText('Вид обзора',{exact:true}).click();
 for(const theme of ['light','dark'])for(const width of [360,390,430,768,1280,1440,1920]){
  await page.setViewportSize({width,height:900});
  await page.evaluate(t=>{document.body.dataset.theme=t;document.documentElement.dataset.theme=t},theme);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),theme+' '+width).toBe(true);
  if([390,1440,1920].includes(width))await page.screenshot({path:testInfo.outputPath('overview-'+theme+'-'+width+'.png'),fullPage:true,animations:'disabled'});
 }
 await view(page,'calendar');
 const day=main.locator('[data-action="select-day"][data-date="'+month+'-01"]');
 await day.click();
 await main.locator('.list-row').filter({hasText:'Телефон'}).locator('[data-action="edit-obligation"]').click();
 const form=budget.getByRole('form',{name:'Редактор планировщика'});
 await expect(form.locator('[name=title]')).toHaveValue('Телефон');
 await form.getByText('Отмена',{exact:true}).click();
 await budget.getByText('Вернуться в календарь').click();
 await expect(main.locator('.list-row').filter({hasText:'Телефон'}).locator('[data-action="edit-obligation"]')).toBeVisible();
 await view(page,'obligations');
 const edit=title=>budget.locator('.payment-line').filter({hasText:title}).locator('[data-action="edit-obligation"][data-date="'+month+'-01"]');
 await edit('Телефон').click();
 await expect(form.locator('[name=title]')).toHaveValue('Телефон');
 await form.locator('[name=title]').fill('Черновик');
 page.once('dialog',dialog=>dialog.dismiss());
 await edit('Связь').click();
 await expect(form.getByText(/Переход отменён/)).toBeVisible();
 await expect(form.locator('[name=title]')).toHaveValue('Черновик');
 page.once('dialog',dialog=>dialog.accept());
 await edit('Связь').click();
 await expect(form.locator('[name=title]')).toHaveValue('Связь');
 expect((await ledger(context)).revision).toBe(before);
});

test('P5 distinguishes a rejected command, a stale version and a lost acknowledgement', async ({page,context})=>{
 test.skip(!enabled,'requires account-only PostgreSQL');
 test.setTimeout(90000);
 await page.addInitScript(()=>{
  const actual=window.fetch.bind(window);
  window.__sends=0;
  window.fetch=async (input,init)=>{
   if(init?.method==='POST'&&new URL(typeof input==='string'?input:input.url,location.origin).pathname==='/api/finance/v2/commands'){
    window.__sends++;
    const mode=window.__mode;
    if(mode===412||mode===422)return new Response(JSON.stringify({code:mode===412?'stale_revision':'invalid_command'}),{status:mode,headers:{'Content-Type':'application/json'}});
    if(mode===503){
     const result=await actual(input,init);
     if(!result.ok)throw Error('Fixture command failed');
     return new Response('private-test-marker',{status:503});
    }
   }
   return actual(input,init);
  };
 });
 expect((await context.request.post('/__e2e__/personal-session?new_account=true')).status()).toBe(200);
 for(const [mode,label] of [[422,'Не удалось сохранить'],[412,'Данные изменены на другом устройстве'],[503,'Результат операции требует проверки']]){
  await page.goto('/');
  await view(page,'obligations');
  const section=await records(page);
  await section.getByRole('button',{name:'Новое обязательство'}).click();
  const form=section.getByRole('form',{name:'Редактор планировщика'});
  await form.locator('[name=title]').fill('Проверка ответа');
  await form.locator('[name=amount]').fill('105');
  await page.evaluate(m=>window.__mode=m,mode);
  await form.getByRole('button',{name:'Сохранить',exact:true}).click();
  const status=page.locator('.sync-status');
  await expect(status).toContainText(label);
  await expect(status).not.toContainText('Сохранено');
  await expect(page.locator('body')).not.toContainText('private-test-marker');
  await expect.poll(()=>page.evaluate(()=>window.__sends)).toBe(1);
  if(mode===503){
   await expect(page.getByRole('button',{name:'Проверить результат',exact:true})).toBeEnabled();
   const entries=(await ledger(context)).entities.filter(e=>e.kind==='obligation');
   expect(entries).toHaveLength(1);
   await page.evaluate(()=>window.__mode=null);
   await page.getByRole('button',{name:'Проверить результат',exact:true}).click();
   await expect(status.locator('strong')).toHaveText('Сохранено');
   await expect(form).toHaveCount(0);
   await expect(page.getByText(/Результат операции требует проверки/)).toHaveCount(0);
   expect((await ledger(context)).entities.filter(e=>e.kind==='obligation')).toHaveLength(1);
  }
 }

 await view(page,'accounts-connected');
 await page.getByRole('button',{name:/Новый счёт/}).click();
 const editor=page.getByRole('dialog');
 await editor.getByLabel('Название').fill('Кошелёк');
 await editor.getByLabel(/Начальный остаток/).fill('100');
 await editor.getByRole('button',{name:'Сохранить'}).click();
 await expect(page.getByRole('heading',{name:'Кошелёк',exact:true})).toBeVisible();
 await page.getByText('Записать доход или расход',{exact:true}).click();
 const cash=page.locator('details').filter({has:page.getByText('Записать доход или расход',{exact:true})}).last();
 await cash.getByLabel('Счёт операции').selectOption({label:'Кошелёк'});
 const amount=cash.getByLabel('Сумма, ₽',{exact:true});
 await amount.fill('12');
 await page.evaluate(()=>window.__mode=503);
 await cash.getByText('Сохранить операцию',{exact:true}).click();
 const check=page.getByRole('button',{name:'Проверить результат',exact:true});
 await expect(check).toBeEnabled();
 await expect(amount).toHaveValue('12');
 await page.evaluate(()=>window.__mode=null);
 await check.click();
 await expect(amount).toHaveValue('');
 expect((await ledger(context)).entities.filter(e=>e.kind==='transaction'&&e.data.kind==='expense')).toHaveLength(1);
});

test('P2 cross-check transfer and plan',async({page,context})=>{
 test.skip(!enabled,'requires PostgreSQL');test.setTimeout(80000)
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);

 const day=async n=>page.evaluate(n=>{const d=new Date();d.setDate(d.getDate()+n);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')},n)
 const card=randomUUID(),bank=randomUUID()
 for(const [action,payload] of [
 ['account.create',{id:card,name:'Карта',kind:'card',currency:'RUB',opening_minor:300000}],
 ['account.create',{id:bank,name:'Банк',kind:'bank',currency:'RUB',opening_minor:9700000}],
 ...[['Аренда','expense',1,1500000],['Зарплата','income',14,7000000]].map(([title,direction,n,amount_minor])=>['planner.obligation.create',{id:randomUUID(),title,direction,amount_minor,starts_on:n,timezone:'UTC',recurrence_unit:'none',recurrence_every:1,category:null}])
 ]){
 if(payload.starts_on)payload.starts_on=await day(payload.starts_on)
  const read=await context.request.get('/api/finance/v1/state');
  const snapshot=await read.json(),mutation=randomUUID();
  const response=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':snapshot.profile_id},data:{schema_version:2,client_mutation_id:mutation,base_revision:snapshot.revision,action,expected_entity_revisions:{},payload}});
  expect(response.status(),await response.text()).toBe(201);
 }


 await page.goto('/')
 await view(page,'cashflow')
 const form=page.getByRole('form',{name:'Подтверждение начального остатка'})
 await form.getByLabel('Дата начального остатка').fill(await day(0))
 await form.getByLabel('Карта · ₽').fill('3000')
 await form.getByLabel('Банк · ₽').fill('97000')
 await form.getByLabel(/Я подтверждаю/).check()
 await form.getByRole('button',{name:'Сверить и рассчитать'}).click()
 const plan=page.locator('.fh-plan')
 await plan.getByLabel('Страховой остаток, ₽').fill('10000')
 await plan.getByRole('combobox',{name:'Аренда'}).selectOption(card)
 await plan.getByRole('combobox',{name:'Зарплата'}).selectOption(bank)
 await plan.getByRole('checkbox',{name:'Зарплата'}).check()
 await plan.getByRole('button',{name:/Сохранить настройки/}).click()
 await expect(plan.getByText('Подготовить перевод · Банк')).toBeEnabled()
 await view(page,'overview')
 await expect(page.getByRole('region',{name:'Прогноз',exact:true}).getByText('Можно потратить до дохода')).toBeVisible()
 await expect(page.getByRole('region',{name:'Прогноз',exact:true})).toContainText(/75\s*000/)
 const assistant=page.locator('.fh-assistant')
 await expect(assistant).toContainText('Осталось сегодня')
 const summary=assistant.locator('.day-summary > summary')
 await summary.click()
 await expect(assistant.getByText('Лимит на завтра')).toBeVisible()
 await expect.poll(()=>page.evaluate(()=>{
  const day=document.querySelector('.day-summary[open]')?.getBoundingClientRect()
  const until=document.querySelector('.until-income')?.getBoundingClientRect()
  return day && until && until.top>=day.bottom
 })).toBe(true)
 await summary.click()
 const revisionBeforePreview=(await ledger(context)).revision
 const graph=page.getByRole('slider',{name:'Доступно по дням'})
 await expect(graph).toHaveAttribute('aria-valuetext',/Сегодня · факт/)
 await graph.press('End')
 await expect(graph).toHaveAttribute('aria-valuetext',/до зачисления/)
 await expect(page.locator('.balance-data')).toContainText('До зачисления')
 await assistant.getByRole('button',{name:'Проверить покупку'}).click()
 await assistant.locator('dialog input').first().fill('95000')
 await expect(assistant.locator('dialog h3')).toHaveText(/\d+ .+ не хватит 10\s?000 ₽/)
 await assistant.getByRole('button',{name:'Закрыть'}).click()
 await assistant.getByRole('button',{name:'Все события'}).click()
 await expect(assistant.locator('dialog')).toContainText('Аренда')
 await assistant.getByRole('button',{name:'Закрыть'}).click()
 expect((await ledger(context)).revision).toBe(revisionBeforePreview)
 await page.getByRole('region',{name:'Прогноз',exact:true}).getByText('Проверить покупку',{exact:true}).click()
 await expect(plan.getByLabel('Стоимость, ₽')).toBeVisible()
 const pre=await ledger(context)
 await plan.getByText('Подготовить перевод · Банк').click()
 expect((await ledger(context)).revision).toBe(pre.revision)
 await plan.getByText('Подтвердить перевод',{exact:true}).click()
 await expect.poll(async()=>(await ledger(context)).revision).toBe(pre.revision+1)
 const post=await ledger(context)
 expect(post.entities.find(e=>e.id===card).data.balance_minor).toBe(1500000)
 expect(post.entities.find(e=>e.id===bank).data.balance_minor).toBe(8500000)
})

test('#284 FH/2 workbook: authenticated download and unchanged reimport',async({page,context},info)=>{
 test.skip(!enabled||process.env.FH_E2E_ACCOUNT_RESET!=='yes','requires disposable account and PostgreSQL');
 test.setTimeout(120000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});
 await view(page,'accounts-connected');
 const workbook=page.locator('fieldset.fh-auto').filter({hasText:'Редактируемый бюджет'});
 await expect(workbook).toBeVisible();
 const before=await ledger(context);
 const [download]=await Promise.all([page.waitForEvent('download',{timeout:20000}),workbook.getByRole('button',{name:'Скачать для редактирования',exact:true}).click()]);
 const path=info.outputPath('fh2.xlsx');
 await download.saveAs(path);
 await view(page,'settings');
 const chooser=page.waitForEvent('filechooser');
 await page.getByRole('button',{name:'Загрузить файл',exact:true}).click();
 await (await chooser).setFiles(path);
 await expect(workbook.getByText('Что изменилось · FH/2')).toBeVisible({timeout:30000});
 await expect(workbook.getByRole('button',{name:'Проверить выбор · 0'})).toBeDisabled();
 for(const width of [360,390,430,768,1280,1440,1920]){
   await page.setViewportSize({width,height:900});
   await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
 }
 await workbook.getByRole('button',{name:'Отменить'}).click();
 const after=await ledger(context);
 expect(after.revision).toBe(before.revision);
 expect(after.entities).toEqual(before.entities);
});

test('P4 account analytics, budgets and portfolio are read-only at one revision', async ({
  page,
  context,
}) => {
  test.skip(!enabled, 'Requires isolated PostgreSQL account fixture');
  expect((await context.request.post('/__e2e__/personal-session?new_account=true')).status()).toBe(
    200,
  );
  const session = await context.request.post('/api/auth/email/finance/session', {
    headers: { Origin: ORIGIN },
    data: {},
  });
  expect(session.status()).toBe(200);
  await page.goto('/');
  await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  await expect(page.locator('#top-add')).toBeEnabled({ timeout: 30000 });
  const revision = (await ledger(context)).revision;
  expect(Number.isSafeInteger(revision)).toBe(true);
  const main = page.locator('#offline-sync-main');
  await view(page, 'analytics');
  await expect(main.getByRole('heading', { name: 'Чистый капитал', exact: true })).toBeVisible();
  await main.getByText('Расшифровка расходов и графики', { exact: true }).click();
  await expect(
    main.getByRole('heading', { name: 'Изменение расходов', exact: true }),
  ).toBeVisible();
  await main.getByText('История капитала и долга', { exact: true }).click();
  await main.getByRole('combobox',{name:'Глубина истории капитала'}).selectOption('6');
  await expect(main.getByRole('combobox',{name:'Глубина истории капитала'})).toHaveValue('6');
  await main.getByText('Имущество и другие долги', { exact: false }).click();
  const asset = main.locator('.fh-condition input[name="name"]');
  await asset.fill('Synthetic valuation draft');
  const reload = page.waitForResponse(r => r.url().includes('/api/finance/v2/daily') && r.request().method()==='GET');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  expect((await reload).ok()).toBeTruthy();
  await expect(asset).toHaveValue('Synthetic valuation draft');
  await view(page, 'budgets');
  await expect(main.getByRole('heading', { name: 'Прогноз до конца месяца' })).toBeVisible();
  await view(page, 'loans');
  await expect(
    main.getByRole('heading', { name: 'Сравнение стратегий', exact: true }),
  ).toBeVisible();
  expect((await ledger(context)).revision).toBe(revision);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

test('#309 P3 quick expense and undo',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(120000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});

 await view(page,'accounts-connected');
 for(const [suffix,amount] of [['A','1000']]){
  const name='Synthetic P1 transfer '+suffix+' '+randomUUID();
  await page.getByRole('button',{name:/Новый счёт/}).click();
  const editor=page.getByRole('dialog');
  await editor.getByLabel('Название').fill(name);
  await editor.getByLabel(/Начальный остаток/).fill(amount);
  await editor.getByRole('button',{name:'Сохранить'}).click();
  await expect(page.getByRole('heading',{name,exact:true})).toBeVisible({timeout:30000});
 }
 await view(page,'overview');
 const before=await ledger(context);
 for(const group of ['accounts','planning','analytics','more','overview']){
  await page.locator('[data-nav-group="'+group+'"]:visible').click();
  const opener=page.locator('#top-add');
  await expect(opener).toBeVisible();
  await opener.click();
  const quick=page.locator('.quick-entry');
  await expect(quick.getByLabel('Сумма в рублях')).toBeFocused();
  await quick.getByRole('button',{name:'Закрыть'}).click();
 }
 expect((await ledger(context)).revision).toBe(before.revision);
 await page.locator('#top-add').click();
 const form=page.locator('.quick-entry');
 const value=form.getByLabel('Сумма в рублях');
 await value.fill('100/0');
 await expect(form.getByText('Нельзя делить на ноль')).toBeVisible();
 await value.fill('1000/4');
 if(process.env.FH_P3_SHOTS)await page.screenshot({path:resolve(process.env.FH_P3_SHOTS,'expense-'+page.viewportSize().width+'.png')});
 await form.getByRole('button',{name:'Сохранить расход'}).click();
 await expect(page.locator('.quick-notice')).toContainText('Сохранено');
 await page.locator('.quick-notice button').click();
 await expect(page.locator('.quick-notice')).toContainText('Действие отменено');
 await expect.poll(async()=> (await ledger(context)).revision).toBe(before.revision+2);
 await page.locator('#top-add').click();
 await form.getByRole('button',{name:'Доход',exact:true}).click();
 await value.fill('100+20');
 await form.getByText('Дополнительно').click();
 await form.getByLabel('Комментарий').fill('P3-income');
 await form.getByLabel('Название шаблона').fill('P3-favorite');
 await form.getByRole('button',{name:'Сохранить в избранное'}).click();
 await expect(form.getByText('Шаблон сохранён. Операция не проведена.')).toBeVisible();
 expect((await ledger(context)).revision).toBe(before.revision+2);
 await form.getByRole('button',{name:'Закрыть'}).click();
 await page.locator('#top-add').click();
 await form.getByText('Дополнительно').click();
 const favorite=form.getByRole('button',{name:/☆ P3-favorite/});
 await favorite.scrollIntoViewIfNeeded();
 await expect.poll(()=>favorite.evaluate(button=>button.getBoundingClientRect().bottom<=
   button.closest('dialog').querySelector(':scope > .button-primary').getBoundingClientRect().top+1)).toBe(true);
 await favorite.click();
 await expect(value).toHaveValue('120');
 // Simulate response loss after the real server commits, including under a controlling SW.
 await page.evaluate(()=>{
  const original=window.fetch;
  window.fetch=async(...args)=>{
   const response=await original(...args);
   if(response.ok&&response.url.endsWith('/api/finance/v2/automation')&&JSON.parse(args[1]?.body||'{}').action==='quickSave'){
    window.fetch=original;
    throw new TypeError('Synthetic response loss');
   }
   return response;
  };
 });
 await form.getByRole('button',{name:'Сохранить доход'}).click();
 await expect(form.getByRole('alert')).toBeVisible();
 await expect(value).toHaveValue('120');
 await expect(value).toBeDisabled();
 const committed=await ledger(context);
 expect(committed.revision).toBe(before.revision+3);
 await form.getByRole('button',{name:'Повторить запрос',exact:true}).click();
 await expect(form).toHaveCount(0);
 await expect.poll(async()=> (await ledger(context)).revision).toBe(before.revision+3);
 expect((await ledger(context)).entities).toEqual(committed.entities);
 await page.locator('.repeat-entry').click();
 const repeat=page.getByRole('dialog',{name:'Повторить операцию'});
 await expect(repeat.locator('.recent-item')).toHaveCount(1);
 const size=page.viewportSize();
 await page.setViewportSize({width:size.width>900?393:1280,height:852});
 await expect(repeat).toBeVisible();
 await repeat.getByRole('button',{name:/P3-income/}).click();
 await expect(value).toHaveValue('120');
 await form.getByRole('button',{name:'Закрыть'}).click();
 await page.setViewportSize(size);
 expect((await ledger(context)).revision).toBe(before.revision+3);
 await page.locator('[data-nav-group=accounts]:visible').click();
 const header=page.locator('#account-journal > summary');
 await expect(header).toBeFocused();
 await expect(page.locator('#account-journal .journal-totals')).toBeVisible();
 await expect.poll(()=>header.evaluate(el=>{
  const bounds=el.getBoundingClientRect();
  const toolbar=document.querySelector('.toolbar').getBoundingClientRect();
  return bounds.top>=toolbar.bottom && bounds.bottom<=innerHeight &&
   el.contains(document.elementFromPoint(bounds.left+bounds.width/2,bounds.top+bounds.height/2));
 })).toBe(true);
 await view(page,'overview');
 await view(page,'accounts-connected');
 await page.getByRole('tab',{name:'Журнал'}).click();
 const journal=page.locator('#account-journal');
 await expect(journal).toBeVisible();
 await journal.getByLabel('Поиск').fill('P3-income');
 await journal.locator('.daily-row').click();
 await journal.getByRole('button',{name:'Повторить',exact:true}).click();
 await expect(value).toHaveValue('120');
 await form.getByRole('button',{name:'Закрыть'}).click();
 await journal.getByRole('button',{name:'В избранное',exact:true}).click();
 await expect(form.getByRole('button',{name:'Сохранить доход'})).toHaveCount(0);
 await expect(form.getByRole('button',{name:'Сохранить в избранное'})).toBeVisible();
 await form.getByRole('button',{name:'Закрыть'}).click();
 await journal.getByRole('button',{name:'Изменить',exact:true}).click();
 await value.fill('150');
 await form.getByRole('button',{name:'Сохранить изменения'}).click();
 await expect(page.locator('.quick-notice')).toContainText('Изменения сохранены');
 await expect(journal.getByLabel('Поиск')).toHaveValue('P3-income');
 await page.locator('.quick-notice button').click();
 await expect(page.locator('.quick-notice')).toContainText('Действие отменено');
 await assertNoFinancialDatabase(page);
});

test('P6 FH/2 preview, commit, receipt and safe undo',async({page,context},info)=>{
 test.skip(!enabled||process.env.FH_E2E_ACCOUNT_RESET!=='yes','requires disposable account and PostgreSQL');
 test.setTimeout(120000);
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);

 const {user:actor}=await session.json();
 const action='account.create',payload={id:randomUUID(),name:'P6 Card',kind:'bank',currency:'RUB',opening_minor:100000};
  const read=await context.request.get('/api/finance/v1/state');
  const snapshot=await read.json(),mutation=randomUUID();
  const response=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':snapshot.profile_id},data:{schema_version:2,client_mutation_id:mutation,base_revision:snapshot.revision,action,expected_entity_revisions:{},payload}});
  expect(response.status(),await response.text()).toBe(201);
 await page.goto('/');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});
 await view(page,'accounts-connected');
 const workbook=page.locator('fieldset.fh-auto').filter({hasText:'Редактируемый бюджет'});
 await expect(workbook).toBeVisible();
 const before=await ledger(context);
 const [download]=await Promise.all([page.waitForEvent('download',{timeout:20000}),workbook.getByRole('button',{name:'Скачать для редактирования',exact:true}).click()]);
 const path=info.outputPath('fh2.xlsx');
 await download.saveAs(path);

 const [py,...prefix]=(process.env.FH_E2E_PYTHON||'python3').split(' ');
 const day=await page.evaluate(()=>{const d=new Date();return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')});
 execFileSync(py,[...prefix,'-X','utf8','-c',`import sys
from openpyxl import load_workbook
p=sys.argv[1]
w=load_workbook(p)
w["Операции"].append([sys.argv[2],"Расход","P6 Card",-399.01,None,"P6"])
w.save(p)`,path,day]);
 await workbook.locator('input[type=file]').setInputFiles(path);
 await expect(workbook.getByText('Влияние выбранных строк')).toBeVisible({timeout:30000});
 await expect(workbook.getByText(/Остаток .*600,99/)).toBeVisible();
 for(const width of [320,375,393,768,1280,1440]){
   await page.setViewportSize({width,height:900});
   await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
   if(width===393||width===1440)await workbook.screenshot({path:info.outputPath('preview-'+width+'.png')});
 }
 expect((await ledger(context)).revision).toBe(before.revision);
 const unchanged=workbook.getByRole('checkbox',{name:'Показать строки без изменений'});
 await unchanged.check();
 await expect(workbook).not.toContainText('100000');
 await page.getByRole('button',{name:'Скрыть суммы'}).first().click();
 await expect(workbook).not.toContainText('600,99');
 await expect(workbook).not.toContainText('399,01');
 await expect(workbook).not.toContainText('000,00');
 await page.getByRole('button',{name:'Показать суммы'}).first().click();
 await unchanged.uncheck();
 await workbook.getByRole('button',{name:'Проверить выбор · 1'}).click();
 await workbook.getByRole('button',{name:'Применить выбранные'}).click();
 const balance=async()=> (await ledger(context)).entities.find(e=>e.id===payload.id).data.balance_minor;
 await expect.poll(balance).toBe(60099);
 await page.reload();await view(page,'accounts-connected');
 const history=page.locator('fieldset.fh-auto').filter({hasText:'История импортов'});
 await history.getByText('Показать историю').click();
 await history.locator('summary').first().click();
 await history.getByText(/Проверить отмену/).click();
 await expect(history.getByText('Отмена всей загрузки')).toBeVisible();
 await history.screenshot({path:info.outputPath('undo.png')});
 await history.getByText('Подтвердить отмену всей загрузки').click();
 await expect.poll(balance).toBe(100000);
});

test('overdue payments are compact, private and keyboard accessible',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 const watch=await observe(context,page);
 await page.clock.setFixedTime(new Date('2026-12-22T12:00:00Z'));
 const session=await context.request.post('/__e2e__/personal-session?new_account=true');
 expect(session.status()).toBe(200);
 const actor=(await session.json()).user;
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 for(const [title,day,amount_minor] of [['Аренда мастерской','01',3000000],['Электричество','13',10021],['Транспорт','22',50000]]){
  const read=await context.request.get('/api/finance/v1/state');
  const snapshot=await read.json(),mutation=randomUUID();
  const payload={id:randomUUID(),title,direction:'expense',amount_minor,starts_on:'2026-12-'+day,timezone:'UTC',recurrence_unit:'none',recurrence_every:1,category:null};
  const response=await context.request.post('/api/finance/v2/commands',{headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor.id,'X-FH-Expected-Profile':snapshot.profile_id},data:{schema_version:2,client_mutation_id:mutation,base_revision:snapshot.revision,action:'planner.obligation.create',expected_entity_revisions:{},payload}});
  expect(response.status(),await response.text()).toBe(201);
 }
 const before=await ledger(context);
 await page.goto('/');
 const details=page.locator('.overdue-payments'),summary=details.locator('summary');
 async function checkFoldedHeight(){
  // Wait for the overview's entrance translation to finish. Fractional
  // viewport coordinates during vf-appear can turn 44px into 43.99997px.
  await expect(page.locator('.fh-situation').filter({has:details})).toHaveCSS('translate','none');
  const height=await details.evaluate(el=>el.getBoundingClientRect().height);
  expect(height).toBeGreaterThanOrEqual(44);
  expect(height).toBeLessThanOrEqual(72);
 }
 await expect(summary).toBeVisible();
 await expect(details).toHaveJSProperty('open',false);
 await expect(summary.locator('.overdue-count')).toHaveText('2');
 await expect(summary.locator('strong')).toHaveText('30 100,21 ₽');
 await expect(details.locator('ul')).toBeHidden();
 await checkFoldedHeight();
 await expect(page.locator('.fh-top')).toContainText('Транспорт');
 await expect(page.locator('.fh-top')).not.toContainText('Аренда');
 await summary.click();
 await expect(details.locator('li')).toHaveCount(2);
 await expect(details.locator('li').first()).toContainText('Аренда мастерской');
 await expect(details.locator('li').last()).toContainText('100,21 ₽');
 await page.getByRole('button',{name:'Скрыть суммы'}).click();
 await expect(details).not.toContainText('₽');
 await page.getByRole('button',{name:'Показать суммы'}).click();
 await expect(summary.locator('strong')).toHaveText('30 100,21 ₽');
 await summary.press('Enter');
 await expect(details).toHaveJSProperty('open',false);
 await page.setViewportSize({width:320,height:680});
 await checkFoldedHeight();
 await summary.click();
 await expect(details.locator('ul')).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
 await details.getByRole('button',{name:'Все платежи'}).click();
 await expect(page.getByRole('region',{name:'Платежи',exact:true})).toBeVisible();
 expect((await ledger(context)).revision).toBe(before.revision);
 watch.assertClean();
});

test('desktop shows the month plan first, with funds, payments and activity in one viewport', async ({
  context,
  page,
}) => {
  test.skip(!enabled, 'requires account-only PostgreSQL');
  const watch = await observe(context, page);
  await page.clock.setFixedTime(new Date('2026-12-22T12:00:00Z'));
  const session = await context.request.post('/__e2e__/personal-session?new_account=true');
  expect(session.status()).toBe(200);
  const { user } = await session.json();
  const auth = await context.request.post('/api/auth/email/finance/session', {
    headers: { Origin: ORIGIN },
    data: {},
  });
  expect(auth.status()).toBe(200);
  const card = randomUUID();
  async function create(action, payload, parents = []) {
    const read = await context.request.get('/api/finance/v1/state');
    const state = await read.json();
    const mutation = randomUUID();
    const response = await context.request.post('/api/finance/v2/commands', {
      headers: {
        Origin: ORIGIN,
        'If-Match': read.headers().etag,
        'Idempotency-Key': mutation,
        'X-FH-Offline-Sync': '1',
        'X-FH-Expected-Actor': user.id,
        'X-FH-Expected-Profile': state.profile_id,
      },
      data: {
        schema_version: 2,
        client_mutation_id: mutation,
        base_revision: state.revision,
        action,
        payload,
        expected_entity_revisions: Object.fromEntries(
          parents.map((id) => [id, state.entities.find((item) => item.id === id).entity_revision]),
        ),
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }
  await create('account.create', {
    id: card,
    name: 'Карта',
    kind: 'card',
    currency: 'RUB',
    opening_minor: 15000000,
  });
  for (const [title, day] of [
    ['Аренда', '15'],
    ['Интернет', '24'],
  ]) {
    await create('planner.obligation.create', {
      id: randomUUID(),
      title,
      direction: 'expense',
      amount_minor: 120000,
      starts_on: '2026-12-' + day,
      timezone: 'UTC',
      recurrence_unit: 'none',
      recurrence_every: 1,
      category: null,
    });
  }
  await create(
    'transaction.record',
    {
      id: randomUUID(),
      account_id: card,
      kind: 'expense',
      signed_minor: -54000,
      occurred_on: '2026-12-21',
      note: 'Кофейня',
    },
    [card],
  );

  // A positive second category preserves the comparison chart and its privacy fallback.
  const second=randomUUID(),category=randomUUID();
  await create('budget.category.create',{id:category,name:'Связь'});
  await create('transaction.record',{id:second,account_id:card,kind:'expense',signed_minor:-24000,occurred_on:'2026-12-20',note:'Телефон'},[card]);
  await create('budget.category.assign',{transaction_id:second,category_id:category},[second]);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/');
  const plan = page.getByRole('region', { name: 'План месяца и доходы' });
  const funds = page.locator('.current-funds');
  const payments = page.locator('.fh-top');
  const spending = page.locator('.month-spending');
  const recent = page.locator('.latest-activity');
  await expect(payments).toContainText('Интернет');
  await expect(recent).toContainText('Кофейня');
  await expect(spending).toBeVisible();
  const checkWidth = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      page.viewportSize().width + 1,
    );
  };
  for (const [width, height] of [
    [1920, 1080],
    [2560, 1440],
  ]) {
    await page.setViewportSize({ width, height });
    for (const block of [plan, funds, payments, spending, recent])
      await expect(block).toBeInViewport({ ratio: 0.99 });
    const [rail, month, balance, bills, expenses, activity] = await Promise.all(
      [page.locator('.sidebar'), plan, funds, payments, spending, recent].map((item) =>
        item.boundingBox(),
      ),
    );
    expect(month.y + month.height).toBeLessThanOrEqual(balance.y);
    expect(month.x - rail.x - rail.width).toBeLessThanOrEqual(40);
    expect(width - month.x - month.width).toBeLessThanOrEqual(40);
    const totals=page.locator('.month-payments');
    await expect(totals).toBeInViewport({ratio:0.99});
    const monthly=await totals.boundingBox();
    expect(bills.x).toBeLessThan(monthly.x);
    expect(monthly.x).toBeLessThan(expenses.x);
    expect(Math.abs(monthly.y-bills.y)).toBeLessThan(2);
    expect(Math.abs(expenses.x-activity.x)).toBeLessThan(2);
    expect(Math.abs(bills.y - expenses.y)).toBeLessThan(2);
    expect(activity.y).toBeGreaterThanOrEqual(expenses.y+expenses.height);
    await checkWidth();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: 'Скрыть суммы' }).click();
  await expect(spending.locator('.wheel')).toBeHidden();
  await expect(funds).not.toContainText('₽');
  await expect(spending.locator('.wheel-legend')).toBeVisible();
  const legend = await spending.locator('.wheel-legend').boundingBox();
  const chart = await spending.locator('.distribution').boundingBox();
  expect(Math.abs(chart.width - legend.width)).toBeLessThan(2);
  await page.getByRole('button', { name: 'Показать суммы' }).click();
  await expect(spending.locator('.wheel')).toBeVisible();

  const overdue = page.locator('.overdue-payments');
  await overdue.locator('summary').press('Enter');
  await expect(overdue.locator('ul')).toBeVisible();
  for (const width of [901, 900, 393, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(async () => (await plan.boundingBox()).y < (await funds.boundingBox()).y)
      .toBe(width > 900);
    await expect(overdue.locator('ul')).toBeVisible();
    await expect(recent).toHaveCount(1);
    await checkWidth();
  }
  await overdue.locator('summary').press('Enter');
  await expect(overdue.locator('ul')).toBeHidden();
  watch.assertClean();
});

test('overview keeps scroll, disclosures and unsaved layout on verified tab return', async ({
  page,
  context,
}) => {
  test.skip(!enabled, 'requires account-only PostgreSQL');
  const watch = await observe(context, page);
  await page.clock.setFixedTime(new Date('2026-12-22T12:00:00Z'));
  const session = await context.request.post('/__e2e__/personal-session?new_account=true');
  expect(session.status()).toBe(200);
  const actor = (await session.json()).user;
  expect(
    (
      await context.request.post('/api/auth/email/finance/session', {
        headers: { Origin: ORIGIN },
        data: {},
      })
    ).status(),
  ).toBe(200);
  async function add(title, day, amount_minor) {
    const read = await context.request.get('/api/finance/v1/state');
    const snapshot = await read.json(),
      mutation = randomUUID();
    const payload = {
      id: randomUUID(),
      title,
      direction: 'expense',
      amount_minor,
      starts_on: '2026-12-' + day,
      timezone: 'UTC',
      recurrence_unit: 'none',
      recurrence_every: 1,
      category: null,
    };
    const response = await context.request.post('/api/finance/v2/commands', {
      headers: {
        Origin: ORIGIN,
        'If-Match': read.headers().etag,
        'Idempotency-Key': mutation,
        'X-FH-Offline-Sync': '1',
        'X-FH-Expected-Actor': actor.id,
        'X-FH-Expected-Profile': snapshot.profile_id,
      },
      data: {
        schema_version: 2,
        client_mutation_id: mutation,
        base_revision: snapshot.revision,
        action: 'planner.obligation.create',
        expected_entity_revisions: {},
        payload,
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/');
  const overdue = page.locator('.overdue-payments'),
    options = page.locator('.p5-options');
  // The first payment changes the structure of the overview. The draft
  // still belongs to this budget and should follow the editor.
  await expect(page.getByText('В аккаунте пока нет обязательств')).toBeVisible();
  await options.locator('summary').click();
  await options.getByText('Расширенный', { exact: true }).click();
  const firstDraft = options.getByLabel('Кредиты', { exact: true });
  await firstDraft.uncheck();
  await add('Платёж 1', '01', 120050);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(overdue.locator('.overdue-count')).toHaveText('1');
  await expect(options).toHaveJSProperty('open', true, { timeout: 3500 });
  await expect(firstDraft).not.toBeChecked();
  await options.locator('summary').click();

  for (let i = 2; i <= 10; i++) await add('Платёж ' + i, String(i).padStart(2, '0'), 120050);
  await add('Будущий платёж', '26', 180050);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(overdue.locator('.overdue-count')).toHaveText('10');
  await overdue.locator('summary').click();
  const setup = page.locator('.setup-funds'),
    events = page.locator('.fh-top');
  for (const width of [1920, 2560, 3840]) {
    await page.setViewportSize({ width, height: 1080 });
    await expect(events).toBeInViewport();
    await expect(overdue).toBeInViewport({ ratio: 0.99 });
    const [a, b, c] = await Promise.all([setup, events, overdue].map((x) => x.boundingBox()));
    expect(Math.abs(a.y - b.y)).toBeLessThan(2);
    expect(a.height).toBeLessThan(200);
    expect(c.width).toBeGreaterThan(a.width + b.width - 70);
    expect(c.y).toBeGreaterThanOrEqual(a.y + a.height);
  }
  for (const width of [1280, 768, 430, 320, 393]) {
    const mobile =
      width === 430 &&
      page.waitForResponse((r) => r.url().includes('/api/finance/v2/display/mobile'));
    await page.setViewportSize({ width, height: 812 });
    if (mobile) await mobile;
    if (!(await options.evaluate((el) => el.open))) await options.locator('summary').click();
    await options.getByText('Расширенный', { exact: true }).click();
    await expect(options.getByLabel('Кредиты', { exact: true })).toBeChecked();
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const geometry = await options.evaluate((root) => {
      const rows = [...root.querySelectorAll('.layout-row')];
      const arrows = rows.map((row) =>
        [...row.querySelectorAll('button')].map((button) => button.getBoundingClientRect()),
      );
      return {
        count: arrows.length,
        aligned: arrows.every(
          ([a, b]) =>
            Math.abs(a.y - b.y) < 1 &&
            a.width >= 44 &&
            b.width >= 44 &&
            a.right <= b.left + 1 &&
            Math.abs(a.x - arrows[0][0].x) < 1 &&
            Math.abs(b.x - arrows[0][1].x) < 1,
        ),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(geometry.count).toBe(5);
    expect(geometry.aligned).toBe(true);
    expect(geometry.overflow).toBeLessThanOrEqual(1);
  }
  const loans = options.getByLabel('Кредиты', { exact: true });
  await loans.uncheck({ timeout: 5000 });
  await options.evaluate((el) => scrollTo(0, el.getBoundingClientRect().top + scrollY - 80));
  const anchor = await options.elementHandle();
  const top = await page.evaluate(() => scrollY);
  expect(top).toBeGreaterThan(0);
  let reads = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/finance/v1/state?')) reads++;
  });
  const fresh = page.waitForResponse(
    (r) => r.url().includes('/api/finance/v2/daily') && r.request().method() === 'GET',
  );
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  expect((await fresh).ok()).toBe(true);
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  expect(reads).toBe(1);
  expect(await anchor.evaluate((el) => el.isConnected)).toBe(true);
  expect(Math.abs((await page.evaluate(() => scrollY)) - top)).toBeLessThanOrEqual(2);
  await expect(overdue).toHaveJSProperty('open', true);
  await expect(options).toHaveJSProperty('open', true);
  await expect(loans).not.toBeChecked();
  // A real write on the server must still be observed on return.
  await add('Новый платёж', '11', 48000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(overdue.locator('.overdue-count')).toHaveText('11');
  await expect(overdue).toHaveJSProperty('open', true);
  await expect(loans).not.toBeChecked();
  watch.assertClean();
});

async function startPackageTwo(page,context,day='2026-12-29'){
  const watch=await observe(context,page);
  await page.clock.setFixedTime(new Date(day+'T12:00:00Z'));
  const login=await context.request.post('/__e2e__/personal-session?new_account=true');
  expect(login.status()).toBe(200);
  const {id:actor,email}= (await login.json()).user;
  const session=await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}});
  expect(session.status()).toBe(200);
  const profile=(await session.json()).profile_id;
  async function create(action,payload,ids=[],{paydayClock=false}={}){
    const read=await context.request.get('/api/finance/v1/state');
    const state=await read.json(),mutation=randomUUID();
    const response=await context.request.post('/api/finance/v2/commands',{
      headers:{...(paydayClock?{'X-E2E-Payday-Clock':'december'}:{}),Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1','X-FH-Expected-Actor':actor,'X-FH-Expected-Profile':profile},
      data:{schema_version:2,client_mutation_id:mutation,base_revision:state.revision,action,payload,
        expected_entity_revisions:Object.fromEntries(ids.map(id=>[id,state.entities.find(e=>e.id===id).entity_revision]))},
    });
    expect(response.status(),await response.text()).toBe(201);
  }
  async function account(name='Карта'){
    const id=randomUUID();
    await create('account.create',{id,name,kind:'card',currency:'RUB',opening_minor:5000000});
    return id;
  }
  async function due(title,starts_on,amount_minor,direction='expense'){
    const id=randomUUID();
    await create('planner.obligation.create',{id,title,starts_on,amount_minor,direction,timezone:'UTC',recurrence_unit:'none',recurrence_every:1,category:null});
    return id;
  }
  const pay=(account_id,obligation_id,amount_minor,occurrence_on,paid_on=occurrence_on)=>
    create('settlement.payment.record',{account_id,obligation_id,amount_minor,occurrence_on,paid_on},[account_id,obligation_id]);
  return {watch,account,create,due,pay,actor,profile,email};
}

test('#358 one chronology retains partial, income and next month, with one setup prompt',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due,pay}=await startPackageTwo(page,context);
  const card=await account();
  await due('Интернет','2026-12-25',290000);
  const workout=await due('Тренировка','2026-12-29',150000);
  await pay(card,workout,50000,'2026-12-29');
  await due('Зарплата','2026-12-31',9800000,'income');
  await due('Автострахование ответственности владельцев транспортных средств','2027-01-03',9876543210);
  await page.goto('/');
  const feed=page.locator('.fh-top');
  await expect(feed.locator(':scope > div > *')).toHaveText([/Тренировка.*Оплачено 500.*1\s?000/,/Зарплата.*98\s?000/,/Автострахование.*03.01.2027/]);
  await expect(feed).not.toContainText('Интернет');
  await expect(page.locator('.overdue-payments li')).toHaveCount(1);
  await expect(page.locator('.month-payments').getByText('Тренировка',{exact:true})).toBeHidden();
  await expect(page.getByText('Сверить остатки для прогноза')).toHaveCount(1);
  await expect(page.locator('.p1-forecast-summary,.loan-spotlight,.fh-reserve-highlights')).toHaveCount(0);
  for(const width of [320,393,900,901,1440,1920]){
    await page.setViewportSize({width,height:width>900?1080:852});
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    await expect(feed.getByText('Зарплата',{exact:false})).toBeVisible();
  }
  watch.assertClean();
});

test('#358 payment details stay open across event updates and layout changes',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,due,create}=await startPackageTwo(page,context);
  await due('Первый платёж','2026-12-30',10000);
  await page.setViewportSize({width:1920,height:1080});
  await page.goto('/');
  const rows=page.locator('.fh-top > div > *');
  await expect(rows).toHaveText([/Первый платёж/]);
  const settled=page.getByRole('button',{name:/Оплачено за декабрь/});
  const dialog=page.getByRole('dialog',{name:'Оплачено за декабрь'});
  const close=dialog.getByRole('button',{name:'Закрыть'});
  await settled.press('Enter');
  await expect(close).toBeFocused();
  const second=await due('Второй платёж','2026-12-31',20000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveText([/Первый платёж/,/Второй платёж/]);
  await expect(dialog).toBeVisible();
  await expect(close).toBeFocused();
  await create('planner.obligation.archive',{id:second},[second]);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveText([/Первый платёж/]);
  await expect(close).toBeFocused();
  // Wait for the responsive layout itself, not just for the viewport resize.
  for(const width of [901,900,901]){
    await page.setViewportSize({width,height:900});
    const plan=page.locator('#month-plan-title'), funds=page.locator('.setup-funds');
    await expect.poll(async()=>(await plan.boundingBox()).y<(await funds.boundingBox()).y).toBe(width>900);
    await expect(close).toBeFocused();
    if(width===900){
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(settled).toBeFocused();
      await settled.press('Enter');
      await expect(close).toBeFocused();
    }
  }
  await close.press('Enter');
  await expect(settled).toBeFocused();
  watch.assertClean();
});

test('#358 one upcoming event keeps the payment and income cards at their content height', async ({
  page,
  context,
}) => {
  test.skip(!enabled, 'requires account-only PostgreSQL');
  const { watch, due, create } = await startPackageTwo(page, context);
  for (const day of ['10', '15', '20']) await due('Взнос ' + day, '2026-12-' + day, 12000);
  await create('planner.obligation.create', {
    id: randomUUID(),
    title: 'Доход',
    direction: 'income',
    starts_on: '2026-12-30',
    amount_minor: 1000000,
    note: 'Расчётный период: Аванс',
    timezone: 'UTC',
    recurrence_unit: 'none',
    recurrence_every: 1,
    category: null,
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/');
  await expect(page.locator('.fh-top > div > *')).toHaveCount(1);
  await expect(page.locator('.overdue-count')).toHaveText('3');
  await expect(page.locator('.pay-other .pay-row')).toHaveCount(3);
  await expect(page.locator('.pay-card').first()).toContainText('На эту выплату ничего не назначено');
  const cards = page.locator('.payday .pay-card');
  await expect(cards).toHaveCount(2);
  await page.evaluate(() => document.fonts.ready);
  for (const width of [901, 1200, 1201, 2560, 1920]) {
    await page.setViewportSize({ width, height: 1080 });
    const sizes = await cards.evaluateAll((elements) =>
      elements.map((card) => {
        const box = card.getBoundingClientRect(),
          style = getComputedStyle(card);
        const bottom = card.lastElementChild.getBoundingClientRect().bottom;
        return {
          y: box.y,
          extra:
            box.bottom -
            bottom -
            parseFloat(style.paddingBottom) -
            parseFloat(style.borderBottomWidth),
        };
      }),
    );
    expect(Math.abs(sizes[0].y - sizes[1].y)).toBeLessThan(2);
    for (const card of sizes)
      expect(Math.abs(card.extra), 'Extra space at ' + width + ' px').toBeLessThan(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(1);
  }
  watch.assertClean();
});

test('#358 monthly plan precedes overdue payments and account setup follows the feed',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,due,create}=await startPackageTwo(page,context);
  for(let n=1;n<=10;n++)await due('Долг '+n,'2026-12-'+(10+n),10000);
  await create('planner.obligation.create',{id:randomUUID(),title:'Доход',direction:'income',
    starts_on:'2026-12-30',amount_minor:1000000,note:'Расчётный период: Аванс',
    timezone:'UTC',recurrence_unit:'none',recurrence_every:1,category:null});
  for(let n=1;n<=20;n++)await due('Расход '+n,'2027-01-'+String(n).padStart(2,'0'),12000);
  await page.setViewportSize({width:1920,height:1080});
  await page.goto('/');
  const setup=page.locator('.setup-funds'),overdue=page.locator('.overdue-payments');
  const feed=page.locator('.fh-top'), rows=feed.locator(':scope > div > *');
  const totals=page.locator('.month-payments');
  await expect(overdue.locator('.overdue-count')).toHaveText('10');
  for(const width of [1920,2560,5120,901,900,393,320]){
    await page.setViewportSize({width,height:width>900?1080:852});
    await expect(setup).toBeVisible();
    await expect.poll(async()=>(await setup.boundingBox()).height).toBeLessThan(160);
    const plan=page.getByRole('region',{name:'План месяца и доходы'});
    await expect(plan).toBeInViewport({ratio:0.99});
    await expect(overdue.locator('summary')).toBeInViewport({ratio:0.99});
    const monthlyPlan=await plan.boundingBox();
    expect(monthlyPlan.y+monthlyPlan.height).toBeLessThanOrEqual((await overdue.boundingBox()).y+1);
    expect((await setup.boundingBox()).y).toBeGreaterThan((await feed.boundingBox()).y);
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText('Доход');
    await expect(totals).toHaveCount(1);
    await expect(page.getByRole('region',{name:'Бюджет по поступлениям'})).toHaveCount(1);
    if(width>900){
      await expect(page.locator('.pay-card').first()).toBeInViewport({ratio:0.99});
      await expect(page.locator('.pay-other .pay-row').first()).toBeInViewport({ratio:0.99});
      expect(Math.abs((await feed.boundingBox()).y-(await totals.boundingBox()).y)).toBeLessThan(2);
      expect((await overdue.boundingBox()).y).toBeLessThan((await feed.boundingBox()).y);
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  }
  const toggle=feed.getByRole('button',{name:'Показать все (21)'});
  await page.getByRole('button',{name:'Скрыть суммы'}).click();
  await toggle.press('Enter');
  await expect(rows).toHaveCount(21);
  await expect(rows.last()).toContainText('Расход 20');
  await expect(feed).not.toContainText('₽');
  await page.getByRole('button',{name:'Показать суммы'}).click();
  await expect(rows.last()).toContainText('₽');
  await due('Новый платёж','2027-01-21',16000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveCount(22);
  await expect(rows.last()).toContainText('Новый платёж');
  await expect(feed.getByRole('button',{name:'Свернуть'})).toHaveAttribute('aria-expanded','true');
  await feed.getByRole('button',{name:'Свернуть'}).press('Space');
  await expect(feed.getByRole('button',{name:'Показать все (22)'})).toBeFocused();
  await expect(rows).toHaveCount(3);
  await view(page,'bank-import');
  await page.setViewportSize({width:901,height:1080});
  const review=page.locator('.fh-bank-aside section').filter({hasText:'Требует решения'});
  await expect(review).toBeVisible();
  expect((await review.boundingBox()).height).toBeLessThan(250);
  watch.assertClean();
});

test('#358 calendar and forecast keep focus on the same payment and loan instalment',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due,create,actor,profile}=await startPackageTwo(page,context);
  const card=await account();
  await due('Интернет','2026-12-30',10000);
  const salary=await due('Зарплата','2027-01-10',200000,'income');
  await create('planner.loan.create',{id:randomUUID(),title:'Автомобиль',opening_minor:100000,
    payment_minor:10000,apr_basis_points:900,term_months:12,due_day:15,as_of_date:'2026-12-01'});
  await due('Страховка','2027-02-01',30000);
  await page.goto('/');
  const feed=page.locator('.fh-top'), rows=feed.locator(':scope > div > *');
  const payment=feed.getByRole('button',{name:/Интернет/});
  const january=feed.getByRole('button',{name:/Автомобиль.*15.01.2027/});
  await expect(rows).toHaveCount(3);
  await payment.focus();
  await configureForecast(context,actor,profile,card,salary);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  const toggle=feed.getByRole('button',{name:/Показать все/});
  await expect(toggle).toBeVisible();
  await expect(payment).toBeFocused();
  await toggle.press('Enter');
  await expect(feed.getByRole('button',{name:/Автомобиль.*15.02.2027/})).toBeVisible();
  await january.focus();
  await due('Новый платёж','2027-02-07',12000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(feed.getByRole('button',{name:/Новый платёж/})).toBeVisible();
  await expect(january).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Месяц платежей')).toHaveValue('2027-01');
  watch.assertClean();
});

test('#358 expanded events beyond next month survive forecast revalidation',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due,create,actor,profile}=await startPackageTwo(page,context);
  const card=await account();
  for(const day of ['01','02','03','04'])await due('Взнос '+day,'2027-02-'+day,10000);
  const salary=await due('Зарплата','2027-02-10',200000,'income');
  await configureForecast(context,actor,profile,card,salary);
  await page.goto('/');
  const feed=page.locator('.fh-top'), rows=feed.locator(':scope > div > *');
  await feed.getByRole('button',{name:'Показать все (5)'}).press('Enter');
  await expect(rows).toHaveCount(5);
  const extra=await due('Новый взнос','2027-02-05',12000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveCount(6);
  await expect(rows.nth(4)).toContainText('Новый взнос');
  await expect(feed.getByRole('button',{name:'Свернуть'})).toHaveAttribute('aria-expanded','true');
  await expect(feed.getByRole('button',{name:'Свернуть'})).toBeFocused();

  const plans=feed.getByRole('button',{name:'Планы'});
  const payment=feed.getByRole('button',{name:/Новый взнос/});
  await plans.focus();
  await due('Связь','2027-02-06',15000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveCount(7);
  await expect(plans).toBeFocused();

  await payment.focus();
  await due('Страхование','2027-02-01',25000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(5)).toContainText('Новый взнос');
  await expect(payment).toBeFocused();

  await create('planner.obligation.archive',{id:extra},[extra]);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows).toHaveCount(7);
  await expect(payment).toHaveCount(0);
  await expect(plans).toBeFocused();
  watch.assertClean();
});

test('#358 a focused payment remains reachable when it moves past the preview',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,due}=await startPackageTwo(page,context);
  for(const day of ['01','02','03','04'])await due('Взнос '+day,'2027-01-'+day,10000);
  await page.goto('/');
  const feed=page.locator('.fh-top'), rows=feed.locator(':scope > div > *');
  const payment=feed.getByRole('button',{name:/Взнос 03/});
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2)).toContainText('Взнос 03');
  await payment.focus();
  await due('До января','2026-12-31',12000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(rows.first()).toContainText('До января');
  await expect(rows.nth(3)).toContainText('Взнос 03');
  await expect(payment).toBeFocused();
  await feed.getByRole('button',{name:'Свернуть'}).click();
  await expect(rows).toHaveCount(3);
  await expect(feed.getByRole('button',{name:'Показать все (5)'})).toBeFocused();
  watch.assertClean();
});

test('#358 focus moves to plans when a refresh removes the event toggle',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,due,create}=await startPackageTwo(page,context);
  for(const day of ['29','30','31'])await due('Платёж '+day,'2026-12-'+day,10000);
  const fourth=await due('Четвёртый','2027-01-02',12000);
  await page.goto('/');
  const feed=page.locator('.fh-top'), plans=feed.getByRole('button',{name:'Планы'});
  const toggle=feed.locator('button[aria-expanded]');
  for(const expanded of [false,true]){
    const id=expanded ? await due('Ещё платёж','2027-01-03',13000) : fourth;
    if(expanded)await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await toggle.focus();
    if(expanded)await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded',String(expanded));
    await expect(toggle).toBeFocused();
    await create('planner.obligation.archive',{id},[id]);
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(toggle).toHaveCount(0);
    await expect(plans).toBeFocused();
  }
  watch.assertClean();
});

test('#358 keyboard focus follows the event and payment controls across the layout breakpoint',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,create}=await startPackageTwo(page,context);
  await create('planner.obligation.create',{id:randomUUID(),title:'Еженедельный взнос',starts_on:'2027-01-05',amount_minor:11000,direction:'expense',timezone:'UTC',recurrence_unit:'week',recurrence_every:1,category:null});
  await page.setViewportSize({width:901,height:900});
  await page.goto('/');
  const toggle=page.getByRole('button',{name:'Показать все (4)'});
  const payments=page.locator('.month-payments');
  const plan=page.locator('#month-plan-title'), funds=page.locator('.setup-funds');
  for(const control of [toggle,payments.getByRole('button',{name:'Все платежи'}),payments.getByRole('button',{name:/Списано в декабре/}),payments.getByRole('button',{name:/Оплачено за декабрь/})]){
    await control.focus();
    for(const width of [900,901]){
      await page.setViewportSize({width,height:900});
      await expect.poll(async()=>(await plan.boundingBox()).y<(await funds.boundingBox()).y).toBe(width>900);
      await expect(control).toBeFocused();
    }
  }
  watch.assertClean();
});

for(const overdue of [true,false]){
  test('#358 focus moves to the payment centre when all events disappear '+(overdue?'with an overdue payment':'in an empty budget'),async({page,context})=>{
    test.skip(!enabled,'requires account-only PostgreSQL');
    const {watch,due,create}=await startPackageTwo(page,context);
    if(overdue)await due('Просроченный платёж','2026-12-01',10000);
    const id=randomUUID();
    await create('planner.obligation.create',{id,title:'Еженедельный взнос',starts_on:'2027-01-05',amount_minor:11000,direction:'expense',timezone:'UTC',recurrence_unit:'week',recurrence_every:1,category:null});
    await page.goto('/');
    const feed=page.locator('.fh-top'), toggle=feed.locator('button[aria-expanded]');
    await expect(toggle).toHaveText('Показать все (4)');
    await toggle.focus();
    if(!overdue)await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded',String(!overdue));
    await expect(toggle).toBeFocused();
    await create('planner.obligation.archive',{id},[id]);
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(feed).toHaveCount(0);
    const payments=overdue?page.locator('.month-payments'):page.locator('.empty-panel');
    await expect(payments.getByRole('button',{name:overdue?'Все платежи':'Открыть центр оплат'})).toBeFocused();
    watch.assertClean();
  });
}

async function configureForecast(context,actor,profile,card,salary){
  const {revision}=await ledger(context);
  const rules=await context.request.post('/api/finance/v2/daily',{
    headers:{Origin:ORIGIN,'X-FH-Expected-Actor':actor,'X-FH-Expected-Profile':profile},
    data:{kind:'rules',revision,version:0,floor:0,months:3,incomes:[salary],accounts:{},
      liquid:[card],opening:'2026-12-29',balances:{[card]:5000000}},
  });
  expect(rules.status()).toBe(200);
  return revision;
}

test('#358 a forecast payment beyond next month opens its own month and Back keeps the overview',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due,actor,profile}=await startPackageTwo(page,context);
  const card=await account();
  for(const day of ['29','30','31'])await due('Платёж '+day,'2026-12-'+day,10000);
  const salary=await due('Зарплата','2027-01-10',200000,'income');
  await due('Страховка','2027-02-01',30000);
  const revision=await configureForecast(context,actor,profile,card,salary);
  await page.goto('/');
  const feed=page.locator('.fh-top');
  await expect(feed.getByRole('button',{name:/Платёж/})).toHaveCount(3);
  await expect(page.locator('.month-payments')).toContainText('Платежи за декабрь');
  await feed.getByRole('button',{name:'Показать все (5)'}).click();
  await feed.getByRole('button',{name:/Страховка/}).click();
  await expect(page.locator('.payment-sheet .bill-card')).toContainText('01.02.2027');
  await page.locator('.payment-sheet').getByRole('button',{name:'Все платежи'}).click();
  const month=page.getByLabel('Месяц платежей');
  const payments=page.getByRole('region',{name:'Платежи',exact:true});
  const summary=payments.locator('.payments-overview');
  await expect(month).toHaveValue('2027-02');
  await expect(payments.locator('.payment-name')).toHaveText(['Страховка']);
  await expect(payments.locator('time[datetime="2027-02-01"]')).toBeVisible();
  await month.selectOption('');
  await expect(summary).toContainText('До конца следующего месяца');
  await expect(summary.locator('strong')).toHaveText('300,00 ₽');
  await expect(payments.locator('.payment-name')).toHaveText(['Платёж 29','Платёж 30','Платёж 31']);
  await payments.getByRole('button',{name:'Календарь',exact:true}).click();
  await month.selectOption('2027-02');
  await expect(payments.getByRole('button',{name:'2027-02-01',exact:true})).toBeEnabled();
  await expect(payments.locator('.payment-name')).toHaveText(['Страховка']);
  await expect(summary.locator('strong')).toHaveText('300,00 ₽');
  await page.goBack();
  await expect(page.locator('.month-payments')).toContainText('Платежи за декабрь');
  expect((await ledger(context)).revision).toBe(revision);
  watch.assertClean();
});

test('#359 an archived obligation retains its actual debit without restoring the plan',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due,pay,create}=await startPackageTwo(page,context,'2027-01-03');
  const card=await account(),bill=await due('Архивный счёт','2026-12-25',500000);
  await pay(card,bill,500000,'2026-12-25','2027-01-02');
  await create('planner.obligation.archive',{id:bill},[bill]);
  const saved=await ledger(context);
  await page.goto('/');
  const totals=page.locator('.payment-totals button');
  await expect(totals.first()).toContainText(/Списано в январе.*5\s?000 ₽/);
  await expect(totals.last()).toContainText(/Оплачено за январь[\s\S]*платежа\s*0 ₽/);
  await totals.first().click();
  await expect(page.locator('.payment-detail li')).toHaveText([/Архивный счёт.*5\s?000 ₽.*25.12.2026.*02.01.2027/]);
  await page.keyboard.press('Escape');
  await page.getByLabel('Предыдущий месяц').first().click();
  await expect(totals.first()).toContainText(/Списано в декабре[\s\S]*оплаты\s*0 ₽/);
  await page.getByLabel('Следующий месяц').first().click();
  await expect(totals.first()).toContainText(/Списано в январе.*5\s?000 ₽/);
  await expect(page.locator('.fh-top')).toHaveCount(0);
  expect((await ledger(context)).revision).toBe(saved.revision);
  watch.assertClean();
});

test('#359 one debit, two month bases and one scoped payment list',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due,pay}=await startPackageTwo(page,context,'2027-01-03');
  const card=await account(),bill=await due('ЖКХ','2026-12-25',500000);
  await pay(card,bill,500000,'2026-12-25','2027-01-02');
  const saved=await ledger(context);
  expect(saved.entities.find(e=>e.id===card).data.balance_minor).toBe(4500000);
  expect(saved.entities.filter(e=>e.kind==='settlement')).toHaveLength(1);
  await page.goto('/');
  const totals=page.locator('.payment-totals button'),dialog=page.locator('.payment-detail');
  for(const [posted,settled] of [[/Списано в январе.*5\s?000 ₽/,/Оплачено за январь[\s\S]*платежа\s*0 ₽/],[/Списано в декабре[\s\S]*оплаты\s*0 ₽/,/Оплачено за декабрь.*5\s?000 ₽/]]){
    await expect(totals).toHaveText([posted,settled]);
    for(const button of [totals.first(),totals.last()]){
      await button.press('Enter');
      await expect(dialog.locator('li')).toHaveCount(1);
      await expect(dialog.locator('li')).toContainText(/ЖКХ.*5\s?000 ₽.*25.12.2026.*02.01.2027/);
      await page.keyboard.press('Escape');
      await expect(button).toBeFocused();
    }
    if(await totals.first().getByText('Списано в январе').count())await page.getByLabel('Предыдущий месяц').first().click();
  }
  await page.getByRole('button',{name:'Скрыть суммы'}).click();
  await totals.first().click();
  await expect(dialog).not.toContainText('₽');
  expect(await dialog.ariaSnapshot()).not.toMatch(/5\s?000/);
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Показать суммы'}).click();
  await page.locator('.month-payments [data-month]').click();
  await expect(page.getByLabel('Месяц платежей')).toHaveValue('2026-12');
  await page.goBack();
  await expect(totals.last()).toContainText(/Оплачено за декабрь.*5\s?000/);
  expect((await ledger(context)).revision).toBe(saved.revision);
  watch.assertClean();
});

test('#360 #361 category details, report dates and journal filters survive same-budget navigation',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,create}=await startPackageTwo(page,context);
  const card=await account();
  for(const [date,amount,note] of [['2026-12-27',224000,'Покупка'],['2026-12-29',37000,'Кафе'],['2026-11-05',12000,'Ноябрь']]){
    await create('transaction.record',{id:randomUUID(),account_id:card,kind:'expense',signed_minor:-amount,occurred_on:date,note},[card]);
  }
  await page.goto('/');
  const details=async(root)=>{
    const row=root.locator('.single-category');
    await expect(row).toContainText(/Без категории.*2\s?610 ₽/);
    await expect(root.locator('.wheel')).toHaveCount(0);
    await row.press('Enter');
    const dialog=page.getByRole('dialog',{name:'Операции категории'});
    await expect(dialog.locator('.daily-row')).toHaveText([/Кафе.*370,00/,/Покупка.*2\s?240,00/]);
    await page.keyboard.press('Escape');
    await expect(row).toBeFocused();
  };
  await details(page.locator('.month-spending'));
  await view(page,'analytics');
  const report=page.locator('.fh-analytics');
  await report.getByRole('button',{name:'1 мес.',exact:true}).click();
  await details(report);
  await expect(report.locator('[data-reports] [data-view=cashflow]')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Прогноз и сценарии',exact:true})).toHaveCount(1);
  await view(page,'cashflow');
  await page.goBack();
  await expect(report.locator('.fh-an-period strong')).toContainText('01.12.2026');
  await report.getByText('Действия отчёта').click();
  const download=page.waitForEvent('download');
  await report.getByRole('button',{name:'Экспортировать CSV'}).click();
  expect((await download).suggestedFilename()).toMatch(/2026-12-01_2026-12-29/);
  // Focus the search as soon as the panel opens, before the next animation frame.
  await page.evaluate(()=>{
    const opened=new MutationObserver(()=>{
      const input=document.querySelector('#account-journal input[type=search]');
      if(!input)return;
      opened.disconnect();
      input.focus();
    });
    opened.observe(document.body,{childList:true,subtree:true});
  });
  await page.locator('[data-nav-group=accounts]:visible').click();
  const journal=page.locator('#account-journal'),search=journal.getByLabel('Поиск');
  await expect(journal.locator('.journal-totals')).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill('Кафе');
  await expect(journal.locator('.daily-row')).toHaveCount(1);
  const tab=label=>page.getByRole('tab',{name:label,exact:true});
  await tab('Журнал').press('ArrowRight');
  await expect(tab('Счета')).toBeFocused();
  await expect(journal).toHaveCount(0);
  await page.goBack();
  await expect(tab('Журнал')).toHaveAttribute('aria-selected','true');
  await expect(tab('Журнал')).toBeFocused();
  await expect(search).toHaveValue('Кафе');
  await page.goForward();
  await expect(tab('Счета')).toHaveAttribute('aria-selected','true');
  await expect(tab('Счета')).toBeFocused();
  const history=page.locator('.fh-accounts').getByRole('button',{name:'История',exact:true}).first();
  await history.press('Enter');
  await expect(page.locator('.fh-accounts-history')).toContainText('370');
  await page.keyboard.press('Escape');
  await expect(history).toBeFocused();
  await page.goBack();
  await expect(search).toHaveValue('Кафе');
  await expect(page.locator('.fh-accounts:visible')).toHaveCount(0);
  const viewport=page.viewportSize();
  await page.setViewportSize({...viewport,height:460});
  const journalY=await page.evaluate(()=>{scrollTo(0,150);return scrollY;});
  expect(journalY).toBeGreaterThan(0);
  await view(page,'settings');
  await page.goBack();
  await expect(search).toHaveValue('Кафе');
  await expect.poll(()=>page.evaluate(()=>scrollY)).toBeCloseTo(journalY,0);
  await page.setViewportSize(viewport);
  await view(page,'accounts-connected');
  await expect(tab('Счета')).toHaveAttribute('aria-selected','true');
  await tab('Счета').press('Home');
  await expect(tab('Журнал')).toBeFocused();
  await expect(search).toHaveValue('Кафе');
  watch.assertClean();
});

test('#362 category load error and retry stay visible without expanding extras',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,create}=await startPackageTwo(page,context);
  await account();
  await create('budget.category.create',{id:randomUUID(),name:'Транспорт'});
  const before=await ledger(context);
  await page.goto('/');
  await expect(page.locator('.current-funds')).toBeVisible();
  await page.evaluate(()=>{
    const send=window.fetch;
    window.fetch=async(...args)=>{
      const response=await send(...args);
      if(response.ok&&response.url.endsWith('/api/finance/v2/daily')&&document.querySelector('.quick-entry[open]')){
        window.fetch=send;
        throw new TypeError('Synthetic daily response loss');
      }
      return response;
    };
  });
  await page.locator('#top-add[title="Добавить запись"]').click();
  const quick=page.locator('.quick-entry'),amount=quick.getByLabel('Сумма в рублях');
  await amount.fill('370');
  const alert=quick.getByRole('alert');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('категории');
  await expect(quick.getByText('Дополнительно').locator('..')).not.toHaveAttribute('open','');
  await alert.getByRole('button',{name:'Обновить'}).click();
  await expect(quick.getByRole('button',{name:'Транспорт',exact:true})).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(amount).toHaveValue('370');
  await quick.getByRole('button',{name:'Закрыть'}).click();
  expect((await ledger(context)).revision).toBe(before.revision);
  watch.assertClean();
});

test('#362 quick entry keeps only intended fields, saves once and supports two accounts',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due}=await startPackageTwo(page,context);
  const quick=page.locator('.quick-entry'),amount=quick.getByLabel('Сумма в рублях');
  const button=name=>quick.getByRole('button',{name,exact:true});
  const open=()=>page.locator('#top-add[title="Добавить запись"]').click();
  await page.goto('/');
  await open();
  await button('Создать счёт').click();
  await expect(page.locator('.fh-accounts')).toBeVisible();
  const card=await account();
  await due('Интернет','2026-12-29',150000);
  await page.reload();
  await open();
  await expect(amount).toBeFocused();
  await expect(quick.getByText(/Для перевода/)).toHaveCount(0);
  await expect(button('Создать цель')).toBeHidden();
  await button('Перевод').click();
  await expect(quick.locator('.transfer-setup')).toContainText('два счёта');
  await expect(button('Сохранить перевод')).toBeDisabled();
  await button('Платёж').click();
  await quick.getByRole('combobox',{name:'Обязательство',exact:true}).selectOption({index:1});
  await expect(amount).toHaveValue('1500');
  await button('Расход').click();
  await expect(amount).toHaveValue('');
  await expect(quick.getByText(/Для перевода/)).toHaveCount(0);
  await amount.fill('370,05');
  const original=page.viewportSize();
  for(const width of [320,393]){
    await page.setViewportSize({width,height:360});
    await expect(button('Сохранить расход')).toBeInViewport({ratio:0.99});
    await expect(amount).toBeFocused();
    expect(await quick.evaluate(el=>[el,el.querySelector('fieldset')].every(e=>e.scrollWidth<=e.clientWidth+1))).toBe(true);
  }
  await page.setViewportSize(original);
  await button('Закрыть').click();
  const before=await ledger(context);
  await open();
  await amount.fill('370');
  const save=button('Сохранить расход');
  await save.evaluate(el=>{el.click();el.click();});
  await expect(page.locator('.quick-notice')).toContainText('Сохранено');
  const after=await ledger(context);
  expect(after.revision).toBe(before.revision+1);
  expect(after.entities.find(e=>e.id===card).data.balance_minor).toBe(4963000);
  await account('Наличные');
  await open();
  await button('Перевод').click();
  await amount.fill('1,01');
  await quick.getByRole('combobox',{name:'Счёт',exact:true}).selectOption(card);
  await quick.getByRole('combobox',{name:'Куда',exact:true}).selectOption({label:'Наличные'});
  await button('Сохранить перевод').click();
  await expect(page.locator('.quick-notice')).toContainText('Сохранено');
  expect((await ledger(context)).entities.find(e=>e.id===card).data.balance_minor).toBe(4962899);
  watch.assertClean();
});


test('#363 точная оплата из обзора, возврат и конфликт с другим устройством',async({page,context,browser})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(90000);
  const {watch,account,due,email}=await startPackageTwo(page,context,'2026-12-30');
  const accountId=await account();
  await due('Аренда','2026-12-29',3000000);
  const net=await due('Интернет','2026-12-31',75000);
  await due('Телефон','2026-12-31',75000);
  const before=await ledger(context);
  const other=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try {
    const second=await other.newPage(),observeSecond=await observe(other,second);
    await second.clock.setFixedTime(new Date('2026-12-30T12:00:00Z'));
    await loginViaUi(second,email);
    await page.goto('/');
    const open=tab=>tab.locator('.fh-top').getByRole('button',{name:/Интернет/});
    const sheet=page.locator('.payment-sheet');
    await open(page).press('Enter');
    await expect(sheet.locator('.bill-card')).toContainText('Интернет');
    await expect(sheet.locator('.bill-card')).toContainText('31.12.2026');
    await expect(sheet.locator('.quick-amount')).toHaveValue('750');
    await expect(sheet.getByLabel('Дата списания')).toHaveValue('2026-12-30');
    await expect(sheet.getByLabel('Счёт')).toHaveValue(accountId);
    await sheet.locator('.quick-amount').fill('750,01');
    await expect(sheet.locator('.button-primary')).toBeDisabled();
    await page.goBack();
    await expect(open(page)).toBeFocused();
    expect((await ledger(context)).revision).toBe(before.revision);
    await page.getByRole('button',{name:'Скрыть суммы'}).click();
    await open(page).click();
    await expect(sheet).toContainText('Суммы скрыты');
    expect(await sheet.ariaSnapshot()).not.toMatch(/₽|750/);
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Показать суммы'}).click();
    await open(page).click();
    await expect(sheet.locator('.button-primary')).toBeEnabled();
    await open(second).click();
    await second.locator('.payment-sheet .button-primary').click();
    await expect(second.locator('.quick-notice')).toContainText('Оплата записана');
    const conflict=page.waitForResponse(r=>r.url().endsWith('/v2/automation')&&r.status()===409);
    await sheet.locator('.button-primary').click();
    await conflict;
    await expect(sheet).toContainText('Этот платёж уже оплачен');
    await expect(sheet.locator('.button-primary')).toHaveCount(0);
    const saved=await ledger(context);
    const transactions=saved.entities.filter(e=>e.kind==='transaction');
    expect(transactions).toHaveLength(1);
    expect(transactions[0].data.postings).toEqual([{account_id:accountId,signed_minor:-75000}]);
    expect(saved.entities.filter(e=>e.kind==='settlement').map(e=>e.data)).toEqual([
      {obligation_id:net,occurrence_on:'2026-12-31',paid_on:'2026-12-30',amount_minor:75000,voided_at:null},
    ]);
    await page.keyboard.press('Escape');
    await expect(open(page)).toHaveCount(0);
    await expect(page.locator('.fh-top')).toContainText('Телефон');
    observeSecond.assertClean();
    expect(watch.exceptions).toEqual([]);
    expect(watch.unplanned).toEqual([]);
    expect(watch.consoleErrors.filter(m=>!m.includes('409'))).toEqual([]);
    await logoutViaUi(second);
    await expect(second.locator('.payment-sheet')).toHaveCount(0);
  }finally{await other.close();}
});

test('#364 #365 выбор недели на границе года, повтор после потери ответа и исправление связи',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,create,due}=await startPackageTwo(page,context,'2026-12-30');
  const card=await account(),plan=randomUUID(),category=randomUUID();
  await create('budget.category.create',{id:category,name:'Спорт'});
  await create('planner.obligation.create',{id:plan,title:'Тренировка',direction:'expense',amount_minor:150000,
    starts_on:'2026-12-29',timezone:'UTC',recurrence_unit:'week',recurrence_every:1,category:'Спорт'});
  await due('Бассейн','2026-12-30',150000);
  await page.goto('/');
  const quick=page.locator('.quick-entry'),button=name=>quick.getByRole('button',{name,exact:true});
  await page.locator('#top-add').click();
  const amount=quick.getByLabel('Сумма в рублях');
  await amount.fill('1500');
  await quick.getByLabel('Категория',{exact:true}).selectOption(category);
  await quick.locator('summary').filter({hasText:'Дополнительно'}).click();
  await quick.getByLabel('Комментарий').fill('Моя тренировка');
  await quick.locator('summary').filter({hasText:'Дополнительно'}).click();
  await expect(quick.locator('.expense-match input')).toHaveCount(3);
  await button('Зачесть в платёж').click();
  await expect(button('Сохранить и зачесть')).toBeDisabled();
  await quick.getByText('29.12.2026',{exact:true}).click();
  await amount.fill('1200');
  await expect(button('Сохранить расход')).toBeEnabled();
  await expect(quick.locator('input:checked')).toHaveCount(0);
  await quick.getByText('29.12.2026',{exact:true}).click();
  await expect(quick).toContainText('Останется по плану 300 ₽');
  await losePaymentResponse(page);
  await button('Сохранить и зачесть').evaluate(b=>{b.click();b.click()});
  await expect(quick.getByRole('alert')).toContainText('Нет связи');
  const retry=button('Повторить запрос');
  await retry.click();
  await expect(quick.getByRole('alert')).toContainText('Результат не подтверждён');
  await expect(amount).toBeDisabled();
  await expect(button('Обновить без потери ввода')).toHaveCount(0);
  await context.setOffline(true);
  try{
    await expect(quick).toContainText('Запись недоступна');
    await expect(retry).toBeDisabled();
    expect(await page.evaluate(()=>window.paymentRequests.length)).toBe(2);
  }finally{await context.setOffline(false);}
  await expect(quick).not.toContainText('Запись недоступна');
  await expect(retry).toBeEnabled();
  const viewport=page.viewportSize();
  if(viewport.width<500){
    await page.setViewportSize({width:320,height:740});
    const inset=await page.addStyleTag({content:'.quick-entry[open]{padding-bottom:34px!important}'});
    await expect.poll(()=>quick.getByRole('alert').evaluate(el=>el.scrollHeight-el.clientHeight)).toBeLessThanOrEqual(1);
    await expect(retry).toBeInViewport({ratio:1});
    await inset.evaluate(el=>el.remove());
    await page.setViewportSize(viewport);
  }
  await retry.click();
  await expect(quick).toHaveCount(0);
  await assertSamePaymentRequest(page);
  const recent=page.locator('.latest-activity .recent-item');
  await expect(recent).toHaveCount(1);
  const initial=await ledger(context),tx=initial.entities.filter(e=>e.kind==='transaction');
  expect(tx).toHaveLength(1);
  expect(tx[0].data.note).toBe('Моя тренировка');
  const check=async dates=>{
    const current=await ledger(context);
    expect(current.entities.filter(e=>e.kind==='transaction')).toEqual(tx);
    expect(current.entities.find(e=>e.id===card).data.balance_minor).toBe(4880000);
    expect(current.entities.find(e=>e.kind==='budget_assignment').data.category_id).toBe(category);
    const facts=current.entities.filter(e=>e.kind==='settlement'&&!e.data.voided_at);
    expect(facts.map(e=>[e.data.obligation_id,e.data.occurrence_on,e.data.expense_transaction_id])).toEqual(dates.map(d=>[plan,d,tx[0].id]));
    const legacy=await ledger(context,true);
    const oldTx=legacy.entities.filter(e=>e.kind==='transaction');
    expect(oldTx).toEqual(dates.length?[{...tx[0],data:{...tx[0].data,kind:'payment',payment_link:{settlement_id:facts[0].id,loan_payment_id:null}}}]:tx);
    expect(legacy.entities.some(e=>e.data.expense_transaction_id)).toBe(false);
  };
  await check(['2026-12-29']);
  await recent.click();
  await button('Изменить связь').click();
  await quick.getByText('05.01.2027',{exact:true}).click();
  await expect(quick.locator('.bill-summary')).toContainText(/300 ₽.*1\s?500 ₽.*1\s?500 ₽.*300 ₽/);
  await button('Перенести зачёт').click();
  await expect(quick).toHaveCount(0);
  await check(['2027-01-05']);
  await page.reload();
  await page.locator('.latest-activity [data-action=show-journal]').click();
  const search=page.getByPlaceholder('Поиск операций');
  await search.fill('тренировка');
  await page.locator('.daily-row').first().click();
  await expect(page.locator('.daily-grid article')).toContainText('05.01.2027');
  await page.locator('.daily-grid article [data-action=expense-details]').click();
  await button('Снять связь').click();
  await expect(quick).toContainText('Деньги на счёт не вернутся');
  await button('Снять связь').click();
  await expect(quick).toHaveCount(0);
  await check([]);
  await expect(search).toHaveValue('тренировка');
  await page.locator('.daily-grid article [data-action=expense-details]').click();
  await button('Зачесть в платёж').click();
  await quick.getByText('29.12.2026',{exact:true}).click();
  await button('Зачесть без списания').click();
  await expect(quick).toHaveCount(0);
  await check(['2026-12-29']);
  watch.assertClean();
});

test('#363 направление перевода определяется знаком проводки, даже если получатель идёт первым',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,create}=await startPackageTwo(page,context);
  // Снимок сортирует проводки по идентификатору счёта.
  const [to,from]=[randomUUID(),randomUUID()].sort();
  for(const [id,name] of [[from,'Зарплатная'],[to,'Накопительная']]){
    await create('account.create',{id,name,kind:'card',currency:'RUB',opening_minor:5000000});
  }
  await page.goto('/');
  await page.locator('#top-add').click();
  const quick=page.locator('.quick-entry');
  await quick.getByRole('button',{name:'Перевод',exact:true}).click();
  await quick.getByLabel('Сумма в рублях').fill('750');
  await quick.getByRole('combobox',{name:'Счёт',exact:true}).selectOption(from);
  await quick.getByRole('combobox',{name:'Куда'}).selectOption(to);
  await quick.getByRole('button',{name:'Сохранить перевод'}).click();
  await expect(quick).toHaveCount(0);
  const before=await ledger(context);
  expect(before.entities.find(e=>e.kind==='transaction').data.postings[0].signed_minor).toBe(75000);
  const recent=page.locator('.latest-activity .recent-item');
  await expect(recent).toContainText('Зарплатная → Накопительная');
  await recent.click();
  const sheet=page.locator('.payment-sheet');
  await expect(sheet.locator('.bill-card')).toContainText('Зарплатная → Накопительная');
  await expect(sheet.locator('.bill-card')).toContainText('750 ₽');
  await expect(sheet.locator('.bill-summary')).toContainText(/Зарплатная.*49\s?250 ₽.*Накопительная.*50\s?750 ₽/);
  await expect(sheet.getByRole('button',{name:'Зачесть в платёж'})).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect((await ledger(context)).revision).toBe(before.revision);
  watch.assertClean();
});

test('#364 #365 сверка месяца после зачёта расхода и в следующем месяце',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due}=await startPackageTwo(page,context,'2026-01-02');
  await account();
  await due('Аренда','2025-11-30',3000000);
  await page.goto('/');
  await page.locator('#top-add').click();
  const quick=page.locator('.quick-entry');
  await quick.getByLabel('Сумма в рублях').fill('12000');
  await quick.getByLabel('Дата',{exact:true}).fill('2025-11-30');
  await quick.getByText('Дополнительно',{exact:true}).click();
  await quick.getByLabel('Комментарий').fill('Аренда');
  await quick.getByText('Дополнительно',{exact:true}).click();
  await quick.getByRole('button',{name:'Зачесть в платёж',exact:true}).click();
  await quick.getByRole('button',{name:'Сохранить и зачесть'}).click();
  await expect(quick).toHaveCount(0);
  const transactions=async()=>(await ledger(context)).entities.filter(e=>e.kind==='transaction');
  const original=await transactions();
  expect(original).toHaveLength(1);
  await view(page,'analytics');
  const review=page.locator('#offline-sync-main details.daily').filter({hasText:'Сверка месяца'}).first();
  await review.locator('summary').first().click();
  for(const month of ['2025-11','2025-12']){
    await review.locator('input[type=month]').first().fill(month);
    await expect(review.getByLabel('Факт · Карта')).toHaveValue('38000,00');
    await expect(review.getByText(/Оплаты из импорта без проводок/)).toHaveCount(0);
    await review.getByRole('button',{name:'Отметить как сверенный'}).click();
    await expect(review.getByText(/Сверено /)).toBeVisible();
  }
  expect(await transactions()).toEqual(original);
  watch.assertClean();
});

// Сначала теряем ответ реального API после COMMIT. Затем имитируем временный
// отказ посредника. Третья попытка доходит до PostgreSQL с исходным ключом.
async function losePaymentResponse(page){
  await page.evaluate(()=>{
    const send=window.fetch;
    window.paymentRequests=[];
    window.fetch=async(...args)=>{
      if(!String(args[0]).endsWith('/api/finance/v2/automation')||
         JSON.parse(args[1]?.body||'{}').action!=='quickSave')return send(...args);
      const headers=new Headers(args[1].headers);
      window.paymentRequests.push(JSON.stringify([args[1].body,headers.get('If-Match'),
        headers.get('X-FH-Expected-Actor'),headers.get('X-FH-Expected-Profile')]));
      if(window.paymentRequests.length===2)return new Response('{}',{status:409});
      const response=await send(...args);
      if(response.ok&&window.paymentRequests.length===1)throw new TypeError('Потерян ответ');
      window.fetch=send;
      return response;
    };
  });
}
async function assertSamePaymentRequest(page){
  const submitted=await page.evaluate(()=>window.paymentRequests);
  expect(submitted).toHaveLength(3);
  expect(new Set(submitted).size).toBe(1);
}

test('#363 частичная оплата с потерей ответа и конфликтом при повторе',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due}=await startPackageTwo(page,context);
  const card=await account();
  await due('Аренда','2026-12-29',3000000);
  await page.goto('/');
  await page.locator('.fh-top').getByRole('button',{name:/Аренда/}).click();
  const sheet=page.locator('.payment-sheet');
  await sheet.locator('.quick-amount').fill('12000');
  await losePaymentResponse(page);
  await sheet.locator('.button-primary').click();
  const repeat=sheet.getByRole('button',{name:'Повторить запрос'});
  await expect(repeat).toBeEnabled();
  const original=await ledger(context);
  await repeat.click();
  await expect(repeat).toBeEnabled();
  await expect(sheet.getByRole('alert')).toContainText('Результат не подтверждён');
  await expect(sheet).not.toContainText('Оплата не записана');
  await repeat.click();
  await expect(page.locator('.quick-notice')).toContainText('Оплата записана');
  await assertSamePaymentRequest(page);
  const after=await ledger(context);
  expect(after).toEqual({...original,server_at:expect.any(String)});
  expect(after.entities.filter(e=>e.kind==='transaction')).toHaveLength(1);
  expect(after.entities.find(e=>e.id===card).data.balance_minor).toBe(3800000);
  watch.assertClean();
});

test('#365 выписка подтверждает уже зачтённый расход без второго списания',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,account,due}=await startPackageTwo(page,context,'2026-12-08');
  const card=await account();
  await due('Тренировка','2026-12-08',150000);
  await page.goto('/');
  await page.locator('#top-add').click();
  const quick=page.locator('.quick-entry');
  await quick.getByLabel('Сумма в рублях').fill('1500');
  await quick.getByRole('button',{name:'Зачесть в платёж',exact:true}).click();
  await quick.getByRole('button',{name:'Сохранить и зачесть'}).click();
  await expect(page.locator('.latest-activity .recent-item')).toHaveCount(1);
  const original=await ledger(context),tx=original.entities.find(e=>e.kind==='transaction');
  const choice=await previewStatement(page);
  await expect(choice.locator('option').filter({hasText:'Уже оплачено'})).toContainText('списание 0 ₽');
  await choice.selectOption('paid|'+tx.id);
  await page.locator('.fh-bank-submit').click();
  await expect(page.locator('.fh-bank-notice')).toContainText('Импорт подтверждён');
  await expect(page.locator('.fh-bank-history')).toContainText('Сохранено');
  const after=await ledger(context);
  expect(after.entities).toEqual(original.entities);
  expect(after.entities.find(e=>e.id===card).data.balance_minor).toBe(4850000);
  await expect(page.locator('summary').filter({hasText:'Правила категорий'})).toBeVisible();
  await page.reload();
  await previewStatement(page);
  await expect(page.locator('.fh-bank-table')).toContainText('Уже учтена');
  await expect(page.locator('.fh-bank-submit')).toBeDisabled();
  expect((await ledger(context)).revision).toBe(after.revision);
  watch.assertClean();
});

test('#364 быстрая отмена восстанавливает прогноз на дату зачтённого расхода',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {projectAuthorizedCashflow}=await import('../../src/domain/cashflow/server-projection.ts');
  const day='2025-12-30',salary='2026-01-09';
  const {watch,account,due,actor,profile}=await startPackageTwo(page,context,day);
  const card=await account();
  await due('Аренда',day,3000000);
  await due('Зарплата',salary,9800000,'income');
  function checkForecast(raw,spent){
    const checkpoint={profileId:profile,revision:raw.revision,openingDate:day,
      accounts:[{id:card,currency:'RUB',openingBalanceCents:5000000}]};
    const {result}=projectAuthorizedCashflow(raw,profile,actor,checkpoint,day,1);
    expect(result.confirmedAsOfBalanceCents).toBe(5000000-spent);
    expect(result.planVsActual.actualExpenseCents).toBe(spent);
    expect(result.occurrences.find(o=>o.date===day)?.remainingCents).toBe(3000000-spent);
    const before=result.days.filter(d=>d.date<salary);
    expect(before).toHaveLength(10);
    expect(Math.min(...before.map(d=>d.expectedBalanceCents))).toBe(2000000);
  }
  await page.goto('/');
  await page.locator('#top-add').click();
  const quick=page.locator('.quick-entry');
  await quick.getByLabel('Сумма в рублях').fill('12000');
  const more=quick.locator('summary').filter({hasText:'Дополнительно'});
  await more.click();
  await quick.getByLabel('Комментарий').fill('Аренда');
  await more.click();
  await quick.getByRole('button',{name:'Зачесть в платёж',exact:true}).click();
  await quick.getByRole('button',{name:'Сохранить и зачесть'}).click();
  await expect(page.locator('.latest-activity .recent-item')).toHaveCount(1);
  const paid=await ledger(context);
  const notice=page.locator('.quick-notice');
  await notice.getByRole('button',{name:'Отменить'}).click();
  await expect(notice).toContainText('Действие отменено');
  const undone=await ledger(context);
  const movements=undone.entities.filter(e=>e.kind==='transaction');
  expect(movements).toHaveLength(2);
  expect(movements.find(e=>e.data.kind==='reversal')?.data).toMatchObject({
    occurred_on:day,reversed_transaction_id:paid.entities.find(e=>e.kind==='transaction').id,
    postings:[{account_id:card,signed_minor:1200000}],
  });
  checkForecast(paid,1200000);
  checkForecast(undone,0);
  watch.assertClean();
});

test('#373 #377 automatic XLSX keeps the December advance separate from January and posted money', async ({page,context}, info) => {
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(150000);
  const {watch,account,create,pay,actor,profile}=await startPackageTwo(page,context,'2026-12-30');
  const card=await account();
  const file=info.outputPath('paydays.xlsx');
  execFileSync(process.env.FH_E2E_PYTHON,[resolve('tests/e2e/make_xlsx.py'),file,'--payday']);
  await page.goto('/');
  await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  const preview=async()=>{
    await view(page,'settings');
    await page.locator('#main [data-action="excel-import"]').click();
    await page.locator('#excel-file').setInputFiles(file);
    await expect(page.locator('#excel-import-dialog')).toBeVisible();
    await expect(page.getByLabel('Сопоставить колонки')).toHaveCount(0);
  };
  const initial=await ledger(context);
  await preview();
  expect((await ledger(context)).revision).toBe(initial.revision);
  await page.locator('#excel-import-confirm').click();
  await expect(page.locator('#excel-import-dialog')).not.toBeVisible();
  const imported=await ledger(context);
  expect(imported.revision).toBe(initial.revision+1);
  const entries=imported.entities.filter(e=>e.kind==='obligation');
  expect(entries).toHaveLength(4);
  const byName=title=>entries.find(e=>e.data.title===title);
  const first=byName('Первый взнос'),second=byName('Второй взнос');
  for(const [bill,date] of [[first,'2027-01-10'],[second,'2027-01-11']]){
    expect(bill.data).toMatchObject({starts_on:date,recurrence_unit:'none',
      note:expect.stringContaining('Расчётный период: Аванс')});
  }
  expect(imported.entities.some(e=>['transaction','settlement'].includes(e.kind))).toBe(false);
  await configureForecast(context,actor,profile,card,byName('Аванс').id);
  await view(page,'overview');
  const advance=page.getByRole('article',{name:/^Аванс/});
  const december=async()=>{
    await expect(advance).toContainText(/Аванс.*Доход по плану\s*20\s?000 ₽.*Назначено\s*6\s?000 ₽.*Остаток по плану\s*14\s?000 ₽/);
    await expect(page.locator('.month-payments')).toContainText('Платежи за декабрь');
  };
  await december();
  await page.reload();
  await view(page,'overview');
  await december();
  for(const width of [1920,393,320]){
    await page.setViewportSize({width,height:width===1920?1080:852});
    for(const theme of ['light','dark']){
      if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
      await expect(page.locator('body')).toHaveAttribute('data-theme',theme);
      await december();
      expect(await advance.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    }
  }
  await page.getByLabel('Следующий месяц').first().press('Enter');
  await page.getByRole('button',{name:/^Аванс · 30 января/}).click();
  await expect(advance).toContainText(/Аванс.*Назначено\s*0 ₽.*Остаток по плану\s*20\s?000 ₽/);
  await view(page,'calendar');
  for(const [date,title] of [['2027-01-10','Первый взнос'],['2027-01-11','Второй взнос']]){
    const cell=page.locator('.cal-day[data-date="'+date+'"]');
    await expect(cell).toContainText(title);
    await expect(cell.locator('.cal-tokens i.expense')).toHaveCount(1);
  }
  await page.getByLabel('Предыдущий месяц').first().click();
  await view(page,'overview');
  await december();
  await preview();
  await expect(page.locator('#excel-import-summary')).toContainText('Пропущено повторов: 4');
  await expect(page.locator('#excel-import-confirm')).toBeDisabled();
  await page.locator('#excel-import-dialog [data-action="cancel-excel-import"]').last().click();
  await view(page,'overview');
  expect((await ledger(context)).entities).toEqual(imported.entities);
  await pay(card,first.id,90000,'2027-01-10','2026-12-30');
  await page.reload();
  await view(page,'overview');
  await december();
  const paid=await ledger(context);
  const fact=paid.entities.find(e=>e.kind==='settlement'),tx=paid.entities.find(e=>e.kind==='transaction');
  expect(fact.data).toMatchObject({obligation_id:first.id,amount_minor:90000,paid_on:'2026-12-30',occurrence_on:'2027-01-10'});
  expect(paid.entities.find(e=>e.id===card).data.balance_minor).toBe(4910000);
  await expect(page.locator('.payment-totals button').first()).toContainText(/Списано в декабре.*900 ₽/);
  await page.locator('[data-nav-group=accounts]:visible').click();
  await expect(page.locator('#account-journal .journal-totals')).toContainText('900,00 ₽');
  const forecast=async amount=>{
    await view(page,'cashflow');
    await page.locator('.fh-cf-month').getByLabel('Следующий месяц').click();
    await page.locator('.fh-cf-days button').nth(9).click();
    const event=page.locator('.fh-cf-detail .fh-cf-event').filter({hasText:'Первый взнос'});
    await expect(event).toHaveCount(1);
    await expect(event).toContainText(amount);
  };
  await forecast(/Осталось 1\s?500,00 ₽/);
  await create('settlement.payment.void',{account_id:card,transaction_id:tx.id,fact_id:fact.id,
    reason:'Синтетическая отмена'},[card,tx.id,fact.id],{paydayClock:true});
  const reversal=(await ledger(context)).entities.find(e=>e.kind==='transaction'&&e.data.reversed_transaction_id===tx.id);
  expect(reversal.data.occurred_on).toBe('2026-12-30');
  await view(page,'overview');
  await page.reload();
  await view(page,'overview');
  await december();
  await forecast(/Осталось 2\s?400,00 ₽/);
  const reversed=await ledger(context);
  expect(reversed.entities.filter(e=>e.kind==='settlement'&&!e.data.voided_at)).toHaveLength(0);
  expect(reversed.entities.find(e=>e.id===card).data.balance_minor).toBe(5000000);
  await assertNoFinancialDatabase(page);
  watch.assertClean();
});

test('#375 #377 existing notes resolve without import and survive editing a recurring amount', async ({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch,create}=await startPackageTwo(page,context,'2026-12-30');
  const note='Расчётный период: Аванс\nКомментарий: оставить без изменений';
  const bill=randomUUID();
  for(const [id,direction,amount_minor,starts_on] of [
    [randomUUID(),'income',2000000,'2026-11-30'],
    [bill,'expense',240000,'2026-12-10'],
  ])await create('planner.obligation.create',{id,title:'Серия',direction,amount_minor,starts_on,note,
    timezone:'UTC',recurrence_unit:'month',recurrence_every:1,category:null});
  const before=await ledger(context);
  await page.goto('/');
  const advance=page.getByRole('article',{name:/^Аванс/});
  await expect(advance).toContainText(/Назначено\s*2\s?400 ₽.*Остаток по плану\s*17\s?600 ₽/);
  await page.getByRole('button',{name:'Скрыть суммы'}).click();
  await expect(advance).not.toContainText('₽');
  await page.getByRole('button',{name:'Показать суммы'}).click();
  expect((await ledger(context)).revision).toBe(before.revision);
  await view(page,'obligations');
  const region=await records(page);
  await region.locator('#plan-'+bill).getByText('Изменить запись').click();
  const form=region.getByRole('form',{name:'Редактор планировщика'});
  await expect(form.locator('[name=payPeriod]')).toHaveValue('Аванс');
  await expect(form.locator('[name=note]')).toHaveValue('Комментарий: оставить без изменений');
  await form.locator('[name=amount]').fill('2700');
  await form.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(form).not.toBeVisible();
  await page.reload();
  await view(page,'overview');
  await expect(advance).toContainText(/Назначено\s*2\s?700 ₽.*Остаток по плану\s*17\s?300 ₽/);
  const updated=await ledger(context);
  expect(updated.entities.find(e=>e.id===bill).data).toMatchObject({note,starts_on:'2026-12-10',amount_minor:270000});
  expect(updated.revision).toBe(before.revision+1);
  expect(updated.entities).toHaveLength(2);
  watch.assertClean();
});

test('#375 #377 February XLSX keeps March 30, the regular loan and a distinct extra payment',async({page,context},info)=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  const {watch}=await startPackageTwo(page,context,'2027-02-28');
  const file=info.outputPath('february.xlsx');
  execFileSync(process.env.FH_E2E_PYTHON,[resolve('tests/e2e/make_xlsx.py'),file,'--february']);
  await page.goto('/');
  await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  const preview=async()=>{
    await view(page,'settings');
    await page.locator('#main [data-action="excel-import"]').click();
    await page.locator('#excel-file').setInputFiles(file);
    await expect(page.locator('#excel-import-dialog')).toBeVisible();
    await expect(page.locator('#excel-import-summary')).toContainText(/Плановые доходы: 30\s?000\s₽/);
  };
  await preview();
  // The import returns to the overview. Let its preferences request finish before reloading in WebKit.
  const layout=page.waitForResponse(r=>r.request().method()==='GET'&&r.url().includes('/api/finance/v2/display/'));
  await page.locator('#excel-import-confirm').click();
  await expect(page.locator('#excel-import-dialog')).not.toBeVisible();
  const imported=await ledger(context);
  const loans=imported.entities.filter(e=>e.kind==='loan');
  expect(loans).toHaveLength(1);
  expect(loans[0].data).toMatchObject({opening_minor:5000000,payment_minor:250000,due_day:10,
    as_of_date:'2027-02-28',note:expect.stringContaining('Первый взнос из Excel: 2027-03-10')});
  expect(imported.entities.filter(e=>e.kind==='obligation'&&e.data.title==='Аванс')
    .map(e=>[e.data.starts_on,e.data.recurrence_unit]).sort()).toEqual([['2027-02-28','none'],['2027-03-30','month']]);
  expect(imported.entities.some(e=>['transaction','loan_payment','settlement'].includes(e.kind))).toBe(false);
  await expect(page.getByRole('article',{name:/^Аванс/})).toBeVisible();
  expect(await (await layout).finished()).toBeNull();
  await page.reload();
  await view(page,'overview');
  const advance=page.getByRole('article',{name:/^Аванс/});
  await expect(advance).toContainText(/Назначено\s*6\s?000 ₽.*Остаток по плану\s*14\s?000 ₽/);
  await page.getByLabel('Следующий месяц').first().press('Enter');
  if(page.viewportSize().width<=900)await page.getByRole('button',{name:/^Аванс · 30 марта/}).click();
  await expect(advance).toContainText(/Назначено\s*2\s?500 ₽.*Остаток по плану\s*17\s?500 ₽/);
  await view(page,'settings');
  await page.locator('#main [data-action="excel-import"]').click();
  await page.locator('#excel-file').setInputFiles(file);
  await expect(page.locator('#excel-import-summary')).toContainText('Пропущено повторов: 6');
  await expect(page.locator('#excel-import-confirm')).toBeDisabled();
  expect((await ledger(context)).entities).toEqual(imported.entities);
  watch.assertClean();
});

async function paydayFixtures(context,page,day){
  const fixture=await startPackageTwo(page,context,day);
  const card=await fixture.account('Карта выплат');
  async function add(title,starts_on,amount_minor,period,direction='expense',recurrence_unit='none'){
    const id=randomUUID();
    await fixture.create('planner.obligation.create',{id,title,starts_on,amount_minor,direction,timezone:'UTC',
      ...(period?{note:'Расчётный период: '+period}:{}),recurrence_unit,recurrence_every:1,category:null});
    return id;
  }
  await add('Зарплата','2026-12-15',4200000,'Зарплата','income','month');
  const advance=await add('Аванс','2026-12-30',2000000,'Аванс','income','month');
  await fixture.pay(card,advance,2000000,'2026-12-30');
  return {...fixture,card,add};
}

test('#379 #380 декабрьский аванс в январе, точная оплата и возврат в список',async({page,context,browser})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(120000);
  await page.setViewportSize({width:393,height:852});
  const {watch,card,add,email}=await paydayFixtures(context,page,'2027-01-05');
  await add('Страхование','2026-12-20',240000,'Зарплата');
  const first=await add('Страхование','2027-01-10',240000,'Аванс');
  await add('Репетитор','2027-01-11',360000,'Аванс');
  const before=await ledger(context);
  const other=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try {
    const second=await other.newPage(),watchSecond=await observe(other,second);
    await second.clock.setFixedTime(new Date('2027-01-05T12:00:00Z'));
    await loginViaUi(second,email);
    await page.goto('/');
    const panel=page.getByRole('article',{name:/Аванс · 30 декабря 2026/});
    const picker=page.getByRole('group',{name:'Выбор выплаты'});
    const metrics=panel.locator('.pay-metrics');
    const row=tab=>tab.locator('.payday').getByRole('button',{name:/Страхование.*Срок 10\.01\.2027/});
    await expect(picker.getByRole('button',{name:/Аванс/})).toHaveAttribute('aria-pressed','true');
    await expect(panel).toContainText(/Получено 20\s?000 ₽/);
    await expect(metrics).toContainText(/Назначено6\s?000 ₽К оплате6\s?000 ₽Остаток по плану14\s?000 ₽/);
    await expect(row(page)).toHaveAttribute('data-plan',first);
    await expect(page.locator('.fh-top')).not.toContainText('Страхование');
    await picker.getByRole('button',{name:/Зарплата/}).click();
    await expect(page.locator('.pay-row')).toHaveAttribute('data-occurrence','2026-12-20');
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(picker.getByRole('button',{name:/Зарплата/})).toHaveAttribute('aria-pressed','true');
    await picker.getByRole('button',{name:/Аванс/}).click();
    const sheet=page.locator('.payment-sheet');
    await row(page).press('Enter');
    await expect(sheet.locator('.bill-card')).toContainText('10.01.2027');
    await expect(sheet.getByLabel('Дата списания')).toHaveValue('2027-01-05');
    await page.goBack();
    await expect(row(page)).toBeFocused();
    expect((await ledger(context)).revision).toBe(before.revision);
    await row(page).click();
    await sheet.locator('.quick-amount').fill('900');
    await sheet.locator('.button-primary').click();
    await expect(row(page)).toContainText(/Частично.*Ещё 1\s?500 ₽/);
    await expect(metrics).toContainText(/Назначено6\s?000 ₽К оплате5\s?100 ₽Остаток по плану14\s?000 ₽/);
    await expect(row(page)).toBeFocused();
    const after=await ledger(context);
    expect(after.entities.filter(e=>e.kind==='settlement'&&e.data.obligation_id===first).map(e=>e.data)).toEqual([
      {obligation_id:first,occurrence_on:'2027-01-10',paid_on:'2027-01-05',amount_minor:90000,voided_at:null},
    ]);
    await row(page).click();
    await expect(row(page)).toHaveAttribute('data-account',card);
    await expect(sheet.locator('.quick-amount')).toHaveValue('1500');
    await expect(sheet.getByRole('combobox',{name:'Счёт',exact:true})).toHaveValue(card);
    await second.reload();
    await row(second).click();
    await expect(second.locator('.payment-sheet .quick-amount')).toHaveValue('1500');
    await second.locator('.payment-sheet .button-primary').click();
    await expect(second.locator('.quick-notice')).toContainText('Оплата записана');
    watch.assertClean();
    const conflict=page.waitForResponse(r=>r.url().endsWith('/v2/automation')&&r.request().postDataJSON()?.action==='quickSave');
    await sheet.locator('.button-primary').click();
    expect((await conflict).status()).toBe(409);
    await expect(sheet).toContainText('Этот платёж уже оплачен');
    await expect(sheet.locator('.button-primary')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(metrics).toContainText(/К оплате3\s?600 ₽/);
    await expect(panel.locator('.pay-row').last()).toContainText('Репетитор');
    await row(page).click();
    await expect(sheet).toContainText('Повторного списания не будет');
    await sheet.getByRole('button',{name:'Закрыть',exact:true}).click();
    expect((await ledger(context)).revision).toBe(after.revision+1);
    await page.getByRole('button',{name:'Следующий месяц'}).first().click();
    await picker.getByRole('button',{name:/Аванс · 30 января/}).click();
    await expect(page.locator('.payday .pay-row')).toHaveCount(0);
    await expect(page.locator('.payday')).toContainText('Ожидается');
    await view(page,'calendar');
    for(const date of ['2027-01-10','2027-01-11'])await expect(page.locator('.cal-day[data-date="'+date+'"] .cal-tokens i.expense')).toHaveCount(1);
    expect(watch.exceptions).toEqual([]);
    expect(watch.unplanned).toEqual([]);
    expect(watch.consoleErrors.length).toBeLessThanOrEqual(1);
    expect(watch.consoleErrors.filter(m=>!/^Failed to load resource: .*409\b/.test(m))).toEqual([]);
    watchSecond.assertClean();
  }finally{await other.close();}
});

test('#378 #379 2 и 18 назначений, дефицит, видимость и возврат к предыдущей выплате',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(150000);
  const {watch,card,add,pay}=await paydayFixtures(context,page,'2026-12-30');
  for(let i=0;i<18;i++){
    const date=i<16?'2026-12-'+(16+i):'2027-01-0'+(i-15);
    const id=await add(i===17?'Страхование загородного дома и дополнительного оборудования на следующий год':'Взнос '+(i+1),date,i===17?123456789:240000,'Зарплата');
    if(i===0)await pay(card,id,240000,date);
    if(i===15)await pay(card,id,90000,date,'2026-12-30');
  }
  await add('Взнос 1','2027-01-02',240000,'Аванс');
  await add('Взнос 2','2027-01-03',240000,'Аванс');
  await add('Не назначен','2026-12-31',9300,'');
  await page.setViewportSize({width:1920,height:1080});
  await page.goto('/');
  const salary=page.getByRole('article',{name:/^Зарплата/}),advance=page.getByRole('article',{name:/^Аванс/});
  await expect(salary.locator('.pay-row')).toHaveCount(18);
  await expect(advance.locator('.pay-row')).toHaveCount(2);
  await expect(salary).toContainText('Дефицит по плану');
  await expect(page.locator('.pay-other')).toContainText('Не назначен');
  expect((await salary.boundingBox()).height-(await advance.boundingBox()).height).toBeGreaterThan(500);
  for(const width of [1920,1440,960,720,430,393,320]){
    await page.setViewportSize({width,height:width>=1440?1080:852});
    if(width>900){
      for(const section of [salary,advance]){
        await expect(section.locator('.pay-row').first()).toBeInViewport({ratio:0.99});
        await expect(section.locator('.pay-metrics')).toBeInViewport({ratio:0.99});
      }
    }else{
      await page.getByRole('group',{name:'Выбор выплаты'}).getByRole('button',{name:/Зарплата/}).click();
    }
    await expect(salary.locator('.pay-row').last()).toContainText(/1\s?234\s?567,89 ₽/);
    const lines=await salary.locator('.pay-metrics strong,.pay-sum').evaluateAll(elements=>elements.map(el=>{
      const range=document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map(r=>Math.round(r.y))).size;
    }));
    expect(Math.max(...lines),'Amounts should be readable at '+width+'px').toBe(1);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  }
  await page.getByRole('button',{name:'Скрыть суммы'}).click();
  await expect(page.locator('.payday')).not.toContainText('₽');
  expect(await salary.ariaSnapshot()).not.toContain('₽');
  await page.getByRole('button',{name:'Показать суммы'}).click();
  const exact=salary.locator('.pay-row[data-occurrence="2026-12-29"]');
  await exact.evaluate(el=>el.scrollIntoView({block:'center'}));
  await exact.focus();
  const top=(await exact.boundingBox()).y;
  const before=await ledger(context);
  await exact.press('Enter');
  const sheet=page.locator('.payment-sheet');
  await expect(sheet).toContainText('29.12.2026');
  await page.keyboard.press('Escape');
  await expect(exact).toBeFocused();
  expect(Math.abs((await exact.boundingBox()).y-top)).toBeLessThan(3);
  expect((await ledger(context)).revision).toBe(before.revision);
  await exact.click();
  await sheet.locator('.quick-amount').fill('900');
  await sheet.locator('.button-primary').click();
  await expect(exact).toContainText(/Ещё 1\s?500 ₽/);
  const refresh=page.waitForResponse(r=>r.url().includes('/finance/v1/state')&&r.request().method()==='GET');
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState;
  });
  await refresh;
  await expect(exact).toBeFocused();
  expect(Math.abs((await exact.boundingBox()).y-top)).toBeLessThan(5);
  await page.locator('.pay-filter').click();
  await expect(salary.locator('.pay-row')).toHaveCount(17);
  await page.getByRole('button',{name:'Весь месяц'}).click();
  await expect(advance).toBeVisible();
  await expect(page.locator('.pay-other')).toContainText('Не назначен');
  watch.assertClean();
});

test('#380 обычный кредит, отдельный взнос и резерв открывают свой срок без проводок',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(90000);
  const {watch,create,card,add}=await paydayFixtures(context,page,'2026-12-30');
  const loan=randomUUID(),reserve=randomUUID();
  await create('planner.loan.create',{id:loan,title:'Автомобиль',opening_minor:1000000,
    payment_minor:100000,apr_basis_points:900,term_months:12,due_day:10,as_of_date:'2026-12-30',
    note:'Расчётный период: Аванс'});
  const extra=await add('Досрочный взнос','2027-01-11',100000,'Аванс');
  const bill=await add('Страхование','2027-01-12',500000,'Аванс');
  await create('reserve.create',{id:reserve,obligation_id:bill,account_id:card,title:'Резерв на страхование',
    target_minor:500000,opened_on:'2026-12-12',first_due_on:'2027-01-12',period_months:1,
    due_day:12,contribution_mode:'auto',opening_reserved_minor:0},[card,bill]);
  const before=await ledger(context);
  await page.goto('/');
  const rows=page.locator('.payday');
  const regular=rows.getByRole('button',{name:/Автомобиль.*10\.01\.2027/});
  await expect(regular).toHaveAttribute('data-source','loan');
  await regular.click();
  const confirm=page.getByRole('region',{name:'Подтверждение оплаты'});
  await expect(confirm).toContainText('Автомобиль · 2027-01-10');
  await confirm.getByRole('button',{name:'Отмена'}).click();
  await page.goBack();
  await expect(regular).toBeFocused();
  const payment=rows.getByRole('button',{name:/Досрочный взнос/});
  await expect(payment).toHaveAttribute('data-plan',extra);
  await payment.click();
  await expect(page.locator('.payment-sheet .bill-card')).toContainText('11.01.2027');
  await page.keyboard.press('Escape');
  await expect(payment).toBeFocused();
  const protectedBill=rows.getByRole('button',{name:/Страхование.*Резерв/});
  await protectedBill.click();
  await expect(page.getByLabel('Дата периода обязательства')).toHaveValue('2027-01-12');
  await expect(page.getByLabel('Резерв для оплаты')).toHaveValue(reserve);
  await page.goBack();
  await expect(protectedBill).toBeFocused();
  expect((await ledger(context)).revision).toBe(before.revision);
  await protectedBill.click();
  await expect(page.getByLabel('Резерв для оплаты')).toHaveValue(reserve);
  const save=page.getByRole('button',{name:'Сохранить оплату',exact:true});
  await expect(save).toBeEnabled();
  const summary=page.getByText('Записать оплату обязательства',{exact:true});
  await summary.click();
  await add('С другого устройства','2027-01-13',21000,'Аванс');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.daily-row').filter({hasText:'С другого устройства'})).toBeVisible();
  await summary.click();
  await expect(page.getByLabel('Дата периода обязательства')).toHaveValue('');
  await expect(page.getByLabel('Резерв для оплаты')).toHaveValue('');
  expect((await ledger(context)).revision).toBe(before.revision+1);
  watch.assertClean();
});

test('#378 #380 последний взнос меньше плана, погашенный кредит не создаёт долг',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  await page.setViewportSize({width:393,height:852});
  const {watch,create,card}=await paydayFixtures(context,page,'2027-01-12');
  const loan=randomUUID();
  await create('planner.loan.create',{id:loan,title:'Последний взнос',opening_minor:100000,
    payment_minor:60000,apr_basis_points:0,term_months:2,due_day:10,as_of_date:'2026-12-01',
    note:'Расчётный период: Аванс'});
  const pay=(paid_on,amount_minor)=>create('loan.payment.record',
    {loan_id:loan,account_id:card,amount_minor,paid_on,strategy:'term'},[card,loan]);
  await pay('2026-12-10',60000);
  await page.goto('/');
  const panel=page.getByRole('article',{name:/Аванс · 30 декабря/});
  const metrics=panel.locator('.pay-metrics');
  await expect(metrics).toContainText(/Назначено600 ₽К оплате400 ₽Остаток по плану19\s?400 ₽/);
  await pay('2027-01-10',40000);
  const closed=await ledger(context);
  await page.reload();
  await expect(metrics).toContainText(/Назначено600 ₽К оплате0 ₽Остаток по плану19\s?400 ₽/);
  const row=panel.locator('.pay-row');
  await expect(row).toContainText('Кредит закрыт');
  await expect(row).toContainText('Внесено 400 ₽');
  await expect(row).not.toContainText('Просрочено');
  await expect(page.locator('.overdue-payments').filter({hasText:'Последний взнос'})).toHaveCount(0);
  await row.click();
  await expect(page.locator('[data-linked-payment]')).toContainText('Внесено 400');
  await expect(page.getByRole('region',{name:'Подтверждение оплаты'})).toHaveCount(0);
  expect((await ledger(context)).revision).toBe(closed.revision);
  watch.assertClean();
});

test('#379 неполный план листается от отображённого декабря, без пропуска января',async({page,context})=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  await page.setViewportSize({width:393,height:852});
  const {watch,create}=await startPackageTwo(page,context,'2027-01-05');
  for(const [title,starts_on,direction,recurrence_unit] of [
    ['Разовый аванс','2026-12-30','income','none'],['Аренда','2027-01-10','expense','month'],
  ])await create('planner.obligation.create',{id:randomUUID(),title,starts_on,amount_minor:2000000,
    direction,timezone:'UTC',recurrence_unit,recurrence_every:1,category:null,note:'Расчётный период: Аванс'});
  await page.goto('/');
  const incomplete=page.getByText('Данные для распределения неполны.',{exact:false});
  await expect(incomplete).toBeVisible();
  await page.getByRole('button',{name:'Следующий месяц'}).first().click();
  await expect(page.locator('.pay-tools')).toContainText(/январь 2027/i);
  await page.getByRole('button',{name:'Предыдущий месяц'}).first().click();
  await expect(incomplete).toBeVisible();
  await page.getByRole('button',{name:'Предыдущий месяц'}).first().click();
  await expect(page.locator('.pay-tools')).toContainText(/ноябрь 2026/i);
  watch.assertClean();
});
test('#381–384 B+ перевод, частичная оплата, возврат к авансу',async({page,context,browser},testInfo)=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(120000);
  const {account,add,card,email,actor,profile}=await paydayFixtures(context,page,'2026-12-31');
  await page.setExtraHTTPHeaders({'X-E2E-Payday-Clock':'distribution'});
  const {projectAuthorizedCashflow}=await import('../../src/domain/cashflow/server-projection.ts');
  async function forecast(reserved,paid=0){
    const raw=await ledger(context);
    const checkpoint={profileId:profile,revision:raw.revision,openingDate:'2026-12-30',
      accounts:[card,target].map(id=>({id,currency:'RUB',openingBalanceCents:5000000}))};
    const {result}=projectAuthorizedCashflow(raw,profile,actor,checkpoint,'2026-12-31',1);
    expect(result.confirmedAsOfBalanceCents).toBe(12000000-paid);
    expect(result.confirmedAsOfReservedCents).toBe(reserved);
    expect(result.days.find(d=>d.date==='2027-01-11').expectedAvailableCents).toBe(11400000);
  }
  const capture=async name=>{
    if(process.env.FH_BPLUS_EVIDENCE)await page.screenshot({path:testInfo.outputPath(name+'.png')});
  };
  const target=await account('Для платежей');
  await add('Интернет','2027-01-10',240000,'Аванс');
  await add('ЖКХ','2027-01-11',360000,'Аванс');
  await page.goto('/');
  const panel=page.getByRole('article',{name:/Аванс · 30 декабря 2026/});
  await panel.getByRole('button',{name:/Распределить деньги/}).click();
  const work=page.getByRole('dialog',{name:/Аванс/});
  const form=page.locator('dialog.dist form');
  const click=async title=>work.getByRole('button',{name:title,exact:true}).first().click();
  const confirm=async()=>{
    await form.getByRole('button',{name:'Подтвердить'}).click();
    await expect(form).toHaveCount(0);
    await expect(work.getByText('Обновляем суммы…')).toHaveCount(0);
  };
  for(let i=0;i<2;i++){
    await click('Настроить');
    await form.locator('[name=method]').selectOption('transfer');
    await form.locator('[name=receiving]').selectOption(card);
    await form.locator('[name=source]').selectOption(card);
    await form.locator('[name=account]').selectOption(target);
    await form.getByRole('button',{name:'Сохранить'}).click();
    await expect(form).toHaveCount(0);
    await expect(work.getByRole('button',{name:'Настроить',exact:true}).filter({visible:true})).toHaveCount(1-i);
  }
  await forecast(0);
  await click('Деньги уже на счёте');
  await form.locator('input[name=part0]').fill('1200');
  await form.locator('input[name=part1]').fill('0');
  await expect(form.locator('output')).toContainText(/1\s?200/);
  await confirm();
  await expect(work.locator('.dist-amount')).toContainText(/4\s?800/);
  await forecast(120000);
  await capture('prepare');
  const original=page.viewportSize();
  for(const theme of ['light','dark']){
    if(await page.locator('body').getAttribute('data-theme')!==theme){
      await click('‹ Назад');
      await page.locator('#theme-toggle').click();
      await panel.getByRole('button',{name:/Распределить деньги/}).click();
    }
    await expect(page.locator('body')).toHaveAttribute('data-theme',theme);
    for(const width of original.width<900?[320,393,430]:[1440,1920,2560]){
      await page.setViewportSize({width,height:width>=1920?1080:width>=1440?900:852});
      await expect(work.locator('.dist-amount')).toContainText(/4\s?800/);
      await expect.poll(()=>work.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
      await work.evaluate(el=>el.scrollTop=0);
      await capture(theme+'-'+width);
    }
    await page.setViewportSize(original);
  }
  await page.reload();
  await expect(work.locator('.dist-amount')).toContainText(/4\s?800/);
  const second=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try {
    const other=await second.newPage();
    await other.clock.setFixedTime(new Date('2026-12-31T12:00:00Z'));
    await loginViaUi(other,email);
    await other.goto('/');
    await other.getByRole('button',{name:/Распределить деньги/}).first().click();
    const mirror=other.getByRole('dialog',{name:/Аванс/});
    await expect(mirror.locator('.dist-amount')).toContainText(/4\s?800/);
    await click('Перевёл');
    await confirm();
    await expect(work).toContainText('Все деньги распределены');
    await other.reload();
    await expect(mirror).toContainText('Все деньги распределены');
    await expect(mirror.locator('.dist-amount')).toHaveCount(0);
  } finally {await second.close()}
  await forecast(600000);
  await capture('funded');
  await expect(work.getByText('Перевёл',{exact:true})).toHaveCount(0);
  await click('Оплатил');
  await form.locator('input[name=part0]').fill('900');
  await confirm();
  await expect(work).toContainText(/Осталось оплатить · 5\s?100/);
  await forecast(510000,90000);
  await click('Отменить');
  await confirm();
  await forecast(600000);
  await expect(work).toContainText(/Осталось оплатить · 6\s?000/);
  await work.getByText(/Выполнено ·/).click();
  await click('Отменить действие');
  await confirm();
  await expect(work.locator('.dist-amount')).toContainText(/4\s?800/);
  await click('‹ Назад');
  await forecast(120000);
  await capture('dashboard');
  await expect(panel).toContainText(/Распределено 1\s?200/);
  await expect(panel.locator('.pay-row').first()).toHaveAttribute('data-account',target);
  await panel.getByRole('button',{name:/^Оплатил · Интернет/}).first().click();
  await form.locator('input[name=part0]').fill('1');
  await add('Проверка обновления','2026-12-22',1200,'Зарплата');
  const changed=await ledger(context);
  await page.evaluate(()=>{
    for(const state of ['hidden','visible']){
      Object.defineProperty(document,'visibilityState',{configurable:true,value:state});
      document.dispatchEvent(new Event('visibilitychange'));
    }
    delete document.visibilityState;
  });
  const stale=page.getByRole('dialog',{name:'Данные изменились'});
  await expect(stale).toBeVisible();
  await expect(form).toHaveCount(0);
  await page.keyboard.press('Enter');
  expect((await ledger(context)).revision).toBe(changed.revision);
  if(await stale.isVisible())await stale.getByRole('button',{name:'‹ Назад'}).click();
  if(page.viewportSize().width<=900)await page.getByRole('group',{name:'Выбор выплаты'}).getByRole('button',{name:/Зарплата/}).click();
  const salary=page.getByRole('article',{name:/^Зарплата/});
  await salary.getByRole('button',{name:/Распределить деньги/}).click();
  await page.reload();
  await expect(page.getByRole('dialog',{name:/Зарплата/})).toContainText('Проверка обновления');
});

test('#373 #385 #386 #387 XLSX, B+, rules, installments and two devices', async({page,context,browser}, info)=>{
  test.skip(!enabled,'requires account-only PostgreSQL');
  test.setTimeout(180000);
  page.setDefaultTimeout(14000);
  const {watch,account,create,pay,actor,profile,email}=await startPackageTwo(page,context,'2026-12-30');
  const chooseMonth=async(which,wanted)=>{
    const current=which.locator('.pay-tools strong');
    const order=['декабрь 2026','январь 2027','февраль 2027','март 2027','апрель 2027','май 2027'];
    await expect(current).toBeVisible();
    const label=(await current.innerText()).toLowerCase().trim();
    const index=order.findIndex(x=>label.includes(x));
    expect(index).toBeGreaterThanOrEqual(0);
    for(let i=index;i<wanted;i++){
      await which.locator('.pay-tools [data-action=next-month]').click();
      await expect(current).toContainText(new RegExp(order[i+1],'i'));
    }
  };
  const card=await account('Карта выплат'), other=await account('Для платежей');
  let clock='december';
  const file=info.outputPath('distribution.xlsx');
  execFileSync(process.env.FH_E2E_PYTHON,[resolve('tests/e2e/make_xlsx.py'),file,'--payday']);
  await page.goto('/');
  await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  await view(page,'settings');
  await page.locator('#main [data-action="excel-import"]').click();
  await page.locator('#excel-file').setInputFiles(file);
  await page.locator('#excel-import-confirm').click();
  await expect(page.locator('#excel-import-dialog')).not.toBeVisible();
  const imported=await ledger(context);
  const byName=title=>imported.entities.find(e=>e.kind==='obligation'&&e.data.title===title).id;
  const advance=byName('Аванс'), salary=byName('Зарплата');
  const dec=[advance,'2026-12-30'], mar=[advance,'2027-03-30'], apr=[salary,'2027-04-15'], second=[advance,'2027-04-30'];
  const jan=[{id:byName('Первый взнос'),date:'2027-01-10',amount:240000},{id:byName('Второй взнос'),date:'2027-01-11',amount:360000}];
  const api=async(data)=>{
    const resp=await context.request.post('/api/finance/v2/automation'+(data.action==='distributionOptions'?'?read=payday':''),{headers:{Origin:ORIGIN,
      'X-E2E-Payday-Clock':clock,'X-FH-Expected-Actor':actor,'X-FH-Expected-Profile':profile,
      ...(data.etag?{'If-Match':data.etag}:{})},data:{schema:4,...data}});
    expect(resp.status(),JSON.stringify([data.kind,data.action,(await resp.json()).detail??(await resp.json()).message])).toBe(200);
    return resp.json();
  };
  const options=()=>api({action:'distributionOptions'});
  const {decodeCompleteFinanceState}=await import('../../src/domain/accounts/server-snapshot.ts');
  const {buildLedgerAnalyticsReport}=await import('../../src/domain/analytics/ledger-adapter.ts');
  const {projectAuthorizedCashflow}=await import('../../src/domain/cashflow/server-projection.ts');
  const {projectServerPaymentPlanner}=await import('../../src/react/reserves-finance-gateway.ts');
  const {projectPayPeriods}=await import('../../src/domain/planner/pay-periods.mjs');
  const {distribution}=await import('../../src/react/distribution-model.ts');
  // Independently reconcile the ledger behind the journal, analytics and forecast
  // with the board and B+ checklist on the very same PostgreSQL revision.
  async function reconcile(income,expense,reserve,saved,when='2027-04-15'){
    const raw=await ledger(context);
    const o=await api({action:'distributionOptions'});
    expect(o.revision).toBe(raw.revision);
    const view=decodeCompleteFinanceState(raw,profile,actor);
    const report=buildLedgerAnalyticsReport({snapshot:view.ledger,expectedProfileId:profile,
      from:'2026-12-30',to:'2027-05-31',categories:view.budget.categories,
      categoryAssignments:view.budget.assignments});
    expect(report.totals).toMatchObject({incomeMinor:income,expenseMinor:expense});
    const sum=(kind,k)=>raw.entities.filter(x=>x.kind===kind).reduce((n,x)=>n+x.data[k],0);
    expect(sum('account','balance_minor')).toBe(10000000+income-expense);
    expect(sum('reserve','allocated_minor')).toBe(reserve);
    expect(sum('goal','saved_minor')).toBe(saved);
    expect(o.accounts.reduce((n,x)=>n+x.available,0)).toBe(10000000+income-expense-reserve-saved);
    const accounts=[card,other].map(id=>({id,currency:'RUB',openingBalanceCents:5000000}));
    const {result}=projectAuthorizedCashflow(raw,profile,actor,{profileId:profile,revision:raw.revision,
      openingDate:'2026-12-30',accounts},when,3);
    expect(result.confirmedAsOfBalanceCents).toBe(10000000+income-expense);
    expect(result.confirmedAsOfReservedCents).toBe(reserve+saved);
    const planner=projectServerPaymentPlanner(raw.entities);
    const keys=new Set();
    for(const month of ['2026-12','2027-01','2027-02','2027-03','2027-04','2027-05']){
      for(const p of projectPayPeriods(planner,month,profile,undefined,o)){
        const d=distribution(p,o);
        expect(d.left+d.paid+d.prepared).toBe(p.expenseCents);
        expect(p.netCents).toBe(p.incomeCents-p.expenseCents);
        for(const row of d.rows){
          expect(keys.has(row.key),row.key).toBe(false);
          keys.add(row.key);
        }
      }
    }
    return raw;
  }
  // Reuse the acknowledged revision across consecutive setup commands.
  const checked=new Set();
  let acknowledged;
  const write=async(payday,cmd,change=false)=>{
    const {revision,etag}=acknowledged??await options();
    const base={revision,etag,payday,...cmd};
    if(change){
      const preview=await api({...base,action:'paydayPreview'});
      expect((await ledger(context)).revision).toBe(revision);
      base.preview=preview.preview;
    }
    const request={action:change?'paydayChange':'distribution',token:randomUUID(),...base};
    const result=await api(request);
    expect(result.revision).toBe(revision+1);
    if(!checked.has(cmd.kind)){
      expect(await api(request)).toEqual(result);
      checked.add(cmd.kind);
    }
    acknowledged=result;
    return result;
  };
  const add=async(title,starts_on,amount_minor,period)=>{
    const id=randomUUID();
    await create('planner.obligation.create',{id,title,starts_on,amount_minor,direction:'expense',timezone:'UTC',
      note:'Расчётный период: '+period,recurrence_unit:'month',recurrence_every:1,category:null});
    return {id,date:starts_on};
  };
  await view(page,'overview');
  const article=(who,which=page)=>which.getByRole('article',{name:new RegExp('^'+who)});
  const show=async(who,which=page)=>{
    const tab=which.getByRole('group',{name:'Выбор выплаты'}).getByRole('button',{name:new RegExp('^'+who)});
    if(which.viewportSize().width<=900)await tab.click();
    return article(who,which);
  };
  await expect(await show('Зарплата')).toBeVisible();
  const december=await show('Аванс');
  await expect(december.locator('.pay-row')).toHaveCount(2);
  for (const part of jan)await expect(december.locator('[data-plan="'+part.id+'"]')).toHaveAttribute('data-occurrence',part.date);
  await expect(december).toContainText(/14\s?000 ₽/);
  await reconcile(0,0,0,0);
  await pay(card,advance,2000000,dec[1]);
  const transfer={method:'transfer',account:other,receiving:card,source:card};
  for(const item of jan)await write(dec,{kind:'configure',...item,...transfer});
  await write(dec,{kind:'here',parts:[{...jan[0],amount:120000}],total:120000});
  await reconcile(2000000,0,120000,0);
  const rent=await add('Аренда','2027-04-16',980000,'Зарплата');
  const phone=await add('Связь','2027-04-19',120000,'Зарплата');
  const power=await add('Электричество','2027-04-21',200000,'Зарплата');
  const bill=await add('Страхование','2027-04-22',180000,'Аванс');
  acknowledged=undefined;
  clock='rules';
  await page.setExtraHTTPHeaders({'X-E2E-Payday-Clock':clock});
  await page.clock.setFixedTime(new Date('2027-04-15T12:00:00Z'));
  const plan=async(p,amount)=>write(p,{kind:'plan',id:p[0],date:p[1],expected:p[1],amount},true);
  await plan(apr,2000000);await plan(mar,1200000);
  const immediate={method:'pay',source:card,receiving:card,account:card};
  for(const [item,config] of [[rent,immediate],[power,transfer]]){
    await write(apr,{kind:'rule',target:apr,...item,...config},true);
  }
  await write(mar,{kind:'rule',target:mar,...bill,...immediate},true);
  await write([advance,'2027-05-30'],{kind:'move',id:bill.id,date:'2027-06-22',target:[salary,'2027-05-15']},true);
  const o=await options();
  await api({action:'quickSave',revision:o.revision,etag:o.etag,token:randomUUID(),
    draft:{kind:'goal',account:card,day:'2028-04-30',amount:20000000,title:'Отпуск'}});
  const goal=(await options()).goals[0].id;
  const contribution=async(p,amount)=>write(p,{kind:'contribution',goal,id:p[0],date:p[1],
    ...immediate,method:'save',amount},true);
  acknowledged=undefined;
  await contribution(second,150000);
  await page.goto('/');
  await view(page,'overview');
  await chooseMonth(page,4);
  const salaryCard=await show('Зарплата');
  const dialog=page.locator('dialog.dist[open]');
  const confirm=async title=>{
    await dialog.getByRole('button',{name:title,exact:true}).click();
    await expect(dialog).toHaveCount(0);
    await expect(salaryCard.locator('.pd-edit')).toBeEnabled();
  };
  const row=title=>salaryCard.locator('li').filter({hasText:title}).first();
  await row('Связь').getByRole('button',{name:/Правило/}).click();
  await dialog.getByLabel('Способ').selectOption('transfer');
  await dialog.getByLabel('Куда поступают деньги').selectOption(card);
  await dialog.getByLabel('Источник денег').selectOption(card);
  await dialog.getByLabel('Счёт платежа').selectOption(other);
  await confirm('Запомнить распределение');
  await page.getByRole('button',{name:'Все правила'}).click();
  await dialog.getByRole('button',{name:'Настроить взнос'}).first().click();
  await dialog.getByLabel('Взнос, ₽').fill('3000');
  await confirm('Запомнить распределение');
  await expect(salaryCard).toContainText(/Назначено\s*16\s?000/);
  const receipt=async amount=>{
    await salaryCard.locator('.pd-edit').click();
    await dialog.getByLabel('Счёт зачисления').selectOption(card);
    await dialog.getByLabel('Получено сейчас').fill(amount);
    await confirm('Подтвердить зачисление');
  };
  await reconcile(2000000,0,120000,0);
  await receipt('13000');
  await reconcile(3300000,0,120000,0);
  await expect(salaryCard.locator('.pd-alert')).toContainText(/Не хватает 3\s?000/);
  await salaryCard.locator('.pd-alert').click();
  await expect(dialog).toContainText(/Связь.*1\s?000.*Электричество.*2\s?000/);
  if(process.env.FH_BPLUS_EVIDENCE)await page.screenshot({path:info.outputPath('funding-risk.png')});
  await page.keyboard.press('Escape');
  await expect(salaryCard.locator('.pd-alert')).toBeFocused();
  await page.emulateMedia({reducedMotion:'reduce'});
  const original=page.viewportSize();
  for(const theme of ['light','dark']){
    if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of original.width<900?[320,393,430]:[1440,1920,2560]){
      await page.evaluate(()=>window.scrollTo(0,0));
      await page.setViewportSize({width,height:width>=1920?1080:width>=1440?900:852});
      await expect(salaryCard.locator('.pd-alert')).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
      if(process.env.FH_BPLUS_EVIDENCE)await page.screenshot({path:info.outputPath('Aplus-'+theme+'-'+width+'.png')});
    }
  }
  await page.setViewportSize(original);
  await page.getByRole('button',{name:'Скрыть суммы'}).click();
  await expect(page.locator('.payday')).not.toContainText('₽');
  await expect(page.locator('.pd-alert,.pd-edit,.pd-all')).toHaveCount(0);
  await page.getByRole('button',{name:'Показать суммы'}).click();
  await receipt('7000');
  await reconcile(4000000,0,120000,0);
  await expect(salaryCard.locator('.pd-alert')).toHaveCount(0);
  const received=(await ledger(context)).entities.filter(e=>e.kind==='settlement'&&e.data.obligation_id===salary);
  expect(received.map(x=>x.data.amount_minor).sort((a,b)=>a-b)).toEqual([700000,1300000]);
  const next=await options();
  acknowledged=next;
  expect(next.reserves.find(r=>r.id===next.configs.find(c=>c.id===jan[0].id).reserve).amount).toBe(120000);
  await write(dec,{kind:'transfer',parts:[{...jan[0],amount:120000},jan[1]],total:480000});
  await reconcile(4000000,0,600000,0);
  await write(apr,{kind:'save',parts:[{id:goal,date:apr[1],amount:300000}],total:300000});
  await reconcile(4000000,0,600000,300000);
  await write(apr,{kind:'pay',parts:[{...rent,amount:980000}],total:980000});
  await reconcile(4000000,980000,600000,300000);
  await write(dec,{kind:'pay',parts:[{...jan[0],amount:90000}],total:90000});
  const state=await reconcile(4000000,1070000,510000,300000);
  const historical=raw=>raw.entities.filter(x=>['transaction','settlement','reserve','goal','account'].includes(x.kind));
  expect(state.entities.filter(x=>x.kind==='reserve').reduce((n,x)=>n+x.data.allocated_minor,0)).toBe(510000);
  await page.reload();
  await view(page,'overview');
  await chooseMonth(page,3);
  const march=await show('Аванс');
  const move=()=>march.locator('li').filter({hasText:'Страхование'}).getByRole('button',{name:/Перенести/}).click();
  await move();
  await dialog.getByLabel('Месяц выплаты').selectOption({label:'Апрель'});
  await expect(dialog.getByLabel('Год',{exact:true})).toHaveValue('2027');
  await dialog.getByLabel('На какую выплату').selectOption({index:1});
  await expect(dialog).toContainText(/10\s?200.*12\s?000.*4\s?000.*2\s?200/);
  if(process.env.FH_BPLUS_EVIDENCE)await page.screenshot({path:info.outputPath('move-preview.png')});
  if(original.width>900){
    await page.evaluate(()=>document.documentElement.style.zoom='2');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await page.evaluate(()=>document.documentElement.style.removeProperty('zoom'));
  }
  const destination=dialog.getByLabel('На какую выплату');
  await destination.selectOption({index:2});
  const understand=dialog.getByLabel('Понимаю риск, перенести один раз');
  await expect(understand).toBeVisible();
  const submit=dialog.getByRole('button',{name:'Подтвердить перенос'});
  await expect(submit).toBeDisabled();
  await understand.check();
  await expect(submit).toBeEnabled();
  await destination.selectOption({index:1});
  await expect(understand).toHaveCount(0);
  await destination.selectOption({index:2});
  await expect(understand).not.toBeChecked();
  await expect(submit).toBeDisabled();
  if(process.env.FH_BPLUS_EVIDENCE)await page.screenshot({path:info.outputPath('late-warning.png')});
  await page.keyboard.press('Escape');
  expect((await ledger(context)).revision).toBe(state.revision);
  await move();
  await dialog.getByLabel('На какую выплату').selectOption({index:1});
  await dialog.getByRole('button',{name:'Подтвердить перенос'}).click();
  await expect(dialog).toHaveCount(0);
  await expect(march).toContainText(/12\s?000/);
  await page.locator('.pay-tools [data-action=next-month]').click();
  await show('Зарплата');
  expect(historical(await reconcile(4000000,1070000,510000,300000))).toEqual(historical(state));
  await row('Страхование').getByRole('button',{name:'Вернуть по правилу'}).click();
  await confirm('Вернуть по правилу');
  await page.locator('.pay-tools [data-action=prev-month]').click();
  await show('Аванс');await move();
  await dialog.getByLabel('На какую выплату').selectOption({index:1});
  await dialog.getByRole('button',{name:'Этот и следующие'}).click();
  await dialog.getByRole('button',{name:'Подтвердить перенос'}).click();
  await expect(dialog).toHaveCount(0);
  await expect(march.locator('li').filter({hasText:'Страхование'})).toHaveCount(0);
  await expect(march.locator('.pd-edit')).toBeEnabled();
  const final=await reconcile(4000000,1070000,510000,300000);
  expect(historical(final)).toEqual(historical(state));
  acknowledged=undefined;
  clock='advance';
  await write(second,{kind:'receipt',operation:'record',amount:2000000,paidOn:second[1],account:card});
  await write(second,{kind:'save',parts:[{id:goal,date:second[1],amount:150000}],total:150000});
  const completed=await reconcile(6000000,1070000,510000,450000,'2027-04-30');
  expect(completed.entities.find(e=>e.id===goal).data.saved_minor).toBe(450000);
  const checkMay=async (which,reload=false)=>{
    await which.clock.setFixedTime(new Date('2027-05-15T12:00:00Z'));
    // Finish the foreground refresh before navigating. WebKit reports an interrupted
    // payday/daily read as a page error if the document disappears during the request.
    await which.waitForLoadState('networkidle');
    if(reload)await which.reload();
    else await which.goto('/');
    await view(which,'overview');
    await chooseMonth(which,5);
    const may=await show('Зарплата',which);
    await expect(may.locator('.pay-row[data-plan="'+bill.id+'"]')).toHaveCount(2);
    for(const d of ['2027-05-22','2027-06-22'])await expect(may.locator('[data-occurrence="'+d+'"]')).toContainText('Страхование');
    await expect(may.locator('.pd-goal')).toContainText(/Осталось внести 3\s?000/);
    await which.getByRole('button',{name:'Все правила'}).click();
    await expect(which.locator('dialog.dist')).toContainText(/по плану 4\s?500 ₽ · внесено 0 ₽/);
    await which.keyboard.press('Escape');
  };
  await checkMay(page);await checkMay(page,true);
  const mirror=await browser.newContext({baseURL:ORIGIN,viewport:original});
  try{
    const peer=await mirror.newPage();await loginViaUi(peer,email);await checkMay(peer);
    expect((await ledger(mirror)).entities).toEqual(completed.entities);
  }finally{await mirror.close()}
  expect((await ledger(context)).revision).toBe(completed.revision);
  watch.assertClean();
});

test('#367 no income, zero floor and restored checkpoint',async({page,context})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(120000);
 expect((await context.request.post('/__e2e__/personal-session?new_account=true')).status()).toBe(200);
 expect((await context.request.post('/api/auth/email/finance/session',{headers:{Origin:ORIGIN},data:{}})).status()).toBe(200);
 await page.goto('/');
 await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
 await expect(page.locator('#top-add')).toBeEnabled({timeout:30000});
 await view(page,'accounts-connected');
 await page.getByRole('button',{name:/Новый счёт/}).click();
 const accountDialog=page.getByRole('dialog');
 const name='Synthetic P1 account '+randomUUID();
 await accountDialog.getByLabel('Название').fill(name);
 await accountDialog.getByLabel(/Начальный остаток/).fill('20000');
 await accountDialog.getByRole('button',{name:'Сохранить'}).click();
 await expect(page.getByRole('heading',{name,exact:true})).toBeVisible({timeout:30000});
 const before=await ledger(context);
 await view(page,'cashflow');
 const form=page.getByRole('form',{name:'Подтверждение начального остатка'});
 const date=await page.evaluate(()=>{const d=new Date();return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');});
 await form.getByLabel('Дата начального остатка').fill(date);
 await form.getByLabel(name+' · ₽').fill('20000');
 await form.getByLabel(/Я подтверждаю/).check();
 await form.getByRole('button',{name:'Сверить и рассчитать'}).click();
 await expect(form).toBeHidden();
 const plan=page.getByRole('region',{name:'Финансовое планирование'});
 await expect(plan).toBeVisible();
 const save=plan.getByRole('button',{name:'Сохранить настройки бюджета'});
 await save.click();
 await expect(save).toHaveCount(0);
 await view(page,'overview');
 await page.reload();
 await view(page,'cashflow');
 await expect(plan).toBeVisible();
 await expect(form).toBeHidden();
 await expect(plan.getByLabel('Страховой остаток, ₽')).toHaveValue('0');
 expect((await ledger(context)).revision).toBe(before.revision);
});
