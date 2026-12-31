import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as oauth from 'oauth4webapi';
import worker from '../server/worker/index.ts';
import { hash } from '../server/worker/auth.ts';

const origin = 'http://localhost:8787';
const issuer = 'https://identity.example.invalid/';
const realFetch = globalThis.fetch;
const now = () => Math.floor(Date.now() / 1000);
let mf;
let db;
let env;
let sessions;
let calls;

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const deal = (properties = {}) => ({
  id: '123',
  properties: { dealname: 'Test lead', dealstage: 'qualifiedtobuy', pipeline: 'default', dog_name: 'River', ...properties },
  associations: { contacts: { results: [{ id: '55', type: 'deal_to_contact' }] } }
});
const contact = { id: '55', properties: { firstname: 'Jane', lastname: 'Owner', email: 'Jane@Example.test', phone: '3615550100', hs_lead_status: 'NEW', dog_name: 'River' } };
const price = {
  id: 'price_test123456', active: true, type: 'one_time', currency: 'usd', unit_amount: 175000, billing_scheme: 'per_unit',
  product: { id: 'prod_test1', name: 'Board & Train 6-8 Weeks', active: true }
};

function fake(state = {}) {
  calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    calls.push({ method, host: url.host, path: url.pathname, body: init.body ? String(init.body) : '', headers: init.headers || {} });
    const key = `${method} ${url.host}${url.pathname}`;
    const routes = {
      'GET api.hubapi.com/crm/v3/objects/deals/123': () => reply(state.deal ?? deal()),
      'GET api.hubapi.com/crm/v3/objects/contacts/55': () => reply(state.contact ?? contact),
      'PATCH api.hubapi.com/crm/v3/objects/contacts/55': () => reply({}),
      'GET api.hubapi.com/crm/v3/properties/contacts/dog_name': () => reply({ name: 'dog_name' }, state.missingDogProperty ? 404 : 200),
      'POST api.hubapi.com/crm/v3/objects/contacts/search': () => reply({ results: [state.contact ?? contact, { id: '56', properties: { hs_lead_status: 'BAD_TIMING' } }] }),
      'POST api.hubapi.com/crm/v3/objects/notes': () => reply({ id: 'note-1' }, state.noteFailure ? 500 : 200),
      'POST api.hubapi.com/crm/v3/objects/deals/search': () => reply({ results: [deal()], total: 1 }),
      'POST api.hubapi.com/crm/v4/associations/deals/contacts/batch/read': () => reply({ results: [{ from: { id: '123' }, to: [{ toObjectId: 55 }] }] }),
      'POST api.hubapi.com/crm/v3/objects/contacts/batch/read': () => reply({ results: [contact] }),
      'GET api.hubapi.com/crm/v3/objects/products': () => reply({ results: [{ properties: { name: 'Board & Train 6-8 Weeks' } }, { properties: { name: 'Food' } }] }),
      'GET api.stripe.com/v1/prices': () => state.priceForbidden ? reply({ secret: 'must-not-leak' }, 403) : reply({ data: [price, { ...price, id: 'price_recurring1', type: 'recurring' }, { ...price, id: 'price_retired001', product: { ...price.product, active: false } }] }),
      'GET api.stripe.com/v1/prices/price_test123456': () => reply(price),
      'GET api.stripe.com/v1/customers': () => reply({ data: state.customers ?? (state.customerExists ? [{ id: 'cus_existing1', email: contact.properties.email }] : []), has_more: false }),
      'POST api.stripe.com/v1/customers': () => reply({ id: 'cus_new123456' }),
      'POST api.stripe.com/v1/invoices': () => reply({ id: 'in_draft123456', status: 'draft' }),
      'POST api.stripe.com/v1/invoiceitems': () => reply({ id: 'ii_test1' }),
      'GET api.stripe.com/v1/invoices/in_draft123456': () => reply({ id: 'in_draft123456', status: 'draft', customer: 'cus_new123456', total: 175000, currency: 'usd', created: 1798700000, metadata: state.invoiceMetadata ?? { source: 'taurus-portal' } }),
      'POST api.stripe.com/v1/invoices/in_draft123456/finalize': () => reply({ id: 'in_draft123456', status: 'open' })
    };
    const handler = routes[key];
    return handler ? handler() : reply({ error: 'unexpected request' }, 500);
  };
}

