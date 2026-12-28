import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ORIGIN, observe } from './helpers.mjs';

test('desktop shows the month plan first, with funds, payments and activity in one viewport', async ({
  context,
  page,
}) => {
  test.skip(
    process.env.FH_E2E_REAL_FINANCE !== 'yes' || process.env.FH_E2E_ACCOUNT_ONLY !== 'yes',
    'requires account-only PostgreSQL',
  );
  const watch = await observe(context, page);
  await page.clock.setFixedTime(new Date('2026-12-22T12:00:00Z'));
  const session = await context.request.post('/__e2e__/personal-session?new_account=true');
  expect(session.status()).toBe(200);
  const { user } = await session.json();
  const auth = await context.request.post('/api/auth/email/finance/session', {
    headers: { Origin: ORIGIN },
    data: {},
  });
  expect(auth.status()).toBe(200);
  const card = randomUUID();
  async function create(action, payload, parents = []) {
    const read = await context.request.get('/api/finance/v1/state');
    const state = await read.json();
    const mutation = randomUUID();
    const response = await context.request.post('/api/finance/v2/commands', {
      headers: {
        Origin: ORIGIN,
        'If-Match': read.headers().etag,
        'Idempotency-Key': mutation,
        'X-FH-Offline-Sync': '1',
        'X-FH-Expected-Actor': user.id,
        'X-FH-Expected-Profile': state.profile_id,
      },
      data: {
        schema_version: 2,
        client_mutation_id: mutation,
        base_revision: state.revision,
        action,
        payload,
        expected_entity_revisions: Object.fromEntries(
          parents.map((id) => [id, state.entities.find((item) => item.id === id).entity_revision]),
        ),
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }
  await create('account.create', {
    id: card,
    name: 'Карта',
    kind: 'card',
    currency: 'RUB',
    opening_minor: 15000000,
  });
  for (const [title, day] of [
    ['Аренда', '15'],
    ['Интернет', '24'],
  ]) {
    await create('planner.obligation.create', {
      id: randomUUID(),
      title,
      direction: 'expense',
      amount_minor: 120000,
      starts_on: '2026-12-' + day,
      timezone: 'UTC',
      recurrence_unit: 'none',
      recurrence_every: 1,
      category: null,
    });
  }
  await create(
    'transaction.record',
    {
      id: randomUUID(),
      account_id: card,
      kind: 'expense',
      signed_minor: -54000,
      occurred_on: '2026-12-21',
      note: 'Кофейня',
    },
    [card],
  );

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/');
  const plan = page.getByRole('region', { name: 'План месяца и доходы' });
  const funds = page.locator('.current-funds');
  const payments = page.locator('.fh-top');
  const spending = page.locator('.month-spending');
  const recent = page.locator('.latest-activity');
  await expect(payments).toContainText('Интернет');
  await expect(recent).toContainText('Кофейня');
  await expect(spending).toBeVisible();
  const checkWidth = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      page.viewportSize().width + 1,
    );
  };
  for (const [width, height] of [
    [1920, 1080],
    [2560, 1440],
  ]) {
    await page.setViewportSize({ width, height });
    for (const block of [plan, funds, payments, spending, recent])
      await expect(block).toBeInViewport({ ratio: 0.99 });
    const [rail, month, balance, bills, expenses, activity] = await Promise.all(
      [page.locator('.sidebar'), plan, funds, payments, spending, recent].map((item) =>
        item.boundingBox(),
      ),
    );
    expect(month.y + month.height).toBeLessThanOrEqual(balance.y);
    expect(month.x - rail.x - rail.width).toBeLessThanOrEqual(40);
    expect(width - month.x - month.width).toBeLessThanOrEqual(40);
    expect(bills.x).toBeLessThan(expenses.x);
    expect(expenses.x).toBeLessThan(activity.x);
    expect(Math.abs(bills.y - expenses.y)).toBeLessThan(2);
    expect(Math.abs(bills.y - activity.y)).toBeLessThan(2);
    await checkWidth();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: 'Скрыть суммы' }).click();
  await expect(spending.locator('.wheel')).toBeHidden();
  await expect(funds).not.toContainText('₽');
  await expect(spending.locator('.wheel-legend')).toBeVisible();
  const legend = await spending.locator('.wheel-legend').boundingBox();
  const chart = await spending.locator('.distribution').boundingBox();
  expect(Math.abs(chart.width - legend.width)).toBeLessThan(2);
  await page.getByRole('button', { name: 'Показать суммы' }).click();
  await expect(spending.locator('.wheel')).toBeVisible();

  const overdue = page.locator('.overdue-payments');
  await overdue.locator('summary').press('Enter');
  await expect(overdue.locator('ul')).toBeVisible();
  for (const width of [901, 900, 393, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(async () => (await plan.boundingBox()).y < (await funds.boundingBox()).y)
      .toBe(width > 900);
    await expect(overdue.locator('ul')).toBeVisible();
    await expect(recent).toHaveCount(1);
    await checkWidth();
  }
  await overdue.locator('summary').press('Enter');
  await expect(overdue.locator('ul')).toBeHidden();
  watch.assertClean();
});
