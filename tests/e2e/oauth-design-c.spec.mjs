import {test,expect} from '@playwright/test';

// Synthetic API responses verify the approved screen's real browser behavior.
// They do NOT prove any real Telegram/Google/Yandex/VK OAuth exchange.
test('disabled OAuth never exposes provider links on the account page',async({page})=>{
 await page.goto('/account.html');
 await expect(page.locator('#oauth-login')).toBeHidden();
 await expect(page.locator('.oauth-provider-link')).toHaveCount(0);
 await expect(page.locator('#auth-form')).toBeVisible();
});

test('approved C places all configured providers AFTER email and adapts to the viewport',async({page,context})=>{
 await context.addInitScript({content:"window.turnstile={render(_element,opts){queueMicrotask(()=>opts.callback('e2e-'+opts.action));return 1;},remove(){},reset(){}};"});
 await page.route('**/api/auth/providers',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({enabled:true,providers:['vk','yandex','telegram','unknown','google']})
 }));
 await page.route('**/api/auth/email/me',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({authenticated:false,user:null})
 }));
 await page.goto('/account.html');
 const list=page.locator('#oauth-login');
 await expect(list).toBeVisible();
 const anchors=page.locator('.oauth-provider-link');
 await expect(anchors).toHaveCount(4);
 await expect(page.locator('.oauth-provider-link[href*="telegram"]')).toHaveCount(1);
 expect(await anchors.allTextContents()).toEqual([
  'Войти через Google›',
  'Войти через Яндекс ID›','Войти через VK ID›',
  'Войти через Telegram›'
 ]);
 expect(await anchors.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('href')))).toEqual([
  './api/auth/oauth/google/start',
  './api/auth/oauth/yandex/start','./api/auth/oauth/vk/start',
  './api/auth/oauth/telegram/start'
 ]);
 const position=await page.evaluate(()=>{
   const form=document.querySelector('#auth-form'),oauth=document.querySelector('#oauth-login');
   return form.compareDocumentPosition(oauth)&Node.DOCUMENT_POSITION_FOLLOWING;
 });
 expect(position).toBeTruthy();
 await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.locator('.auth-modes [data-mode="register"]').click();
 await expect(list).toBeHidden();
 await page.locator('.auth-modes [data-mode="login"]').click();
 await expect(list).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>[...document.querySelectorAll('.oauth-provider-icon')].every(img=>img.complete&&img.naturalWidth>0))).toBe(true);
});

test('signed-in session never offers another login route',async({page})=>{
 await page.route('**/api/auth/providers',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({enabled:true,providers:['telegram','google','yandex','vk']})
 }));
 await page.route('**/api/auth/email/me',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({authenticated:true,user:{id:'a'.repeat(32),email:null}})
 }));
 await page.goto('/account.html');
 await expect(page.locator('#session-panel')).toBeVisible();
 await expect(page.locator('#oauth-login')).toBeHidden();
 await expect(page.locator('.oauth-provider-link')).toHaveCount(0);
});


test('OAuth account and logout remain functional with public email-registration canary closed',async({page})=>{
 let authenticated=true;
 await page.route('**/api/auth/email/config',route=>route.fulfill({
  status:404,contentType:'application/json',body:'{"detail":"Email registration not public"}'
 }));
 await page.route('**/api/auth/providers',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({enabled:true,providers:['telegram','google','yandex','vk']})
 }));
 await page.route('**/api/auth/email/me',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({authenticated,
    user:authenticated?{id:'c'.repeat(32),email:null}:null})
 }));
 await page.route('**/api/auth/email/logout',route=>{
  authenticated=false;
  return route.fulfill({
   status:200,contentType:'application/json',body:'{"ok":true}'
  });
 });
 await page.goto('/account.html');
 await expect(page.locator('#session-panel')).toBeVisible();
 await expect(page.locator('#auth-form')).toBeHidden();
 await expect(page.locator('#change-email-panel')).toBeHidden();
 await expect(page.locator('#oauth-login')).toBeHidden();
 await expect(page.locator('#auth-logout-others')).toBeVisible();
 await expect(page.locator('#session-email')).toContainText('через внешний сервис');
 await page.locator('#auth-logout').click();
 await expect(page.locator('#session-panel')).toBeHidden();
 await expect(page.locator('#auth-form')).toBeVisible();
 await expect(page.locator('#auth-submit')).toBeDisabled();
 await expect(page.locator('#oauth-login')).toBeVisible();
 await expect(page.locator('.oauth-provider-link')).toHaveCount(4);
 await expect(page.locator('#auth-feedback')).toContainText('Сеанс завершён');
});