before(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response("test database"); } }',
    compatibilityDate: '2026-10-19',
    d1Databases: ['DB']
  }));
  db = await mf.getD1Database('DB');
  for (const file of ['0001_foundation.sql', '0004_stripe_links.sql']) {
    const schema = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    const statements = schema.replace(/--[^\n]*/g, '').match(/\s*CREATE TRIGGER[\s\S]*?END;|[^;]+;/g) || [];
    for (const sql of statements) await db.prepare(sql).run();
  }
  env = {
    DB: db,
    ASSETS: { fetch: async request => new Response(new URL(request.url).pathname.startsWith('/portal/') ? 'protected portal' : 'public site') },
    APP_ENV: 'development', APP_ORIGIN: origin,
    AUTH_ISSUER: issuer, AUTH_CLIENT_ID: 'test-client', AUTH_CLIENT_SECRET: 'test-only-secret',
    CLOUDMERSIVE_API_KEY: 'test-only-scan-key', STRIPE_KEY: 'sk_test_fake_key', HUBSPOT_ACCESS_TOKEN: 'hubspot-test-token'
  };
});
after(async () => { globalThis.fetch = realFetch; await mf?.dispose(); });
afterEach(() => { globalThis.fetch = realFetch; });
beforeEach(async () => {
  for (const table of ['stripe_customer_links', 'audit_logs', 'sessions', 'auth_transactions', 'rate_limits', 'staff_roles', 'memberships', 'households', 'users']) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  sessions = {};
  for (const user of ['admin-1', 'reviewer-1', 'client-1']) {
    await db.prepare('INSERT INTO users(id, issuer, subject, display_name) VALUES (?, ?, ?, ?)')
      .bind(user, issuer, `subject-${user}`, `Test ${user}`).run();
    const token = oauth.generateRandomState();
    const csrf = oauth.generateRandomState();
    await db.prepare('INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await hash(token), user, csrf, now() + 3600).run();
    sessions[user] = { token, csrf };
  }
  await db.prepare('INSERT INTO staff_roles(user_id, role) VALUES (?, ?)').bind('admin-1', 'admin').run();
  await db.prepare('INSERT INTO staff_roles(user_id, role) VALUES (?, ?)').bind('reviewer-1', 'reviewer').run();
});

const get = (path, user = 'admin-1') => worker.fetch(new Request(`${origin}${path}`, { headers: { cookie: `tk9_session=${sessions[user].token}` } }), env);
const post = (path, body, user = 'admin-1', extraHeaders = {}) => worker.fetch(new Request(`${origin}${path}`, {
  method: 'POST',
  headers: { cookie: `tk9_session=${sessions[user].token}`, origin, 'x-csrf-token': sessions[user].csrf, 'content-type': 'application/json', ...extraHeaders },
  body: JSON.stringify(body)
}), env);
const good = { dealId: '123', priceId: 'price_test123456', requestId: 'request-0001' };
const stripeWrites = () => calls.filter(call => call.host === 'api.stripe.com' && call.method !== 'GET');
const form = call => new URLSearchParams(call.body);

test('only admins can use the invoice tools and writes need the CSRF token', async () => {
  fake();
  assert.equal((await get('/api/admin/invoice-options', 'client-1')).status, 403);
  assert.equal((await get('/api/admin/invoice-options', 'reviewer-1')).status, 403);
  assert.equal((await post('/api/admin/invoices', good, 'reviewer-1')).status, 403);
  const noCsrf = await worker.fetch(new Request(`${origin}/api/admin/invoices`, {
    method: 'POST', headers: { cookie: `tk9_session=${sessions['admin-1'].token}`, origin, 'content-type': 'application/json' }, body: JSON.stringify(good)
  }), env);
  assert.equal(noCsrf.status, 403);
  assert.equal(calls.length, 0);
});

test('options list ready leads and only active one-time USD prices, and note HubSpot products without a Stripe price', async () => {
  fake();
  const body = await (await get('/api/admin/invoice-options')).json();
  assert.equal(body.leads.length, 1);
  assert.equal(body.leads[0].dogName, 'River');
  assert.equal(body.leads[0].ownerEmail, 'Jane@Example.test');
  assert.equal(body.leads[0].ready, true);
  assert.deepEqual(body.products.map(item => item.priceId), ['price_test123456']);
  assert.equal(body.hubspotChecked, true);
  assert.deepEqual(body.hubspotOnly, ['Food']);
});

test('a draft invoice is created for a new Stripe customer without sending or charging anything', async () => {
  fake();
  const response = await post('/api/admin/invoices', good);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.invoiceId, 'in_draft123456');
  assert.equal(body.createdCustomer, true);
  const customer = form(calls.find(call => call.method === 'POST' && call.path === '/v1/customers'));
  assert.equal(customer.get('email'), 'jane@example.test');
  assert.equal(customer.get('name'), 'Jane Owner');
  const invoiceCall = calls.find(call => call.method === 'POST' && call.path === '/v1/invoices');
  const invoice = form(invoiceCall);
  assert.equal(invoice.get('customer'), 'cus_new123456');
  assert.equal(invoice.get('collection_method'), 'send_invoice');
  assert.equal(invoice.get('auto_advance'), 'false');
  assert.equal(invoice.get('metadata[dog]'), 'River');
  assert.ok(String(invoiceCall.headers['idempotency-key']).startsWith('tk9-invoice-'));
  const item = form(calls.find(call => call.method === 'POST' && call.path === '/v1/invoiceitems'));
  assert.equal(item.get('price'), 'price_test123456');
  assert.equal(item.get('invoice'), 'in_draft123456');
  assert.equal(item.get('description'), 'Board & Train 6-8 Weeks \u2014 River');
  assert.equal(calls.filter(call => /finalize|\/send|\/pay/.test(call.path)).length, 0);
  const created = await db.prepare("SELECT resource_id FROM audit_logs WHERE action = 'invoice.draft_created'").first();
  assert.equal(created.resource_id, 'in_draft123456');
});

