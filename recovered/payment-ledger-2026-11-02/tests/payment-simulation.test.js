import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { createPreviewServer } from '../scripts/preview-contract.mjs';
import { createPaymentSimulationStore } from '../server/payment-simulation.mjs';

const attemptBody = { paymentMethod: 'card', collectionStage: 'deposit', idempotencyKey: 'mock_key_synthetic_001' };
async function call(store, path, body) {
  const response = await store.handle(new Request(`http://127.0.0.1${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }), path);
  return { status: response.status, body: await response.json() };
}
async function createPaidReceipt(store, method = 'card') {
  const created = await call(store, '/api/mock/payments/attempts', { ...attemptBody, paymentMethod: method });
  assert.equal(created.status, 201);
  const depositAttempt = created.body.attempt;
  assert.equal(depositAttempt.amount_minor, 10000);
  const deposit = await call(store, '/api/mock/payments/events', {
    eventId: 'mock_evt_deposit_success_000001', eventType: 'payment.succeeded', attemptId: depositAttempt.id,
    providerTransactionId: 'mock_txn_deposit_success_000001'
  });
  assert.equal(deposit.status, 200);
  assert.equal(deposit.body.overview.obligation.depositSatisfied, true);
  assert.equal(deposit.body.overview.summary.remainingBalanceMinor, 40000);
  const balanceCreated = await call(store, '/api/mock/payments/attempts', {
    paymentMethod: method, collectionStage: 'balance', idempotencyKey: 'mock_key_balance_synthetic_001'
  });
  assert.equal(balanceCreated.status, 201);
  const balanceAttempt = balanceCreated.body.attempt;
  assert.equal(balanceAttempt.amount_minor, 40000);
  const pendingBalance = await call(store, '/api/mock/payments/events', {
    eventId: 'mock_evt_balance_pending_000001', eventType: 'payment.pending', attemptId: balanceAttempt.id
  });
  assert.equal(pendingBalance.status, 200);
  assert.equal(pendingBalance.body.overview.summary.successfulReceiptsMinor, 10000);
  assert.equal(pendingBalance.body.overview.summary.remainingBalanceMinor, 40000);
  const balance = await call(store, '/api/mock/payments/events', {
    eventId: 'mock_evt_balance_success_000001', eventType: 'payment.succeeded', attemptId: balanceAttempt.id,
    providerTransactionId: 'mock_txn_balance_success_000001'
  });
  assert.equal(balance.status, 200);
  const receipts = balance.body.overview.transactions.filter(item => item.transaction_type === 'receipt');
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts.map(item => item.collection_stage).sort(), ['balance', 'deposit']);
  assert.equal(balance.body.overview.summary.successfulReceiptsMinor, 50000);
  assert.equal(balance.body.overview.summary.remainingBalanceMinor, 0);
  assert.deepEqual(JSON.parse(balance.body.overview.paymentEvents.find(item => item.provider_event_id === 'mock_evt_deposit_success_000001').resolved_fields_json),
    ['amountMinor', 'currency', 'paymentMethod', 'collectionStage']);
  return { attempt: balanceAttempt, receipt: receipts.find(item => item.collection_stage === 'balance'), depositReceipt: receipts.find(item => item.collection_stage === 'deposit') };
}
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('payment routes and assets are absent by default and APP_ENV=preview cannot enable them', async t => {
  for (const options of [{ appEnv: 'development' }, { appEnv: 'preview', paymentMockEnabled: 'true' }]) {
    const server = createPreviewServer(options);
    const origin = await listen(server);
    t.after(() => new Promise(resolve => server.close(resolve)));
    for (const path of ['/payment-simulation/', '/tests/fixtures/payment-simulation.js', '/api/mock/payments']) {
      assert.equal((await fetch(`${origin}${path}`)).status, 404, `${options.appEnv} ${path}`);
    }
    server.close();
  }
});

test('explicit development-only opt-in exposes the labeled mock UI and synthetic APIs on loopback', async t => {
  const server = createPreviewServer({ appEnv: 'development', paymentMockEnabled: 'true' });
  const origin = await listen(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await fetch(`${origin}/payment-simulation/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /MOCK ONLY/);
  assert.equal((await fetch(`${origin}/tests/fixtures/payment-simulation.js`)).status, 200);
  const state = await fetch(`${origin}/api/mock/payments`);
  assert.equal(state.status, 200);
  const data = await state.json();
  assert.equal(data.client.id, 'synthetic-client-001');
  assert.equal(data.obligation.agreedAmountMinor, 50000);
  assert.equal(data.summary.amountDueMinor, 50000);
  assert.equal((await fetch(origin, { method: 'POST' })).status, 405);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    const client = httpRequest(origin, {
      headers: { host: 'example.invalid' }
    }, response => { response.resume(); resolve(response.statusCode); });
    client.on('error', reject);
    client.end();
  });
  assert.equal(foreignHostStatus, 403);
});

