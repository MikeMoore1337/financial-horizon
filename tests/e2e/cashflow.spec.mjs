import {test,expect} from '@playwright/test';
import {observe,view,scopedState,nativeDb} from './helpers.mjs';
import {readFileSync} from 'node:fs';
import {encryptBackup,decryptBackup} from '../../backup.js';
import {createGoal} from '../../src/domain/goals/engine.ts';

const fixed=new Date('2026-11-10T12:00:00Z');
async function entry(page,title,kind,amount,date){
 await view(page,'overview');
 await page.locator('#top-add').click();
 const f=page.locator('#entry-form');
 await f.locator('[name="title"]').fill(title);
 await f.locator('[name="kind"]').selectOption(kind);
 await f.locator('[name="amount"]').fill(amount);
 await f.locator('[name="date"]').fill(date);
 await f.locator('[name="recurrence"]').selectOption('once');
 await f.locator('button[type="submit"]').click();
 await expect(page.locator('#entry-dialog')).not.toBeVisible();
 await expect.poll(async()=>(await scopedState(page,'state'))?.entries.some(e=>e.title===title)).toBe(true);
}

test('#36 guest forecast needs explicit balance, catches deficit, changes horizon and works offline without writes',async({browser},testInfo)=>{
 const context=await browser.newContext({baseURL:'http://127.0.0.1:8791',serviceWorkers:'block'});
 try{
  const page=await context.newPage();
  const observer=await observe(context,page),financeCalls=[];
  page.on('request',req=>{if(req.url().includes('/api/finance/'))financeCalls.push(req.url());});
  await page.clock.setFixedTime(fixed);
  await page.goto('/?guest=1&fh_cashflow_e2e=1');
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  await view(page,'cashflow');
  const screen=page.locator('.fh-cashflow');
  await expect(screen.getByRole('heading',{name:'Недостаточно данных'})).toBeVisible();
  await expect(screen.getByRole('heading',{name:'Динамика остатка'})).toHaveCount(0);
  await screen.getByRole('button',{name:'Импорт выписки'}).click();
  await page.getByRole('textbox',{name:'Название'}).fill('Основной');
  await page.getByRole('textbox',{name:/Начальный остаток/}).fill('20000');
  await page.getByRole('button',{name:'Добавить счёт'}).click();
  await expect.poll(async()=>(await scopedState(page,'state'))?.bankStatements?.accounts?.length).toBe(1);
  await entry(page,'Синтетический платёж','expense','25000','2026-11-12');
  await entry(page,'Синтетическая зарплата','income','50000','2026-11-20');
  await view(page,'cashflow');
  const before=await nativeDb(page);
  const confirm=screen.getByRole('form',{name:'Подтверждение начального остатка'});
  await confirm.getByLabel('Дата начального остатка').fill('2026-11-01');
  await confirm.getByLabel('Основной · ₽').fill('19000');
  await confirm.getByLabel(/Я подтверждаю/).check();
  await confirm.getByRole('button',{name:'Сверить и рассчитать'}).click();
  await expect(confirm.getByRole('alert')).toContainText('Не удалось сверить');
  await confirm.getByLabel('Основной · ₽').fill('20000');
  await confirm.getByLabel(/Я подтверждаю/).check();
  await confirm.getByRole('button',{name:'Сверить и рассчитать'}).click();
  await expect(screen.getByRole('heading',{name:/Кассовый разрыв: 5.000,00 ₽/})).toBeVisible();
  await expect(screen.locator('.fh-cf-warning')).toContainText('12 нояб.');
  await screen.getByRole('button',{name:'Посмотреть день'}).click();
  await expect(screen.getByLabel('Дата детализации')).toHaveValue('2026-11-12');
  await expect(screen.locator('.fh-cf-detail')).toContainText('Синтетический платёж');
  for(const h of [1,3,6,12]){
   await screen.getByRole('button',{name:h+' мес.',exact:true}).click();
   await expect(screen.getByRole('button',{name:h+' мес.',exact:true})).toHaveAttribute('aria-pressed','true');
   await expect(screen.locator('.fh-cf-warning')).toContainText('12 нояб.');
  }
  await context.setOffline(true);
  await screen.getByRole('button',{name:'1 мес.',exact:true}).click();
  await expect(screen.getByRole('heading',{name:/Кассовый разрыв/})).toBeVisible();
  for(const width of [320,390,1440]){
   await page.setViewportSize({width,height:900});
   for(const theme of ['light','dark']){
    if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await page.screenshot({path:testInfo.outputPath('cashflow-'+width+'-'+theme+'.png'),fullPage:true});
   }
  }
  expect(await nativeDb(page)).toEqual(before);
  expect(financeCalls).toEqual([]);
  observer.assertClean();
 }finally{await context.close();}
});


