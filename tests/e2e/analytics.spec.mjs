import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import {observe,view,nativeDb,scopedState} from './helpers.mjs';

async function openAnalytics(page){
  const side=page.locator('.sidebar-nav [data-view="analytics"]');
  if(await side.isVisible())await side.click();
  else {await view(page,'settings');await page.locator('[data-settings-card="finance-analytics"] [data-view="analytics"]').click();}
  await expect(page.locator('#toolbar-title')).toHaveText('Аналитика');
}

test('#41 guest report is local, accurate, accessible, responsive and exports only on explicit click',async({page,context},testInfo)=>{
  test.setTimeout(120000);
  const watcher=await observe(context,page);
  await page.clock.setFixedTime(new Date('2026-11-30T12:00:00Z'));
  const requests=[],writes=[];
  page.on('request',r=>{if(r.url().includes('/api/finance/'))requests.push(r.url());if(r.method()!=='GET'&&r.url().includes('/api/finance/'))writes.push(r.url());});
  await page.goto('/?guest=1&fh_analytics_e2e=1');
  await expect(page.locator('#save-indicator')).toHaveText('Локальная база готова');
  await view(page,'settings');
  await page.locator('[data-settings-card="bank-statement-import"] [data-view="bank-import"]').click();
  await page.getByRole('textbox',{name:'Название'}).fill('Основной');
  await page.getByRole('textbox',{name:/Начальный остаток/}).fill('20000');
  await page.getByRole('button',{name:'Добавить счёт'}).click();
  await expect.poll(async()=> (await scopedState(page,'state'))?.bankStatements?.accounts?.length).toBe(1);
  const csv='Дата;Сумма;Описание;Счёт;Тип;ID;Категория\n01.11.2026;-1500,00;Синтетическая покупка;Основной;;FH41-1;Покупки\n02.11.2026;2500,00;Синтетический доход;Основной;;FH41-2;Зарплата\n';
  await page.locator('.fh-bank-file input[type="file"]').setInputFiles({name:'fh41.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await page.getByRole('button',{name:/Подтвердить импорт 2 операц/}).click();
  await expect.poll(async()=> (await scopedState(page,'state'))?.bankStatements?.operations?.length).toBe(2);
  const before=await nativeDb(page);
  await openAnalytics(page);
  const screen=page.locator('.fh-analytics');
  await expect(screen.getByRole('heading',{name:'Аналитика',exact:true})).toBeVisible();
  await expect(screen.locator('.fh-an-metric strong')).toHaveText(['2 500,00 ₽','1 500,00 ₽','1 000,00 ₽']);
  await expect(screen.locator('#fh-an-months')).toContainText('1 500,00 ₽');
  const purchase=screen.getByRole('button',{name:/Покупки.*Операций · 1.*1\s?500 ₽/});
  await purchase.press('Enter');
  const dialog=screen.getByRole('dialog',{name:'Операции категории'});
  await expect(dialog.locator('dt')).toHaveText(['Расход · 01.11.2026']);
  await expect(dialog.locator('dd')).toHaveText(['1 500 ₽']);
  await page.keyboard.press('Escape');
  await expect(purchase).toBeFocused();
  await screen.getByRole('button',{name:'Доходы',exact:true}).click();
  await expect(screen.locator('.fh-an-categories')).toContainText('2 500,00 ₽');
  await screen.getByRole('button',{name:'Расходы',exact:true}).click();
  const single=screen.getByRole('button',{name:'1 мес.',exact:true});
  await single.focus();await page.keyboard.press('Enter');
  await expect(single).toHaveAttribute('aria-pressed','true');
  await screen.getByRole('button',{name:'Предыдущий период'}).click();
  await expect(screen.locator('.fh-an-metric strong').first()).toHaveText('Нет данных');
  await screen.getByRole('button',{name:'Следующий период'}).click();
  await expect(screen.locator('.fh-an-metric strong').first()).toHaveText('2 500,00 ₽');
  await screen.locator('.fh-an-custom summary').click();
  await screen.getByLabel('Начало',{exact:true}).fill('2026-11-01');
  await screen.getByLabel('Конец',{exact:true}).fill('2026-11-02');
  await screen.getByRole('button',{name:'Применить'}).click();
  await expect(screen.locator('.fh-an-period strong')).toContainText('02.11.2026');
  await screen.getByText('План / факт по месяцам',{exact:true}).click();
  await expect(screen.getByText('Неполный месяц',{exact:true})).toBeVisible();
  await screen.getByRole('button',{name:'3 мес.',exact:true}).click();
  await screen.locator('.fh-an-custom summary').click();
  const d=page.waitForEvent('download');
  await screen.getByText('Действия отчёта').click();
  await screen.getByRole('button',{name:'Экспортировать CSV'}).click();
  const download=await d;
  const exported=readFileSync(await download.path(),'utf8');
  expect(exported).toContain('150000');
  expect(exported).toContain('250000');
  expect(exported).not.toContain('Синтетическая покупка');
  expect(exported).not.toContain('FH41-1');
  expect(exported).not.toContain('Основной');
  for(const width of [320,390,1440]){
    await page.setViewportSize({width,height:900});
    for(const theme of ['light','dark']){
      if(await page.locator('body').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      const results=await new AxeBuilder({page}).include('.fh-analytics').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
      expect(results.violations.map(x=>({id:x.id,targets:x.nodes.map(n=>n.target)}))).toEqual([]);
      await page.screenshot({path:testInfo.outputPath('analytics-guest-'+width+'-'+theme+'.png'),fullPage:true});
    }
  }
  expect(await nativeDb(page)).toEqual(before);
  expect(requests).toEqual([]);expect(writes).toEqual([]);
  watcher.assertClean();
});