test('Affirm is unsupported in the mock API and disposable schema', async () => {
  const store = createPaymentSimulationStore();
  try {
    const result = await call(store, '/api/mock/payments/attempts', { ...attemptBody, paymentMethod: 'affirm' });
    assert.equal(result.status, 400);
    assert.equal(store.overview().attempts.length, 0);
    assert.throws(() => store.database.prepare(`INSERT INTO payment_attempts
      (id,obligation_id,processor,merchant_identifier,environment,payment_method,collection_stage,idempotency_key,
       provider_checkout_id,amount_minor,currency,status,created_at)
      VALUES ('unsupported-method','synthetic-obligation-001','stripe','mock-stripe-merchant-001','mock','affirm',
        'deposit','mock_key_unsupported_001','mock_checkout_unsupported_001',10000,'USD','created',?)`)
      .run(new Date().toISOString()), /CHECK constraint failed/);
  } finally { store.close(); }
});

test('attempt amount is server-derived, idempotent, and method identity is separate from processor', () => {
  const store = createPaymentSimulationStore();
  try {
    const first = store.database.prepare('SELECT agreed_amount_minor, currency FROM payment_obligations').get();
    assert.deepEqual({ amount: first.agreed_amount_minor, currency: first.currency }, { amount: 50000, currency: 'USD' });
    const attempt = store.database.prepare(`INSERT INTO payment_attempts
      (id, obligation_id, processor, merchant_identifier, environment, payment_method, collection_stage, idempotency_key,
       provider_checkout_id, amount_minor, currency, status, created_at)
      VALUES (?, ?, 'stripe', 'mock-stripe-merchant-001', 'mock', 'cash_app_pay', 'deposit', ?, ?, ?, 'USD', 'created', ?)`) 
      .run('attempt-test-1', 'synthetic-obligation-001', 'mock_key_test_0001', 'mock_checkout_test_0001', 10000, new Date().toISOString());
    assert.equal(Number(attempt.changes), 1);
    const stored = store.database.prepare('SELECT processor, payment_method, amount_minor FROM payment_attempts WHERE id = ?').get('attempt-test-1');
    assert.deepEqual({ processor: stored.processor, method: stored.payment_method, amount: stored.amount_minor },
      { processor: 'stripe', method: 'cash_app_pay', amount: 10000 });
  } finally { store.close(); }
});

