import Stripe from 'stripe';
import { appConfig, hash, HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { checkoutUrl, requireTestObject, signedStripeEvent, stripeClient, stripeConfig, verifyStripeAccount } from './stripe.ts';

type Statement = D1PreparedStatement;
type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
interface Purchase {
  id: string; user_id: string; household_id: string; account_id: string;
  total_minor: number; deposit_minor: number; currency: string; review_required: number;
}
interface Attempt {
  id: string; obligation_id: string; account_id: string; collection_stage: string;
  amount_minor: number; currency: string; request_key: string; provider_key: string;
  session_id: string | null; payment_intent_id: string | null; status: string; created_at: number;
}
interface Receipt {
  id: string; obligation_id: string; attempt_id: string; payment_intent_id: string;
  collection_stage: string; amount_minor: number; currency: string;
}
interface StoredEvent {
  event_id: string; event_type: string; object_id: string; payload_hash: string;
  obligation_id: string | null; status: string;
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const seconds = () => Math.floor(Date.now() / 1000);
const scope = "processor = 'stripe' AND account_id = ? AND environment = 'test'";
const identifier = /^[A-Za-z0-9_-]{1,80}$/;

async function purchase(env: Env, id: string): Promise<Purchase> {
  const row = await env.DB.prepare(`SELECT * FROM stripe_test_obligations WHERE id = ? AND ${scope}`)
    .bind(id, stripeConfig(env).account).first<Purchase>();
  if (!row) throw new HttpError(404, 'Test purchase not found.');
  return row;
}

async function ownedPurchase(env: Env, identity: Identity, id: string) {
  const row = await purchase(env, id);
  const membership = await env.DB.prepare('SELECT 1 FROM memberships WHERE user_id = ? AND household_id = ?')
    .bind(identity.id, row.household_id).first();
  if (row.user_id !== identity.id || !membership) throw new HttpError(404, 'Test purchase not found.');
  return row;
}

export async function paymentView(env: Env, id: string) {
  const row = await purchase(env, id);
  const account = stripeConfig(env).account;
  const receipts = (await env.DB.prepare(`SELECT * FROM stripe_test_receipts WHERE obligation_id = ? AND ${scope}`)
    .bind(id, account).all<Receipt>()).results;
  const attempts = (await env.DB.prepare(`SELECT id, collection_stage, amount_minor, currency, status, request_key FROM stripe_test_attempts
    WHERE obligation_id = ? AND ${scope} ORDER BY created_at, id`).bind(id, account).all()).results;
  const refunds = (await env.DB.prepare(`SELECT * FROM stripe_test_refunds WHERE obligation_id = ? AND ${scope}`).bind(id, account).all()).results;
  const disputes = (await env.DB.prepare(`SELECT * FROM stripe_test_disputes WHERE obligation_id = ? AND ${scope}`).bind(id, account).all()).results;
  const unlinkedReview = await env.DB.prepare(`SELECT 1 FROM stripe_test_events WHERE ${scope} AND status = 'review' AND obligation_id IS NULL LIMIT 1`).bind(account).first();
  const received = receipts.reduce((sum, item) => sum + item.amount_minor, 0);
  const depositReceived = receipts.filter(item => item.collection_stage === 'deposit').reduce((sum, item) => sum + item.amount_minor, 0);
  const review = Boolean(row.review_required || unlinkedReview);
  return {
    id, testMode: true, totalMinor: row.total_minor, requiredDepositMinor: row.deposit_minor, currency: row.currency,
    receivedMinor: received, depositSatisfied: depositReceived >= row.deposit_minor,
    remainingMinor: review ? null : Math.max(0, row.total_minor - received), reviewRequired: review,
    checkoutEnabled: env.STRIPE_CHECKOUT_ENABLED === 'true', attempts, receipts, refunds, disputes
  };
}

export async function withPaymentLease<T>(env: Env, id: string, action: (owner: string) => Promise<T>): Promise<T> {
  const owner = crypto.randomUUID();
  const claimed = await env.DB.prepare(`UPDATE stripe_test_obligations SET lease_owner = ?, lease_until = ?
    WHERE id = ? AND ${scope} AND (lease_owner IS NULL OR lease_until <= ?)`)
    .bind(owner, seconds() + 120, id, stripeConfig(env).account, seconds()).run();
  if (claimed.meta.changes !== 1) throw new HttpError(503, 'Payment processing is busy; retry safely.');
  try { return await action(owner); }
  finally { await env.DB.prepare('UPDATE stripe_test_obligations SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?').bind(id, owner).run(); }
}

export async function paymentCommit(env: Env, id: string, owner: string, source: string, statements: Statement[]) {
  await env.DB.batch([
    env.DB.prepare('INSERT INTO stripe_test_commits(id,obligation_id,lease_owner,source,created_at) VALUES (?,?,?,?,?)')
      .bind(crypto.randomUUID(), id, owner, source, seconds()), ...statements
  ]);
}

function audit(env: Env, identity: Identity, action: string, resource: string) {
  return env.DB.prepare('INSERT INTO audit_logs(id,actor_id,action,resource_id) VALUES (?,?,?,?)')
    .bind(crypto.randomUUID(), identity.id, action, resource);
}

function verifySession(session: Stripe.Checkout.Session, attempt: Attempt) {
  requireTestObject(session);
  if ((attempt.session_id && session.id !== attempt.session_id) || session.mode !== 'payment' ||
      session.client_reference_id !== attempt.obligation_id || session.metadata?.attempt_id !== attempt.id ||
      session.metadata?.obligation_id !== attempt.obligation_id || session.amount_total !== attempt.amount_minor ||
      session.currency !== attempt.currency || session.payment_method_types.length !== 1 || session.payment_method_types[0] !== 'card') {
    throw new HttpError(409, 'Stripe Checkout does not match the test purchase.');
  }
}

async function createSession(env: Env, client: Stripe, attempt: Attempt, owner: string) {
  if (env.STRIPE_CHECKOUT_ENABLED !== 'true') throw new HttpError(503, 'New Stripe test checkouts are disabled.');
  if (seconds() - attempt.created_at >= 23 * 3600) throw new HttpError(409, 'Uncertain checkout is too old for automatic recreation; operator review required.');
  const origin = appConfig(env).origin;
  const metadata = { attempt_id: attempt.id, obligation_id: attempt.obligation_id };
  const session = await client.checkout.sessions.create({
    mode: 'payment', allowed_payment_method_types: ['card'], adaptive_pricing: { enabled: false }, client_reference_id: attempt.obligation_id,
    metadata, payment_intent_data: { metadata, capture_method: 'automatic' },
    line_items: [{ quantity: 1, price_data: { currency: attempt.currency, unit_amount: attempt.amount_minor,
      product_data: { name: `Synthetic training purchase - ${attempt.collection_stage}` } } }],
    automatic_tax: { enabled: false }, allow_promotion_codes: false,
    success_url: `${origin}/portal/#/payments/${attempt.obligation_id}`,
    cancel_url: `${origin}/portal/#/payments/${attempt.obligation_id}`
  }, { idempotencyKey: attempt.provider_key });
  verifySession(session, attempt);
  const url = session.status === 'open' ? checkoutUrl(session.url) : null;
  await paymentCommit(env, attempt.obligation_id, owner, 'checkout.created', [
    env.DB.prepare(`UPDATE stripe_test_attempts SET session_id = ?, status = 'open' WHERE id = ? AND status = 'creating'`)
      .bind(session.id, attempt.id)
  ]);
  return { sessionId: session.id, url };
}

async function checkout(request: Request, env: Env, identity: Identity, id: string, input: Input) {
  if (env.STRIPE_CHECKOUT_ENABLED !== 'true') throw new HttpError(503, 'New Stripe test checkouts are disabled.');
  await ownedPurchase(env, identity, id);
  const body = await input(request, ['stage']);
  if (!['deposit', 'balance'].includes(String(body.stage))) throw new HttpError(400, 'Choose deposit or balance.');
  const key = request.headers.get('idempotency-key') || '';
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw new HttpError(400, 'An idempotency key is required.');
  return withPaymentLease(env, id, async owner => {
    const account = stripeConfig(env).account;
    const view = await paymentView(env, id);
    if (view.reviewRequired) throw new HttpError(409, 'Payment review is required.');
    const existing = await env.DB.prepare(`SELECT * FROM stripe_test_attempts WHERE obligation_id = ? AND request_key = ? AND ${scope}`)
      .bind(id, key, account).first<Attempt>();
    if (existing && existing.collection_stage !== body.stage) throw new HttpError(409, 'Idempotency key belongs to another stage.');
    if (!existing && ((body.stage === 'balance' && !view.depositSatisfied) ||
        (body.stage === 'deposit' && view.depositSatisfied) || view.remainingMinor === 0)) throw new HttpError(409, 'This payment stage is not collectible.');
    const active = await env.DB.prepare(`SELECT id FROM stripe_test_attempts WHERE obligation_id = ? AND ${scope}
      AND status IN ('creating','open','pending')`).bind(id, account).first<{ id: string }>();
    if (active && active.id !== existing?.id) throw new HttpError(409, 'A checkout is already active; resume it with its original key.');
    let attempt = existing;
    if (!attempt) {
      const attemptId = crypto.randomUUID();
      await paymentCommit(env, id, owner, 'checkout.reserved', [
        env.DB.prepare(`INSERT INTO stripe_test_attempts(id,obligation_id,account_id,collection_stage,amount_minor,currency,
          request_key,provider_key,status,created_at) VALUES (?,?,?,?,?,'usd',?,?,'creating',?)`)
          .bind(attemptId, id, account, body.stage, body.stage === 'deposit' ? 10000 : 40000, key, `tk9_test_${attemptId}`, seconds()),
        audit(env, identity, 'stripe_test.checkout_reserved', id)
      ]);
      attempt = (await env.DB.prepare('SELECT * FROM stripe_test_attempts WHERE id = ?').bind(attemptId).first<Attempt>())!;
    }
    if (!['creating', 'open', 'pending'].includes(attempt.status)) return json({ overview: await paymentView(env, id), url: null });
    const client = stripeClient(env);
    await verifyStripeAccount(env, client);
    if (!attempt.session_id) return json(await createSession(env, client, attempt, owner), 201);
    const session = await client.checkout.sessions.retrieve(attempt.session_id);
    verifySession(session, attempt);
    return json({ sessionId: session.id, url: session.status === 'open' ? checkoutUrl(session.url) : null });
  });
}

const eventTypes = new Set([
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired',
  'payment_intent.succeeded', 'payment_intent.processing', 'payment_intent.payment_failed', 'payment_intent.canceled',
  'refund.created', 'refund.updated', 'refund.failed', 'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'
]);

function eventUpdate(env: Env, event: StoredEvent, status: string, id: string | null, code: string | null = null) {
  return env.DB.prepare(`UPDATE stripe_test_events SET status = ?, obligation_id = ?, resolution_code = ?
    WHERE ${scope} AND event_id = ?`).bind(status, id, code, stripeConfig(env).account, event.event_id);
}

async function reviewEvent(env: Env, event: StoredEvent, id: string | null, code: string) {
  if (!id) { await eventUpdate(env, event, 'review', null, code).run(); return; }
  await withPaymentLease(env, id, owner => paymentCommit(env, id, owner, event.event_id, [
    env.DB.prepare('UPDATE stripe_test_obligations SET review_required = 1 WHERE id = ?').bind(id),
    eventUpdate(env, event, 'review', id, code)
  ]));
}

function intentMatches(intent: Stripe.PaymentIntent, attempt: Attempt) {
  return intent.livemode === false && intent.metadata.attempt_id === attempt.id && intent.metadata.obligation_id === attempt.obligation_id &&
    intent.amount === attempt.amount_minor && intent.currency === attempt.currency &&
    intent.payment_method_types.length === 1 && intent.payment_method_types[0] === 'card' &&
    (!attempt.payment_intent_id || attempt.payment_intent_id === intent.id) &&
    (intent.status !== 'succeeded' || intent.amount_received === attempt.amount_minor);
}

async function settleAttempt(env: Env, attemptId: string, client: Stripe, event?: StoredEvent, suppliedSession?: Stripe.Checkout.Session, suppliedIntent?: Stripe.PaymentIntent) {
  const initial = await env.DB.prepare(`SELECT * FROM stripe_test_attempts WHERE id = ? AND ${scope}`)
    .bind(attemptId, stripeConfig(env).account).first<Attempt>();
  if (!initial) { if (event) await reviewEvent(env, event, null, 'attempt_unmatched'); return; }
  await withPaymentLease(env, initial.obligation_id, async owner => {
    const attempt = (await env.DB.prepare('SELECT * FROM stripe_test_attempts WHERE id = ?').bind(attemptId).first<Attempt>())!;
    let session = suppliedSession;
    if (!session && attempt.session_id) session = await client.checkout.sessions.retrieve(attempt.session_id);
    if (!session && !suppliedIntent) {
      await createSession(env, client, attempt, owner);
      const recovered = (await env.DB.prepare('SELECT * FROM stripe_test_attempts WHERE id = ?').bind(attemptId).first<Attempt>())!;
      session = await client.checkout.sessions.retrieve(recovered.session_id!);
    }
    const review = async (code: string) => paymentCommit(env, attempt.obligation_id, owner, event?.event_id || 'reconcile', [
      env.DB.prepare('UPDATE stripe_test_obligations SET review_required = 1 WHERE id = ?').bind(attempt.obligation_id),
      ...(event ? [eventUpdate(env, event, 'review', attempt.obligation_id, code)] : [])
    ]);
    if (session) {
      try { verifySession(session, attempt); } catch { await review('checkout_mismatch'); return; }
    }
    const intentId = typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id;
    const intent = suppliedIntent || (intentId ? await client.paymentIntents.retrieve(intentId) : null);
    if (intent && (!intentMatches(intent, attempt) || (intentId && intentId !== intent.id))) { await review('payment_intent_mismatch'); return; }
    if (session?.payment_status === 'paid' && !intent) { await review('paid_session_without_intent'); return; }
    const statements: Statement[] = [];
    let nextStatus = attempt.status;
    if (intent?.status === 'succeeded') {
      const receipt = await env.DB.prepare(`SELECT * FROM stripe_test_receipts WHERE ${scope} AND (payment_intent_id = ? OR attempt_id = ?)`)
        .bind(stripeConfig(env).account, intent.id, attempt.id).first<Receipt>();
      if (receipt && (receipt.attempt_id !== attempt.id || receipt.payment_intent_id !== intent.id)) { await review('receipt_conflict'); return; }
      if (!receipt) {
        const view = await paymentView(env, attempt.obligation_id);
        const otherActive = await env.DB.prepare(`SELECT id FROM stripe_test_attempts WHERE obligation_id = ? AND id != ?
          AND status IN ('creating','open','pending')`).bind(attempt.obligation_id, attempt.id).first();
        if (['expired', 'failed', 'review'].includes(attempt.status) || otherActive ||
            (attempt.collection_stage === 'deposit' && view.depositSatisfied) || view.receivedMinor + attempt.amount_minor > view.totalMinor) {
          statements.push(env.DB.prepare('UPDATE stripe_test_obligations SET review_required = 1 WHERE id = ?').bind(attempt.obligation_id));
        }
        statements.push(env.DB.prepare(`INSERT INTO stripe_test_receipts(id,obligation_id,attempt_id,account_id,payment_intent_id,
          collection_stage,amount_minor,currency,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(), attempt.obligation_id, attempt.id, stripeConfig(env).account, intent.id, attempt.collection_stage, attempt.amount_minor, attempt.currency, seconds()));
      }
      nextStatus = 'succeeded';
    } else if (attempt.status !== 'succeeded') {
      if (intent?.status === 'processing') nextStatus = 'pending';
      else if (session?.status === 'expired' || intent?.status === 'canceled') nextStatus = 'expired';
      else nextStatus = session?.status === 'open' ? 'open' : 'pending';
    }
    statements.push(env.DB.prepare(`UPDATE stripe_test_attempts SET status = ?, session_id = COALESCE(session_id, ?),
      payment_intent_id = COALESCE(payment_intent_id, ?) WHERE id = ?`).bind(nextStatus, session?.id || null, intent?.id || null, attempt.id));
    if (event) statements.push(eventUpdate(env, event, 'processed', attempt.obligation_id));
    await paymentCommit(env, attempt.obligation_id, owner, event?.event_id || 'reconcile', statements);
  });
}

async function processException(env: Env, client: Stripe, event: StoredEvent) {
  const isRefund = event.event_type.startsWith('refund.');
  const object = isRefund ? await client.refunds.retrieve(event.object_id) : await client.disputes.retrieve(event.object_id);
  const paymentIntent = object.payment_intent;
  const intentId = typeof paymentIntent === 'string' ? paymentIntent : paymentIntent?.id;
  const receipt = intentId ? await env.DB.prepare(`SELECT * FROM stripe_test_receipts WHERE ${scope} AND payment_intent_id = ?`)
    .bind(stripeConfig(env).account, intentId).first<Receipt>() : null;
  if (!receipt) { await reviewEvent(env, event, null, 'original_receipt_unmatched'); return; }
  const intent = await client.paymentIntents.retrieve(receipt.payment_intent_id);
  requireTestObject(intent);
  if (!isRefund) requireTestObject(object as Stripe.Dispute);
  await withPaymentLease(env, receipt.obligation_id, async owner => {
    const table = isRefund ? 'stripe_test_refunds' : 'stripe_test_disputes';
    const providerColumn = isRefund ? 'provider_refund_id' : 'provider_dispute_id';
    const prior = await env.DB.prepare(`SELECT * FROM ${table} WHERE ${scope} AND ${providerColumn} = ?`)
      .bind(stripeConfig(env).account, object.id).first<{ receipt_id: string; amount_minor: number; currency: string }>();
    let code: string | null = null;
    if (object.id !== event.object_id || object.currency !== receipt.currency || !Number.isSafeInteger(object.amount) ||
        object.amount <= 0 || object.amount > receipt.amount_minor || intent.status !== 'succeeded' || intent.currency !== receipt.currency ||
        intent.amount_received !== receipt.amount_minor ||
        (prior && (prior.receipt_id !== receipt.id || prior.amount_minor !== object.amount || prior.currency !== object.currency))) code = 'exception_receipt_mismatch';
    if (isRefund && object.status === 'succeeded') {
      const refunded = await env.DB.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS total FROM stripe_test_refunds
        WHERE receipt_id = ? AND status = 'succeeded' AND provider_refund_id != ?`).bind(receipt.id, object.id).first<{ total: number }>();
      if (Number(refunded?.total) + object.amount > receipt.amount_minor) code = 'refund_exceeds_receipt';
    }
    const statements: Statement[] = [env.DB.prepare('UPDATE stripe_test_obligations SET review_required = 1 WHERE id = ?').bind(receipt.obligation_id)];
    const refundStatuses = ['pending', 'requires_action', 'succeeded', 'failed', 'canceled'];
    if (isRefund && !refundStatuses.includes(object.status || '')) code = 'refund_status_unresolved';
    if (!code) statements.push(env.DB.prepare(`INSERT INTO ${table}(id,receipt_id,obligation_id,account_id,${providerColumn},amount_minor,currency,status)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(processor,account_id,environment,${providerColumn}) DO UPDATE SET status = excluded.status`)
      .bind(crypto.randomUUID(), receipt.id, receipt.obligation_id, stripeConfig(env).account, object.id, object.amount, object.currency, object.status));
    statements.push(eventUpdate(env, event, code ? 'review' : 'processed', receipt.obligation_id, code));
    await paymentCommit(env, receipt.obligation_id, owner, event.event_id, statements);
  });
}

async function processStoredEvent(env: Env, client: Stripe, event: StoredEvent) {
  if (event.event_type.startsWith('refund.') || event.event_type.startsWith('charge.dispute.')) return processException(env, client, event);
  const isSession = event.event_type.startsWith('checkout.session.');
  const object = isSession ? await client.checkout.sessions.retrieve(event.object_id) : await client.paymentIntents.retrieve(event.object_id);
  requireTestObject(object);
  const attemptId = object.metadata?.attempt_id;
  const attempt = attemptId ? await env.DB.prepare(`SELECT * FROM stripe_test_attempts WHERE id = ? AND ${scope}`)
    .bind(attemptId, stripeConfig(env).account).first<Attempt>() : null;
  if (!attempt || object.id !== event.object_id) return reviewEvent(env, event, null, 'attempt_unmatched');
  await settleAttempt(env, attempt.id, client, event, isSession ? object as Stripe.Checkout.Session : undefined,
    isSession ? undefined : object as Stripe.PaymentIntent);
}

export async function stripeWebhook(request: Request, env: Env) {
  if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const event = await signedStripeEvent(request, env);
  const object = event.data.object as { id?: string };
  if (!/^evt_[A-Za-z0-9_]+$/.test(event.id) || !object.id || !/^[A-Za-z0-9_]+$/.test(object.id)) throw new HttpError(400, 'Invalid provider identifiers.');
  const account = stripeConfig(env).account;
  const payloadHash = await hash(JSON.stringify(event));
  const client = stripeClient(env);
  await verifyStripeAccount(env, client);
  await env.DB.prepare(`INSERT OR IGNORE INTO stripe_test_events(account_id,event_id,event_type,object_id,payload_hash,status)
    VALUES (?,?,?,?,?,?)`).bind(account, event.id, event.type, object.id, payloadHash, eventTypes.has(event.type) ? 'pending' : 'ignored').run();
  const stored = (await env.DB.prepare(`SELECT * FROM stripe_test_events WHERE ${scope} AND event_id = ?`).bind(account, event.id).first<StoredEvent>())!;
  if (stored.payload_hash !== payloadHash || stored.event_type !== event.type || stored.object_id !== object.id) throw new HttpError(409, 'Provider event identifier conflict.');
  if (stored.status !== 'pending') return json({ received: true, status: stored.status, duplicate: true });
  await processStoredEvent(env, client, stored);
  const result = await env.DB.prepare(`SELECT status FROM stripe_test_events WHERE ${scope} AND event_id = ?`).bind(account, event.id).first<{ status: string }>();
  return json({ received: true, status: result!.status });
}

async function reconcile(env: Env, identity: Identity, id: string) {
  requireStaff(identity, true);
  await purchase(env, id);
  const client = stripeClient(env);
  await verifyStripeAccount(env, client);
  const attempts = (await env.DB.prepare(`SELECT id FROM stripe_test_attempts WHERE obligation_id = ? AND ${scope}
    AND status IN ('creating','open','pending','expired','failed') ORDER BY created_at LIMIT 10`)
    .bind(id, stripeConfig(env).account).all<{ id: string }>()).results;
  for (const attempt of attempts) await settleAttempt(env, attempt.id, client);
  const events = (await env.DB.prepare(`SELECT * FROM stripe_test_events WHERE ${scope} AND status IN ('pending','review')
    AND (obligation_id = ? OR obligation_id IS NULL) ORDER BY event_id LIMIT 20`)
    .bind(stripeConfig(env).account, id).all<StoredEvent>()).results;
  for (const event of events) await processStoredEvent(env, client, event);
  await audit(env, identity, 'stripe_test.reconciled', id).run();
  return json({ overview: await paymentView(env, id), recovery: 'bounded_manual_pass; no background queue' });
}

export async function paymentRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  if (path !== '/api/payments' && !path.startsWith('/api/payments/') && !path.startsWith('/api/admin/payments/')) return null;
  stripeConfig(env);
  const recovery = path.match(/^\/api\/admin\/payments\/([A-Za-z0-9_-]{1,80})\/reconcile$/);
  if (recovery) {
    requireStaff(identity, true);
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    await input(request, []);
    return reconcile(env, identity, recovery[1]);
  }
  if (path === '/api/payments' && request.method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT o.id FROM stripe_test_obligations o JOIN memberships m ON m.household_id = o.household_id
      WHERE o.user_id = ? AND m.user_id = ? AND o.processor = 'stripe' AND o.account_id = ? AND o.environment = 'test'`)
      .bind(identity.id, identity.id, stripeConfig(env).account).all<{ id: string }>();
    return json({ purchases: await Promise.all(results.map(row => paymentView(env, row.id))) });
  }
  const match = path.match(/^\/api\/payments\/([A-Za-z0-9_-]{1,80})(\/checkout)?$/);
  if (!match || !identifier.test(match[1])) throw new HttpError(404, 'Payment endpoint not found.');
  await ownedPurchase(env, identity, match[1]);
  if (!match[2] && request.method === 'GET') return json(await paymentView(env, match[1]));
  if (match[2] && request.method === 'POST') return checkout(request, env, identity, match[1], input);
  throw new HttpError(405, 'Method not allowed.');
}