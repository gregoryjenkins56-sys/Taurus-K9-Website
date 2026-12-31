import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const devices = [['iPhone SE', 320, 568], ['iPhone 15', 393, 852], ['Pixel 7', 412, 915], ['iPad portrait', 768, 1024]];

test.use({ isMobile: true, hasTouch: true });

async function staffPortal(page) {
  await page.route('**/portal/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (!/^\/portal\/[A-Za-z0-9_./-]+$/.test(path) || path.includes('..')) { await route.fulfill({ status: 404 }); return; }
    try {
      await route.fulfill({ body: await readFile(new URL(`..${path}`, import.meta.url)), contentType: types[extname(path)] || 'application/octet-stream' });
    } catch {
      await route.fulfill({ status: 404 });
    }
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/me') {
      await route.fulfill({ json: { user: { id: 'staff-1', name: 'Test Admin', role: 'admin' }, households: [], csrfToken: 'test-only-csrf' } });
    } else if (path === '/api/admin/clients') {
      await route.fulfill({ json: { clients: [{ id: 'h1', contact_name: 'Portal Test Owner With A Very Long Household Name', phone: '361-555-0100', city: 'Rockport' }], limit: 100 } });
    } else if (path === '/api/admin/duplicates') {
      await route.fulfill({ json: { limit: 60, groups: [{ householdId: 'h1', contactName: 'Portal Test Owner', name: 'Bear', dogs: [
        { id: 'd1', name: 'Bear', breed: 'Mix', birthDate: null, approximateAge: '2 years', createdAt: '2026-12-01T10:00:00.000Z', attached: ['1 daily updates'], deletable: false, reason: 'Has 1 daily updates.' },
        { id: 'd2', name: 'Bear', breed: '', birthDate: null, approximateAge: '', createdAt: '2026-12-02T10:00:00.000Z', attached: [], deletable: true, reason: '' }
      ] }] } });
    } else {
      await route.fulfill({ status: 404, json: { error: 'Not found.' } });
    }
  });
}

const fitsScreen = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

for (const [name, width, height] of devices) {
  test(`${name}: staff tools fit the screen, keep touch targets large and start the page near the top`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await staffPortal(page);
    await page.goto('/portal/staff.html#/clients');
    await expect(page.getByRole('heading', { name: 'Clients & Households', exact: true })).toBeVisible();
    await expect(page.getByText('Portal Test Owner With A Very Long Household Name')).toBeVisible();
    expect(await fitsScreen(page)).toBe(true);
    const links = await page.locator('#s-nav a').all();
    expect(links.length).toBeGreaterThan(5);
    for (const link of links) expect((await link.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect((await page.locator('#logout').boundingBox()).height).toBeGreaterThanOrEqual(44);
    const contentTop = (await page.locator('#content').boundingBox()).y;
    expect(contentTop).toBeLessThan(420);
    await page.screenshot({ path: testInfo.outputPath(`staff-clients-${width}.png`), fullPage: true });
    await page.setViewportSize({ width, height: height + 300 });
    expect((await page.locator('#content').boundingBox()).y).toBeCloseTo(contentTop, 1);
  });

  test(`${name}: the duplicates page fits the screen and its Remove button is easy to tap`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await staffPortal(page);
    await page.goto('/portal/staff.html#/duplicates');
    await expect(page.getByRole('heading', { name: 'Duplicates', exact: true })).toBeVisible();
    const remove = page.getByRole('button', { name: 'Remove this copy' });
    await expect(remove).toHaveCount(1);
    expect((await remove.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await fitsScreen(page)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`staff-duplicates-${width}.png`), fullPage: true });
  });
}

test('billing picker previews editable dog details before creating a draft', async ({ page }) => {
  await staffPortal(page);
  const writes = [];
  await page.route('**/api/admin/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/admin/billing/leads') {
      await route.fulfill({ json: { leads: [{ id: '55', firstname: 'Jane', lastname: 'Owner', email: 'jane@example.test', hs_lead_status: 'NEW', dogName: 'River' }] } });
    } else if (path === '/api/admin/billing/services') {
      await route.fulfill({ json: { services: [{ priceId: 'price_test123456', name: 'Training', amountMinor: 175000, currency: 'usd' }] } });
    } else if (path === '/api/admin/billing/invoice-preview') {
      writes.push({ path, data: route.request().postDataJSON() });
      await route.fulfill({ json: { ownerName: 'Jane Owner', email: 'jane@example.test', dogName: 'Moss', service: { name: 'Training', amountMinor: 175000, currency: 'usd' }, existingCustomer: false, previewDigest: 'a'.repeat(64) } });
    } else if (path === '/api/admin/billing/invoice-draft') {
      writes.push({ path, data: route.request().postDataJSON(), headers: route.request().headers() });
      await route.fulfill({ json: { invoiceId: 'in_test123456', dashboardUrl: 'https://dashboard.stripe.com/invoices/in_test123456' } });
    } else if (path === '/api/admin/billing-links') {
      await route.fulfill({ json: { households: [], customers: [] } });
    } else {
      await route.fulfill({ status: 404, json: { error: 'Not found.' } });
    }
  });
  await page.goto('/portal/staff.html#/billing-links');
  await page.getByRole('combobox', { name: 'Lead', exact: true }).selectOption('55');
  await page.getByRole('combobox', { name: 'Service', exact: true }).selectOption('price_test123456');
  const dog = page.getByLabel('Dog name');
  await expect(dog).toHaveValue('River');
  await dog.fill('Moss');
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByText('A new Stripe customer will be created')).toBeVisible();
  expect(writes).toHaveLength(1);
  await page.getByRole('button', { name: 'Confirm and Create Draft' }).click();
  await expect(page.getByRole('link', { name: 'Open in Stripe' })).toBeVisible();
  expect(writes[1].data).toEqual({ contactId: '55', priceId: 'price_test123456', dogName: 'Moss', confirmed: true });
  expect(writes[1].headers['idempotency-key']).toBeTruthy();
  expect(writes[1].headers['x-invoice-preview']).toBe('a'.repeat(64));
});