test('authenticated account linking requires explicit confirmation and rejects unsafe redirects',async({page})=>{
 await page.route('**/api/auth/providers',route=>route.fulfill({json:{enabled:true,providers:['google','yandex','vk','telegram']}}));
 await page.route('**/api/auth/email/me',route=>route.fulfill({json:{authenticated:true,user:{id:'f'.repeat(32),email:'test@example.invalid'}}}));
 let posts=0;
 await page.route('**/api/auth/oauth/google/link/start',async route=>{
  posts++;
  expect(route.request().method()).toBe('POST');
  expect(route.request().postDataJSON()).toEqual({confirm:true});
  await route.fulfill({json:{authorization_url:'https://example.invalid/unsafe'}});
 });
 await page.goto('/account.html');
 const link=page.getByRole('button',{name:'Привязать Google',exact:true});
 await expect(link).toBeVisible();
 await expect(page.locator('#oauth-login')).toBeHidden();
 page.once('dialog',dialog=>dialog.dismiss());
 await link.click();
 expect(posts).toBe(0);
 page.once('dialog',dialog=>dialog.accept());
 await link.click();
 await expect(page.locator('#oauth-link-status')).toContainText('Не удалось');
 expect(posts).toBe(1);
 await expect(link).toBeEnabled();
 await expect(page).toHaveURL(/account\.html/);
});

test('email access denial has persistent explanation and can be rechecked without sending credentials',async({page})=>{
 let configCalls=0;
 let loginPosts=0;
 await page.route('**/api/auth/email/config',route=>{
  configCalls++;
  return configCalls===1?route.fulfill({status:403,body:'Forbidden'}):
   route.fulfill({json:{enabled:true,sitekey:'synthetic-site-key'}});
 });
 await page.route('**/api/auth/email/me',route=>route.fulfill({json:{authenticated:false,user:null}}));
 await page.route('**/api/auth/email/login',route=>{
  loginPosts++;
  return route.fulfill({status:400,json:{detail:'Synthetic rejection'}});
 });
 await page.goto('/account.html');
 await expect(page.locator('#auth-submit')).toBeDisabled();
 await expect(page.locator('#form-description')).toContainText('недоступны для текущего подключения');
 const retry=page.getByRole('button',{name:'Повторить проверку входа'});
 await expect(retry).toBeVisible();
 await page.locator('#email').fill('owner@example.invalid');
 await page.locator('#password').fill('synthetic-password');
 await retry.click();
 await expect(page.locator('#auth-submit')).toBeEnabled();
 await expect(retry).toBeHidden();
 await expect(page.locator('#email')).toHaveValue('owner@example.invalid');
 await expect(page.locator('#password')).toHaveValue('synthetic-password');
 expect(configCalls).toBe(2);
 expect(loginPosts).toBe(0);
});


test('personal email login is available with registration restricted and requires a fresh challenge',async({page,context})=>{
 await context.addInitScript({content:"window.turnstile={render(_element,opts){queueMicrotask(()=>opts.callback('e2e-'+opts.action));return 1;},remove(){},reset(){}};"});
 await page.route('**/api/auth/email/config',route=>route.fulfill({status:403,body:'Forbidden'}));
 await page.route('**/api/auth/email/personal-login-config',route=>route.fulfill({json:{mode:'personal-login',enabled:true,sitekey:'synthetic-site-key'}}));
 await page.route('**/api/auth/email/me',route=>route.fulfill({json:{authenticated:false,user:null}}));
 let posts=0;
 await page.route('**/api/auth/email/personal-login',route=>{
  posts++;
  expect(route.request().postDataJSON()).toEqual({email:'owner@example.invalid',password:'synthetic-password',challenge:'e2e-personal-login'});
  return route.fulfill({status:401,json:{detail:'Неверный email или пароль'}});
 });
 await page.goto('/account.html');
 await expect(page.locator('#auth-submit')).toBeEnabled();
 await expect(page.locator('.auth-modes [data-mode="register"]')).toBeHidden();
 await expect(page.locator('.auth-modes [data-mode="reset"]')).toBeHidden();
 await page.locator('#email').fill('owner@example.invalid');
 await page.locator('#password').fill('synthetic-password');
 await page.locator('#auth-submit').click();
 await expect(page.locator('#auth-feedback')).toContainText('Неверный email или пароль');
 await expect(page.locator('#auth-submit')).toBeDisabled();
 expect(posts).toBe(1);
});