test('an existing Stripe customer with the same email is reused', async () => {
  fake({ customerExists: true });
  const body = await (await post('/api/admin/invoices', good)).json();
  assert.equal(body.createdCustomer, false);
  assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/v1/customers').length, 0);
  assert.equal(form(calls.find(call => call.method === 'POST' && call.path === '/v1/invoices')).get('customer'), 'cus_existing1');
});

test('nothing is written to Stripe when the dog name is missing, the deal is not an open lead or the ids are invalid', async () => {
  fake({ deal: deal({ dog_name: '' }) });
  assert.equal((await post('/api/admin/invoices', good)).status, 409);
  fake({ deal: deal({ dealstage: 'closedwon' }) });
  assert.equal((await post('/api/admin/invoices', good)).status, 409);
  fake({ deal: deal({ pipeline: '2063582956' }) });
  assert.equal((await post('/api/admin/invoices', good)).status, 409);
  fake();
  assert.equal((await post('/api/admin/invoices', { ...good, dealId: 'abc' })).status, 400);
  assert.equal((await post('/api/admin/invoices', { ...good, priceId: 'not-a-price' })).status, 400);
  assert.equal(stripeWrites().length, 0);
});

test('only drafts created here can be finalized, and finalizing reports whether the client portal will show it', async () => {
  fake({ invoiceMetadata: {} });
  assert.equal((await post('/api/admin/draft-invoices/finalize', { invoiceId: 'in_draft123456' })).status, 409);
  assert.equal(stripeWrites().length, 0);
  fake();
  const first = await (await post('/api/admin/draft-invoices/finalize', { invoiceId: 'in_draft123456' })).json();
  assert.deepEqual(first, { invoiceId: 'in_draft123456', status: 'open', linked: false });
  await db.prepare('INSERT INTO households(id, contact_name) VALUES (?, ?)').bind('house-1', 'Test house').run();
  await db.prepare('INSERT INTO stripe_customer_links(household_id, stripe_customer_id, linked_by) VALUES (?, ?, ?)').bind('house-1', 'cus_new123456', 'admin-1').run();
  fake();
  assert.equal((await (await post('/api/admin/draft-invoices/finalize', { invoiceId: 'in_draft123456' })).json()).linked, true);
  const audited = await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'invoice.finalized'").first();
  assert.equal(audited.n, 2);
});

const pickerInput = { contactId: '55', priceId: 'price_test123456', dogName: 'River' };

test('contact picker filters lead statuses and services and is staff-only', async () => {
  fake();
  assert.equal((await get('/api/admin/billing/leads', 'reviewer-1')).status, 403);
  const found = await (await get('/api/admin/billing/leads')).json();
  assert.equal(found.leads.length, 1);
  assert.equal(found.leads[0].dogName, 'River');
  const search = JSON.parse(calls.find(call => call.path.endsWith('/contacts/search')).body);
  assert.deepEqual(search.filterGroups[0].filters[0].values, ['NEW', 'OPEN', 'IN_PROGRESS', 'ATTEMPTED_TO_CONTACT', 'CONNECTED', 'OPEN_DEAL']);
  await get('/api/admin/billing/leads');
  assert.equal(calls.filter(call => call.path.endsWith('/contacts/search')).length, 1);
  const services = await (await get('/api/admin/billing/services')).json();
  assert.deepEqual(services.services.map(item => item.priceId), ['price_test123456']);
});