test('duplicate and out-of-order payment events never double-count a receipt', async () => {
  const store = createPaymentSimulationStore();
  try {
    const first = await call(store, '/api/mock/payments/attempts', attemptBody);
    assert.equal(first.status, 201);
    const duplicateAttempt = await call(store, '/api/mock/payments/attempts', attemptBody);
    assert.equal(duplicateAttempt.body.duplicate, true);
    assert.equal(duplicateAttempt.body.attempt.id, first.body.attempt.id);
    assert.equal((await call(store, '/api/mock/payments/attempts', { ...attemptBody, idempotencyKey: 'mock_key_synthetic_002' })).status, 409);
    assert.equal((await call(store, '/api/mock/payments/attempts', { ...attemptBody, amountMinor: 1 })).status, 400);

    const event = { eventId: 'mock_evt_payment_success_001', eventType: 'payment.succeeded', attemptId: first.body.attempt.id,
      providerTransactionId: 'mock_txn_receipt_synthetic_001' };
    const success = await call(store, '/api/mock/payments/events', event);
        assert.equal(success.body.overview.summary.successfulReceiptsMinor, 10000);
    assert.equal((await call(store, '/api/mock/payments/events', event)).body.duplicate, true);
    assert.equal((await call(store, '/api/mock/payments/events', { ...event, eventType: 'payment.failed' })).status, 409);
    const lateFailure = await call(store, '/api/mock/payments/events', { ...event, eventId: 'mock_evt_payment_failed_001', eventType: 'payment.failed', reasonCode: 'unknown' });
    assert.equal(lateFailure.body.eventStatus, 'ignored');
      assert.equal(lateFailure.body.overview.summary.successfulReceiptsMinor, 10000);
    assert.equal(lateFailure.body.overview.transactions.filter(item => item.transaction_type === 'receipt').length, 1);
  } finally { store.close(); }
});

test('pending and failed deposits never satisfy the deposit or permit balance collection', async () => {
  for (const [eventType, suffix, reasonCode] of [
    ['payment.pending', 'pending', undefined],
    ['payment.failed', 'failed', 'payment_method_declined']
  ]) {
    const store = createPaymentSimulationStore();
    try {
      const created = await call(store, '/api/mock/payments/attempts', attemptBody);
      assert.equal(created.status, 201);
      const event = await call(store, '/api/mock/payments/events', {
        eventId: `mock_evt_deposit_${suffix}_0001`, eventType, attemptId: created.body.attempt.id,
        reasonCode
      });
      assert.equal(event.status, 200);
      assert.equal(event.body.overview.obligation.depositSatisfied, false);
      assert.equal(event.body.overview.obligation.depositReceivedMinor, 0);
      assert.equal(event.body.overview.summary.remainingBalanceMinor, 50000);
      assert.equal(event.body.overview.obligation.depositStatus, suffix === 'pending' ? 'pending' : 'not_satisfied_after_failed_attempt');
      const balance = await call(store, '/api/mock/payments/attempts', {
        paymentMethod: 'card', collectionStage: 'balance', idempotencyKey: `mock_key_balance_${suffix}_001`
      });
      assert.equal(balance.status, 409);
    } finally { store.close(); }
  }
});

test('duplicate deposit and balance success events create one receipt for each stage', async () => {
  const store = createPaymentSimulationStore();
  try {
    const depositAttempt = await call(store, '/api/mock/payments/attempts', attemptBody);
    const depositEvent = {
      eventId: 'mock_evt_duplicate_deposit_01', eventType: 'payment.succeeded', attemptId: depositAttempt.body.attempt.id,
      providerTransactionId: 'mock_txn_duplicate_deposit_01'
    };
    assert.equal((await call(store, '/api/mock/payments/events', depositEvent)).status, 200);
    assert.equal((await call(store, '/api/mock/payments/events', depositEvent)).body.duplicate, true);
    const balanceAttempt = await call(store, '/api/mock/payments/attempts', {
      paymentMethod: 'card', collectionStage: 'balance', idempotencyKey: 'mock_key_duplicate_balance_001'
    });
    const balanceEvent = {
      eventId: 'mock_evt_duplicate_balance_01', eventType: 'payment.succeeded', attemptId: balanceAttempt.body.attempt.id,
      providerTransactionId: 'mock_txn_duplicate_balance_01'
    };
    assert.equal((await call(store, '/api/mock/payments/events', balanceEvent)).status, 200);
    assert.equal((await call(store, '/api/mock/payments/events', balanceEvent)).body.duplicate, true);
    const finalState = store.overview();
    assert.equal(finalState.transactions.filter(item => item.transaction_type === 'receipt').length, 2);
    assert.equal(finalState.summary.successfulReceiptsMinor, 50000);
    assert.equal(finalState.summary.remainingBalanceMinor, 0);
  } finally { store.close(); }
});

