import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as oauth from 'oauth4webapi';
import worker from '../server/worker/index.ts';
import { hash } from '../server/worker/auth.ts';
import { dogFolder } from '../server/worker/records.ts';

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
  for (const file of ['0001_foundation.sql', '0006_dog_updates.sql', '0009_removed_duplicates.sql']) {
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
  const stored = await env.VET_RECORDS.list();
  for (const object of stored.objects) await env.VET_RECORDS.delete(object.key);
  for (const table of ['removed_duplicates', 'dog_updates', 'audit_logs', 'sessions', 'auth_transactions', 'rate_limits', 'dogs', 'staff_roles', 'memberships', 'households', 'users']) {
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
  for (const house of ['house-1', 'house-2']) {
    await db.prepare('INSERT INTO households(id, contact_name) VALUES (?, ?)').bind(house, `Test ${house}`).run();
  }
  await db.prepare('INSERT INTO memberships(user_id, household_id) VALUES (?, ?)').bind('client-1', 'house-1').run();
  for (const [id, house, name] of [['dog-a1', 'house-1', 'Bear'], ['dog-a2', 'house-1', ' bear '], ['dog-b1', 'house-2', 'Bear'], ['dog-c1', 'house-1', 'Luna']]) {
    await db.prepare('INSERT INTO dogs(id, household_id, name, breed) VALUES (?, ?, ?, ?)').bind(id, house, name, 'Mix').run();
  }
});

function request(path, user, options = {}) {
  const headers = new Headers(options.headers);
  if (user) headers.set('cookie', `tk9_session=${sessions[user].token}`);
  return worker.fetch(new Request(`${origin}${path}`, { ...options, headers }), env);
}
const removeDog = (id, user = 'admin-1') => request(`/api/admin/duplicates/dogs/${id}`, user, {
  method: 'DELETE', headers: { origin, 'x-csrf-token': sessions[user].csrf }
});
const dogCount = async id => (await db.prepare('SELECT COUNT(*) AS n FROM dogs WHERE id = ?').bind(id).first()).n;

test('only admins can see or remove duplicates, and removal needs the CSRF token', async () => {
  assert.equal((await request('/api/admin/duplicates', null)).status, 401);
  assert.equal((await request('/api/admin/duplicates', 'client-1')).status, 403);
  assert.equal((await request('/api/admin/duplicates', 'reviewer-1')).status, 403);
  assert.equal((await removeDog('dog-a2', 'reviewer-1')).status, 403);
  assert.equal((await request('/api/admin/duplicates/dogs/dog-a2', 'admin-1', { method: 'DELETE', headers: { origin } })).status, 403);
  assert.equal(await dogCount('dog-a2'), 1);
});

test('duplicates are the same name in the same household, ignoring case and spaces', async () => {
  const body = await (await request('/api/admin/duplicates', 'admin-1')).json();
  assert.equal(body.groups.length, 1);
  assert.deepEqual(body.groups[0].dogs.map(dog => dog.id).sort(), ['dog-a1', 'dog-a2']);
  assert.ok(body.groups[0].dogs.every(dog => dog.deletable && dog.attached.length === 0));
});

test('a copy with records is kept, an empty copy is removed with a snapshot and audit entry, and the last copy is never removed', async () => {
  await db.prepare("INSERT INTO dog_updates(id, dog_id, author_id, message) VALUES ('u1', 'dog-a1', 'admin-1', 'Good day')").run();
  const body = await (await request('/api/admin/duplicates', 'admin-1')).json();
  const byId = Object.fromEntries(body.groups[0].dogs.map(dog => [dog.id, dog]));
  assert.equal(byId['dog-a1'].deletable, false);
  assert.deepEqual(byId['dog-a1'].attached, ['1 daily updates']);
  assert.equal(byId['dog-a2'].deletable, true);
  assert.equal((await removeDog('dog-a1')).status, 409);
  assert.equal(await dogCount('dog-a1'), 1);
  assert.equal((await removeDog('dog-a2')).status, 200);
  assert.equal(await dogCount('dog-a2'), 0);
  const snapshot = await db.prepare("SELECT kind, resource_id, snapshot_json, removed_by FROM removed_duplicates").first();
  assert.equal(snapshot.resource_id, 'dog-a2');
  assert.equal(snapshot.removed_by, 'admin-1');
  assert.equal(JSON.parse(snapshot.snapshot_json).keptDogId, 'dog-a1');
  const audit = await db.prepare("SELECT resource_id FROM audit_logs WHERE action = 'duplicate.dog_removed'").first();
  assert.equal(audit.resource_id, 'dog-a2');
  assert.equal((await removeDog('dog-a1')).status, 409);
  assert.equal(await dogCount('dog-a1'), 1);
  assert.equal((await removeDog('dog-c1')).status, 409);
  assert.equal((await removeDog('dog-b1')).status, 409);
  assert.equal((await removeDog('missing-dog')).status, 404);
});

test('a dog with a vet file in storage is never removed', async () => {
  await env.VET_RECORDS.put(`${dogFolder('Bear')}2026-12-30_VACCINATION_Test_record_abcd1234.pdf`, 'x', { customMetadata: { dogId: 'dog-a2' } });
  const body = await (await request('/api/admin/duplicates', 'admin-1')).json();
  const byId = Object.fromEntries(body.groups[0].dogs.map(dog => [dog.id, dog]));
  assert.equal(byId['dog-a2'].deletable, false);
  assert.deepEqual(byId['dog-a2'].attached, ['1 vet file']);
  assert.equal((await removeDog('dog-a2')).status, 409);
  assert.equal(await dogCount('dog-a2'), 1);
  assert.equal((await removeDog('dog-a1')).status, 200);
  assert.equal(await dogCount('dog-a1'), 0);
});

test('nothing is removed when vet files cannot be checked', async () => {
  const unchecked = { ...env, VET_RECORDS: undefined };
  const response = await worker.fetch(new Request(`${origin}/api/admin/duplicates/dogs/dog-a2`, {
    method: 'DELETE', headers: { cookie: `tk9_session=${sessions['admin-1'].token}`, origin, 'x-csrf-token': sessions['admin-1'].csrf }
  }), unchecked);
  assert.equal(response.status, 503);
  assert.equal(await dogCount('dog-a2'), 1);
});
