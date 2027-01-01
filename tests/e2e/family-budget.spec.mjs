import {test,expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {ORIGIN,view,observe,loginViaUi} from './helpers.mjs';
import {assertBudgetReaders,openFixture,previewStatement} from './package-one.mjs';

const enabled=process.env.FH_E2E_REAL_FINANCE==='yes'&&
  process.env.FH_E2E_ACCOUNT_ONLY==='yes'&&process.env.FH_E2E_FAMILY==='yes';
const prefix='/api/finance/v2';
const headers={Origin:ORIGIN};

test('#354/#357 all family readers use the same scoped pages and leave personal funds alone',async({page,context})=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(120000);
  const watch=await observe(context,page);
  await assertBudgetReaders(page,context,5000,45001,true);
  const personal=await context.request.get('/api/finance/v1/state');
  expect(personal.status()).toBe(200);
  expect((await personal.json()).entities).toEqual([]);
  watch.assertClean();
});

test('#355 late personal selection must not discard a bank preview after reload',async({page,context})=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  const watch=await observe(context,page);
  const id=await openFixture(page,context,'bank');
  // Exercise an actual preview before reload. The first page must finish its reads
  // before the test delays only the next page's space list.
  await expect(page.locator('.fh-family-role:visible')).toHaveText('Личный бюджет');
  const firstChoice=await previewStatement(page);
  await expect(firstChoice.locator('option').nth(1)).toHaveAttribute('value',id+'|2026-12-08');
  await expect(firstChoice).toBeEnabled();
  await page.addInitScript(()=>{
    const send=window.fetch;
    const ready=new Promise(resolve=>{window.releaseSpaces=resolve;});
    window.fetch=async(...args)=>{
      const response=await send(...args);
      if(new URL(response.url).pathname==='/api/finance/v2/spaces')await ready;
      return response;
    };
  });
  await page.reload();
  const choice=await previewStatement(page);
  await choice.selectOption(id+'|2026-12-08');
  await page.evaluate(()=>window.releaseSpaces());
  await expect(page.locator('.fh-family-role:visible')).toHaveText('Личный бюджет');
  await expect(choice).toHaveValue(id+'|2026-12-08');
  watch.assertClean();
});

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
  await view(page,'obligations');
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
    await expect(page.locator(".fh-family-toolbar").getByText("Личный бюджет",{exact:true})).toBeVisible({timeout:30000});await expect(selector).toHaveCount(0);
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
    await expect(viewerPage.locator(".fh-family-toolbar").getByText("Личный бюджет",{exact:true})).toBeVisible({timeout:30000});await expect(viewerPage.getByRole('combobox',{name:'Финансовое пространство'})).toHaveCount(0);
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
    await editorPage.clock.setFixedTime(new Date('2026-12-30T12:00:00Z'));
    await editorPage.goto('/');
    await expect(editorPage.locator(".fh-family-toolbar").getByText("Личный бюджет",{exact:true})).toBeVisible({timeout:30000});await expect(editorPage.getByRole('combobox',{name:'Финансовое пространство'})).toHaveCount(0);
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
      await editorPage.locator('#main [data-action="excel-import"]').click();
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
    await view(editorPage,'overview');
    const sharedAdvance=editorPage.getByRole('article',{name:/^Аванс/});
    await expect(sharedAdvance).toContainText(/Назначено\s*1\s?500 ₽.*Остаток по плану\s*81\s?500 ₽/);
    expect((await state(context,owner,first)).revision).toBe(bankState.revision);
    await view(editorPage,'settings');
    await expect(editorPage.locator('[data-action="excel-import"]')).toHaveCount(0);
    await expect(editorPage.locator('#top-add')).toBeDisabled();
    await expect(editorPage.locator('[data-settings-card="account-reset"]')).toHaveCount(0);
    await expect(editorPage.locator('[data-settings-card="family-data"]')).toContainText('Только чтение');
    page.once('dialog',prompt=>prompt.accept());
    await admin.getByRole('button',{name:'Архивировать семью'}).click();
    await expect(admin.getByRole('status')).toContainText('выполнено');
    await expect(admin.getByRole('button',{name:'Архивировать семью'})).toHaveCount(0);
    await admin.getByRole('button',{name:'Закрыть'}).click();
    await select(page,second);
    expect((await state(context,owner,second)).entities).toEqual([]);
    await view(page,'overview');
    await expect(page.locator('.payday')).toHaveCount(0);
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
    await expect(memberPage.locator(".fh-family-toolbar").getByText("Личный бюджет",{exact:true})).toBeVisible({timeout:30000});await expect(memberPage.getByRole('combobox',{name:'Финансовое пространство'})).toHaveCount(0);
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