test('catalog price changes cannot change the agreed purchase or server-derived stage amounts', async () => {
  const store = createPaymentSimulationStore();
  try {
    const initial = store.overview().obligation;
    store.database.prepare('UPDATE training_programs SET price_minor = ?, deposit_minor = ? WHERE id = ?')
      .run(90000, 20000, 'synthetic-program-001');
    const changedPriceRequest = await call(store, '/api/mock/payments/attempts', {
      ...attemptBody, idempotencyKey: 'mock_key_catalog_change_001', amountMinor: 90000, catalogPriceMinor: 90000
    });
    assert.equal(changedPriceRequest.status, 400);
    await createPaidReceipt(store);
    assert.equal(store.overview().obligation.agreedAmountMinor, initial.agreedAmountMinor);
    assert.equal(store.overview().obligation.requiredDepositMinor, initial.requiredDepositMinor);
  } finally { store.close(); }
});

test('missing provider event fields are recorded for review instead of guessed', async () => {
  const store = createPaymentSimulationStore();
  try {
    const unresolved = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_missing_attempt_001', eventType: 'payment.succeeded'
    });
    assert.equal(unresolved.status, 200);
    assert.equal(unresolved.body.eventStatus, 'review_required');
    assert.equal(unresolved.body.normalization.resolutionCode, 'required_fields_missing');
    assert.deepEqual(unresolved.body.normalization.missingFields, ['attemptId', 'providerTransactionId']);
    assert.equal(unresolved.body.overview.transactions.length, 0);
    assert.equal(unresolved.body.overview.summary.successfulReceiptsMinor, 0);
    assert.equal(unresolved.body.overview.summary.reviewRequired, true);
    assert.equal(unresolved.body.overview.summary.amountDueMinor, null);
  } finally { store.close(); }
  const missingTransaction = createPaymentSimulationStore();
  try {
    const attempt = await call(missingTransaction, '/api/mock/payments/attempts', attemptBody);
    const result = await call(missingTransaction, '/api/mock/payments/events', {
      eventId: 'mock_evt_missing_transaction_01', eventType: 'payment.succeeded', attemptId: attempt.body.attempt.id
    });
    assert.equal(result.body.eventStatus, 'review_required');
    assert.deepEqual(result.body.normalization.missingFields, ['providerTransactionId']);
    assert.equal(result.body.overview.transactions.length, 0);
  } finally { missingTransaction.close(); }
});

