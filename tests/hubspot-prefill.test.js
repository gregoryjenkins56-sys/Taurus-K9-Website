import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as oauth from 'oauth4webapi';
import worker from '../server/worker/index.ts';
import { hash } from '../server/worker/auth.ts';
import { recordPrefillOffer } from '../server/worker/prefill-lookup.ts';

const origin = 'http://localhost:8787';
const issuer = 'https://identity.example.invalid/';
const realFetch = globalThis.fetch;
const verified = { email: 'owner@example.test', email_verified: true };
let mf;
let db;
let env;
let sessions;
let calls;
const now = () => Math.floor(Date.now() / 1000);

function fakeHubspot({ contacts = [], dealIds = [], deals = [], status = 200 } = {}) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (!target.startsWith('https://api.hubapi.com/')) return realFetch(url, init);
    calls.push(target);
    if (status !== 200) return new Response('{}', { status });
    const reply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (target.endsWith('/contacts/search')) return reply({ results: contacts });
    if (target.includes('/associations/contacts/deals/batch/read')) return reply({ results: [{ to: dealIds.map(id => ({ toObjectId: id })) }] });
    if (target.endsWith('/deals/batch/read')) return reply({ results: deals });
    return new Response('{}', { status: 404 });
  };
}

const jane = { id: '1', properties: { firstname: 'JANE', lastname: 'TESTER', phone: '361-555-0100', city: 'ROCKPORT' } };
const bearDeals = [
  { id: '10', properties: { dog_name: 'Bear', dog_breed_contract: 'Labrador Retriever' } },
  { id: '11', properties: {} },
  { id: '12', properties: { dog_name: 'bear' } }
];

async function offerRow(user) {
  return db.prepare('SELECT payload, status FROM hubspot_prefill_offers WHERE user_id = ?').bind(user).first();
}

