import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHmac } from 'node:crypto';
import worker from '../server/worker/index.ts';
import { hash } from '../server/worker/auth.ts';
import { stripeApiVersion } from '../server/worker/stripe.ts';
import { paymentCommit, withPaymentLease } from '../server/worker/payments.ts';
import { createStripeTransport } from './fixtures/stripe-transport.js';

let mf;
let db;
let env;
let provider;
let unexpectedCalls;
const originalFetch = globalThis.fetch;
const origin = 'http://localhost:8787';
const account = 'acct_offline_fixture';
const webhookSecret = 'whsec_offline_fixture_not_a_credential';
const tokenFor = user => Buffer.from(`offline-${user}`.padEnd(32, '0')).toString('base64url');

async function request(path, user = 'client-a', { method = 'GET', body, headers = {}, bindings = env } = {}) {
  const allHeaders = { ...(user ? { cookie: `tk9_session=${tokenFor(user)}` } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}),
    ...(method === 'POST' ? { origin, 'x-csrf-token': `csrf-${user}` } : {}), ...headers };
  return worker.fetch(new Request(`${origin}${path}`, { method, headers: allHeaders, body: body ? JSON.stringify(body) : undefined }), bindings);
}
const checkout = (stage = 'deposit', key = 'offline-request-0001', user = 'client-a', options = {}) =>
  request('/api/payments/purchase-a/checkout', user, { method: 'POST', body: { stage }, headers: { 'idempotency-key': key }, ...options });