test('#36 restored encrypted version-1 backup keeps records and never invents missing bank balances',async({browser})=>{
 const context=await browser.newContext({baseURL:'http://127.0.0.1:8791',serviceWorkers:'block'});
 try{
  const page=await context.newPage();
  const watcher=await observe(context,page);
  const password='Synthetic FH36 legacy backup phrase';
  const legacy={version:1,entries:[{id:'legacy-plan',title:'Старое обязательство',
    kind:'expense',amountCents:2500000,date:'2026-11-12',recurrence:'once',category:'Другое'}],
    loans:[],settlements:[],loanPayments:[],categories:['Другое'],audit:[],settings:{currency:'RUB'}};
  const encrypted=await encryptBackup(legacy,password);
  await page.clock.setFixedTime(fixed);
  await page.goto('/?guest=1&fh_cashflow_e2e=1');
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  await view(page,'settings');
  await page.locator('[data-action="restore"]').click();
  await page.locator('#restore-file').setInputFiles({name:'legacy-encrypted.json',mimeType:'application/json',
    buffer:Buffer.from(encrypted)});
  await expect(page.locator('#password-dialog')).toBeVisible();
  await page.locator('#password-form [name="password"]').fill(password);
  await page.locator('#password-form button[type="submit"]').click();
  await expect(page.locator('#confirmation-dialog')).toBeVisible();
  await page.locator('#confirm-yes').click();
  await expect.poll(async()=>(await scopedState(page,'state'))?.entries?.[0]?.id).toBe('legacy-plan');
  const before=await nativeDb(page);
  expect((await scopedState(page,'state')).entries).toEqual(legacy.entries);
  await view(page,'cashflow');
  const screen=page.locator('.fh-cashflow');
  await expect(screen.getByRole('heading',{name:'Недостаточно данных'})).toBeVisible();
  await expect(screen.getByRole('heading',{name:'Динамика остатка'})).toHaveCount(0);
  for(const h of [3,6,12]) await screen.getByRole('button',{name:h+' мес.',exact:true}).click();
  expect(await nativeDb(page)).toEqual(before);
  watcher.assertClean();
 }finally{await context.close();}
});