test('family UI: two actors on two contexts each, scoped totals, forecast and late snapshot',async({browser,page,context})=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(150000);
  const viewerContext=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  const ownerSecond=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  const viewerSecond=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  const date=new Date().toISOString().slice(0,10), month=date.slice(0,7), day=month+'-01';
  const uid=()=>randomUUID();
  const tag=uid().slice(0,8);
  const account=uid(), expense=uid(), category=uid(), goal=uid();
  async function create(name) {
    const response=await context.request.post(prefix+'/families',{headers,data:{name}});
    expect(response.status()).toBe(201);
    return (await response.json()).profile_id;
  }
  async function get(ctx,actor,profile){
    const scope=profile?{'X-FH-Family-Profile':profile,'X-FH-Expected-Profile':profile,'X-FH-Expected-Actor':actor.id}:{};
    const response=await ctx.request.get('/api/finance/v1/state',{headers:scope});
    expect(response.status()).toBe(200);
    return {body:await response.json(),etag:response.headers()['etag'],scope};
  }
  async function post(ctx,actor,profile,action,payload,ids=[],mutation=uid()){
    const current=await get(ctx,actor,profile);
    const revisions=Object.fromEntries(current.body.entities.map(row=>[row.id,row.entity_revision]));
    const response=await ctx.request.post(prefix+'/commands',{headers:{...headers,...current.scope,
      'If-Match':current.etag,'Idempotency-Key':mutation,'X-FH-Offline-Sync':'1'},data:{
      schema_version:2,client_mutation_id:mutation,base_revision:current.body.revision,
      action,expected_entity_revisions:Object.fromEntries(ids.map(id=>[id,revisions[id]])),payload,
    }});
    expect(response.status(),action+' '+await response.text()).toBe(201);
  }
  const metrics=target=>target.locator('.fh-an-metric strong');
  try{
    const owner=await signed(context), viewer=await signed(viewerContext);
    const first=await create('Семья отчётов '+tag), second=await create('Другая семья '+tag);
    const invitation=await context.request.post(prefix+'/families/'+first+'/invitations',{headers,
      data:{kind:'email',recipient:viewer.email,role:'viewer'}});
    expect(invitation.status()).toBe(202);
    const inbox=(await (await viewerContext.request.get(prefix+'/family-invitations')).json()).invitations;
    expect((await viewerContext.request.post(prefix+'/families/'+first+'/invitations/'+inbox[0].id+'/actions',
      {headers,data:{action:'accept'}})).status()).toBe(200);
    for(const [profile,name,income] of [[first,'Общий счёт '+tag,250000],[second,'Второй счёт '+tag,7700],[null,'Личный счёт '+tag,9900]]){
      await post(context,owner,profile,'account.create',{id:account,name,kind:'bank',currency:'RUB',opening_minor:2000000});
      await post(context,owner,profile,'transaction.record',{id:uid(),account_id:account,kind:'income',occurred_on:day,signed_minor:income},[account]);
    }
    await post(context,owner,first,'transaction.record',{id:expense,account_id:account,kind:'expense',occurred_on:day,signed_minor:-150000},[account]);
    await post(context,owner,first,'budget.category.create',{id:category,name:'Категория семьи '+tag});
    await post(context,owner,first,'budget.create',{id:uid(),category_id:category,from_month:month,limit_minor:300000,recurrence:'monthly'});
    await post(context,owner,first,'budget.category.assign',{transaction_id:expense,category_id:category},[expense]);
    const goalMutation=uid();
    await post(context,owner,first,'goal.append',{goal_id:goal,account_id:account,event:{
      id:goalMutation,type:'create',on:day,title:'Семейная цель '+tag,category:'other',targetCents:500000,
      targetDate:'2099-01-01',openingCents:0,monthlyCents:null,plannedFunding:'virtual'}},[account],goalMutation);

    // Hold a real HTTP response after it has reached the browser. The previous
    // scope's transport must discard it even if the request has already resolved.
    await page.addInitScript(()=>{
      const actual=window.fetch.bind(window);
      window.fetch=async (input,init)=>{
        const response=await actual(input,init);
        const url=new URL(typeof input==='string'?input:input.url,location.origin);
        if(window.__heldFamilyProfile && url.pathname==='/api/finance/v1/state' &&
            new Headers(init?.headers).get('X-FH-Family-Profile')===window.__heldFamilyProfile){
          window.__heldFamilyProfile=null;
          window.__familySnapshotHeld=true;
          await new Promise(resolve=>{window.__releaseFamilySnapshot=resolve;});
        }
        return response;
      };
    });
    const pages=[page,await viewerContext.newPage(),await ownerSecond.newPage(),await viewerSecond.newPage()];
    // Same immutable FH identities, independent browser contexts and real sessions.
    const bootstrapStatuses=[];
    for(const p of pages){
      await p.clock.setFixedTime(new Date(date+'T12:00:00Z'));
      p.on('response',response=>{
        if(new URL(response.url()).pathname==='/api/auth/email/finance/session')bootstrapStatuses.push(response.status());
      });
    }
    await observe(ownerSecond,pages[2]);
    await observe(viewerSecond,pages[3]);
    await loginViaUi(pages[2],owner.email);
    await loginViaUi(pages[3],viewer.email);
    await page.goto('/');
    await pages[1].goto('/');
    await expect(page.getByRole('combobox',{name:'Финансовое пространство'})).toBeVisible({timeout:30000});
    await page.evaluate(id=>{window.__heldFamilyProfile=id;},first);
    await select(page,first);
    await expect.poll(()=>page.evaluate(()=>window.__familySnapshotHeld===true)).toBe(true);
    await select(page,second);
    await view(page,'analytics');
    await expect(metrics(page)).toHaveText(['77,00 ₽','0,00 ₽','77,00 ₽']);
    await page.evaluate(()=>window.__releaseFamilySnapshot?.());
    await expect(metrics(page)).toHaveText(['77,00 ₽','0,00 ₽','77,00 ₽']);
    await select(page,first);
    await expect(metrics(page)).toHaveText(['2 500,00 ₽','1 500,00 ₽','1 000,00 ₽']);
    for(const p of pages.slice(1)){
      await select(p,first);
      await view(p,'analytics');
      await expect(metrics(p)).toHaveText(['2 500,00 ₽','1 500,00 ₽','1 000,00 ₽']);
    }
    const reader=pages[1];
    await view(page,'accounts-connected');
    const activity=page.locator('.p6-family');
    await activity.locator('summary').first().click();
    await activity.getByText('Показать расходы и историю').click();
    await activity.getByRole('button',{name:'Распределить',exact:true}).click();
    await activity.locator('select[name=payer]').selectOption(owner.id);
    for(const input of await activity.locator('input[type=checkbox][name]').all())await input.check();
    await activity.getByText('Сохранить распределение').click();
    await expect(activity).toContainText('Доли сохранены');
    await expect(activity).toContainText('750,00 ₽');
    await activity.screenshot({path:test.info().outputPath('shares.png')});
    await view(reader,'accounts-connected');
    const readerActivity=reader.locator('.p6-family');
    await readerActivity.locator('summary').first().click();
    await readerActivity.getByText('Показать расходы и историю').click();
    await expect(readerActivity).toContainText('750,00 ₽');
    await expect(readerActivity.getByText('Распределить',{exact:true})).toHaveCount(0);
    await view(page,'analytics');
    await reader.locator('[data-nav-group=accounts]:visible').click();
    const search=reader.locator('#account-journal').getByLabel('Поиск');
    await search.fill('Фильтр семейного бюджета');
    await expect(reader.locator('#account-journal').getByText(/Скачать CSV/)).toHaveCount(0);
    await reader.locator('[data-nav-group=more]:visible').click();
    const menu=reader.getByRole('group',{name:'Ещё',exact:true});
    await expect(menu.locator('.more-group button')).toHaveText(['Счета и кошельки','Настройки']);
    await menu.press('Escape');
    await view(reader,'budgets');
    const budget=reader.locator('.fh-budgets');
    await expect(budget).toContainText('Категория семьи '+tag);
    await expect(budget).toContainText('3 000,00 ₽');
    await expect(budget).toContainText('1 500,00 ₽');
    await expect(budget.getByRole('button',{name:'Лимит',exact:true})).toBeDisabled();
    await view(reader,'goals');
    const goals=reader.locator('.goal-workspace');
    await expect(goals).toContainText('Семейная цель '+tag);
    await expect(goals.getByRole('button',{name:'Создать цель',exact:true})).toBeDisabled();
    await view(reader,'cashflow');
    const forecast=reader.locator('.fh-cashflow');
    const confirm=forecast.getByRole('form',{name:'Подтверждение начального остатка'});
    await expect(confirm).toBeVisible();
    await confirm.getByLabel('Дата начального остатка').fill(day);
    await confirm.getByLabel('Общий счёт '+tag+' · ₽').fill('20000');
    await confirm.getByLabel(/Я подтверждаю указанные остатки/).check();
    await confirm.getByRole('button',{name:'Сверить и рассчитать'}).click();
    await expect(forecast.locator('.fh-cf-summary .fh-cf-metric').first()).toContainText('21 000,00 ₽');
    await expect(forecast.locator('.fh-cf-planfact')).toContainText('2 500,00 ₽');
    await expect(forecast.locator('.fh-cf-planfact')).toContainText('1 500,00 ₽');

    // The same viewer's personal selection must never reuse the family forecast.
    const personal=(await (await viewerContext.request.get(prefix+'/spaces')).json()).spaces[0].profile_id;
    await select(reader,personal);
    await expect(reader.getByText('Общий счёт '+tag+' · ₽',{exact:true})).toHaveCount(0);
    await expect(reader.locator('.fh-cashflow').getByRole('heading',{name:'Недостаточно данных'})).toBeVisible();
    await reader.locator('[data-nav-group=accounts]:visible').click();
    await expect(search).toHaveValue('');
    await expect(reader.locator('#account-journal')).not.toContainText('Общий счёт '+tag);
    const final=await get(context,owner,first);
    expect(final.body.entities.find(item=>item.kind==='account'&&item.id===account).data.balance_minor).toBe(2100000);
    expect((await get(context,owner,second)).body.entities.find(item=>item.kind==='account').data.balance_minor).toBe(2007700);
    expect((await get(context,owner,null)).body.entities.find(item=>item.kind==='account').data.balance_minor).toBe(2009900);
    expect(bootstrapStatuses).not.toContain(429);
    expect(bootstrapStatuses.length).toBeLessThan(20);
  }finally{
    await page.evaluate(()=>window.__releaseFamilySnapshot?.()).catch(()=>{});
    await viewerContext.close();
    await ownerSecond.close();
    await viewerSecond.close();
  }
});

