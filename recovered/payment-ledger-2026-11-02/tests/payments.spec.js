import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const origin = 'http://127.0.0.1:4181';
test.use({ baseURL: origin });
test.beforeEach(async ({ page, context, request }) => {
  expect((await request.post('/__test/reset')).ok()).toBe(true);
  const token = Buffer.from('offline-browser-client-token'.padEnd(32, '0')).toString('base64url');
  await context.addCookies([{ name: 'tk9_session', value: token, url: origin, httpOnly: true, sameSite: 'Lax' }]);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin === 'https://checkout.stripe.com') return route.fulfill({ contentType: 'text/html', body:
      `<html lang="en"><title>Offline Checkout fixture</title><h1>Offline Checkout fixture</h1><a href="${origin}/portal/#/payments/purchase-a">Return to portal</a></html>` });
    throw new Error(`Forbidden external browser call: ${url.origin}`);
  });
});
test.afterEach(async ({ request }) => {
  expect((await (await request.get('/__test/health')).json()).unexpected).toEqual([]);
});

test('Worker portal completes synthetic card deposit and balance using mocked Stripe transport', async ({ page, request }, testInfo) => {
  await page.goto('/portal/#/payments/purchase-a');
  await expect(page.getByTestId('payment-summary')).toContainText('Not satisfied');
  await expect(page.getByRole('button', { name: 'Pay balance $400.00', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Pay deposit $100.00', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Offline Checkout fixture' })).toBeVisible();
  await page.getByRole('link', { name: 'Return to portal' }).click();
  await expect(page.getByTestId('payment-summary')).toContainText('Total received$0.00');
  expect((await request.post('/__test/payment?stage=deposit&status=processing')).ok()).toBe(true);
  await page.getByRole('button', { name: 'Refresh payment status' }).click();
  await expect(page.getByTestId('payment-summary')).toContainText('Remaining balance$500.00');
  expect((await request.post('/__test/payment?stage=deposit')).ok()).toBe(true);
  await page.getByRole('button', { name: 'Refresh payment status' }).click();
  await expect(page.getByTestId('payment-summary')).toContainText('DepositSatisfied');
  await expect(page.getByTestId('payment-summary')).toContainText('Remaining balance$400.00');
  await page.getByRole('button', { name: 'Pay balance $400.00', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Offline Checkout fixture' })).toBeVisible();
  expect((await request.post('/__test/payment?stage=balance&status=processing')).ok()).toBe(true);
  await page.getByRole('link', { name: 'Return to portal' }).click();
  await expect(page.getByTestId('payment-summary')).toContainText('Remaining balance$400.00');
  expect((await request.post('/__test/payment?stage=balance')).ok()).toBe(true);
  await page.getByRole('button', { name: 'Refresh payment status' }).click();
  await expect(page.getByTestId('payment-summary')).toContainText('Total received$500.00');
  await expect(page.getByTestId('payment-summary')).toContainText('Remaining balance$0.00');
  await expect(page.getByRole('button', { name: 'Pay balance $400.00', exact: true })).toBeDisabled();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 950 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`worker-payments-${width}.png`), fullPage: true });
  }
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('Worker portal presents disabled payments and never infers confirmation from URL parameters', async ({ page, request }) => {
  await page.goto('/portal/?paid=true&session_id=forged#/payments/purchase-a');
  await expect(page.getByTestId('payment-summary')).toContainText('Total received$0.00');
  expect((await request.post('/__test/disable')).ok()).toBe(true);
  await page.goto('/portal/#/payments');
  await expect(page.getByText('Stripe test payments are disabled.', { exact: true })).toBeVisible();
  await expect(page.locator('[data-payment-stage]')).toHaveCount(0);
});