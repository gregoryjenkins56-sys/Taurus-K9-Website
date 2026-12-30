import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as oauth from 'oauth4webapi';
import worker from '../server/worker/index.ts';
import { hash } from '../server/worker/auth.ts';
import { betterPlatform } from '../portal/js/site-request-match.js';

const origin = 'http://localhost:8787';
const issuer = 'https://identity.example.invalid/';
let mf;
let db;
let env;
let sessions;
const now = () => Math.floor(Date.now() / 1000);

before(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response("test database"); } }',
    compatibilityDate: '2026-10-19',
    d1Databases: ['DB'],
    r2Buckets: ['VET_RECORDS']
  }));
  db = await mf.getD1Database('DB');
  for (const file of ['0001_foundation.sql', '0002_hubspot_sync.sql']) {
    const schema = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    const statements = schema.replace(/--[^\n]*/g, '').match(/\s*CREATE TRIGGER[\s\S]*?END;|[^;]+;/g) || [];
    for (const sql of statements) await db.prepare(sql).run();
  }
  env = {
    DB: db, VET_RECORDS: await mf.getR2Bucket('VET_RECORDS'),
    ASSETS: { fetch: async request => new Response(new URL(request.url).pathname.startsWith('/portal/') ? 'protected portal' : 'public site') },
    APP_ENV: 'development', APP_ORIGIN: origin,
    AUTH_ISSUER: issuer, AUTH_CLIENT_ID: 'test-client', AUTH_CLIENT_SECRET: 'test-only-secret',
    CLOUDMERSIVE_API_KEY: 'test-only-scan-key'
  };
});
after(async () => { await mf?.dispose(); });
beforeEach(async () => {
  for (const table of ['hubspot_sync_jobs', 'audit_logs', 'sessions', 'auth_transactions', 'rate_limits', 'dogs', 'staff_roles', 'memberships', 'households', 'users']) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  sessions = {};
  for (const user of ['client-a', 'client-b', 'reviewer', 'admin']) {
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
    await db.prepare('INSERT INTO dogs(id, household_id, name, approximate_age) VALUES (?, ?, ?, ?)')
      .bind(`dog-${suffix}`, `house-${suffix}`, `Dog ${suffix}`, '2 years').run();
  }
  await db.prepare("INSERT INTO staff_roles(user_id, role) VALUES ('reviewer', 'reviewer'), ('admin', 'admin')").run();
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

const send = (user, message) => mutation('/api/admin/site-requests', user, { message });
const change = 'Make the contact button on the home page gold.';

async function github(replies, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    const [status, assignees] = replies[calls.length - 1];
    return new Response(JSON.stringify({ number: 80, html_url: 'https://github.com/o/r/issues/80', assignees }), { status });
  };
  env.GITHUB_REQUEST_TOKEN = 'test-only-token';
  try { await run(calls); } finally { globalThis.fetch = original; delete env.GITHUB_REQUEST_TOKEN; }
}

test('only admins can send website requests, and nothing is sent without a token', async () => {
  for (const user of ['client-a', 'reviewer']) assert.equal((await send(user, change)).status, 403, user);
  assert.equal((await send('admin', change)).status, 503);
});

test('website requests with contact details or bad lengths never reach GitHub', async () => {
  await github([], async calls => {
    for (const message of ['short', 'x'.repeat(2001), 'Add jane@example.com to the page', 'Show (361) 555-0142 in the footer', 'Show 3615550142 in the footer']) {
      assert.equal((await send('admin', message)).status, 400, message);
    }
    assert.equal(calls.length, 0);
  });
});

test('a request is assigned to Copilot and audited', async () => {
  await github([[201, [{ login: 'Copilot' }]]], async calls => {
    const response = await send('admin', '@someone ``` ' + change);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).assigned, true);
    assert.deepEqual(calls[0].body.assignees, ['copilot-swe-agent[bot]']);
    assert.ok(!calls[0].body.title.includes('@'));
    assert.ok(calls[0].body.body.includes('````text\n'));
    assert.ok(await db.prepare("SELECT id FROM audit_logs WHERE action = 'site.request_created' AND resource_id = 'issue-80'").first());
  });
});

test('an issues-only token still saves the request and reports it is unassigned', async () => {
  for (const replies of [[[201, []]], [[403], [201, []]], [[422], [201, []]]]) {
    await github(replies, async calls => {
      const response = await send('admin', change);
      assert.equal(response.status, 201);
      assert.equal((await response.json()).assigned, false);
      assert.equal(calls.length, replies.length);
    });
  }
});

test('GitHub failures are reported without saving an audit record', async () => {
  await github([[401]], async () => { assert.equal((await send('admin', change)).status, 502); });
  assert.equal(await db.prepare("SELECT id FROM audit_logs WHERE action = 'site.request_created'").first(), null);
});

test('the platform hint only appears when another platform clearly fits better', () => {
  assert.equal(betterPlatform('Change the button color on the home page', 'perplexity'), 'copilot');
  assert.equal(betterPlatform('Write blog ideas about puppy training', 'copilot'), 'perplexity');
  assert.equal(betterPlatform('Roll back the last deployment', 'copilot'), 'cloudflare');
  assert.equal(betterPlatform('Merge the pull request', 'copilot'), 'github');
  assert.equal(betterPlatform('Change the button color', 'copilot'), null);
  assert.equal(betterPlatform('hello there', 'github'), null);
});