test('#363–365 семейный расход, права просмотра и возврат в личный бюджет',async({browser,page,context})=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(90000);
  const viewerContext=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try{
    const watch=await observe(context,page);
    const viewer=await signed(viewerContext);
    await openFixture(page,context,'bank',true);
    const profile=await page.getByRole('combobox',{name:'Финансовое пространство'}).inputValue();
    const spaces=(await (await context.request.get(prefix+'/spaces')).json()).spaces;
    const personal=spaces.find(s=>s.profile_id!==profile).profile_id;
    const invitation=await context.request.post(prefix+'/families/'+profile+'/invitations',{headers,
      data:{kind:'email',recipient:viewer.email,role:'viewer'}});
    expect(invitation.status()).toBe(202);
    const inbox=(await (await viewerContext.request.get(prefix+'/family-invitations')).json()).invitations;
    expect((await viewerContext.request.post(prefix+'/families/'+profile+'/invitations/'+inbox[0].id+'/actions',
      {headers,data:{action:'accept'}})).status()).toBe(200);
    const quick=page.locator('.quick-entry');
    await page.locator('#top-add').click();
    await quick.getByLabel('Сумма в рублях').fill('1500');
    await quick.getByRole('button',{name:'Зачесть в платёж',exact:true}).click();
    await quick.getByRole('button',{name:'Сохранить и зачесть'}).click();
    const recent='.latest-activity .recent-item';
    await expect(page.locator(recent)).toHaveCount(1);
    const other=await viewerContext.newPage();
    const otherWatch=await observe(viewerContext,other);
    await other.clock.setFixedTime(new Date('2026-12-29T12:00:00Z'));
    await other.goto('/');
    await select(other,profile);
    await other.locator(recent).click();
    const details=other.locator('.quick-entry');
    await expect(details).toContainText('только для просмотра');
    await expect(details).toContainText('Тренировка');
    await expect(details.getByRole('button',{name:/Изменить связь|Снять связь|Зачесть/})).toHaveCount(0);
    await details.locator('.tool-icon').click();
    await select(page,personal);
    await expect(page.locator(recent)).toHaveCount(0);
    await expect(page.getByText('Тренировка',{exact:true})).toHaveCount(0);
    expect((await (await context.request.get('/api/finance/v1/state')).json()).entities).toEqual([]);
    otherWatch.assertClean();
    watch.assertClean();
  }finally{await viewerContext.close();}
});