test('#42 real guest scenarios remain isolated, reset, reload and offline',async({browser})=>{
 const context=await browser.newContext({baseURL:'http://127.0.0.1:8791',serviceWorkers:'block'});
 try{
  const page=await context.newPage();page.setDefaultTimeout(10000);const watcher=await observe(context,page);const financeCalls=[];
  page.on('request',req=>{if(req.url().includes('/api/finance/'))financeCalls.push(req.url());});
  await page.clock.setFixedTime(fixed);await page.goto('/?guest=1&fh_cashflow_e2e=1');
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  await view(page,'cashflow');const screen=page.locator('.fh-cashflow');
  await screen.getByRole('button',{name:'Импорт выписки'}).click();
  await page.getByRole('textbox',{name:'Название'}).fill('Основной');
  await page.getByRole('textbox',{name:/Начальный остаток/}).fill('20000');
  await page.getByRole('button',{name:'Добавить счёт'}).click();
  await expect.poll(async()=>(await scopedState(page,'state'))?.bankStatements?.accounts?.length).toBe(1);
  await entry(page,'Сценарная зарплата','income','40000','2026-11-20');
  await entry(page,'Сценарный платёж','expense','25000','2026-11-15');
  await view(page,'cashflow');const before=await nativeDb(page);
  const confirm=screen.getByRole('form',{name:'Подтверждение начального остатка'});
  await confirm.getByLabel('Дата начального остатка').fill('2026-11-01');
  await confirm.getByLabel('Основной · ₽').fill('20000');await confirm.getByLabel(/Я подтверждаю/).check();
  await confirm.getByRole('button',{name:'Сверить и рассчитать'}).click();
  await screen.getByRole('button',{name:'Что будет, если?'}).click();
  await expect(screen.getByRole('heading',{name:'Что будет, если?'})).toBeVisible();
  await screen.getByRole('button',{name:'Создать сценарий'}).click();
  await screen.getByRole('button',{name:'Добавить параметр'}).click();
  let form=screen.getByRole('form',{name:'Параметры изменения'});
  await form.getByLabel('Тип изменения').selectOption('change');
  await form.getByLabel('Плановая запись').selectOption(await form.getByRole('option',{name:/Сценарная зарплата/}).getAttribute('value'));
  await form.getByRole('combobox',{name:'Изменение',exact:true}).selectOption('date');
  await expect(form.getByRole('combobox',{name:'Изменение',exact:true})).toHaveValue('date');await form.getByLabel('Новая дата').fill('2026-11-13');
  await form.getByRole('button',{name:'Добавить изменение'}).click();
  const minimum=screen.getByRole('row',{name:/Минимум доступных средств/});
  await expect(minimum.locator('td').nth(1)).toHaveText(/20[\s.]000,00 ₽/);
  await screen.getByRole('button',{name:'Создать сценарий'}).click();
  await screen.getByRole('button',{name:'Добавить параметр'}).click();form=screen.getByRole('form',{name:'Параметры изменения'});
  await form.getByLabel('Тип изменения').selectOption('expense');await form.getByLabel('Сумма, ₽').fill('7000');await form.getByLabel('Дата',{exact:true}).fill('2026-11-14');
  await form.getByRole('button',{name:'Добавить изменение'}).click();
  await expect(minimum.locator('td').nth(1)).toHaveText(/−12[\s.]000,00 ₽/);
  await screen.getByRole('button',{name:'Добавить параметр'}).click();
  form=screen.getByRole('form',{name:'Параметры изменения'});
  await form.getByRole('combobox',{name:'Тип изменения',exact:true}).selectOption('income');
  await form.getByLabel('Сумма, ₽',{exact:true}).fill('10000');
  await form.getByLabel('Дата',{exact:true}).fill('2026-11-16');
  await form.getByRole('button',{name:'Добавить изменение'}).click();
  const income=screen.getByRole('row',{name:/Ожидаемые доходы/});
  await expect(income.locator('td').nth(0)).toHaveText(/40[\s.]000,00 ₽/);
  await expect(income.locator('td').nth(1)).toHaveText(/50[\s.]000,00 ₽/);
  await expect(minimum.locator('td').nth(1)).toHaveText(/−12[\s.]000,00 ₽/);
  await screen.getByRole('button',{name:'Сценарий 1',exact:true}).click();
  await expect(income.locator('td').nth(1)).toHaveText(/40[\s.]000,00 ₽/);
  await expect(minimum.locator('td').nth(1)).toHaveText(/20[\s.]000,00 ₽/);
  for(const width of [320,390,1440]){
   await page.setViewportSize({width,height:900});
   for(const theme of ['light','dark']){
    if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
   }
  }
  await context.setOffline(true);
  await screen.getByRole('button',{name:'3 мес.',exact:true}).click();
  await expect(minimum.locator('td').nth(1)).toHaveText(/20[\s.]000,00 ₽/);
  await screen.getByRole('button',{name:'Сбросить сценарий'}).click();
  await expect(minimum.locator('td').nth(1)).toHaveText(await minimum.locator('td').nth(0).innerText());
  await screen.getByRole('button',{name:'Удалить сценарий'}).click();
  await expect(screen.getByRole('button',{name:'Сценарий 1',exact:true})).toHaveCount(0);
  expect(await nativeDb(page)).toEqual(before);expect(financeCalls).toEqual([]);
  await context.setOffline(false);await page.reload();
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  await view(page,'cashflow');await screen.getByRole('button',{name:'Что будет, если?'}).click();
  await expect(screen.getByRole('button',{name:'Сценарий 2',exact:true})).toHaveCount(0);
  expect(await nativeDb(page)).toEqual(before);watcher.assertClean();
 }finally{await context.close();}
});