test('failure reasons use structured codes and provider identifiers are scoped by processor, merchant, and environment', async () => {
  const store = createPaymentSimulationStore();
  try {
    const db = store.database;
    const time = new Date().toISOString();
    const insertEvent = db.prepare(`INSERT INTO payment_events
      (processor, merchant_identifier, environment, provider_event_id, event_type, payload_hash,
       processing_status, normalization_status, resolved_fields_json, missing_fields_json, received_at)
      VALUES ('stripe', ?, 'mock', 'mock_evt_scoped_001', 'payment.succeeded', 'synthetic-hash',
        'processed', 'complete', '[]', '[]', ?)`);
    const insertAttempt = db.prepare(`INSERT INTO payment_attempts
      (id, obligation_id, processor, merchant_identifier, environment, payment_method, collection_stage, idempotency_key,
       provider_checkout_id, amount_minor, currency, status, created_at)
      VALUES (?, ?, 'stripe', ?, 'mock', 'card', 'deposit', ?, 'mock_checkout_scoped_001', 10000, 'USD', 'succeeded', ?)`) 
    const insertTransaction = db.prepare(`INSERT INTO payment_transactions
      (id, obligation_id, attempt_id, processor, merchant_identifier, environment, provider_transaction_id,
       source_provider_event_id, transaction_type, collection_stage, reason_code, original_receipt_id, amount_minor, currency, status, created_at)
      VALUES (?, ?, ?, 'stripe', ?, 'mock', 'mock_txn_scoped_001', 'mock_evt_scoped_001',
        'receipt', 'deposit', NULL, NULL, 10000, 'USD', 'succeeded', ?)`) 
    const insertDispute = db.prepare(`INSERT INTO payment_disputes
      (id, obligation_id, affected_receipt_id, processor, merchant_identifier, environment,
       provider_dispute_id, source_provider_event_id, reason_code, amount_minor, currency, status, updated_at)
      VALUES (?, ?, ?, 'stripe', ?, 'mock', 'mock_dispute_scoped_001', 'mock_evt_scoped_001',
        'other', 1000, 'USD', 'open', ?)`);
    for (const [suffix, merchant] of [['a', 'mock-merchant-a'], ['b', 'mock-merchant-b']]) {
      const obligation = suffix === 'a' ? 'synthetic-obligation-001' : 'synthetic-obligation-b';
      const attempt = `mock-attempt-${suffix}`;
      const receipt = `mock-receipt-${suffix}`;
      if (suffix === 'b') db.prepare(`INSERT INTO payment_obligations
        (id, client_user_id, household_id, enrollment_id, order_owner, agreed_amount_minor, required_deposit_minor, currency, created_at)
        VALUES (?, 'synthetic-client-001', 'synthetic-household-001', 'synthetic-enrollment-001', 'portal', 50000, 10000, 'USD', ?)`) 
        .run(obligation, time);
      insertEvent.run(merchant, time);
      insertAttempt.run(attempt, obligation, merchant, `mock-idempotency-${suffix}`, time);
      insertTransaction.run(receipt, obligation, attempt, merchant, time);
      insertDispute.run(`mock-dispute-${suffix}`, obligation, receipt, merchant, time);
    }
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM payment_events WHERE provider_event_id = 'mock_evt_scoped_001'`).get().count, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM payment_attempts WHERE provider_checkout_id = 'mock_checkout_scoped_001'`).get().count, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM payment_transactions WHERE provider_transaction_id = 'mock_txn_scoped_001'`).get().count, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM payment_disputes WHERE provider_dispute_id = 'mock_dispute_scoped_001'`).get().count, 2);

    const failureStore = createPaymentSimulationStore();
    try {
      const created = await call(failureStore, '/api/mock/payments/attempts', { ...attemptBody, idempotencyKey: 'mock_key_failure_001' });
      const failedBody = { eventId: 'mock_evt_payment_fail_code_1', eventType: 'payment.failed', attemptId: created.body.attempt.id };
      assert.equal((await call(failureStore, '/api/mock/payments/events', { ...failedBody, reasonCode: 'provider said things' })).status, 400);
      const failed = await call(failureStore, '/api/mock/payments/events', { ...failedBody, reasonCode: 'payment_method_declined' });
      assert.equal(failed.status, 200);
      assert.equal(failed.body.overview.attempts.find(item => item.id === created.body.attempt.id).failure_reason_code, 'payment_method_declined');
    } finally { failureStore.close(); }
  } finally { store.close(); }
});

