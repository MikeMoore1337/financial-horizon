import {test,expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {ORIGIN,view,observe} from './helpers.mjs';

const enabled=process.env.FH_E2E_REAL_FINANCE==='yes'&&
  process.env.FH_E2E_ACCOUNT_ONLY==='yes'&&process.env.FH_E2E_FAMILY==='yes';
const prefix='/api/finance/v2';
const headers={Origin:ORIGIN};

async function signed(context){
  const login=await context.request.post('/__e2e__/personal-session?new_account=true');
  expect(login.status()).toBe(200);
  const {user}=await login.json();
  expect((await context.request.post('/api/auth/email/finance/session',{headers,data:{}})).status()).toBe(200);
  return user;
}
async function select(page,id){
  const control=page.getByRole('combobox',{name:'Финансовое пространство'});
  await expect(control).toBeVisible({timeout:30000});
  await control.selectOption(id);
  await expect(control).toHaveValue(id);
}
async function openFamily(page){
  await page.getByRole('button',{name:'Семья',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Семейные бюджеты'});
  await expect(dialog).toBeVisible();
  return dialog;
}
async function planner(page){
  await view(page,'settings');
  await page.getByRole('button',{name:'Платежи',exact:true}).click();
  const region=page.getByRole('region',{name:'Планировщик аккаунта'});
  await expect(region).toBeVisible({timeout:30000});
  return region;
}

test('family UI: personal isolation, invitation, viewer read-only and revocation',async({browser,page,context},testInfo)=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(150000);
  const viewerContext=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  const outsiderContext=await browser.newContext();
  try{
    const ownerWatch=await observe(context,page);
    const owner=await signed(context);
    const viewer=await signed(viewerContext);
    const outsider=await signed(outsiderContext);
    const viewerPage=await viewerContext.newPage();
    const viewerWatch=await observe(viewerContext,viewerPage);
    const name='Семья '+randomUUID().slice(0,8);
    const title='Общая оплата '+randomUUID().slice(0,8);
    await page.goto('/');
    const selector=page.getByRole('combobox',{name:'Финансовое пространство'});
    await expect(selector).toBeVisible({timeout:30000});
    const personal=(await (await context.request.get(prefix+'/spaces')).json()).spaces[0].profile_id;
    const dialog=await openFamily(page);
    await dialog.getByLabel('Название семьи').fill(name);
    await dialog.getByRole('button',{name:'Создать семью'}).click();
    await expect(dialog.getByRole('status')).toContainText('создан');
    await dialog.getByRole('button',{name:'Закрыть'}).click();
    const spaces=(await (await context.request.get(prefix+'/spaces')).json()).spaces;
    const family=spaces.find(item=>item.name===name).profile_id;
    await select(page,family);
    const originalViewport=page.viewportSize();
    for(const width of [320,393,originalViewport.width]){
      await page.setViewportSize({width,height:originalViewport.height});
      await expect(page.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible();
      expect(await page.locator('.fh-family-toolbar').evaluate(element=>
        element.getBoundingClientRect().right<=window.innerWidth+1)).toBe(true);
    }
    await page.setViewportSize(originalViewport);
    await page.locator('#theme-toggle').click();
    await page.screenshot({path:testInfo.outputPath('family-toolbar-dark.png')});
    await page.locator('#theme-toggle').click();
    const familyDialog=await openFamily(page);
    const axe=await new AxeBuilder({page}).include('.fh-family-dialog').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    expect(axe.violations).toEqual([]);
    await page.screenshot({path:testInfo.outputPath('family-administration-light.png')});
    await expect(familyDialog.getByRole('heading',{name:name})).toBeVisible();
    await familyDialog.getByLabel('Email',{exact:true}).fill(viewer.email);
    await familyDialog.getByLabel('Права').selectOption('viewer');
    await familyDialog.getByRole('button',{name:'Пригласить',exact:true}).click();
    await expect(familyDialog.getByRole('status')).toContainText('Запрос принят');
    await familyDialog.getByRole('button',{name:'Закрыть'}).click();

    const region=await planner(page);
    await region.getByRole('button',{name:'Новое обязательство'}).click();
    const form=region.getByRole('form',{name:'Редактор планировщика'});
    await form.locator('[name=title]').fill(title);
    await form.locator('[name=amount]').fill('1250');
    await form.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(region.getByText(title,{exact:true})).toBeVisible();
    const familyHeaders={'X-FH-Family-Profile':family,'X-FH-Expected-Profile':family,'X-FH-Expected-Actor':owner.id};
    const shared=await context.request.get('/api/finance/v1/state',{headers:familyHeaders});
    expect(shared.status()).toBe(200);
    expect(JSON.stringify(await shared.json())).toContain(title);
    const privateState=await context.request.get('/api/finance/v1/state');
    expect(JSON.stringify(await privateState.json())).not.toContain(title);
    await select(page,personal);
    await expect(page.getByText(title,{exact:true})).toHaveCount(0);

    await viewerPage.goto('/');
    await expect(viewerPage.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible({timeout:30000});
    const inbox=await openFamily(viewerPage);
    await expect(inbox.getByText(name,{exact:false})).toBeVisible();
    await inbox.getByRole('button',{name:'Принять',exact:true}).click();
    await expect(inbox.getByRole('status')).toContainText('обновлено');
    await inbox.getByRole('button',{name:'Закрыть'}).click();
    await select(viewerPage,family);
    const viewerRegion=await planner(viewerPage);
    await expect(viewerRegion.getByText(title,{exact:true})).toBeVisible();
    const create=viewerRegion.getByRole('button',{name:'Новое обязательство'});
    await expect(create).toBeDisabled();
    await viewerContext.setOffline(true);
    await expect(viewerPage.getByText(title,{exact:true})).toHaveCount(0,{timeout:30000});
    await viewerContext.setOffline(false);
    await select(viewerPage,family);
    await expect((await planner(viewerPage)).getByText(title,{exact:true})).toBeVisible();
    expect((await outsiderContext.request.get('/api/finance/v1/state',{headers:{
      'X-FH-Family-Profile':family,'X-FH-Expected-Profile':family,'X-FH-Expected-Actor':outsider.id,
    }})).status()).toBe(403);
    await select(page,family);
    const members=await openFamily(page);
    page.once('dialog',prompt=>prompt.accept());
    await members.getByRole('button',{name:'Исключить',exact:true}).click();
    await expect(members.getByRole('status')).toContainText('выполнено');
    await viewerPage.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(viewerPage.getByText(title,{exact:true})).toHaveCount(0,{timeout:30000});
    expect((await viewerContext.request.get('/api/finance/v1/state',{headers:{
      'X-FH-Family-Profile':family,'X-FH-Expected-Profile':family,'X-FH-Expected-Actor':viewer.id,
    }})).status()).toBe(403);
    const cache=await viewerPage.evaluate(async()=> {
      const paths=(await Promise.all((await caches.keys()).map(async key=>
        (await (await caches.open(key)).keys()).map(request=>new URL(request.url).pathname)))).flat();
      return paths.filter(path=>path.startsWith('/api/'));
    });
    expect(cache).toEqual([]);
    const financialDatabases=await viewerPage.evaluate(async()=>
      (await indexedDB.databases()).map(database=>database.name).filter(name=>
        name?.startsWith('financial-horizon-')));
    expect(financialDatabases).toEqual([]);
    expect(ownerWatch.unplanned).toEqual([]);
    expect(viewerWatch.unplanned).toEqual([]);
    expect(ownerWatch.exceptions).toEqual([]);
    expect(viewerWatch.exceptions).toEqual([]);
  }finally{await viewerContext.close();await outsiderContext.close();}
});


test('family UI: editor XLSX target, duplicate prevention, role change, archive and separate spaces',async({browser,page,context},testInfo)=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(150000);
  const editorContext=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try {
    const owner=await signed(context);
    const editor=await signed(editorContext);
    const tag=randomUUID().slice(0,8);
    const create=async name=>{
      const response=await context.request.post(prefix+'/families',{headers,data:{name}});
      expect(response.status()).toBe(201);
      return (await response.json()).profile_id;
    };
    const first=await create('Импорт '+tag);
    const second=await create('Другая семья '+tag);
    const invite=await context.request.post(prefix+'/families/'+first+'/invitations',{headers,
      data:{kind:'email',recipient:editor.email,role:'editor'}});
    expect(invite.status()).toBe(202);
    const editorPage=await editorContext.newPage();
    await editorPage.goto('/');
    await expect(editorPage.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible({timeout:30000});
    const inbox=await openFamily(editorPage);
    await inbox.getByRole('button',{name:'Принять',exact:true}).click();
    await expect(inbox.getByRole('status')).toContainText('обновлено');
    await inbox.getByRole('button',{name:'Закрыть'}).click();
    await select(editorPage,first);
    await view(editorPage,'settings');
    const file=testInfo.outputPath('family-budget.xlsx');
    const py=process.env.FH_E2E_PYTHON||(process.platform==='win32'?'py':'python3');
    const pythonArgs=process.platform==='win32'&&!process.env.FH_E2E_PYTHON?['-3']:[];
    execFileSync(py,[...pythonArgs,resolve('tests/e2e/make_xlsx.py'),file,'--with-loan']);
    const preview=async()=>{
      await editorPage.locator('[data-action="excel-import"]').click();
      await editorPage.locator('#excel-file').setInputFiles(file);
      await expect(editorPage.locator('#excel-import-dialog')).toBeVisible({timeout:30000});
      await expect(editorPage.locator('#excel-import-dialog .eyebrow')).toContainText('Импорт '+tag);
    };
    const state=async(ctx,actor,profile)=>{
      const response=await ctx.request.get('/api/finance/v1/state',{headers:profile?{
        'X-FH-Family-Profile':profile,'X-FH-Expected-Profile':profile,'X-FH-Expected-Actor':actor.id
      }:{}});
      expect(response.status()).toBe(200);
      return response.json();
    };
    const personalBefore=await state(editorContext,editor);
    const secondBefore=await state(context,owner,second);
    await preview();
    await expect(editorPage.locator('#excel-import-summary')).toContainText('4 доходов и расходов, 1 кредитов');
    await editorPage.locator('#excel-import-confirm').click();
    await expect(editorPage.locator('#excel-import-dialog')).not.toBeVisible({timeout:30000});
    const shared=await state(context,owner,first);
    expect(shared.entities).toHaveLength(5);
    expect((await state(editorContext,editor)).entities).toEqual(personalBefore.entities);
    expect((await state(context,owner,second)).entities).toEqual(secondBefore.entities);
    await view(editorPage,'settings');
    await preview();
    await expect(editorPage.locator('#excel-import-summary')).toContainText('Пропущено повторов: 5');
    await expect(editorPage.locator('#excel-import-confirm')).toBeDisabled();
    await editorPage.locator('#excel-import-dialog [data-action="cancel-excel-import"]').last().click();
    expect((await state(context,owner,first)).revision).toBe(shared.revision);
    const familyHeaders={'X-FH-Family-Profile':first,'X-FH-Expected-Profile':first,'X-FH-Expected-Actor':editor.id};
    const beforeBank=await editorContext.request.get('/api/finance/v1/state',{headers:familyHeaders});
    const mutation=randomUUID(), accountId=randomUUID();
    const account=await editorContext.request.post('/api/finance/v2/commands',{headers:{
      ...headers,...familyHeaders,'If-Match':beforeBank.headers()['etag'],'Idempotency-Key':mutation,
      'X-FH-Offline-Sync':'1'
    },data:{schema_version:2,client_mutation_id:mutation,base_revision:(await beforeBank.json()).revision,
      action:'account.create',expected_entity_revisions:{},
      payload:{id:accountId,name:'Семейная карта',kind:'bank',currency:'RUB',opening_minor:10000}}});
    expect(account.status()).toBe(201);
    await editorPage.getByRole('button',{name:'Банковские выписки',exact:true}).click();
    const csv={name:'family-bank.csv',mimeType:'text/csv',buffer:Buffer.from(
      'Дата;Сумма;Описание;Счёт;Тип;ID\n07.11.2026;-25,00;Семейная покупка;Семейная карта;расход;FAMILY-BANK-'+tag+'\n')};
    await editorPage.locator('.fh-bank-file input[type="file"]').setInputFiles(csv);
    await expect(editorPage.getByRole('button',{name:/Подтвердить импорт 1 операц/})).toBeEnabled();
    await editorPage.getByRole('button',{name:/Подтвердить импорт 1 операц/}).click();
    await expect(editorPage.getByText('Импорт подтверждён: 1 операций')).toBeVisible();
    const bankState=await state(context,owner,first);
    expect(bankState.entities.find(item=>item.id===accountId).data.balance_minor).toBe(7500);
    expect((await state(editorContext,editor)).entities).toEqual(personalBefore.entities);
    expect((await state(context,owner,second)).entities).toEqual(secondBefore.entities);
    await page.goto('/');
    await expect(page.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible({timeout:30000});
    await select(page,first);
    const admin=await openFamily(page);
    await admin.getByRole('button',{name:'Только чтение',exact:true}).click();
    await expect(admin.getByRole('status')).toContainText('выполнено');
    await editorPage.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(editorPage.getByText('Только чтение',{exact:true})).toBeVisible({timeout:30000});
    await view(editorPage,'settings');
    await expect(editorPage.locator('[data-action="excel-import"]')).toHaveCount(0);
    page.once('dialog',prompt=>prompt.accept());
    await admin.getByRole('button',{name:'Архивировать семью'}).click();
    await expect(admin.getByRole('status')).toContainText('выполнено');
    await expect(admin.getByRole('button',{name:'Архивировать семью'})).toHaveCount(0);
    await admin.getByRole('button',{name:'Закрыть'}).click();
    await select(page,second);
    expect((await state(context,owner,second)).entities).toEqual([]);
  }finally{await editorContext.close();}
});


test('family UI: invitation cancellation, decline, re-invitation, ownership transfer and leave',async({browser,page,context})=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(150000);
  const memberContext=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try {
    const owner=await signed(context);
    const member=await signed(memberContext);
    const name='Управление '+randomUUID().slice(0,8);
    const created=await context.request.post(prefix+'/families',{headers,data:{name}});
    expect(created.status()).toBe(201);
    const family=(await created.json()).profile_id;
    await page.goto('/');
    await expect(page.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible({timeout:30000});
    await select(page,family);
    const admin=await openFamily(page);
    const invite=async recipient=>{
      await admin.getByLabel('Email',{exact:true}).fill(recipient);
      await admin.getByRole('button',{name:'Пригласить',exact:true}).click();
      await expect(admin.getByRole('status')).toContainText('Запрос принят');
    };
    await invite('unknown-'+randomUUID()+'@example.invalid');
    await admin.getByRole('button',{name:'Отменить',exact:true}).click();
    await expect(admin.getByRole('status')).toContainText('обновлено');
    await expect(admin.getByText('Отменено',{exact:false})).toBeVisible();
    await invite(member.email);
    const memberPage=await memberContext.newPage();
    await memberPage.goto('/');
    await expect(memberPage.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible({timeout:30000});
    const inbox=await openFamily(memberPage);
    await inbox.getByRole('button',{name:'Отклонить',exact:true}).click();
    await expect(inbox.getByRole('status')).toContainText('обновлено');
    await inbox.getByRole('button',{name:'Закрыть'}).click();
    await invite(member.email);
    await openFamily(memberPage);
    await inbox.getByRole('button',{name:'Принять',exact:true}).click();
    await expect(inbox.getByRole('status')).toContainText('обновлено');
    await inbox.getByRole('button',{name:'Закрыть'}).click();
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(admin.getByRole('button',{name:'Передать владение'})).toBeVisible({timeout:30000});
    page.once('dialog',prompt=>prompt.accept());
    await admin.getByRole('button',{name:'Передать владение'}).click();
    await expect(admin.getByRole('status')).toContainText('выполнено');
    const info=await context.request.get(prefix+'/families/'+family);
    expect((await info.json()).role).toBe('editor');
    const memberInfo=await memberContext.request.get(prefix+'/families/'+family);
    expect((await memberInfo.json()).role).toBe('owner');
    page.once('dialog',prompt=>prompt.accept());
    await admin.getByRole('button',{name:'Покинуть семью'}).click();
    await expect(admin.getByRole('status')).toContainText('Доступ к пространству прекращён');
    expect((await context.request.get(prefix+'/families/'+family)).status()).toBe(403);
    expect((await memberContext.request.get(prefix+'/families/'+family)).status()).toBe(200);
    expect((await context.request.get('/api/finance/v1/state')).status()).toBe(200);
  }finally{await memberContext.close();}
});
