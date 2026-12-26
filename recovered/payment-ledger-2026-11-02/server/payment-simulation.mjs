import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const processor = 'stripe';
const merchantIdentifier = 'mock-stripe-merchant-001';
const environment = 'mock';
const clientUserId = 'synthetic-client-001';
const householdId = 'synthetic-household-001';
const enrollmentId = 'synthetic-enrollment-001';
const obligationId = 'synthetic-obligation-001';
const currency = 'USD';
const methodSet = new Set(['card', 'cash_app_pay']);
const failureCodes = new Set(['payment_method_declined', 'customer_cancelled', 'provider_error', 'unknown']);
const refundCodes = new Set(['customer_request', 'service_cancelled', 'duplicate_payment', 'other_approved']);
const disputeCodes = new Set(['fraudulent', 'product_not_received', 'product_unacceptable', 'duplicate', 'other']);
const adjustmentCodes = new Set(['contract_amendment', 'service_cancelled', 'approved_goodwill']);
const eventTypes = new Set([
  'payment.pending', 'payment.succeeded', 'payment.failed',
  'refund.succeeded', 'dispute.opened', 'dispute.won', 'dispute.lost',
  'contractual_credit.approved', 'cancellation.approved'
]);

export class PaymentSimulationError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function executeBreakpoints(db, sql) {
  for (const statement of sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean)) db.exec(statement);
}