test('refunds require the matching receipt, cannot exceed it, and always flag balance for review', async () => {
  const store = createPaymentSimulationStore();
  try {
    const { receipt } = await createPaidReceipt(store);
    const missing = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_refund_missing_01', eventType: 'refund.succeeded', originalReceiptId: 'unknown-receipt',
      providerTransactionId: 'mock_refund_missing_01', amountMinor: 1000, reasonCode: 'customer_request'
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.eventStatus, 'review_required');
    assert.deepEqual(missing.body.normalization.missingFields, ['originalReceiptId_unmatched']);
    assert.equal(store.overview().transactions.length, 2);
    const mismatch = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_refund_currency_1', eventType: 'refund.succeeded', originalReceiptId: receipt.id,
      providerTransactionId: 'mock_refund_currency_1', amountMinor: 1000, currency: 'CAD', reasonCode: 'customer_request'
    });
    assert.equal(mismatch.status, 200);
    assert.equal(mismatch.body.eventStatus, 'review_required');
    assert.equal(mismatch.body.normalization.resolutionCode, 'currency_mismatch');

    const refund = { eventId: 'mock_evt_refund_000001', eventType: 'refund.succeeded', originalReceiptId: receipt.id,
      providerTransactionId: 'mock_refund_00000001', amountMinor: 30000, reasonCode: 'customer_request' };
    const first = await call(store, '/api/mock/payments/events', refund);
    assert.equal(first.status, 200);
    const refundTransaction = first.body.overview.transactions.find(item => item.transaction_type === 'refund');
    assert.equal(refundTransaction.original_receipt_id, receipt.id);
    assert.equal(refundTransaction.collection_stage, 'balance');
    assert.equal(first.body.overview.summary.successfulRefundsMinor, 30000);
    assert.equal(first.body.overview.summary.amountDueMinor, null);
    assert.equal(first.body.overview.summary.reviewRequired, true);
    assert.equal((await call(store, '/api/mock/payments/events', refund)).body.duplicate, true);
    assert.equal((await call(store, '/api/mock/payments/events', {
      ...refund, eventId: 'mock_evt_refund_000002', providerTransactionId: 'mock_refund_00000001', amountMinor: 1000
    })).status, 409);
    const over = await call(store, '/api/mock/payments/events', {
      ...refund, eventId: 'mock_evt_refund_000003', providerTransactionId: 'mock_refund_00000003', amountMinor: 10001
    });
    assert.equal(over.status, 422);
    const validRemainder = await call(store, '/api/mock/payments/events', {
      ...refund, eventId: 'mock_evt_refund_000004', providerTransactionId: 'mock_refund_00000004', amountMinor: 10000
    });
    assert.equal(validRemainder.status, 200);
    assert.equal(validRemainder.body.overview.summary.successfulRefundsMinor, 40000);
    assert.equal(validRemainder.body.overview.summary.amountDueMinor, null);
  } finally { store.close(); }
});