test('picker validates input, requires explicit confirmation, and preview makes no writes', async () => {
  fake();
  for (const body of [{ ...pickerInput, contactId: 'bad' }, { ...pickerInput, priceId: 'bad' }, { ...pickerInput, dogName: '   ' }]) {
    assert.equal((await post('/api/admin/billing/invoice-preview', body)).status, 400);
  }
  assert.equal((await post('/api/admin/billing/invoice-draft', pickerInput)).status, 400);
  assert.equal((await post('/api/admin/billing/invoice-draft', { ...pickerInput, confirmed: 'true' })).status, 400);
  const preview = await (await post('/api/admin/billing/invoice-preview', pickerInput)).json();
  assert.equal(preview.ownerName, 'Jane Owner');
  assert.equal(preview.existingCustomer, false);
  assert.equal(calls.filter(call => call.method !== 'GET').length, 0);
});

test('picker reuses exact-email or linked customers instead of creating duplicates', async () => {
  for (const state of [
    { customers: [{ id: 'cus_wrong111', email: 'other@example.test' }, { id: 'cus_existing1', email: contact.properties.email }] },
    { contact: { ...contact, properties: { ...contact.properties, stripe_customer_id: 'cus_existing1' } } }
  ]) {
    fake(state);
    const preview = await (await post('/api/admin/billing/invoice-preview', pickerInput)).json();
    assert.equal(preview.existingCustomer, true);
    const response = await post('/api/admin/billing/invoice-draft', { ...pickerInput, confirmed: true }, 'admin-1',
      { 'idempotency-key': 'request-0001', 'x-invoice-preview': preview.previewDigest });
    assert.equal(response.status, 201);
    assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/v1/customers').length, 0);
    const invoiceCall = calls.find(call => call.method === 'POST' && call.path === '/v1/invoices');
    assert.equal(form(invoiceCall).get('customer'), 'cus_existing1');
    assert.equal(invoiceCall.headers['idempotency-key'], 'billing-invoice-request-0001');
    assert.equal(form(invoiceCall).get('auto_advance'), 'false');
    assert.equal(form(invoiceCall).get('days_until_due'), '30');
    assert.equal(form(calls.find(call => call.path === '/v1/invoiceitems')).get('description'), 'Board & Train 6-8 Weeks - River');
    assert.equal(calls.filter(call => /finalize|\/send|\/pay/.test(call.path)).length, 0);
  }
});

test('picker creates and stores a new customer, records the draft and updates HubSpot', async () => {
  fake();
  const response = await post('/api/admin/billing/invoice-draft', { ...pickerInput, confirmed: true }, 'admin-1', { 'idempotency-key': 'request-0002' });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).invoiceId, 'in_draft123456');
  const updates = calls.filter(call => call.method === 'PATCH').map(call => JSON.parse(call.body).properties);
  assert.deepEqual(updates, [{ stripe_customer_id: 'cus_new123456' }, { hs_lead_status: 'OPEN_DEAL' }]);
  assert.equal(calls.filter(call => call.path === '/crm/v3/objects/notes').length, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'invoice.draft_created'").first()).n, 1);
});

test('changed preview and follow-up failures do not falsely report success', async () => {
  fake();
  const preview = await (await post('/api/admin/billing/invoice-preview', pickerInput)).json();
  fake({ contact: { ...contact, properties: { ...contact.properties, firstname: 'Changed' } } });
  assert.equal((await post('/api/admin/billing/invoice-draft', { ...pickerInput, confirmed: true }, 'admin-1',
    { 'x-invoice-preview': preview.previewDigest })).status, 409);
  assert.equal(stripeWrites().length, 0);
  fake({ noteFailure: true });
  const failed = await post('/api/admin/billing/invoice-draft', { ...pickerInput, confirmed: true });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /may have been created/);
});

test('Stripe permission errors are clear without exposing provider bodies', async () => {
  fake({ priceForbidden: true });
  const response = await get('/api/admin/billing/services');
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'Stripe key needs more permissions.' });
});
