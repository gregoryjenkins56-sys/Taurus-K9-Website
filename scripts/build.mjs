import { cp, mkdir, rm } from 'node:fs/promises';

const output = new URL('../dist/', import.meta.url);
await rm(output, { recursive: true, force: true });
await mkdir(new URL('portal/js/', output), { recursive: true });
for (const file of [
  'index.html', 'privacy.html', 'google059d76be7725cc89.html', 'css', 'js', 'images', 'social',
  'portal/index.html', 'portal/account.html', 'portal/records.html', 'portal/agreement.html', 'portal/payments.html', 'portal/training-status.html', 'portal/training-videos.html', 'portal/app.html', 'portal/staff.html', 'portal/css',
  'portal/js/account.js', 'portal/js/records.js', 'portal/js/agreement-page.js', 'portal/js/agreement-model.js', 'portal/js/payments-page.js', 'portal/js/payments-summary.js', 'portal/js/invoice-builder.js', 'portal/js/billing-picker.js', 'portal/js/training-page.js', 'portal/js/client.js', 'portal/js/common.js', 'portal/js/dashboard.js', 'portal/js/duplicates.js', 'portal/js/staff.js', 'portal/js/site-requests.js', 'portal/js/site-request-match.js'
]) {
  await cp(new URL(`../${file}`, import.meta.url), new URL(file, output), { recursive: true });
}
console.log('Built public asset allowlist; backend, secrets, tests, and demo fixtures excluded.');
