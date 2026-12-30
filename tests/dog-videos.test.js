import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as oauth from 'oauth4webapi';
import worker from '../server/worker/index.ts';
import { hash } from '../server/worker/auth.ts';
import { youtubeId } from '../server/worker/youtube.ts';

const origin = 'http://localhost:8787';
const issuer = 'https://identity.example.invalid/';
const goodLink = 'https://youtu.be/dQw4w9WgXcQ';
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
  for (const file of ['0001_foundation.sql', '0002_hubspot_sync.sql', '0007_dog_videos.sql']) {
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
  for (const table of ['dog_videos', 'hubspot_sync_jobs', 'audit_logs', 'sessions', 'auth_transactions', 'rate_limits', 'dogs', 'staff_roles', 'memberships', 'households', 'users']) {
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

test('only full https YouTube links with an 11 character video ID are accepted', () => {
  for (const link of [goodLink, ` ${goodLink} `, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s', 'https://youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ']) {
    assert.equal(youtubeId(link), 'dQw4w9WgXcQ', link);
  }
  for (const link of ['http://youtu.be/dQw4w9WgXcQ', 'https://evil.example/watch?v=dQw4w9WgXcQ', 'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/short', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ!!', 'https://user:pass@youtu.be/dQw4w9WgXcQ', 'javascript:alert(1)', '', 42, null]) {
    assert.equal(youtubeId(link), null, String(link));
  }
});

test('training videos are staff-only to add or remove and clients see only their own dogs', async () => {
  assert.equal((await request('/api/dog-videos', null)).status, 401);
  for (const user of ['client-a', 'reviewer']) {
    assert.equal((await mutation('/api/admin/dog-videos', user, { dogId: 'dog-a', title: 'Heel', url: goodLink })).status, 403, user);
  }
  const added = await mutation('/api/admin/dog-videos', 'admin', { dogId: 'dog-a', title: 'Heel practice', url: goodLink });
  assert.equal(added.status, 201);
  const { id } = await added.json();
  const mine = await (await request('/api/dog-videos', 'client-a')).json();
  assert.deepEqual(mine.videos.map(video => [video.dogId, video.title, video.youtubeId]), [['dog-a', 'Heel practice', 'dQw4w9WgXcQ']]);
  assert.deepEqual((await (await request('/api/dog-videos', 'client-b')).json()).videos, []);
  assert.equal((await mutation(`/api/admin/dog-videos/${id}`, 'client-a', {}, 'DELETE')).status, 403);
  assert.equal((await mutation(`/api/admin/dog-videos/${id}`, 'admin', {}, 'DELETE')).status, 200);
  assert.deepEqual((await (await request('/api/dog-videos', 'client-a')).json()).videos, []);
  assert.equal((await mutation(`/api/admin/dog-videos/${id}`, 'admin', {}, 'DELETE')).status, 404);
  const audit = await db.prepare("SELECT action FROM audit_logs WHERE action LIKE 'dog.video_%' ORDER BY action").all();
  assert.deepEqual(audit.results.map(row => row.action), ['dog.video_added', 'dog.video_removed']);
});

test('training video requests reject bad links, titles, dogs and extra fields', async () => {
  const good = { dogId: 'dog-a', title: 'Heel practice', url: goodLink };
  for (const body of [
    { ...good, url: 'https://evil.example/watch?v=dQw4w9WgXcQ' }, { ...good, url: 'http://youtu.be/dQw4w9WgXcQ' },
    { ...good, title: '' }, { ...good, title: 'x'.repeat(121) }, { ...good, title: 'two\nlines' },
    { ...good, dogId: '' }, { ...good, role: 'admin' }
  ]) {
    assert.equal((await mutation('/api/admin/dog-videos', 'admin', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await mutation('/api/admin/dog-videos', 'admin', { ...good, dogId: 'missing-dog' })).status, 404);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM dog_videos').first()).count, 0);
});