test('schema rejects a transaction currency mismatch and API rejects a receipt from another obligation', async () => {
  const store = createPaymentSimulationStore();
  try {
    const db = store.database;
    const time = new Date().toISOString();
    db.prepare(`INSERT INTO payment_obligations
      (id, client_user_id, household_id, enrollment_id, order_owner, agreed_amount_minor, required_deposit_minor, currency, created_at)
      VALUES ('synthetic-obligation-cad', 'synthetic-client-001', 'synthetic-household-001',
        'synthetic-enrollment-001', 'portal', 50000, 10000, 'CAD', ?)` ).run(time);
    const invalidCurrencyInsert = () => db.prepare(`INSERT INTO payment_transactions
      (id, obligation_id, attempt_id, processor, merchant_identifier, environment,
       provider_transaction_id, source_provider_event_id, transaction_type, collection_stage, original_receipt_id,
       amount_minor, currency, status, created_at)
      VALUES ('mock-invalid-currency', 'synthetic-obligation-001', NULL, 'stripe',
        'mock-stripe-merchant-001', 'mock', 'mock_txn_invalid_currency', 'mock_evt_currency_mismatch',
        'receipt', 'deposit', NULL, 1000, 'CAD', 'succeeded', ?)` ).run(time);
    db.prepare(`INSERT INTO payment_events
      (processor, merchant_identifier, environment, provider_event_id, event_type, payload_hash,
       processing_status, normalization_status, resolved_fields_json, missing_fields_json, received_at, processed_at)
      VALUES ('stripe', 'mock-stripe-merchant-001', 'mock', 'mock_evt_other_receipt_001',
        'payment.succeeded', 'synthetic-hash', 'processed', 'complete', '[]', '[]', ?, ?)` ).run(time, time);
    db.prepare(`INSERT INTO payment_attempts
      (id, obligation_id, processor, merchant_identifier, environment, payment_method, collection_stage, idempotency_key,
       provider_checkout_id, amount_minor, currency, status, created_at)
      VALUES ('mock_attempt_other_001', 'synthetic-obligation-cad', 'stripe', 'mock-stripe-merchant-001',
        'mock', 'card', 'deposit', 'mock_key_other_001', 'mock_checkout_other_001', 10000, 'CAD', 'succeeded', ?)` ).run(time);
    db.prepare(`INSERT INTO payment_transactions
      (id, obligation_id, attempt_id, processor, merchant_identifier, environment,
       provider_transaction_id, source_provider_event_id, transaction_type, collection_stage, reason_code, original_receipt_id,
       amount_minor, currency, status, created_at)
      VALUES ('mock_receipt_other_001', 'synthetic-obligation-cad', 'mock_attempt_other_001',
        'stripe', 'mock-stripe-merchant-001', 'mock', 'mock_txn_other_001',
        'mock_evt_other_receipt_001', 'receipt', 'deposit', NULL, NULL, 10000, 'CAD', 'succeeded', ?)` ).run(time);
    assert.throws(invalidCurrencyInsert, /FOREIGN KEY constraint failed/);
    const crossObligationRefund = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_cross_obligation_refund', eventType: 'refund.succeeded',
      originalReceiptId: 'mock_receipt_other_001', providerTransactionId: 'mock_refund_cross_001', amountMinor: 1000
    });
    assert.equal(crossObligationRefund.status, 200);
    assert.equal(crossObligationRefund.body.eventStatus, 'review_required');
    assert.equal(crossObligationRefund.body.normalization.resolutionCode, 'identifier_unresolved');
    assert.equal(store.overview().summary.successfulRefundsMinor, 0);
  } finally { store.close(); }
});

test('disputes reference receipts and never convert a lost outcome into collectible balance', async () => {
  const store = createPaymentSimulationStore();
  try {
    const { receipt } = await createPaidReceipt(store);
    const opened = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_dispute_open_001', eventType: 'dispute.opened', affectedReceiptId: receipt.id,
      providerDisputeId: 'mock_disp_synthetic_001', amountMinor: 25000, reasonCode: 'product_not_received'
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.body.overview.summary.amountDueMinor, null);
    const unmatched = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_dispute_wrong_01', eventType: 'dispute.opened', affectedReceiptId: 'not-a-receipt',
      providerDisputeId: 'mock_disp_synthetic_002', amountMinor: 1000, reasonCode: 'fraudulent'
    });
    assert.equal(unmatched.status, 200);
    assert.equal(unmatched.body.eventStatus, 'review_required');
    assert.equal(unmatched.body.normalization.resolutionCode, 'identifier_unresolved');
    const lost = await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_dispute_lost_001', eventType: 'dispute.lost', affectedReceiptId: receipt.id,
      providerDisputeId: 'mock_disp_synthetic_001', amountMinor: 25000, reasonCode: 'product_not_received'
    });
    assert.equal(lost.status, 200);
    assert.equal(lost.body.overview.disputes[0].status, 'lost');
    assert.equal(lost.body.overview.summary.amountDueMinor, null);
    assert.equal(lost.body.overview.summary.reviewRequired, true);
  } finally { store.close(); }
});