before(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response("test database"); } }',
    compatibilityDate: '2026-10-19',
    d1Databases: ['DB'],
    r2Buckets: ['VET_RECORDS']
  }));
  db = await mf.getD1Database('DB');
  for (const file of ['0001_foundation.sql', '0002_hubspot_sync.sql', '0008_hubspot_prefill.sql']) {
    const schema = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    const statements = schema.replace(/--[^\n]*/g, '').match(/\s*CREATE TRIGGER[\s\S]*?END;|[^;]+;/g) || [];
    for (const sql of statements) await db.prepare(sql).run();
  }
  env = {
    DB: db, VET_RECORDS: await mf.getR2Bucket('VET_RECORDS'),
    ASSETS: { fetch: async request => new Response(new URL(request.url).pathname.startsWith('/portal/') ? 'protected portal' : 'public site') },
    APP_ENV: 'development', APP_ORIGIN: origin,
    AUTH_ISSUER: issuer, AUTH_CLIENT_ID: 'test-client', AUTH_CLIENT_SECRET: 'test-only-secret',
    CLOUDMERSIVE_API_KEY: 'test-only-scan-key',
    HUBSPOT_PREFILL_ENABLED: 'true', HUBSPOT_ACCESS_TOKEN: 'test-only-hubspot-token'
  };
});
after(async () => { globalThis.fetch = realFetch; await mf?.dispose(); });
beforeEach(async () => {
  globalThis.fetch = realFetch;
  calls = [];
  for (const table of ['hubspot_prefill_offers', 'hubspot_sync_jobs', 'audit_logs', 'sessions', 'auth_transactions', 'rate_limits', 'dogs', 'staff_roles', 'memberships', 'households', 'users']) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  sessions = {};
  for (const user of ['client-a', 'client-b', 'client-c', 'client-d']) {
    await db.prepare('INSERT INTO users(id, issuer, subject, display_name) VALUES (?, ?, ?, ?)')
      .bind(user, issuer, `subject-${user}`, `Test ${user}`).run();
    const token = oauth.generateRandomState();
    const csrf = oauth.generateRandomState();
    await db.prepare('INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await hash(token), user, csrf, now() + 3600).run();
    sessions[user] = { token, csrf };
  }
  for (const suffix of ['a', 'b']) {
    await db.prepare('INSERT INTO households(id, contact_name) VALUES (?, ?)').bind(`house-${suffix}`, `Test household ${suffix}`).run();
    await db.prepare('INSERT INTO memberships(user_id, household_id) VALUES (?, ?)').bind(`client-${suffix}`, `house-${suffix}`).run();
  }
});

function request(path, user, options = {}) {
  const headers = new Headers(options.headers);
  if (user) headers.set('cookie', `tk9_session=${sessions[user].token}`);
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return worker.fetch(new Request(`${origin}${path}`, { ...options, headers }), env);
}
function mutation(path, user, body, method = 'POST') {
  return request(path, user, { method, body: JSON.stringify(body), headers: { origin, 'x-csrf-token': sessions[user].csrf } });
}

test('only verified emails are looked up, once per user, and only when the flag is on', async () => {
  fakeHubspot({ contacts: [] });
  await recordPrefillOffer(env, 'client-a', { email: 'owner@example.test', email_verified: false });
  await recordPrefillOffer(env, 'client-a', { email: 'owner@example.test' });
  await recordPrefillOffer({ ...env, HUBSPOT_PREFILL_ENABLED: 'false' }, 'client-a', verified);
  await recordPrefillOffer({ ...env, HUBSPOT_ACCESS_TOKEN: '' }, 'client-a', verified);
  assert.equal(calls.length, 0);
  assert.equal(await offerRow('client-a'), null);
  await recordPrefillOffer(env, 'client-a', verified);
  assert.equal((await offerRow('client-a')).status, 'none');
  const lookups = calls.length;
  assert.ok(lookups > 0);
  await recordPrefillOffer(env, 'client-a', verified);
  assert.equal(calls.length, lookups);
});

test('a match stores tidy details and only dogs that have a dog name', async () => {
  fakeHubspot({ contacts: [jane], dealIds: [10, 11, 12], deals: bearDeals });
  await recordPrefillOffer(env, 'client-a', verified);
  const row = await offerRow('client-a');
  assert.equal(row.status, 'offered');
  assert.deepEqual(JSON.parse(row.payload), {
    name: 'Jane Tester', phone: '361-555-0100', city: 'Rockport', dogs: [{ name: 'Bear', breed: 'Labrador Retriever' }]
  });
  assert.ok(calls[0].endsWith('/contacts/search'));
  assert.equal(JSON.stringify(row).includes('owner@example.test'), false);
});

test('sample contacts, ambiguous matches and test phone values never become offers', async () => {
  fakeHubspot({ contacts: [{ id: '2', properties: { firstname: 'Maria', lastname: 'Johnson (Sample Contact)', phone: '361-555-0101' } }] });
  await recordPrefillOffer(env, 'client-a', verified);
  assert.equal((await offerRow('client-a')).status, 'none');
  fakeHubspot({ contacts: [jane, { ...jane, id: '3' }] });
  await recordPrefillOffer(env, 'client-b', verified);
  assert.equal((await offerRow('client-b')).status, 'none');
  fakeHubspot({ contacts: [{ id: '4', properties: { firstname: 'Pat', lastname: 'Example', phone: 'Test form value' } }] });
  await recordPrefillOffer(env, 'client-c', verified);
  assert.deepEqual(JSON.parse((await offerRow('client-c')).payload), { name: 'Pat Example', phone: '', city: '', dogs: [] });
});

test('a HubSpot failure leaves no row so the next sign-in tries again', async () => {
  fakeHubspot({ status: 500 });
  await recordPrefillOffer(env, 'client-a', verified);
  assert.equal(await offerRow('client-a'), null);
  fakeHubspot({ contacts: [jane] });
  await recordPrefillOffer(env, 'client-a', verified);
  assert.equal((await offerRow('client-a')).status, 'offered');
});

test('offers are private to their owner and accepting or dismissing them is scoped to that owner', async () => {
  assert.equal((await request('/api/prefill', null)).status, 401);
  fakeHubspot({ contacts: [jane], dealIds: [10], deals: bearDeals });
  await recordPrefillOffer(env, 'client-a', verified);
  const mine = (await (await request('/api/prefill', 'client-a')).json()).offer;
  assert.equal(mine.name, 'Jane Tester');
  assert.equal(mine.detailsUsed, false);
  assert.deepEqual(mine.dogs, [{ name: 'Bear', breed: 'Labrador Retriever' }]);
  assert.equal((await (await request('/api/prefill', 'client-b')).json()).offer, null);
  assert.equal((await mutation('/api/prefill/accept', 'client-a', { householdId: 'house-b' })).status, 404);
  assert.equal((await mutation('/api/prefill/accept', 'client-b', { householdId: 'house-b' })).status, 404);
  assert.equal((await mutation('/api/prefill/accept', 'client-a', { householdId: 'house-a', role: 'admin' })).status, 400);
  assert.equal((await mutation('/api/prefill/accept', 'client-a', { householdId: 'house-a' })).status, 200);
  const household = await db.prepare("SELECT contact_name, phone, city FROM households WHERE id = 'house-a'").first();
  assert.deepEqual({ ...household }, { contact_name: 'Jane Tester', phone: '361-555-0100', city: 'Rockport' });
  const other = await db.prepare("SELECT contact_name, phone FROM households WHERE id = 'house-b'").first();
  assert.equal(other.contact_name, 'Test household b');
  assert.equal(other.phone, null);
  const used = (await (await request('/api/prefill', 'client-a')).json()).offer;
  assert.equal(used.detailsUsed, true);
  assert.equal(used.dogs.length, 1);
  assert.equal((await mutation('/api/prefill/accept', 'client-a', { householdId: 'house-a' })).status, 404);
  assert.equal((await mutation('/api/prefill/dismiss', 'client-a', {})).status, 200);
  assert.equal((await (await request('/api/prefill', 'client-a')).json()).offer, null);
  const actions = await db.prepare("SELECT action FROM audit_logs WHERE action LIKE 'prefill.%' ORDER BY action").all();
  assert.deepEqual(actions.results.map(item => item.action), ['prefill.accepted', 'prefill.dismissed']);
});
