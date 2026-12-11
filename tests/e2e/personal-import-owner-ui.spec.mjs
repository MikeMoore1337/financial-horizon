import {test,expect} from '@playwright/test';
import {observe,visitGuest,logoutViaUi,view,addEntry,scopedState} from './helpers.mjs';

test('#69 import entry only for verified FH owner, no automatic financial POST',async({page,context})=>{
 const watch=await observe(context,page);
 const importPosts=[];
 page.on('request',req=>{
  if(req.method()==='POST'&&new URL(req.url()).pathname.startsWith('/api/finance/v1/import/')){
   importPosts.push(new URL(req.url()).pathname);
  }
 });
 await visitGuest(page);
 await view(page,'settings');
 await expect(page.locator('[data-action="backup"]')).toBeVisible();
 await expect(page.locator('[data-action="verify-backup"]')).toBeVisible();
 await expect(page.locator('[data-action="cloud-import"]')).toHaveCount(0);
 await expect(page.locator('[data-action="cloud-import-guest"]')).toHaveCount(0);
 expect(importPosts).toEqual([]);

 // Create a genuine revocable FH AuthStore cookie with the isolated E2E
 // identity fixture. Avoid consuming the global mail registration quota,
 // which made unrelated browser tests rate-limited after retries.
 const created=await context.request.post('/__e2e__/personal-session?enable_import_preview_stub=true');
 expect(created.status()).toBe(200);
 const owner=(await created.json()).user;
 expect(owner.id).toMatch(/^[0-9a-f]{32}$/);
 // A browser tab that was previously in guest mode retains its guest
 // sessionStorage key. Follow the app's actual successful-auth callback
 // transition, which clears guest mode and still revalidates the FH cookie.
 await page.goto('/?auth=success');
 await expect(page).toHaveURL('http://127.0.0.1:8791/');
 await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
 // Populate real native IndexedDB for the owner so the test can prove
 // that opening/cancelling import never mutates or removes existing records.
 await addEntry(page,'E2E owner local entry preserved',{amount:'43.27'});
 await view(page,'settings');
 const launch=page.locator('[data-action="cloud-import"]');
 await expect(launch).toBeVisible();
 await expect(launch).toHaveText(/Перенести данные в аккаунт/);
 expect(importPosts).toEqual([]);

 // File selection merely requests local password validation. No stage,
 // commit or restore POST can occur without a separate final owner consent.
 await launch.click();
 await page.locator('#cloud-import-file').setInputFiles({
  name:'synthetic-encrypted.json',mimeType:'application/json',
  buffer:Buffer.from('{"format":"financial-horizon-backup","version":1,"kdf":"PBKDF2-SHA256","iterations":310000,"salt":"AA","iv":"AA","ciphertext":"AA"}'),
 });
 await expect(page.locator('#password-dialog')).toBeVisible();
 await expect(page.locator('#password-heading')).toContainText('Проверить шифрованную копию для переноса');
 expect(importPosts).toEqual([]);
 await page.locator('#password-dialog .dialog-head button[value="cancel"]').click();
 await expect(page.locator('#password-dialog')).not.toBeVisible();
 expect(importPosts).toEqual([]);

 // A real logout removes the owner-only entry, not the local finance data.
 const snapshot=await scopedState(page,'account-state-v2:'+owner.id);
 expect(snapshot?.entries.some(e=>e.title==='E2E owner local entry preserved')).toBe(true);
 await logoutViaUi(page);
 await visitGuest(page);
 await view(page,'settings');
 await expect(page.locator('[data-action="cloud-import"]')).toHaveCount(0);
 await expect(page.locator('[data-action="cloud-import-guest"]')).toHaveCount(0);
 expect(importPosts).toEqual([]);
 expect(await scopedState(page,'account-state-v2:'+owner.id)).toEqual(snapshot);
 watch.assertClean();
});

