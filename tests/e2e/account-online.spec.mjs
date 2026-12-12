import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {ORIGIN,observe,view,loginViaUi} from './helpers.mjs';

const enabled=process.env.FH_E2E_REAL_FINANCE==='yes'&&process.env.FH_E2E_ACCOUNT_ONLY==='yes';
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
}
async function records(page){
 const result=page.getByRole('region',{name:'Планировщик аккаунта'});
 await expect(result).toBeVisible({timeout:30000});
 return result;
}
async function ledger(context){
 const response=await context.request.get('/api/finance/v1/state?limit_entities=5000');
 expect(response.status()).toBe(200);
 return await response.json();
}
test('#240 account-only login, direct writes and reload across two devices',async({page,context,browser})=>{
 test.skip(!enabled,'requires account-only real PostgreSQL fixture');
 test.setTimeout(150000);
 const watch=await observe(context,page);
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
 await expect(page.locator('[data-settings-card="account-budget"]').getByRole('heading',{name:'Бюджет аккаунта'})).toBeVisible();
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
 await form.getByRole('button',{name:'Сохранить',exact:true}).click();
 await expect(page.getByText('Операция подтверждена сервером.',{exact:true})).toBeVisible({timeout:30000});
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