export function createPaymentSimulationStore({ clock = () => new Date() } = {}) {
  const nowIso = () => clock().toISOString();
  const nowMilliseconds = () => clock().getTime();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readFileSync(new URL('../migrations/0001_foundation.sql', import.meta.url), 'utf8'));
  executeBreakpoints(db, readFileSync(new URL('../docs/proposals/phase1-payment-ledger.sql', import.meta.url), 'utf8'));
  seed(db);

  function seed(database) {
    const time = nowIso();
    database.prepare('INSERT INTO users(id, issuer, subject, display_name) VALUES (?, ?, ?, ?)')
      .run(clientUserId, 'local-mock-only', clientUserId, 'Sample Client');
    database.prepare('INSERT INTO households(id, contact_name) VALUES (?, ?)').run(householdId, 'Sample Household');
    database.prepare('INSERT INTO memberships(user_id, household_id) VALUES (?, ?)').run(clientUserId, householdId);
    database.prepare('INSERT INTO dogs(id, household_id, name, breed) VALUES (?, ?, ?, ?)')
      .run('synthetic-dog-001', householdId, 'Sample Dog', 'Training mix');
    database.prepare('INSERT INTO training_programs(id, name, price_minor, deposit_minor, currency) VALUES (?, ?, ?, ?, ?)')
      .run('synthetic-program-001', 'Sample Training Package', 50000, 10000, currency);
    database.prepare('INSERT INTO enrollments(id, dog_id, program_id) VALUES (?, ?, ?)')
      .run(enrollmentId, 'synthetic-dog-001', 'synthetic-program-001');
    database.prepare(`INSERT INTO payment_obligations
      (id, client_user_id, household_id, enrollment_id, order_owner, agreed_amount_minor, required_deposit_minor, currency, created_at)
      VALUES (?, ?, ?, ?, 'portal', 50000, 10000, ?, ?)`)
      .run(obligationId, clientUserId, householdId, enrollmentId, currency, time);
  }

  function assertSyntheticOwner() {
    if (!db.prepare('SELECT 1 FROM memberships WHERE user_id = ? AND household_id = ?').get(clientUserId, householdId)) {
      throw new PaymentSimulationError(404, 'Synthetic obligation not found.');
    }
  }

  function overview() {
    assertSyntheticOwner();
    const obligation = db.prepare('SELECT * FROM payment_obligations WHERE id = ? AND client_user_id = ?').get(obligationId, clientUserId);
    const transactions = db.prepare('SELECT * FROM payment_transactions WHERE obligation_id = ? ORDER BY created_at, id').all(obligationId);
    const adjustments = db.prepare('SELECT * FROM payment_adjustments WHERE obligation_id = ? ORDER BY created_at, id').all(obligationId);
    const disputes = db.prepare('SELECT * FROM payment_disputes WHERE obligation_id = ? ORDER BY updated_at, id').all(obligationId);
    const attempts = db.prepare('SELECT * FROM payment_attempts WHERE obligation_id = ? ORDER BY created_at, id').all(obligationId);
    const outbox = db.prepare('SELECT * FROM hubspot_sync_outbox_mock ORDER BY id').all();
    const events = db.prepare(`SELECT * FROM payment_events WHERE processor = ? AND merchant_identifier = ?
      AND environment = ? ORDER BY received_at, provider_event_id`).all(processor, merchantIdentifier, environment);
    const sum = (rows, predicate) => rows.filter(predicate).reduce((total, row) => total + Number(row.amount_minor), 0);
    const receipts = sum(transactions, row => row.transaction_type === 'receipt' && row.status === 'succeeded');
    const depositReceipts = sum(transactions, row => row.transaction_type === 'receipt' && row.status === 'succeeded' && row.collection_stage === 'deposit');
    const balanceReceipts = sum(transactions, row => row.transaction_type === 'receipt' && row.status === 'succeeded' && row.collection_stage === 'balance');
    const depositAttempts = attempts.filter(item => item.collection_stage === 'deposit');
    const refunds = sum(transactions, row => row.transaction_type === 'refund' && row.status === 'succeeded');
    const credits = sum(adjustments, row => row.adjustment_type === 'contractual_credit');
    const cancellations = sum(adjustments, row => row.adjustment_type === 'cancellation');
    const reviewReasons = [];
    if (events.some(event => event.normalization_status === 'review_required')) reviewReasons.push('A provider event needs normalization review.');
    if (refunds > 0) reviewReasons.push('A refund requires contractual review.');
    if (disputes.length > 0) reviewReasons.push('A dispute requires review regardless of its outcome.');
    if (obligation.status === 'review_required') reviewReasons.push('The obligation is flagged for review.');
    const adjustedObligation = Math.max(0, Number(obligation.agreed_amount_minor) - credits - cancellations);
    const reviewRequired = reviewReasons.length > 0;
    return {
      client: { id: clientUserId, displayName: 'Sample Client' },
      obligation: {
        id: obligation.id, enrollmentId: obligation.enrollment_id,
        orderOwner: obligation.order_owner, externalOrderId: obligation.external_order_id,
        agreedAmountMinor: Number(obligation.agreed_amount_minor), currency: obligation.currency,
        requiredDepositMinor: Number(obligation.required_deposit_minor),
        depositSatisfied: depositReceipts >= Number(obligation.required_deposit_minor),
        depositStatus: depositReceipts >= Number(obligation.required_deposit_minor) ? 'satisfied' :
          depositAttempts.some(item => ['created', 'pending'].includes(item.status)) ? 'pending' :
            depositAttempts.some(item => item.status === 'failed') ? 'not_satisfied_after_failed_attempt' : 'required',
        depositReceivedMinor: depositReceipts,
        remainingDepositMinor: Math.max(0, Number(obligation.required_deposit_minor) - depositReceipts),
        balanceReceivedMinor: balanceReceipts,
        contractualCreditsMinor: credits, cancellationsMinor: cancellations,
        adjustedObligationMinor: adjustedObligation
      },
      summary: {
        successfulReceiptsMinor: receipts,
        remainingBalanceMinor: reviewRequired ? null : Math.max(0, adjustedObligation - receipts),
        successfulRefundsMinor: refunds,
        cashAfterRefundsMinor: receipts - refunds,
        disputeAmountsMinor: disputes.reduce((total, row) => total + Number(row.amount_minor), 0),
        overpaymentMinor: reviewRequired ? null : Math.max(0, receipts - adjustedObligation),
        amountDueMinor: reviewRequired ? null : Math.max(0, adjustedObligation - receipts),
        reviewRequired, reviewReasons
      },
      attempts, transactions, adjustments, disputes, paymentEvents: events, hubspotOutbox: outbox
    };
  }

  function createAttempt(body) {
    assertSyntheticOwner();
    if (!methodSet.has(body.paymentMethod)) throw new PaymentSimulationError(400, 'Unsupported mock payment method.');
    if (!['deposit', 'balance'].includes(body.collectionStage)) throw new PaymentSimulationError(400, 'Choose the deposit or remaining-balance stage.');
    if (typeof body.idempotencyKey !== 'string' || !/^mock_[A-Za-z0-9_-]{8,100}$/.test(body.idempotencyKey)) {
      throw new PaymentSimulationError(400, 'A synthetic idempotency key is required.');
    }
    const existing = db.prepare(`SELECT * FROM payment_attempts WHERE processor = ? AND merchant_identifier = ?
      AND environment = ? AND idempotency_key = ?`).get(processor, merchantIdentifier, environment, body.idempotencyKey);
    if (existing) {
      if (existing.obligation_id !== obligationId || existing.payment_method !== body.paymentMethod || existing.collection_stage !== body.collectionStage) {
        throw new PaymentSimulationError(409, 'This synthetic idempotency key is already bound to another request.');
      }
      return { attempt: existing, duplicate: true };
    }
    const snapshot = overview();
    if (snapshot.summary.reviewRequired) throw new PaymentSimulationError(409, 'Review is required; no mock checkout can be created.');
    if (body.collectionStage === 'deposit' && snapshot.obligation.depositSatisfied) {
      throw new PaymentSimulationError(409, 'The synthetic deposit is already satisfied.');
    }
    if (body.collectionStage === 'balance' && !snapshot.obligation.depositSatisfied) {
      throw new PaymentSimulationError(409, 'The required synthetic deposit must be satisfied first.');
    }
    const stageAmount = body.collectionStage === 'deposit' ? snapshot.obligation.remainingDepositMinor : snapshot.summary.remainingBalanceMinor;
    if (!stageAmount) throw new PaymentSimulationError(409, 'The synthetic obligation has no remaining amount for this stage.');
    const active = db.prepare(`SELECT id FROM payment_attempts WHERE obligation_id = ? AND status IN ('created', 'pending')`).get(obligationId);
    if (active) throw new PaymentSimulationError(409, 'A mock checkout attempt is already active.');
    const id = `mock_attempt_${randomUUID()}`;
    const checkoutId = `mock_checkout_${randomUUID()}`;
    db.prepare(`INSERT INTO payment_attempts
      (id, obligation_id, processor, merchant_identifier, environment, payment_method,
       collection_stage, idempotency_key, provider_checkout_id, amount_minor, currency, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?)`) 
      .run(id, obligationId, processor, merchantIdentifier, environment, body.paymentMethod,
        body.collectionStage, body.idempotencyKey, checkoutId, stageAmount, currency, nowIso());
    return { attempt: db.prepare('SELECT * FROM payment_attempts WHERE id = ?').get(id), duplicate: false };
  }

  function normalizeMockEvent(input) {
    const body = { ...input };
    const missingFields = [];
    const resolvedFields = [];
    let resolutionCode = null;
    const need = (name, value) => { if (value === undefined || value === null || value === '') missingFields.push(name); };
    const resolve = (name, value, mismatchCode = 'amount_mismatch') => {
      if (body[name] === undefined || body[name] === null || body[name] === '') {
        body[name] = value;
        resolvedFields.push(name);
      } else if (body[name] !== value) {
        missingFields.push(`${name}_mismatch`);
        resolutionCode ??= mismatchCode;
      }
    };
    const receiptFor = receiptId => receiptId && db.prepare(`SELECT * FROM payment_transactions
      WHERE id = ? AND obligation_id = ? AND transaction_type = 'receipt' AND status = 'succeeded'`)
      .get(receiptId, obligationId);

    if (body.eventType.startsWith('payment.')) {
      need('attemptId', body.attemptId);
      const attempt = body.attemptId && db.prepare('SELECT * FROM payment_attempts WHERE id = ? AND obligation_id = ?').get(body.attemptId, obligationId);
      if (body.attemptId && !attempt) {
        missingFields.push('attemptId_unmatched');
        resolutionCode = 'identifier_unresolved';
      } else if (attempt) {
        resolve('amountMinor', Number(attempt.amount_minor));
        resolve('currency', attempt.currency, 'currency_mismatch');
        resolve('paymentMethod', attempt.payment_method, 'identifier_unresolved');
        resolve('collectionStage', attempt.collection_stage, 'identifier_unresolved');
      }
      if (body.eventType === 'payment.failed') {
        need('reasonCode', body.reasonCode);
        if (body.reasonCode && !failureCodes.has(body.reasonCode)) throw new PaymentSimulationError(400, 'Use an approved synthetic payment failure code.');
      }
      if (body.eventType === 'payment.succeeded') {
        need('providerTransactionId', body.providerTransactionId);
        if (body.providerTransactionId && !/^mock_txn_[A-Za-z0-9_-]{8,100}$/.test(body.providerTransactionId)) {
          throw new PaymentSimulationError(400, 'A synthetic provider transaction identifier is required.');
        }
      }
    } else if (body.eventType === 'refund.succeeded') {
      need('originalReceiptId', body.originalReceiptId);
      need('amountMinor', body.amountMinor);
      need('providerTransactionId', body.providerTransactionId);
      need('reasonCode', body.reasonCode);
      if (body.reasonCode && !refundCodes.has(body.reasonCode)) throw new PaymentSimulationError(400, 'Use an approved synthetic refund reason code.');
      const receipt = receiptFor(body.originalReceiptId);
      if (body.originalReceiptId && !receipt) {
        missingFields.push('originalReceiptId_unmatched');
        resolutionCode = 'identifier_unresolved';
      } else if (receipt) resolve('currency', receipt.currency, 'currency_mismatch');
    } else if (body.eventType.startsWith('dispute.')) {
      need('affectedReceiptId', body.affectedReceiptId);
      need('amountMinor', body.amountMinor);
      need('providerDisputeId', body.providerDisputeId);
      need('reasonCode', body.reasonCode);
      if (body.reasonCode && !disputeCodes.has(body.reasonCode)) throw new PaymentSimulationError(400, 'Use an approved synthetic dispute reason code.');
      const receipt = receiptFor(body.affectedReceiptId);
      if (body.affectedReceiptId && !receipt) {
        missingFields.push('affectedReceiptId_unmatched');
        resolutionCode = 'identifier_unresolved';
      } else if (receipt) resolve('currency', receipt.currency, 'currency_mismatch');
    } else {
      need('amountMinor', body.amountMinor);
      need('approvalReference', body.approvalReference);
      need('reasonCode', body.reasonCode);
      if (body.reasonCode && !adjustmentCodes.has(body.reasonCode)) throw new PaymentSimulationError(400, 'Use an approved synthetic adjustment code.');
    }
    if (!resolutionCode && missingFields.length) resolutionCode = missingFields.includes('reasonCode') ? 'reason_code_missing' : 'required_fields_missing';
    return { body, missingFields: [...new Set(missingFields)], resolvedFields: [...new Set(resolvedFields)], resolutionCode };
  }

  function applyEvent(input) {
    assertSyntheticOwner();
    if (!eventTypes.has(input.eventType) || typeof input.eventId !== 'string' || !/^mock_evt_[A-Za-z0-9_-]{8,100}$/.test(input.eventId)) {
      throw new PaymentSimulationError(400, 'Invalid synthetic event.');
    }
    const payloadHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const normalization = normalizeMockEvent(input);
    const body = normalization.body;
    db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = db.prepare(`INSERT OR IGNORE INTO payment_events
        (processor, merchant_identifier, environment, provider_event_id, event_type, payload_hash,
         processing_status, normalization_status, resolved_fields_json, missing_fields_json,
         resolution_code, received_at, processed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
        .run(processor, merchantIdentifier, environment, body.eventId, body.eventType, payloadHash,
          normalization.missingFields.length ? 'review_required' : 'received',
          normalization.missingFields.length ? 'review_required' : 'complete',
          JSON.stringify(normalization.resolvedFields), JSON.stringify(normalization.missingFields),
          normalization.resolutionCode, nowIso());
      if (Number(inserted.changes) === 0) {
        const prior = db.prepare(`SELECT payload_hash FROM payment_events WHERE processor = ? AND merchant_identifier = ? AND environment = ? AND provider_event_id = ?`)
          .get(processor, merchantIdentifier, environment, body.eventId);
        if (prior.payload_hash !== payloadHash) throw new PaymentSimulationError(409, 'Synthetic event ID was reused with different data.');
        db.exec('COMMIT');
        return { duplicate: true, overview: overview() };
      }

      const updateEvent = status => db.prepare(`UPDATE payment_events SET processing_status = ?, processed_at = ?
        WHERE processor = ? AND merchant_identifier = ? AND environment = ? AND provider_event_id = ?`)
        .run(status, nowIso(), processor, merchantIdentifier, environment, body.eventId);
      if (normalization.missingFields.length) {
        updateEvent('review_required');
        db.exec('COMMIT');
        return { duplicate: false, eventStatus: 'review_required', normalization, overview: overview() };
      }
      let resultStatus = 'processed';

      if (body.eventType.startsWith('payment.')) {
        const attempt = db.prepare('SELECT * FROM payment_attempts WHERE id = ? AND obligation_id = ?').get(body.attemptId, obligationId);
        if (!attempt) throw new PaymentSimulationError(404, 'Mock payment attempt not found.');
        if (!['created', 'pending'].includes(attempt.status)) resultStatus = 'ignored';
        else if (body.eventType === 'payment.pending') {
          db.prepare(`UPDATE payment_attempts SET status = 'pending' WHERE id = ?`).run(attempt.id);
        } else if (body.eventType === 'payment.failed') {
          db.prepare(`UPDATE payment_attempts SET status = 'failed', failure_reason_code = ? WHERE id = ?`).run(body.reasonCode, attempt.id);
        } else {
          const transactionId = `mock_receipt_${attempt.id}`;
          db.prepare(`INSERT INTO payment_transactions
            (id, obligation_id, attempt_id, processor, merchant_identifier, environment,
             provider_transaction_id, source_provider_event_id, transaction_type, collection_stage, reason_code,
             original_receipt_id, amount_minor, currency, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'receipt', ?, NULL, NULL, ?, ?, 'succeeded', ?)`) 
            .run(transactionId, obligationId, attempt.id, processor, merchantIdentifier, environment,
              body.providerTransactionId, body.eventId, attempt.collection_stage, attempt.amount_minor, currency, nowIso());
          db.prepare(`UPDATE payment_attempts SET status = 'succeeded' WHERE id = ?`).run(attempt.id);
          db.prepare(`INSERT OR IGNORE INTO hubspot_sync_outbox_mock
            (id, internal_record_type, internal_record_id, operation_name, synthetic_idempotency_key, status)
            VALUES (?, 'payment_obligation', ?, 'payment_summary', ?, 'pending')`)
            .run(`mock_outbox_${attempt.id}`, obligationId, `mock_sync_${attempt.id}`);
        }
      } else if (body.eventType === 'refund.succeeded') {
        const receipt = db.prepare(`SELECT * FROM payment_transactions WHERE id = ? AND obligation_id = ?
          AND transaction_type = 'receipt' AND status = 'succeeded'`).get(body.originalReceiptId, obligationId);
        if (!receipt || !Number.isSafeInteger(body.amountMinor) || body.amountMinor <= 0 ||
            typeof body.providerTransactionId !== 'string' || !/^mock_refund_[A-Za-z0-9_-]{8,100}$/.test(body.providerTransactionId)) {
          throw new PaymentSimulationError(422, 'Refund must reference a successful receipt with a positive amount.');
        }
        db.prepare(`INSERT INTO payment_transactions
          (id, obligation_id, attempt_id, processor, merchant_identifier, environment,
           provider_transaction_id, source_provider_event_id, transaction_type, collection_stage, reason_code,
           original_receipt_id, amount_minor, currency, status, created_at)
          VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'refund', ?, ?, ?, ?, ?, 'succeeded', ?)`) 
            .run(`mock_refund_${randomUUID()}`, obligationId, processor, merchantIdentifier, environment,
            body.providerTransactionId, body.eventId, receipt.collection_stage, body.reasonCode, receipt.id, body.amountMinor, receipt.currency, nowIso());
      } else if (body.eventType.startsWith('dispute.')) {
        const receipt = db.prepare(`SELECT * FROM payment_transactions WHERE id = ? AND obligation_id = ?
          AND transaction_type = 'receipt' AND status = 'succeeded'`).get(body.affectedReceiptId, obligationId);
        if (!receipt || !Number.isSafeInteger(body.amountMinor) || body.amountMinor <= 0 || body.amountMinor > receipt.amount_minor ||
            typeof body.providerDisputeId !== 'string' || !/^mock_disp_[A-Za-z0-9_-]{8,100}$/.test(body.providerDisputeId)) {
          throw new PaymentSimulationError(422, 'Dispute must reference a matching successful receipt.');
        }
        const dispute = db.prepare(`SELECT id, affected_receipt_id, amount_minor, reason_code FROM payment_disputes WHERE processor = ? AND merchant_identifier = ?
          AND environment = ? AND provider_dispute_id = ?`).get(processor, merchantIdentifier, environment, body.providerDisputeId);
        if (dispute) {
          if (dispute.affected_receipt_id !== receipt.id || Number(dispute.amount_minor) !== body.amountMinor || dispute.reason_code !== body.reasonCode) {
            throw new PaymentSimulationError(409, 'A mock dispute cannot be rebound to a different receipt or amount.');
          }
          db.prepare(`UPDATE payment_disputes SET status = ?, review_required = 1, updated_at = ? WHERE id = ?`)
            .run(body.eventType.slice('dispute.'.length), nowIso(), dispute.id);
        } else if (body.eventType !== 'dispute.opened') {
          throw new PaymentSimulationError(409, 'A dispute must be opened before its outcome is simulated.');
        } else {
          db.prepare(`INSERT INTO payment_disputes
            (id, obligation_id, affected_receipt_id, processor, merchant_identifier, environment,
             provider_dispute_id, source_provider_event_id, reason_code, amount_minor, currency, status, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
            .run(`mock_dispute_${randomUUID()}`, obligationId, receipt.id, processor, merchantIdentifier, environment,
              body.providerDisputeId, body.eventId, body.reasonCode, body.amountMinor, receipt.currency, nowIso());
        }
      } else {
        if (body.approvalReference !== 'mock_approved_by_synthetic_staff') {
          throw new PaymentSimulationError(403, 'A synthetic staff approval reference is required.');
        }
        const snapshot = overview();
        if (!Number.isSafeInteger(body.amountMinor) || body.amountMinor < 0 || body.amountMinor > snapshot.obligation.adjustedObligationMinor) {
          throw new PaymentSimulationError(422, 'Adjustment amount is invalid.');
        }
        const type = body.eventType === 'contractual_credit.approved' ? 'contractual_credit' : 'cancellation';
        db.prepare(`INSERT INTO payment_adjustments
            (id, obligation_id, adjustment_type, amount_minor, currency, reason_code, synthetic_approval_reference, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(`mock_adjustment_${randomUUID()}`, obligationId, type, body.amountMinor, currency,
              body.reasonCode, body.approvalReference, nowIso());
        if (type === 'cancellation') db.prepare(`UPDATE payment_obligations SET status = 'review_required' WHERE id = ?`).run(obligationId);
      }
      updateEvent(resultStatus);
      db.exec('COMMIT');
      return { duplicate: false, eventStatus: resultStatus, overview: overview() };
    } catch (error) {
      db.exec('ROLLBACK');
      if (error instanceof PaymentSimulationError) throw error;
      if (/UNIQUE constraint failed: payment_transactions\./.test(String(error))) {
        throw new PaymentSimulationError(409, 'Synthetic provider transaction identifier already exists.');
      }
      if (/refund_exceeds_receipt|refund_original_receipt_invalid|dispute_receipt_invalid|dispute_exceeds_receipt/.test(String(error))) {
        throw new PaymentSimulationError(422, 'The mock financial event does not match its original receipt.');
      }
      throw error;
    }
  }

  function claimOutbox(workerId) {
    if (typeof workerId !== 'string' || !/^mock_worker_[A-Za-z0-9_-]{8,100}$/.test(workerId)) {
      throw new PaymentSimulationError(400, 'A synthetic worker identifier is required.');
    }
    const now = nowIso();
    const outbox = db.prepare(`SELECT * FROM hubspot_sync_outbox_mock
      WHERE (status IN ('pending', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
         OR (status = 'processing' AND lease_until <= ?)
      ORDER BY id LIMIT 1`).get(now, now);
    if (!outbox) return null;
    const leaseUntil = new Date(nowMilliseconds() + 60000).toISOString();
    const changed = db.prepare(`UPDATE hubspot_sync_outbox_mock SET status = 'processing', attempts = attempts + 1,
      lease_owner = ?, lease_until = ?, next_attempt_at = NULL
      WHERE id = ? AND ((status IN ('pending', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
        OR (status = 'processing' AND lease_until <= ?))`)
      .run(workerId, leaseUntil, outbox.id, now, now);
    if (Number(changed.changes) !== 1) return null;
    return db.prepare('SELECT * FROM hubspot_sync_outbox_mock WHERE id = ?').get(outbox.id);
  }

  function finishOutbox(outboxId, workerId, outcome) {
    if (!['fail', 'succeed'].includes(outcome)) throw new PaymentSimulationError(400, 'Invalid mock sync outcome.');
    const now = nowIso();
    const lease = db.prepare(`SELECT * FROM hubspot_sync_outbox_mock WHERE id = ?`).get(outboxId);
    if (!lease || lease.status !== 'processing' || lease.lease_owner !== workerId || !lease.lease_until || lease.lease_until <= now) {
      throw new PaymentSimulationError(409, 'Mock sync lease is missing, expired, or owned by another worker.');
    }
    if (outcome === 'fail') {
      const changed = db.prepare(`UPDATE hubspot_sync_outbox_mock SET status = 'retry', lease_owner = NULL, lease_until = NULL,
        next_attempt_at = ?, last_error_code = 'MOCK_TEMPORARY_FAILURE'
        WHERE id = ? AND status = 'processing' AND lease_owner = ? AND lease_until > ?`)
        .run(now, outboxId, workerId, now);
      if (Number(changed.changes) !== 1) throw new PaymentSimulationError(409, 'Mock sync lease changed before failure could be recorded.');
    } else {
      const changed = db.prepare(`UPDATE hubspot_sync_outbox_mock SET status = 'synced', lease_owner = NULL, lease_until = NULL,
        next_attempt_at = NULL, last_error_code = NULL
        WHERE id = ? AND status = 'processing' AND lease_owner = ? AND lease_until > ?`)
        .run(outboxId, workerId, now);
      if (Number(changed.changes) !== 1) throw new PaymentSimulationError(409, 'Mock sync lease changed before completion could be recorded.');
    }
    return db.prepare('SELECT * FROM hubspot_sync_outbox_mock WHERE id = ?').get(outboxId);
  }

  function setMockOutbox(body) {
    if (!['fail', 'succeed', 'interrupt', 'recover'].includes(body.action)) throw new PaymentSimulationError(400, 'Invalid mock sync action.');
    const uiWorker = `mock_worker_ui_${randomUUID()}`;
    if (body.action === 'recover') {
      const crashedWorker = 'mock_worker_crashed_001';
      const recoveredWorker = 'mock_worker_recovery_001';
      const outbox = claimOutbox(crashedWorker);
      if (!outbox) throw new PaymentSimulationError(409, 'No due synthetic CRM sync job exists.');
      db.prepare(`UPDATE hubspot_sync_outbox_mock SET lease_until = ? WHERE id = ? AND lease_owner = ?`)
        .run(new Date(nowMilliseconds() - 1).toISOString(), outbox.id, crashedWorker);
      const recovered = claimOutbox(recoveredWorker);
      if (!recovered) throw new PaymentSimulationError(409, 'Expired mock lease could not be recovered.');
      let staleWorkerRejected = false;
      try { finishOutbox(outbox.id, crashedWorker, 'succeed'); }
      catch (error) { staleWorkerRejected = error instanceof PaymentSimulationError && error.status === 409; }
      if (!staleWorkerRejected) throw new PaymentSimulationError(500, 'Stale mock worker unexpectedly retained write access.');
      finishOutbox(recovered.id, recoveredWorker, 'succeed');
      return { ...overview(), recovery: { interruptedWorker: crashedWorker, recoveredWorker, staleWorkerRejected } };
    }
    const outbox = claimOutbox(uiWorker);
    if (!outbox) throw new PaymentSimulationError(409, 'No due synthetic CRM sync job exists.');
    if (body.action === 'interrupt') return { ...overview(), interruptedWorker: uiWorker };
    finishOutbox(outbox.id, uiWorker, body.action);
    return overview();
  }

  async function handle(request, pathname) {
    if (request.method === 'GET' && pathname === '/api/mock/payments') return json(overview());
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    if (Number(request.headers.get('content-length') ?? 0) > 8192 || request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      return json({ error: 'Send a small JSON request.' }, 415);
    }
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid JSON.' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'An object is required.' }, 400);
    const allowed = pathname.endsWith('/attempts') ? ['paymentMethod', 'collectionStage', 'idempotencyKey'] :
      pathname.endsWith('/hubspot-sync') ? ['action'] : ['eventId', 'eventType', 'attemptId', 'originalReceiptId', 'providerTransactionId', 'amountMinor', 'currency', 'paymentMethod', 'affectedReceiptId', 'providerDisputeId', 'reasonCode', 'approvalReference'];
    if (Object.keys(body).some(key => !allowed.includes(key))) return json({ error: 'Unsupported mock request fields.' }, 400);
    try {
      if (pathname === '/api/mock/payments/attempts') return json(createAttempt(body), 201);
      if (pathname === '/api/mock/payments/events') return json(applyEvent(body));
      if (pathname === '/api/mock/payments/hubspot-sync') return json(setMockOutbox(body));
      return json({ error: 'Not found.' }, 404);
    } catch (error) {
      return json({ error: error instanceof PaymentSimulationError ? error.message : 'Mock payment action failed.' },
        error instanceof PaymentSimulationError ? error.status : 500);
    }
  }

  return { handle, overview, database: db, claimOutbox, finishOutbox, close() { db.close(); } };
}