test('#69 populated profile shows a read-only inventory and cannot submit',async({page,context})=>{
 const importPosts=[];
 page.on('request',req=>{
  if(req.method()==='POST'&&new URL(req.url()).pathname.startsWith('/api/finance/v1/import/'))
   importPosts.push(new URL(req.url()).pathname);
 });
 await visitGuest(page);
 const created=await context.request.post('/__e2e__/personal-session?enable_finance_stub=true&enable_reserves_stub=true&enable_transaction_stub=true&enable_import_preview_stub=true');
 expect(created.status()).toBe(200);
 const owner=(await created.json()).user;
 await page.goto('/?auth=success');
 await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
 await addEntry(page,'Synthetic local preview',{amount:'43.27'});
 await view(page,'settings');
 const before=await scopedState(page,'account-state-v2:'+owner.id);
 await page.locator('[data-action="backup"]').click();
 await page.locator('#password-form [name="password"]').fill('Example-only-passphrase-2026!');
 const download=page.waitForEvent('download');
 await page.locator('#password-form button[type="submit"]').click();
 const backup=await download;
 // The browser and IndexedDB are real; the finance HTTP server is synthetic.
 await page.locator('[data-action="cloud-import"]').click();
 await page.locator('#cloud-import-file').setInputFiles(await backup.path());
 await page.locator('#password-form [name="password"]').fill('Example-only-passphrase-2026!');
 await page.locator('#password-form button[type="submit"]').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Проверка профилей');
 await expect(page.locator('#cloud-import-summary')).toContainText('обязательств 2');
 await expect(page.locator('#cloud-import-summary')).toContainText('резервов 2');
 await expect(page.locator('#cloud-import-summary')).toContainText('операций 1');
 await expect(page.locator('#cloud-import-summary')).toContainText('Выберите действие для каждой записи');
 await expect(page.locator('#cloud-import-summary')).toContainText('Сходство не доказывает дубль');
 await expect(page.locator('#cloud-import-final-consent')).not.toBeVisible();
 await page.locator('#cloud-import-comparison summary').first().click();
 await expect(page.locator('#cloud-import-comparison')).toContainText('Synthetic local preview');
 await expect(page.locator('#cloud-import-comparison')).toContainText('Хостинг');
 await page.locator('#cloud-import-comparison summary').last().click();
 await expect(page.locator('#cloud-import-comparison')).toContainText('Synthetic transaction');
 await expect(page.locator('#cloud-import-comparison')).toContainText('Основной счёт:');
 await expect(page.locator('#cloud-import-comparison')).toContainText(
  new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',maximumFractionDigits:2,minimumFractionDigits:0}).format(-123.45));
 await expect(page.locator('[data-action="confirm-cloud-import"]')).toBeDisabled();
 await page.locator('#cloud-import-comparison select').first().selectOption('add');
 await page.locator('[data-action="prepare-cloud-merge"]').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Проверьте план переноса');
 await expect(page.locator('#cloud-import-dialog')).toContainText('сервер получит расшифрованные финансовые данные');
 await expect(page.locator('#cloud-import-summary')).toContainText('Добавить: 1, связать с сервером: 0');
 await expect(page.locator('#cloud-import-comparison label p').first()).toHaveText('Добавить отдельную запись');
 expect(await page.locator('#cloud-import-comparison').innerText()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
 await expect(page.locator('#cloud-import-final-consent')).not.toBeChecked();
 await expect(page.locator('[data-action="prepare-cloud-merge"]')).not.toBeVisible();
 await expect(page.locator('[data-action="confirm-cloud-import"]')).toBeEnabled();
 expect(await page.locator('#cloud-import-dialog .dialog-body').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 expect(importPosts).toEqual([]);
 expect(await scopedState(page,'account-state-v2:'+owner.id)).toEqual(before);
 await page.getByRole('button',{name:'Отмена'}).click();
 await expect(page.locator('#cloud-import-comparison')).toBeEmpty();
});

test.describe('synthetic bank response',()=>{
test.use({serviceWorkers:'block'});
test('#69 bank review shows an individually reversed server row as cancelled',async({page,context})=>{
 await visitGuest(page);
 const created=await context.request.post('/__e2e__/personal-session?enable_finance_stub=true&enable_import_preview_stub=true');
 expect(created.status()).toBe(200);
 const owner=(await created.json()).user;
 await page.goto('/?auth=success');
 await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
 await addEntry(page,'Synthetic local owner entry',{amount:'1.00'});
 await page.evaluate(async(userId)=>{
  const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('financial-horizon-browser-v1',1);
   request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  await new Promise((resolve,reject)=>{
   const tx=db.transaction('finance','readwrite'),store=tx.objectStore('finance');
   const key='account-state-v2:'+userId,request=store.get(key);
   request.onsuccess=()=>{
    const state=request.result;
    state.revision++;
    state.bankStatements={version:1,accounts:[{id:'11111111-1111-4111-8111-111111111111',
     name:'Synthetic local bank',currency:'RUB',openingMinor:10000}],operations:[],batches:[]};
    store.put(state,key);
   };
   tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
  db.close();
 },owner.id);
 await page.reload();
 await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
 await view(page,'settings');
 await page.locator('[data-action="backup"]').click();
 await page.locator('#password-form [name="password"]').fill('Synthetic-passphrase-2026!');
 const download=page.waitForEvent('download');
 await page.locator('#password-form button[type="submit"]').click();
 const backup=await download;
 const profile='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const account='22222222-2222-4222-8222-222222222222';
 const transaction='33333333-3333-4333-8333-333333333333';
 const reversal='44444444-4444-4444-8444-444444444444';
 const snapshot={schema_version:1,profile_id:profile,revision:3,currency:'RUB',entities:[
  {kind:'account',id:account,entity_revision:4,data:{name:'Synthetic server bank',currency:'RUB',
   opening_minor:10000,balance_minor:10000,reserved_minor:0,available_minor:10000}},
  {kind:'transaction',id:transaction,entity_revision:1,data:{kind:'expense',occurred_on:'2026-11-01',
   note:'Synthetic reversed payment',postings:[{account_id:account,signed_minor:-500}]}},
  {kind:'transaction',id:reversal,entity_revision:1,data:{kind:'reversal',
   reversed_transaction_id:transaction,postings:[{account_id:account,signed_minor:500}]}},
 ]};
 const history={schema_version:1,revision:3,rows:[{source_key:'a'.repeat(64),fingerprint:'b'.repeat(64),
  external_id:null,account_id:account,target_account_id:null,transaction_id:transaction,kind:'expense',
  occurred_on:'2026-11-01',amount_minor:500,description:'Synthetic reversed payment',category:null,status:'committed'}]};
 await page.route('**/api/auth/email/finance/session',route=>route.fulfill({json:{ok:true,profile_id:profile}}));
 await page.route('**/api/finance/v1/state**',route=>route.fulfill({json:snapshot,headers:{ETag:'"synthetic"'}}));
 await page.route('**/api/finance/v1/import/bank/rows',route=>route.fulfill({json:history,headers:{ETag:'"synthetic"'}}));
 await page.locator('[data-action="cloud-import"]').click();
 await page.locator('#cloud-import-file').setInputFiles(await backup.path());
 await page.locator('#password-form [name="password"]').fill('Synthetic-passphrase-2026!');
 await page.locator('#password-form button[type="submit"]').click();
 await expect(page.locator('#cloud-import-heading')).toHaveText('Сравнение банковской истории');
 const bankGroup=page.locator('#cloud-import-comparison details').filter({hasText:'Серверная банковская история'});
 await bankGroup.locator('summary').click();
 await expect(page.locator('#cloud-import-comparison')).toContainText('Synthetic reversed payment');
 await expect(bankGroup.locator('li').filter({hasText:'Synthetic reversed payment'}))
  .toContainText('отменена');
 await expect(page.locator('[data-action="confirm-cloud-import"]')).toBeDisabled();
});
});


test('#238 import remains hidden for an authenticated account without a server capability',async({page,context})=>{
 if(process.env.FH_E2E_REAL_FINANCE==='yes')test.skip();
 const created=await context.request.post('/__e2e__/personal-session');
 expect(created.status()).toBe(200);
 await page.goto('/?auth=success');
 await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
 await view(page,'settings');
 await expect(page.locator('[data-action="cloud-import"]')).toHaveCount(0);
 await expect(page.locator('[data-action="cloud-import-guest"]')).toHaveCount(0);
});
