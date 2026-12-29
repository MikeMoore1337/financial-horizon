import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ORIGIN, view } from './helpers.mjs';

export async function openFixture(page, context, scenario, family = false) {
  await page.clock.setFixedTime(new Date('2026-12-29T12:00:00Z'));
  const {request} = context;
  const auth = await request.post('/__e2e__/personal-session?new_account=true');
  expect(auth.status()).toBe(200);
  const actor = (await auth.json()).user.id;
  const boot = await request.post('/api/auth/email/finance/session', {headers:{Origin:ORIGIN},data:{}});
  expect(boot.status()).toBe(200);
  let profile = (await boot.json()).profile_id;
  const headers = {'X-FH-Expected-Actor':actor};
  if (family) {
    const created = await request.post('/api/finance/v2/families',{
      headers:{Origin:ORIGIN},data:{name:'Общий бюджет '+randomUUID().slice(0,8)},
    });
    expect(created.status()).toBe(201);
    profile = (await created.json()).profile_id;
    headers['X-FH-Family-Profile'] = profile;
  }
  headers['X-FH-Expected-Profile'] = profile;
  const account = randomUUID(), id = randomUUID();
  async function write(action,payload) {
    const read = await request.get('/api/finance/v1/state',{headers});
    const mutation = randomUUID();
    const response = await request.post('/api/finance/v2/commands',{
      headers:{Origin:ORIGIN,'If-Match':read.headers().etag,'Idempotency-Key':mutation,
        'X-FH-Offline-Sync':'1',...headers},
      data:{schema_version:2,client_mutation_id:mutation,base_revision:(await read.json()).revision,
        action,expected_entity_revisions:{},payload},
    });
    expect(response.status(),await response.text()).toBe(201);
  }
  await write('account.create',{id:account,name:'Карта',kind:'card',currency:'RUB',
    opening_minor:scenario === 'purchase' ? 100000 : 5000000});
  if (typeof scenario === 'number') {
    execFileSync(process.env.FH_E2E_PYTHON, ['-m','backend.finance_api.tests.test_snapshot_boundaries',
      actor,profile,account,String(scenario-1)]);
  } else {
    const income = scenario === 'purchase';
    await write('planner.obligation.create',{id,title:income?'Зарплата':'Тренировка',
      direction:income?'income':'expense',amount_minor:income?5000000:150000,
      starts_on:income?'2027-01-08':'2026-12-01',timezone:'UTC',
      recurrence_unit:income?'none':'week',recurrence_every:1,category:null});
  }
  await page.goto('/');
  await expect(page.locator('#save-indicator')).toHaveText('Бюджет аккаунта');
  if (family) {
    const spaces=page.getByRole('combobox',{name:'Финансовое пространство'});
    await spaces.selectOption(profile);
    await expect(spaces).toHaveValue(profile);
  }
  return id;
}

export async function assertBudgetReaders(page, context, size, rubles, family = false) {
  const pages=[];
  page.on('response',r=>{
    if (new URL(r.url()).pathname==='/api/finance/v1/state' &&
        !!r.request().headers()['x-fh-family-profile']===family) pages.push(r.status());
  });
  await openFixture(page,context,size,family);
  const formatted=n=>new Intl.NumberFormat('ru-RU',{useGrouping:true}).format(n);
  await expect(page.locator('.current-funds')).toContainText(formatted(rubles)+' ₽',{timeout:30000});
  await page.locator('.repeat-entry:visible').first().press('Enter');
  const dialog=page.getByRole('dialog',{name:'Повторить операцию'});
  await expect(dialog.locator('.recent-item')).toHaveCount(10);
  await expect(dialog.locator('.recent-item').first()).toContainText('1 ₽');
  await dialog.getByRole('button',{name:'Закрыть'}).click();
  await view(page,'calendar');
  await expect(page.locator('.calendar-grid')).toBeVisible();
  await expect(page.getByText('0 событий',{exact:true})).toBeVisible();
  const choice=await previewStatement(page);
  await expect(choice).toHaveValue('');
  await expect(page.locator('.fh-bank-submit')).toBeEnabled();
  await page.locator('[data-nav-group=accounts]:visible').click();
  const totals=page.locator('#account-journal .journal-totals');
  await expect(totals).toContainText(formatted(size-1)+',00 ₽');
  expect(50000-(size-1)).toBe(rubles);
  expect(pages.filter(status=>status===206).length).toBeGreaterThanOrEqual(size>=5000?5:0);
  expect(pages.filter(status=>status===200).length).toBeGreaterThanOrEqual(5);
}

export async function previewStatement(page) {
  await view(page,'bank-import');
  await page.locator('.fh-bank-file input').setInputFiles({
    name:'synthetic.csv', mimeType:'text/csv',
    buffer:Buffer.from('Дата;Сумма;Описание;Счёт;Тип;ID\n08.12.2026;-1500,00;Тренировка;Карта;;SYN-08\n'),
  });
  return page.getByLabel('Связать строку 2');
}

export async function setupPurchase(page) {
  await view(page,'cashflow');
  const form = page.getByRole('form',{name:'Подтверждение начального остатка'});
  await form.getByLabel('Дата начального остатка').fill('2026-12-29');
  await form.getByLabel('Карта · ₽').fill('1000');
  await form.getByLabel(/Я подтверждаю/).check();
  await form.getByRole('button',{name:'Сверить и рассчитать'}).click();
  const plan = page.locator('.fh-plan');
  await plan.getByLabel('Страховой остаток, ₽').fill('0');
  await plan.getByRole('checkbox',{name:'Зарплата'}).check();
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/daily')&&r.request().method()==='POST'&&r.ok()),
    plan.getByRole('button',{name:/Сохранить настройки/}).click()]);
  await view(page,'overview');
  const assistant = page.locator('.fh-assistant');
  await assistant.getByRole('button',{name:'Проверить покупку'}).press('Enter');
  const dialog = assistant.locator('dialog');
  await dialog.getByLabel('Стоимость, ₽').fill('60000');
  await dialog.locator('summary').press('Enter');
  await expect(dialog.getByLabel('Дата покупки')).toHaveAttribute('max','2027-03-29');
  await dialog.getByLabel('Дата покупки').fill('2027-01-09');
  await dialog.locator('summary').press('Enter');
  return dialog;
}

export async function openForecast(page) {
  await page.locator('.fh-assistant dialog').getByRole('button',{name:'Закрыть'}).click();
  await page.getByRole('region',{name:'Прогноз',exact:true}).getByText('Проверить покупку',{exact:true}).click();
  await page.getByRole('group',{name:'Горизонт прогноза'}).getByRole('button',{name:'3 мес.',exact:true}).click();
  const buy = page.locator('#fh-p2-buy');
  await expect(buy.getByLabel('Дата после событий дня')).toHaveAttribute('max','2027-03-29');
  await expect(buy).toContainText('Прогнозная оценка до 29.03.2027');
  if (!(await buy.evaluate(el=>el.open))) await buy.locator('summary').press('Enter');
  await buy.getByLabel('Стоимость, ₽').fill('60000');
  await buy.getByLabel('Дата после событий дня').fill('2027-01-09');
  return buy;
}