test('#42 loan and goal UI projections stay out of real encrypted backups',async({browser})=>{
 const context=await browser.newContext({baseURL:'http://127.0.0.1:8791',serviceWorkers:'block',timezoneId:'UTC'});
 try{
  const page=await context.newPage();page.setDefaultTimeout(10000);
  const watcher=await observe(context,page),requests=[];
  page.on('request',req=>{if(req.url().includes('/api/finance/'))requests.push(req.url());});
  await page.clock.setFixedTime(fixed);
  await page.goto('/?guest=1&fh_cashflow_e2e=1');
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  const account='c0000000-0000-4000-8000-000000000001',goalId='c0000000-0000-4000-8000-000000000002';
  const loanId='c0000000-0000-4000-8000-000000000003',eventId='c0000000-0000-4000-8000-000000000004';
  const goal=createGoal({id:goalId,eventId,on:'2026-11-10',title:'FH42 цель',targetCents:600000,
   targetDate:'2027-05-10',monthlyCents:100000,openingCents:0});
  const original={version:2,revision:20,entries:[],settlements:[],loanPayments:[],categories:[],audit:[],settings:{currency:'RUB'},
   loans:[{id:loanId,title:'FH42 кредит',openingCents:1000000,paymentCents:100000,apr:0,termMonths:10,
    dueDay:15,asOfDate:'2026-11-10',schedule:[]}],
   bankStatements:{version:1,accounts:[{id:account,name:'FH42 счёт',currency:'RUB',openingMinor:2000000}],operations:[],batches:[]},
   guestGoals:{version:1,goals:[{id:goalId,kind:'goal',entity_revision:1,data:{account_id:account,event_log:goal.events,saved_minor:0}}]}};
  const pass='Synthetic FH42 backup passphrase';
  const encrypted=await encryptBackup(original,pass);
  await view(page,'settings');
  await page.locator('[data-action="restore"]').click();
  await page.locator('#restore-file').setInputFiles({name:'fh42-fixture.json',mimeType:'application/json',buffer:Buffer.from(encrypted)});
  await page.locator('#password-form [name="password"]').fill(pass);
  await page.locator('#password-form button[type="submit"]').click();
  await expect(page.locator('#confirmation-dialog')).toBeVisible();
  await page.locator('#confirm-yes').click();
  await expect.poll(async()=>(await scopedState(page,'state'))?.guestGoals?.goals?.[0]?.id).toBe(goalId);
  const before=await nativeDb(page),beforeState=await scopedState(page,'state');
  await view(page,'cashflow');
  const screen=page.locator('.fh-cashflow'),proof=screen.getByRole('form',{name:'Подтверждение начального остатка'});
  const confirm=async()=>{
   await proof.getByLabel('Дата начального остатка').fill('2026-11-10');
   await proof.getByLabel('FH42 счёт · ₽').fill('20000');await proof.getByLabel(/Я подтверждаю/).check();
   await proof.getByRole('button',{name:'Сверить и рассчитать'}).click();
  };
  await confirm();
  await screen.getByRole('button',{name:'Что будет, если?'}).click();
  await screen.getByRole('button',{name:'Создать сценарий'}).click();
  await screen.getByRole('button',{name:'Добавить параметр'}).click();
  let form=screen.getByRole('form',{name:'Параметры изменения'});
  await form.getByRole('combobox',{name:'Тип изменения',exact:true}).selectOption('loan');
  await form.getByRole('combobox',{name:'Кредит',exact:true}).selectOption(loanId);
  await form.getByLabel('Подтверждённый основной долг, ₽',{exact:true}).fill('10000');
  await form.getByLabel('Оставшийся срок, мес.',{exact:true}).fill('10');
  await form.getByLabel('Дата следующего платежа',{exact:true}).fill('2026-11-15');
  await form.getByLabel('Договорный день месяца',{exact:true}).fill('15');
  await form.getByRole('combobox',{name:'Расчёт дней',exact:true}).selectOption('ACT/365F');
  await form.getByRole('combobox',{name:'Округление',exact:true}).selectOption('HALF_UP');
  await form.getByRole('combobox',{name:'Тип графика',exact:true}).selectOption('annuity');
  await form.getByLabel('Текущий фиксированный платёж, ₽',{exact:true}).fill('1000');
  await form.getByRole('checkbox').check();
  await form.getByLabel('Сумма, ₽',{exact:true}).fill('2000');
  // Empty rate is not interpreted as zero.
  await form.getByRole('button',{name:'Добавить изменение'}).click();
  await expect(form).toBeVisible();
  await expect(form.getByLabel('Действующая годовая ставка, %',{exact:true})).toHaveValue('');
  expect(await form.getByLabel('Действующая годовая ставка, %',{exact:true}).evaluate(el=>el.validity.valueMissing)).toBe(true);
  await form.getByLabel('Действующая годовая ставка, %',{exact:true}).fill('0');
  await form.getByRole('button',{name:'Добавить изменение'}).click();
  await expect(form).toHaveCount(0);
  const debt=screen.getByRole('row',{name:/Итоговая задолженность/});
  await expect(debt.locator('td').nth(0)).toHaveText(/9[\s.]000,00 ₽/);
  await expect(debt.locator('td').nth(1)).toHaveText(/7[\s.]000,00 ₽/);
  const expenses=screen.getByRole('row',{name:/Ожидаемые расходы/});
  await expect(expenses.locator('td').nth(0)).toHaveText(/1[\s.]000,00 ₽/);
  await expect(expenses.locator('td').nth(1)).toHaveText(/3[\s.]000,00 ₽/);
  await expect(screen).toContainText('Банковская точность не подтверждена');
  await screen.getByRole('button',{name:'Добавить параметр'}).click();
  form=screen.getByRole('form',{name:'Параметры изменения'});
  await form.getByRole('combobox',{name:'Тип изменения',exact:true}).selectOption('goal');
  await form.getByRole('combobox',{name:'Цель',exact:true}).selectOption(goalId);
  await form.getByLabel('Новый ежемесячный взнос, ₽',{exact:true}).fill('2000');
  await form.getByRole('button',{name:'Добавить изменение'}).click();
  const goalRow=screen.getByRole('row',{name:/Цель: FH42 цель/});
  await expect(goalRow.locator('td').nth(0)).toHaveText('10.05.2027');
  await expect(goalRow.locator('td').nth(1)).toHaveText('10.02.2027');
  const reserves=screen.getByRole('row',{name:/Резервы и накопления/});
  await expect(reserves.locator('td').nth(0)).toHaveText(/1[\s.]000,00 ₽/);
  await expect(reserves.locator('td').nth(1)).toHaveText(/2[\s.]000,00 ₽/);
  await expect(expenses.locator('td').nth(1)).toHaveText(/3[\s.]000,00 ₽/);
  expect(await nativeDb(page)).toEqual(before);
  await view(page,'settings');
  await page.locator('[data-action="backup"]').click();
  await page.locator('#password-form [name="password"]').fill(pass);
  const transfer=page.waitForEvent('download');
  await page.locator('#password-form button[type="submit"]').click();
  const downloaded=await transfer;
  expect(await decryptBackup(readFileSync(await downloaded.path(),'utf8'),pass)).toEqual(beforeState);
  expect(await nativeDb(page)).toEqual(before);
  await view(page,'cashflow');
  await confirm();await screen.getByRole('button',{name:'Что будет, если?'}).click();
  await expect(screen.getByRole('button',{name:'Сценарий 1',exact:true})).toHaveCount(0);
  await expect(screen.getByRole('button',{name:'Базовый план'})).toHaveAttribute('aria-pressed','true');
  expect(await nativeDb(page)).toEqual(before);
  expect(requests).toEqual([]);watcher.assertClean();
 }finally{await context.close();}
});