function complete(sessionId, status = 'succeeded') {
  return provider.complete(sessionId, status);
}
function eventFor(object, type = 'checkout.session.completed', id = 'evt_offline_0001') {
  return { id, object: 'event', api_version: stripeApiVersion, type, livemode: false, data: { object }, created: Math.floor(Date.now() / 1000) };
}
async function webhook(event, { secret = webhookSecret, timestamp = Math.floor(Date.now() / 1000), raw = JSON.stringify(event), bindings = env } = {}) {
  const signature = createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
  return worker.fetch(new Request(`${origin}/api/stripe/webhook`, { method: 'POST', body: raw,
    headers: { 'stripe-signature': `t=${timestamp},v1=${signature}`, 'content-type': 'application/json' } }), bindings);
}
before(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, d1Persist: false,
    script: 'export default { fetch() { return new Response("disposable payment test"); } }',
    compatibilityDate: '2026-10-19', d1Databases: ['DB'] }));
  db = await mf.getD1Database('DB');
  const foundation = await readFile(new URL('../migrations/0001_foundation.sql', import.meta.url), 'utf8');
  for (const statement of foundation.split(';').filter(value => value.trim())) await db.prepare(statement).run();
  const proposal = await readFile(new URL('../docs/proposals/stripe-test-payments.sql', import.meta.url), 'utf8');
  for (const statement of proposal.split('--> statement-breakpoint').filter(value => value.trim())) await db.prepare(statement).run();
});
after(async () => { globalThis.fetch = originalFetch; await mf?.dispose(); });
beforeEach(async () => {
  unexpectedCalls = [];
  provider = createStripeTransport(unexpectedCalls);
  globalThis.fetch = provider.fetch;
  env = { DB: db, ASSETS: { fetch: async () => new Response('offline asset') }, APP_ENV: 'development', APP_ORIGIN: origin,
    AUTH_ISSUER: 'https://identity.invalid/', AUTH_CLIENT_ID: 'offline', STRIPE_TEST_ENABLED: 'true', STRIPE_CHECKOUT_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_offline_fixture_not_a_credential', STRIPE_ACCOUNT_ID: account, STRIPE_WEBHOOK_SECRET: webhookSecret };
  for (const table of ['stripe_test_events', 'stripe_test_refunds', 'stripe_test_disputes', 'stripe_test_receipts', 'stripe_test_attempts', 'stripe_test_commits', 'stripe_test_obligations', 'audit_logs', 'sessions', 'rate_limits', 'staff_roles', 'memberships', 'households', 'users']) await db.prepare(`DELETE FROM ${table}`).run();
  await db.prepare("INSERT INTO users(id,issuer,subject,display_name) VALUES ('client-a','offline','client-a','Synthetic client')").run();
  await db.prepare("INSERT INTO households(id,contact_name) VALUES ('house-a','Synthetic household')").run();
  await db.prepare("INSERT INTO memberships(user_id,household_id) VALUES ('client-a','house-a')").run();
  await db.prepare(`INSERT INTO stripe_test_obligations(id,user_id,household_id,account_id,synthetic,total_minor,deposit_minor,currency)
    VALUES ('purchase-a','client-a','house-a','acct_offline_fixture',1,50000,10000,'usd')`).run();
  for (const user of ['client-a', 'client-b', 'admin', 'reviewer']) {
    if (user !== 'client-a') await db.prepare('INSERT INTO users(id,issuer,subject,display_name) VALUES (?,?,?,?)').bind(user, 'offline', user, 'Synthetic user').run();
    await db.prepare('INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES (?,?,?,?)')
      .bind(await hash(tokenFor(user)), user, `csrf-${user}`, Math.floor(Date.now() / 1000) + 3600).run();
  }
  await db.prepare("INSERT INTO staff_roles(user_id,role) VALUES ('admin','admin'),('reviewer','reviewer')").run();
});
afterEach(() => { assert.deepEqual(unexpectedCalls, [], 'Application attempted an unmocked external call'); });

test('review-only payment schema is applied only to disposable test D1 and fences expired workers', async () => {
  await assert.rejects(db.prepare(`INSERT INTO stripe_test_commits(id,obligation_id,lease_owner,source,created_at)
    VALUES ('stale','purchase-a','expired','test',0)`).run(), /payment_lease_lost/);
  const row = await db.prepare('SELECT * FROM stripe_test_obligations').first();
  assert.equal(row.total_minor, 50000);
  assert.equal(row.deposit_minor, 10000);
});

test('foundation plus payment proposal covers portal dependencies while contract routes stay disabled', async () => {
  const required = {
    users: ['id', 'issuer', 'subject', 'display_name', 'active'],
    households: ['id', 'contact_name', 'phone', 'city', 'created_at'],
    memberships: ['user_id', 'household_id'],
    dogs: ['id', 'household_id', 'name', 'breed', 'birth_date', 'approximate_age', 'created_at'],
    sessions: ['token_hash', 'user_id', 'csrf_token', 'expires_at'],
    auth_transactions: ['state_hash', 'browser_hash', 'verifier', 'nonce', 'expires_at'],
    staff_roles: ['user_id', 'role'],
    rate_limits: ['bucket_hash', 'count', 'reset_at'],
    audit_logs: ['id', 'actor_id', 'action', 'resource_id', 'created_at']
  };
  for (const [table, columns] of Object.entries(required)) {
    const actual = (await db.prepare(`PRAGMA table_info(${table})`).all()).results.map(column => column.name);
    for (const column of columns) assert.ok(actual.includes(column), `${table}.${column} is required`);
  }
  assert.equal(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agreements'").first(), null);
  assert.equal(env.CONTRACT_SIGNING_ENABLED, undefined);
  for (const [path, user] of [['/portal/', 'client-a'], ['/api/me', 'client-a'], ['/api/households/house-a/dogs', 'client-a'],
    ['/api/payments', 'client-a'], ['/api/admin/clients', 'admin'], ['/api/admin/audit', 'admin']]) {
    assert.equal((await request(path, user)).status, 200, path);
  }
  for (const path of ['/api/agreements', '/api/documents', '/api/admin/contracts']) {
    const response = await request(path, 'admin');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'Contract signing is not enabled.');
  }
  assert.equal(provider.requests.length, 0);
});

test('Worker payments reuse real session, household, CSRF and exact-origin authorization', async () => {
  assert.equal((await request('/api/payments/purchase-a', null)).status, 401);
  assert.equal((await request('/api/payments/purchase-a', 'client-b')).status, 404);
  assert.equal((await request('/api/payments/purchase-a', 'admin')).status, 404);
  assert.equal((await checkout('deposit', 'offline-cross-user', 'client-b')).status, 404);
  assert.equal((await checkout('deposit', 'offline-no-csrf', 'client-a', { headers: { 'x-csrf-token': 'invalid' } })).status, 403);
  assert.equal((await checkout('deposit', 'offline-bad-origin', 'client-a', { headers: { origin: 'https://foreign.invalid', 'idempotency-key': 'offline-bad-origin' } })).status, 403);
  await db.prepare("DELETE FROM memberships WHERE user_id = 'client-a'").run();
  assert.equal((await request('/api/payments/purchase-a')).status, 404);
  assert.equal(provider.requests.length, 0);
});

test('missing configuration and production reject payments without external calls', async () => {
  for (const change of [{ STRIPE_TEST_ENABLED: undefined }, { STRIPE_SECRET_KEY: undefined }, { STRIPE_SECRET_KEY: 'sk_live_forbidden' }, { STRIPE_ACCOUNT_ID: undefined }]) {
    assert.equal((await request('/api/payments/purchase-a', 'client-a', { bindings: { ...env, ...change } })).status, 503);
  }
  assert.equal((await worker.fetch(new Request('https://test.invalid/api/payments', { headers: {
    'cf-connecting-ip': '192.0.2.1', cookie: `__Host-tk9_session=${tokenFor('client-a')}`
  } }), { ...env, APP_ENV: 'production', APP_ORIGIN: 'https://test.invalid' })).status, 503);
  assert.equal(provider.requests.length, 0);
});

test('Checkout uses server-priced USD card-only amounts and one durable reservation', async () => {
  assert.equal((await checkout('balance')).status, 409);
  assert.equal((await checkout('deposit', 'offline-manipulated', 'client-a', { body: { stage: 'deposit', amountMinor: 1 } })).status, 400);
  const first = await checkout();
  assert.equal(first.status, 201);
  assert.match((await first.json()).url, /^https:\/\/checkout.stripe.com\//);
  assert.equal(provider.sessions.size, 1);
  assert.equal([...provider.sessions.values()][0].amount_total, 10000);
  assert.equal((await checkout('deposit', 'offline-different-key')).status, 409);
  assert.equal((await checkout()).status, 200);
  assert.equal(provider.sessions.size, 1);
  assert.equal((await checkout('balance')).status, 409);
});

test('uncertain provider success is recovered using the persisted idempotency key', async () => {
  provider.failAfterCreate = true;
  assert.equal((await checkout()).status, 503);
  assert.equal((await db.prepare('SELECT status FROM stripe_test_attempts').first()).status, 'creating');
  provider.failAfterCreate = false;
  assert.equal((await checkout()).status, 201);
  assert.equal(provider.sessions.size, 1);
  const posts = provider.requests.filter(item => item.method === 'POST');
  assert.equal(posts[0].key, posts[1].key);
});

test('concurrent checkout attempts never create two provider Sessions', async () => {
  const results = await Promise.all([checkout('deposit', 'offline-concurrent-one'), checkout('deposit', 'offline-concurrent-two')]);
  assert.equal(results.filter(item => item.status === 201).length, 1);
  assert.equal(provider.sessions.size, 1);
});

async function paidPurchase() {
  const deposit = await (await checkout()).json();
  const depositIntent = complete(deposit.sessionId);
  assert.equal((await webhook(eventFor(provider.sessions.get(deposit.sessionId)))).status, 200);
  const balance = await (await checkout('balance', 'offline-balance-request')).json();
  const balanceIntent = complete(balance.sessionId);
  assert.equal((await webhook(eventFor(provider.sessions.get(balance.sessionId), 'checkout.session.completed', 'evt_offline_balance'))).status, 200);
  return { deposit, balance, depositIntent, balanceIntent };
}

test('signed webhook requires authentic recent raw bytes, test mode, expected account and API version', async () => {
  const event = eventFor({ id: 'cs_test_unmatched' });
  assert.equal((await webhook(event, { secret: 'whsec_wrong_fixture' })).status, 400);
  assert.equal((await webhook(event, { timestamp: Math.floor(Date.now() / 1000) - 600 })).status, 400);
  assert.equal((await webhook({ ...event, livemode: true })).status, 409);
  assert.equal((await webhook({ ...event, account: 'acct_other_fixture' })).status, 409);
  assert.equal((await webhook({ ...event, api_version: 'wrong-version' })).status, 409);
  assert.equal((await webhook(event, { bindings: { ...env, STRIPE_WEBHOOK_SECRET: undefined } })).status, 400);
  const missing = await worker.fetch(new Request(`${origin}/api/stripe/webhook`, { method: 'POST', body: '{}' }), env);
  assert.equal(missing.status, 400);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', webhookSecret).update(`${timestamp}.${JSON.stringify(event)}`).digest('hex');
  const changedRaw = await worker.fetch(new Request(`${origin}/api/stripe/webhook`, { method: 'POST', body: `${JSON.stringify(event)} `,
    headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` } }), env);
  assert.equal(changedRaw.status, 400);
  assert.equal(provider.requests.length, 0);
  provider.account = 'acct_wrong_fixture';
  assert.equal((await webhook(event)).status, 409);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_events').first()).count, 0);
});

test('pending and duplicate deposit/balance events never reduce due until confirmed receipts', async () => {
  const deposit = await (await checkout()).json();
  complete(deposit.sessionId, 'processing');
  assert.equal((await webhook(eventFor(provider.sessions.get(deposit.sessionId), 'checkout.session.completed', 'evt_deposit_pending'))).status, 200);
  let view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.depositSatisfied, false);
  assert.equal(view.receivedMinor, 0);
  assert.equal(view.remainingMinor, 50000);
  assert.equal((await checkout('balance', 'offline-pending-balance')).status, 409);
  const depositIntent = complete(deposit.sessionId);
  const success = eventFor(provider.sessions.get(deposit.sessionId), 'checkout.session.completed', 'evt_deposit_success');
  assert.equal((await webhook(success)).status, 200);
  assert.equal((await (await webhook(success)).json()).duplicate, true);
  assert.equal((await webhook(eventFor(depositIntent, 'payment_intent.succeeded', 'evt_deposit_second_kind'))).status, 200);
  view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.depositSatisfied, true);
  assert.equal(view.receivedMinor, 10000);
  assert.equal(view.remainingMinor, 40000);
  assert.equal(view.receipts.length, 1);
  const balance = await (await checkout('balance', 'offline-balance-pending')).json();
  complete(balance.sessionId, 'processing');
  assert.equal((await webhook(eventFor(provider.sessions.get(balance.sessionId), 'checkout.session.completed', 'evt_balance_pending'))).status, 200);
  view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.remainingMinor, 40000);
  complete(balance.sessionId);
  const balanceSuccess = eventFor(provider.sessions.get(balance.sessionId), 'checkout.session.completed', 'evt_balance_success');
  assert.equal((await webhook(balanceSuccess)).status, 200);
  assert.equal((await webhook(balanceSuccess)).status, 200);
  assert.equal((await webhook(eventFor(provider.sessions.get(deposit.sessionId), 'checkout.session.expired', 'evt_stale_expiry'))).status, 200);
  view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.receivedMinor, 50000);
  assert.equal(view.remainingMinor, 0);
  assert.equal(view.receipts.length, 2);
});

test('catalog changes, failed card attempts, canceled redirects and forged status cannot confirm payments', async () => {
  await db.prepare("INSERT INTO training_programs(id,name,price_minor,deposit_minor,currency) VALUES ('offline-program','Synthetic',90000,20000,'USD')").run();
  const created = await (await checkout()).json();
  const intent = complete(created.sessionId, 'requires_payment_method');
  assert.equal((await webhook(eventFor(intent, 'payment_intent.payment_failed'))).status, 200);
  assert.equal((await request('/portal/?paid=true&session_id=forged')).status, 200);
  const view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.totalMinor, 50000);
  assert.equal(view.requiredDepositMinor, 10000);
  assert.equal(view.depositSatisfied, false);
  assert.equal(view.receivedMinor, 0);
  assert.equal(view.remainingMinor, 50000);
});

test('provider amount, currency and non-card method mismatches require review without receipts', async () => {
  const created = await (await checkout()).json();
  complete(created.sessionId);
  const session = provider.sessions.get(created.sessionId);
  const original = structuredClone(session);
  for (const [suffix, change] of [['currency', { currency: 'cad' }], ['amount', { amount_total: 1 }], ['method', { payment_method_types: ['affirm'] }]]) {
    Object.assign(session, original, change);
    const result = await webhook(eventFor(session, 'checkout.session.completed', `evt_mismatch_${suffix}`));
    assert.equal(result.status, 200);
    assert.equal((await result.json()).status, 'review');
  }
  const view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.receipts.length, 0);
  assert.equal(view.remainingMinor, null);
  assert.equal((await checkout('deposit', 'offline-after-review')).status, 409);
});

test('event conflicts cannot reuse an ID or cross account scope', async () => {
  const created = await (await checkout()).json();
  complete(created.sessionId);
  const event = eventFor(provider.sessions.get(created.sessionId));
  assert.equal((await webhook(event)).status, 200);
  assert.equal((await webhook({ ...event, type: 'checkout.session.expired' })).status, 409);
  assert.equal((await request('/api/payments/purchase-a', 'client-a', { bindings: { ...env, STRIPE_ACCOUNT_ID: 'acct_other_fixture' } })).status, 404);
});

test('interrupted ledger commit stays pending and administrator recovery is authorized and atomic', async () => {
  const created = await (await checkout()).json();
  complete(created.sessionId);
  await db.prepare("CREATE TRIGGER offline_interrupt BEFORE INSERT ON stripe_test_receipts BEGIN SELECT RAISE(ABORT,'offline_interruption'); END").run();
  const event = eventFor(provider.sessions.get(created.sessionId));
  assert.equal((await webhook(event)).status, 503);
  assert.equal((await db.prepare('SELECT status FROM stripe_test_events').first()).status, 'pending');
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_receipts').first()).count, 0);
  await db.prepare('DROP TRIGGER offline_interrupt').run();
  const path = '/api/admin/payments/purchase-a/reconcile';
  assert.equal((await request(path, null, { method: 'POST', body: {} })).status, 401);
  assert.equal((await request(path, 'client-a', { method: 'POST', body: {} })).status, 403);
  assert.equal((await request(path, 'reviewer', { method: 'POST', body: {} })).status, 403);
  assert.equal((await request(path, 'admin', { method: 'POST', body: {}, headers: { 'x-csrf-token': 'bad' } })).status, 403);
  assert.equal((await request(path, 'admin', { method: 'POST', body: {} })).status, 200);
  assert.equal((await db.prepare('SELECT status FROM stripe_test_events').first()).status, 'processed');
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_receipts').first()).count, 1);
  assert.equal((await webhook(event)).status, 200);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_receipts').first()).count, 1);
});

test('processing interruption requires non-success and provider redelivery resumes durable work', async () => {
  const created = await (await checkout()).json();
  complete(created.sessionId);
  const event = eventFor(provider.sessions.get(created.sessionId));
  provider.failReads = true;
  assert.equal((await webhook(event)).status, 503);
  assert.equal((await db.prepare('SELECT status FROM stripe_test_events').first()).status, 'pending');
  provider.failReads = false;
  assert.equal((await webhook(event)).status, 200);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_receipts').first()).count, 1);
});

test('expired lease recovery rejects stale worker commits', async () => {
  await withPaymentLease(env, 'purchase-a', async staleOwner => {
    await db.prepare("UPDATE stripe_test_obligations SET lease_until = 0 WHERE id = 'purchase-a'").run();
    await withPaymentLease(env, 'purchase-a', async newOwner => {
      await assert.rejects(paymentCommit(env, 'purchase-a', staleOwner, 'stale', [
        db.prepare("UPDATE stripe_test_obligations SET review_required = 1 WHERE id = 'purchase-a'")
      ]), /payment_lease_lost/);
      await paymentCommit(env, 'purchase-a', newOwner, 'recovered', []);
    });
  });
  assert.equal((await db.prepare('SELECT review_required FROM stripe_test_obligations').first()).review_required, 0);
});

test('late successes are recorded and freeze collection instead of silently double-collecting', async () => {
  const first = await (await checkout()).json();
  provider.sessions.get(first.sessionId).status = 'expired';
  assert.equal((await webhook(eventFor(provider.sessions.get(first.sessionId), 'checkout.session.expired'))).status, 200);
  const replacement = await checkout('deposit', 'offline-replacement');
  assert.equal(replacement.status, 201);
  complete(first.sessionId);
  assert.equal((await webhook(eventFor(provider.sessions.get(first.sessionId), 'checkout.session.completed', 'evt_late_success'))).status, 200);
  const view = await (await request('/api/payments/purchase-a')).json();
  assert.equal(view.receivedMinor, 10000);
  assert.equal(view.reviewRequired, true);
  assert.equal(view.remainingMinor, null);
  assert.equal((await checkout('balance', 'offline-after-late')).status, 409);
});

test('refund and dispute events stay linked to original receipts and never reopen automatic collection', async () => {
  const { balanceIntent } = await paidPurchase();
  const refund = { id: 're_offline_001', object: 'refund', payment_intent: balanceIntent.id, amount: 10000, currency: 'usd', status: 'succeeded' };
  provider.refunds.set(refund.id, refund);
  assert.equal((await webhook(eventFor(refund, 'refund.created', 'evt_refund_created'))).status, 200);
  assert.equal((await webhook(eventFor(refund, 'refund.updated', 'evt_refund_updated'))).status, 200);
  const dispute = { id: 'dp_offline_001', object: 'dispute', livemode: false, payment_intent: balanceIntent.id,
    amount: 20000, currency: 'usd', status: 'needs_response' };
  provider.disputes.set(dispute.id, dispute);
  assert.equal((await webhook(eventFor(dispute, 'charge.dispute.created', 'evt_dispute_created'))).status, 200);
  dispute.status = 'lost';
  assert.equal((await webhook(eventFor(dispute, 'charge.dispute.closed', 'evt_dispute_lost'))).status, 200);
  const view = await (await request('/api/payments/purchase-a')).json();
  const receipt = view.receipts.find(item => item.payment_intent_id === balanceIntent.id);
  assert.equal(view.refunds.length, 1);
  assert.equal(view.refunds[0].receipt_id, receipt.id);
  assert.equal(view.disputes[0].receipt_id, receipt.id);
  assert.equal(view.disputes[0].status, 'lost');
  assert.equal(view.receivedMinor, 50000);
  assert.equal(view.remainingMinor, null);
  assert.equal(view.reviewRequired, true);
  assert.equal(provider.requests.some(item => item.method === 'POST' && !item.path.endsWith('/checkout/sessions')), false);
});

test('unmatched refund requires review and blocks new checkouts without guessing a receipt', async () => {
  const refund = { id: 're_offline_unknown', payment_intent: 'pi_unknown', amount: 100, currency: 'usd', status: 'succeeded' };
  provider.refunds.set(refund.id, refund);
  const result = await webhook(eventFor(refund, 'refund.created'));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).status, 'review');
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_refunds').first()).count, 0);
  assert.equal((await checkout()).status, 409);
});

test('refund caps and immutable receipt linkage are enforced under the purchase lease', async () => {
  const { depositIntent, balanceIntent } = await paidPurchase();
  const first = { id: 're_offline_cap_one', payment_intent: balanceIntent.id, amount: 30000, currency: 'usd', status: 'succeeded' };
  provider.refunds.set(first.id, first);
  assert.equal((await webhook(eventFor(first, 'refund.created', 'evt_cap_first'))).status, 200);
  const excess = { ...first, id: 're_offline_cap_two', amount: 10001 };
  provider.refunds.set(excess.id, excess);
  assert.equal((await (await webhook(eventFor(excess, 'refund.created', 'evt_cap_excess'))).json()).status, 'review');
  first.payment_intent = depositIntent.id;
  first.amount = 10000;
  assert.equal((await (await webhook(eventFor(first, 'refund.updated', 'evt_cap_rebound'))).json()).status, 'review');
  const records = (await db.prepare('SELECT * FROM stripe_test_refunds').all()).results;
  assert.equal(records.length, 1);
  assert.equal(records[0].amount_minor, 30000);
});

test('unmatched dispute stays review-required without creating financial records', async () => {
  const dispute = { id: 'dp_offline_unknown', livemode: false, payment_intent: 'pi_unknown', amount: 1000, currency: 'usd', status: 'needs_response' };
  provider.disputes.set(dispute.id, dispute);
  assert.equal((await (await webhook(eventFor(dispute, 'charge.dispute.created'))).json()).status, 'review');
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM stripe_test_disputes').first()).count, 0);
  assert.equal((await (await request('/api/payments/purchase-a')).json()).remainingMinor, null);
});

test('old uncertain reservation is never recreated beyond the conservative idempotency window', async () => {
  provider.failCreate = true;
  assert.equal((await checkout()).status, 503);
  await db.prepare('UPDATE stripe_test_attempts SET created_at = ?').bind(Math.floor(Date.now() / 1000) - 23 * 3600).run();
  provider.failCreate = false;
  assert.equal((await checkout()).status, 409);
  assert.equal((await checkout('deposit', 'offline-new-after-old')).status, 409);
  assert.equal(provider.sessions.size, 0);
  assert.equal(provider.requests.filter(item => item.method === 'POST').length, 1);
});

test('provider identifier uniqueness is account-scoped and receipt foreign keys reject cross-account refunds', async () => {
  const { depositIntent } = await paidPurchase();
  const attempt = await db.prepare("SELECT * FROM stripe_test_attempts WHERE collection_stage = 'deposit'").first();
  await db.prepare(`INSERT INTO stripe_test_obligations(id,user_id,household_id,account_id,synthetic,total_minor,deposit_minor,currency)
    VALUES ('purchase-other','client-a','house-a','acct_other_fixture',1,50000,10000,'usd')`).run();
  await db.prepare(`INSERT INTO stripe_test_attempts(id,obligation_id,account_id,collection_stage,amount_minor,currency,
    request_key,provider_key,session_id,payment_intent_id,status,created_at) VALUES ('attempt-other','purchase-other','acct_other_fixture',
    'deposit',10000,'usd','other-request',?,?,?,'succeeded',0)`)
    .bind(attempt.provider_key, attempt.session_id, depositIntent.id).run();
  await db.prepare(`INSERT INTO stripe_test_receipts(id,obligation_id,attempt_id,account_id,payment_intent_id,collection_stage,amount_minor,currency,created_at)
    VALUES ('receipt-other','purchase-other','attempt-other','acct_other_fixture',?,'deposit',10000,'usd',0)`).bind(depositIntent.id).run();
  await assert.rejects(db.prepare(`INSERT INTO stripe_test_refunds(id,receipt_id,obligation_id,account_id,provider_refund_id,amount_minor,currency,status)
    VALUES ('wrong-scope','receipt-other','purchase-a','acct_offline_fixture','re_wrong_scope',100,'usd','succeeded')`).run(), /FOREIGN KEY/);
  assert.equal((await (await request('/api/payments/purchase-a')).json()).receipts.length, 2);
});

test('disabling new Checkout preserves webhook draining, while full disable rejects all integration work', async () => {
  const created = await (await checkout()).json();
  complete(created.sessionId);
  env.STRIPE_CHECKOUT_ENABLED = 'false';
  assert.equal((await checkout()).status, 503);
  assert.equal((await webhook(eventFor(provider.sessions.get(created.sessionId)))).status, 200);
  assert.equal((await (await request('/api/payments/purchase-a')).json()).receivedMinor, 10000);
  env.STRIPE_TEST_ENABLED = 'false';
  assert.equal((await webhook(eventFor(provider.sessions.get(created.sessionId)))).status, 503);
});