test.describe('Семейный отчёт',()=>{
test.use({locale:'ru-RU'});
test('#368/#369 family settlements are private, scoped and read-only',async({browser,page,context},testInfo)=>{
  test.skip(!enabled,'requires disposable family PostgreSQL fixture');
  test.setTimeout(150000);
  const viewerContext=await browser.newContext({baseURL:ORIGIN,viewport:page.viewportSize()});
  try{
    const watch=await observe(context,page);
    const owner=await signed(context),viewer=await signed(viewerContext);
    const spaces=await (await context.request.get(prefix+'/spaces')).json();
    const personal=spaces.spaces.find(s=>s.type==='personal').profile_id;
    function fixture(args={}){
      return JSON.parse(execFileSync(process.env.FH_E2E_PYTHON,['-B',resolve('tests/e2e/family_settlements.py')],{
        input:JSON.stringify({owner:owner.id,viewer:viewer.id,personal,...args}),encoding:'utf8',
      }));
    }
    const before=fixture(),family=before.family;
    const report=page.locator('.p6-family');
    const toggle=report.locator('summary').first();
    const answer=report.locator('.family-pairs li');
    async function month(value,panel=report){
      const [year,number]=value.split('-');
      const yearControl=panel.getByLabel('Год',{exact:true});
      if(await yearControl.inputValue()!==year)await yearControl.fill(year);
      await panel.getByRole('combobox',{name:'Месяц',exact:true}).selectOption(number);
      await expect(yearControl).toHaveValue(year);
      await expect(panel.getByRole('combobox',{name:'Месяц',exact:true})).toHaveValue(number);
    }
    async function open(){
      await select(page,family);
      await view(page,'accounts-connected');
      await toggle.press('Enter');
      await month('2026-12');
      const result=page.waitForResponse(r=>r.url().endsWith('/automation')&&r.request().postDataJSON().action==='familyActivity');
      await report.getByText('Показать расходы и историю').click();
      const response=await result;
      expect(response.status()).toBe(200);
      expect(response.headers()['cache-control']).toContain('no-store');
      await expect(answer).toHaveCount(1);
      await expect(answer).toContainText(/Плательщик Участник \d+ → Получатель Вы.*2\s000\s₽/);
    }
    await page.goto('/');
    await open();
    await report.getByText('Как рассчитано',{exact:true}).press('Enter');
    await expect(report.getByText('Вклад участников')).toBeVisible();
    await expect(report.locator('.family-contribution')).toHaveCount(2);
    async function shot(key){
      await report.evaluate(el=>window.scrollBy({top:el.getBoundingClientRect().top-(innerWidth<=540?122:80),behavior:'instant'}));
      await page.screenshot({path:testInfo.outputPath(key+'.png'),animations:'disabled'});
    }
    await report.getByText('Вклад участников').click();
    for(const mode of ['light','dark']){
      if(await page.locator('body').getAttribute('data-theme')!==mode)await page.locator('#theme-toggle').click();
      await expect(page.locator('body')).toHaveAttribute('data-theme',mode);
      for(const width of [320,375,393,430,1440,1920]){
        await page.setViewportSize({width,height:width===1920?1080:width>430?900:852});
        await expect(answer).toBeVisible();
        expect(await report.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth+1&&
          document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
        if(width===1440||width===393)await shot('settlements-'+width+'-'+mode);
      }
    }
    const mobile=testInfo.project.name==='webkit-mobile';
    await page.setViewportSize(mobile?{width:393,height:852}:{width:1440,height:900});
    const axe=await new AxeBuilder({page}).include('.p6-family').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    expect(axe.violations).toEqual([]);
    await page.getByRole('button',{name:'Скрыть суммы',exact:true}).first().click();
    await expect(report).toContainText('Данные отчёта скрыты');
    expect(await report.innerHTML()).not.toMatch(/Участник \d|Продукты|₽|<progress|Плательщик/);
    await shot('private');
    await page.getByRole('button',{name:'Показать суммы',exact:true}).first().click();
    await expect(answer).toBeVisible();
    await toggle.click();
    await expect(answer).toHaveCount(0);
    await toggle.click();
    await expect(answer).toBeVisible();
    await report.getByText('Обновить',{exact:true}).click();
    await expect(answer).toBeVisible();
    await month('2026-10');
    await expect(answer).toHaveCount(2);
    await expect(report.locator('.family-pairs')).toContainText(/1\s000\s₽/);
    await expect(report.locator('.family-pairs')).toContainText(/4\s000\s₽/);
    await shot('three');
    await month('2026-09');
    await expect(report).toContainText('Компенсация не нужна');
    await month('2026-08');
    await expect(report).toContainText('В этом месяце нет общих расходов');
    // Delay only delivery to React, retaining the actual HTTP request, body and access checks.
    await page.evaluate(()=>{
      const original=window.fetch;
      window.fetch=async(...args)=>{
        const response=await original(...args);
        if(response.url.endsWith('/automation')&&JSON.parse(args[1].body).action==='familyActivity'){
          window.fetch=original;
          const decode=response.json.bind(response);
          response.json=async()=>{
            const data=await decode();
            await new Promise(resolve=>{window.releaseOldReport=resolve;});
            return data;
          };
        }
        return response;
      };
    });
    await month('2026-10');
    await page.waitForFunction(()=>typeof window.releaseOldReport==='function');
    await expect(report).toContainText('Загружаем расчёт');
    await month('2026-11');
    const inspect=report.getByRole('button',{name:'Проверить расходы'});
    await expect(inspect).toBeVisible();
    await page.evaluate(()=>window.releaseOldReport());
    await expect(inspect).toBeVisible();
    await expect(answer).toHaveCount(0);
    await shot('incomplete');
    await inspect.press('Enter');
    const payer=report.locator('select[name=payer]');
    await expect(payer).toBeFocused();
    await payer.selectOption(owner.id);
    const share=report.locator('input[type=checkbox][name]').first();
    await share.check();
    const refreshed=page.waitForResponse(r=>r.url().endsWith('/automation')&&r.request().postDataJSON().action==='familyActivity');
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    expect((await refreshed).status()).toBe(200);
    await expect(payer).toHaveValue(owner.id);
    await expect(share).toBeChecked();
    // The family report disappears before the personal account has finished loading.
    // Wait for that profile's real response before destroying its document in WebKit.
    const personalDaily=page.waitForResponse(r=>r.url().endsWith('/api/finance/v2/daily')&&
      r.request().method()==='GET'&&r.request().headers()['x-fh-expected-profile']===personal&&r.status()===200);
    await select(page,personal);
    await expect(report).toHaveCount(0);
    const loaded=await personalDaily;
    expect(await loaded.finished()).toBeNull();
    await page.reload();
    await open();
    const reader=await viewerContext.newPage();
    await observe(viewerContext,reader);
    await reader.goto('/');
    await select(reader,family);
    await view(reader,'accounts-connected');
    const panel=reader.locator('.p6-family');
    await panel.locator('summary').first().click();
    await month('2026-12',panel);
    await panel.getByText('Показать расходы и историю').click();
    await expect(panel.locator('.family-pairs')).toContainText(/Плательщик Вы → Получатель Участник \d/);
    await expect(panel.getByText('Только чтение')).toBeVisible();
    await expect(panel.getByText('Распределить',{exact:true})).toHaveCount(0);
    expect(fixture({family})).toEqual(before);
    watch.assertClean();
    fixture({family,revoke:true});
    await reader.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(panel).toHaveCount(0);
  }finally{await viewerContext.close();}
});
});
