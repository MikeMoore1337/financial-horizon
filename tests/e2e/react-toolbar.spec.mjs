import { test, expect } from '@playwright/test';
import { observe, visitGuest, view, nativeDb, addEntry, logoutViaUi, ORIGIN } from './helpers.mjs';

test('React toolbar delegates add and theme without duplicate financial writes', async ({ page, context }) => {
  const watcher = await observe(context, page);
  await visitGuest(page);
  const before = await nativeDb(page);
  await expect(page.locator('#account-entry-toolbar')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Выйти из локального кабинета' })).toBeVisible();
  await expect(page.locator('#toolbar-title')).toHaveText('Обзор');
  await expect(page.locator('#storage-context-chip')).toHaveText('Локально');
  await page.locator('#top-add').click();
  await expect(page.locator('#entry-dialog')).toBeVisible();
  await page.locator('#entry-form').getByRole('button', { name: 'Отмена' }).click();
  await expect(page.locator('#entry-dialog')).not.toBeVisible();
  const originalTheme = await page.locator('body').getAttribute('data-theme');
  for (let n = 0; n < 3; n++) {
    await page.locator('#theme-toggle').click();
  }
  const theme = await page.locator('body').getAttribute('data-theme');
  expect(theme).not.toBe(originalTheme);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(page.locator('#theme-toggle')).toHaveAttribute(
    'aria-label',
    theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему',
  );
  await view(page, 'loans');
  await expect(page.locator('#toolbar-title')).toHaveText('Кредиты');
  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-theme', theme);
  expect(await nativeDb(page)).toEqual(before);
  watcher.assertClean();
});

test('guest can leave every ledger section and re-enter with unchanged IndexedDB records', async ({ page, context }) => {
  const watcher = await observe(context, page);
  const logoutRequests = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/api/auth/email/logout')) {
      logoutRequests.push(request.url());
    }
  });
  await visitGuest(page);
  await addEntry(page, 'Synthetic guest logout regression');
  const before = await nativeDb(page);
  for (const section of ['overview', 'calendar', 'obligations', 'loans', 'settings']) {
    await view(page, section);
    await expect(page.getByRole('button', { name: 'Выйти из локального кабинета' })).toBeVisible();
  }
  await logoutViaUi(page);
  expect(await page.evaluate(() => sessionStorage.getItem('fh-guest-session-v2'))).toBeNull();
  expect(await nativeDb(page)).toEqual(before);
  await page.goto('/');
  await expect(page).toHaveURL(ORIGIN + '/account.html');
  await visitGuest(page);
  expect(await nativeDb(page)).toEqual(before);
  expect(logoutRequests).toEqual([]);
  watcher.assertClean();
});