test('contractual credits require a synthetic approval and outbox retries remain local', async () => {
  const store = createPaymentSimulationStore();
  try {
    assert.equal((await call(store, '/api/mock/payments/events', {
      eventId: 'mock_evt_credit_denied_01', eventType: 'contractual_credit.approved', amountMinor: 10000,
      reasonCode: 'contract_amendment', approvalReference: 'mock_not_approved'
    })).status, 403);
    const { attempt } = await createPaidReceipt(store);
    assert.ok(attempt.id);
    let state = store.overview();
    assert.equal(state.hubspotOutbox[0].status, 'pending');
    state = await (await store.handle(new Request('http://127.0.0.1/api/mock/payments/hubspot-sync', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'fail' })
    }), '/api/mock/payments/hubspot-sync')).json();
    assert.equal(state.hubspotOutbox[0].status, 'retry');
    assert.equal(state.hubspotOutbox[0].attempts, 1);
    assert.equal(state.hubspotOutbox[0].last_error_code, 'MOCK_TEMPORARY_FAILURE');
    state = await (await store.handle(new Request('http://127.0.0.1/api/mock/payments/hubspot-sync', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'succeed' })
    }), '/api/mock/payments/hubspot-sync')).json();
    assert.equal(state.hubspotOutbox[0].status, 'synced');
    assert.equal(state.hubspotOutbox[0].attempts, 2);
  } finally { store.close(); }
});

test('interrupted mock sync is recovered after lease expiry and stale owner cannot write', async () => {
  let currentTime = Date.parse('2026-10-26T12:00:00.000Z');
  const store = createPaymentSimulationStore({ clock: () => new Date(currentTime) });
  try {
    await createPaidReceipt(store);
    const firstLease = store.claimOutbox('mock_worker_crashed_001');
    assert.equal(firstLease.status, 'processing');
    assert.equal(firstLease.lease_owner, 'mock_worker_crashed_001');
    assert.equal(firstLease.attempts, 1);

    currentTime += 60001;
    const recoveredLease = store.claimOutbox('mock_worker_recovery_001');
    assert.equal(recoveredLease.status, 'processing');
    assert.equal(recoveredLease.lease_owner, 'mock_worker_recovery_001');
    assert.equal(recoveredLease.attempts, 2);
    assert.throws(() => store.finishOutbox(firstLease.id, 'mock_worker_crashed_001', 'succeed'), /lease is missing, expired, or owned/);
    const completed = store.finishOutbox(recoveredLease.id, 'mock_worker_recovery_001', 'succeed');
    assert.equal(completed.status, 'synced');
    assert.equal(completed.lease_owner, null);
  } finally { store.close(); }
});

test('mock preview API and UI require explicit development-only activation', async t => {
  for (const options of [
    { appEnv: 'development' },
    { appEnv: 'preview', paymentMockEnabled: 'true' },
    { appEnv: 'production', paymentMockEnabled: 'true' }
  ]) {
    const server = createPreviewServer(options);
    const origin = await listen(server);
    t.after(() => new Promise(resolve => server.close(resolve)));
    for (const path of ['/payment-simulation/', '/tests/fixtures/payment-simulation.js', '/api/mock/payments']) {
      assert.equal((await fetch(`${origin}${path}`)).status, 404, `${options.appEnv} ${path}`);
    }
    server.close();
  }
  const server = createPreviewServer({ appEnv: 'development', paymentMockEnabled: 'true' });
  const origin = await listen(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await fetch(`${origin}/payment-simulation/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /MOCK ONLY/);
  const state = await (await fetch(`${origin}/api/mock/payments`)).json();
  assert.equal(state.client.id, 'synthetic-client-001');
  assert.equal(state.obligation.agreedAmountMinor, 50000);
  assert.equal(state.summary.amountDueMinor, 50000);
  assert.equal((await fetch(origin, { method: 'POST' })).status, 405);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    const request = httpRequest(`${origin}/api/mock/payments`, { headers: { host: 'example.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(foreignHostStatus, 403);
});