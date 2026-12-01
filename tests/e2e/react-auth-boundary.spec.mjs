import {test,expect} from '@playwright/test';
import {
 observe,logoutViaUi,loginViaUi,visitGuest,view,addEntry,scopedState,currentUser,
} from './helpers.mjs';

test('React calendar honors account logout, guest isolation and subsequent re-login',async({page,context})=>{
 // The fixtures use November 2026; the runner's current month is irrelevant.
 await page.clock.setFixedTime(new Date('2026-11-20T12:00:00'));
 const watcher=await observe(context,page);
 const title='E2E account-only React calendar entry';
 // Real browser HttpOnly cookie + real auth app, but do not consume the
 // shared hourly public-registration quota tested independently in auth.spec.
 const session=await context.request.post('/__e2e__/personal-session');
 expect(session.status()).toBe(200);
 const email=(await session.json()).user.email;
 await page.goto('/');
 await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
 const user=await currentUser(page);
 expect(user.id).toMatch(/^[0-9a-f]{32}$/);
 await addEntry(page,title,{kind:'income',amount:'777.20'});
 await view(page,'calendar');
 await page.locator('.cal-day[data-date="2026-11-15"]').click();
 await expect(page.locator('.cal-layout .plain-list')).toContainText(title);

 await logoutViaUi(page);
 await visitGuest(page);
 await view(page,'calendar');
 await page.locator('.cal-day[data-date="2026-11-15"]').click();
 await expect(page.locator('.cal-layout .plain-list')).not.toContainText(title);
 // An untouched guest has no finance record at all; that is a valid isolated state.
 const guestState=await scopedState(page,'guest-state-v2');
 expect(guestState?.entries?.some(e=>e.title===title)??false).toBe(false);

 await loginViaUi(page,email);
 expect((await currentUser(page)).id).toBe(user.id);
 await view(page,'calendar');
 await page.locator('.cal-day[data-date="2026-11-15"]').click();
 await expect(page.locator('.cal-layout .plain-list')).toContainText(title);
 expect((await scopedState(page,'account-state-v2:'+user.id)).entries.some(e=>e.title===title)).toBe(true);
 watcher.assertClean();
});
