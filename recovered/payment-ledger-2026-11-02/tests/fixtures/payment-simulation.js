const status = document.getElementById('payment-status');
const summary = document.getElementById('payment-summary');
const history = document.getElementById('history-content');
const attemptActions = document.getElementById('attempt-actions');
const attemptLabel = document.getElementById('attempt-label');
const receiptSelect = document.getElementById('receipt');
const depositButton = document.getElementById('create-deposit');
const balanceButton = document.getElementById('create-balance');
let currentAttempt;
let state;

function money(minor, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 100);
}
function element(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  for (const child of children.flat()) if (child !== null && child !== undefined) node.append(child instanceof Node ? child : String(child));
  return node;
}
function mockId(prefix) {
  return `mock_${prefix}_${crypto.randomUUID()}`;
}
async function post(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Mock action failed.');
  return data;
}
function metric(label, value) {
  return element('div', { class: 'metric' }, element('span', {}, label), element('strong', {}, value));
}
function renderAttemptControls() {
  if (!state) return;
  const { obligation, summary: totals } = state;
  currentAttempt = state.attempts.find(item => ['created', 'pending'].includes(item.status));
  attemptActions.hidden = !currentAttempt;
  if (currentAttempt) {
    attemptLabel.textContent = `${currentAttempt.collection_stage} / ${money(currentAttempt.amount_minor, currentAttempt.currency)} / mock checkout ${currentAttempt.provider_checkout_id}`;
  }
  const activeDeposit = state.attempts.some(item => item.collection_stage === 'deposit' && ['created', 'pending'].includes(item.status));
  const activeBalance = state.attempts.some(item => item.collection_stage === 'balance' && ['created', 'pending'].includes(item.status));
  depositButton.disabled = obligation.depositSatisfied || activeDeposit || totals.reviewRequired;
  depositButton.textContent = obligation.depositSatisfied ? 'Deposit satisfied' : activeDeposit ? 'Deposit in progress' : `Create ${money(obligation.remainingDepositMinor, obligation.currency)} mock deposit`;
  balanceButton.disabled = !obligation.depositSatisfied || activeBalance || totals.remainingBalanceMinor === null || totals.remainingBalanceMinor === 0;
  balanceButton.textContent = totals.remainingBalanceMinor === 0 ? 'Remaining balance paid' :
    totals.remainingBalanceMinor === null ? 'Remaining balance under review' :
      `Create ${money(totals.remainingBalanceMinor, obligation.currency)} mock remaining-balance payment`;
}
function render(nextState) {
  state = nextState;
  const { obligation, summary: totals } = state;
  renderAttemptControls();
  summary.replaceChildren(
    metric('Agreed obligation', money(obligation.agreedAmountMinor, obligation.currency)),
    metric(`Deposit (${obligation.depositStatus})`, `${money(obligation.depositReceivedMinor, obligation.currency)} / ${money(obligation.requiredDepositMinor, obligation.currency)}`),
    metric('Remaining balance', totals.remainingBalanceMinor === null ? 'Review required' : money(totals.remainingBalanceMinor, obligation.currency)),
    metric('Successful receipts', money(totals.successfulReceiptsMinor, obligation.currency)),
    metric('Successful refunds', money(totals.successfulRefundsMinor, obligation.currency)),
    metric('Contractual credits / cancellations', money(obligation.contractualCreditsMinor + obligation.cancellationsMinor, obligation.currency)),
    metric('Cash after refunds', money(totals.cashAfterRefundsMinor, obligation.currency)),
    metric('Dispute amount', money(totals.disputeAmountsMinor, obligation.currency)),
    metric('Overpayment', totals.overpaymentMinor === null ? 'Review required' : money(totals.overpaymentMinor, obligation.currency)),
    metric('Proposed mock amount due', totals.amountDueMinor === null ? 'Review required' : money(totals.amountDueMinor, obligation.currency))
  );
  if (totals.reviewRequired) summary.append(element('p', { class: 'review-banner', role: 'status' }, `Review required: ${totals.reviewReasons.join(' ')}`));
  status.textContent = 'Synthetic obligation / Sample Client / Sample Training Package / no real checkout.';
  const receiptOptions = state.transactions.filter(item => item.transaction_type === 'receipt' && item.status === 'succeeded');
  receiptSelect.replaceChildren(...receiptOptions.map(receipt => element('option', { value: receipt.id }, `${receipt.id} / ${money(receipt.amount_minor, receipt.currency)}`)));
  const table = element('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Synthetic payment history' });
  if (!state.transactions.length && !state.adjustments.length && !state.disputes.length && !state.attempts.length && !state.paymentEvents.length && !state.hubspotOutbox.length) {
    table.append(element('p', { class: 'empty' }, 'No synthetic activity yet.'));
  } else {
    const rows = [
      ...state.attempts.map(item => ['Attempt', item.payment_method, `${item.status} / ${item.failure_reason_code || '—'}`, money(item.amount_minor, item.currency), item.id]),
      ...state.transactions.map(item => [item.transaction_type, item.original_receipt_id || '—', `${item.status} / ${item.reason_code || '—'}`, money(item.amount_minor, item.currency), item.provider_transaction_id]),
      ...state.disputes.map(item => ['Dispute', item.provider_dispute_id, `${item.status} / ${item.reason_code} / review`, money(item.amount_minor, item.currency), item.affected_receipt_id]),
      ...state.adjustments.map(item => [item.adjustment_type, item.reason_code, 'approved in mock', money(item.amount_minor, item.currency), item.synthetic_approval_reference]),
      ...state.paymentEvents.map(item => ['Provider event', item.event_type, `${item.normalization_status} / ${item.resolution_code || '—'}`, item.missing_fields_json, item.provider_event_id]),
      ...state.hubspotOutbox.map(item => ['CRM outbox', item.operation_name, `${item.status} / lease ${item.lease_owner || 'none'}`, `${item.attempts} mock attempts`, item.last_error_code || '—'])
    ];
    const headings = element('thead', {}, element('tr', {},
      ['Type', 'Reference', 'Status', 'Amount / attempts', 'Synthetic ID'].map(value => element('th', { scope: 'col' }, value))));
    const body = element('tbody', {}, rows.map(row => element('tr', {}, row.map(value => element('td', {}, value)))));
    table.append(element('table', {}, headings, body));
  }
  history.replaceChildren(table);
}
async function refresh() {
  const response = await fetch('/api/mock/payments');
  if (!response.ok) throw new Error('Mock payment endpoint is unavailable.');
  render(await response.json());
}
async function run(button, action) {
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = 'Applying synthetic event…';
  try {
    const result = await action();
    if (result?.overview) render(result.overview);
    else await refresh();
    status.textContent = result?.recovery?.staleWorkerRejected
      ? 'Lease recovery succeeded. The expired worker was rejected; only the current lease owner completed the mock sync.'
      : 'Synthetic state updated. No external request was made.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
    renderAttemptControls();
  }
}
for (const [button, collectionStage] of [[depositButton, 'deposit'], [balanceButton, 'balance']]) {
  button.addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/attempts', {
    paymentMethod: document.getElementById('payment-method').value, collectionStage, idempotencyKey: mockId('key')
  })));
}
document.querySelectorAll('[data-payment-event]').forEach(button => button.addEventListener('click', () => run(button, () => post('/api/mock/payments/events', {
  eventId: mockId('evt'), eventType: button.dataset.paymentEvent, attemptId: currentAttempt?.id,
  providerTransactionId: button.dataset.paymentEvent === 'payment.succeeded' ? mockId('txn') : undefined,
  reasonCode: button.dataset.paymentEvent === 'payment.failed' ? document.getElementById('failure-reason').value : undefined
}))));
document.getElementById('refund').addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/events', {
  eventId: mockId('evt'), eventType: 'refund.succeeded', originalReceiptId: receiptSelect.value,
  providerTransactionId: mockId('refund'), amountMinor: Number(document.getElementById('event-amount').value),
  reasonCode: document.getElementById('refund-reason').value
})));
document.getElementById('dispute').addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/events', {
  eventId: mockId('evt'), eventType: 'dispute.opened', affectedReceiptId: receiptSelect.value,
  providerDisputeId: mockId('dispute'), amountMinor: Number(document.getElementById('event-amount').value),
  reasonCode: document.getElementById('dispute-reason').value
})));
for (const [id, eventType] of [['credit', 'contractual_credit.approved'], ['cancel', 'cancellation.approved']]) {
  document.getElementById(id).addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/events', {
    eventId: mockId('evt'), eventType, amountMinor: Number(document.getElementById('event-amount').value),
    approvalReference: document.getElementById('adjustment-approval').value,
    reasonCode: document.getElementById('adjustment-reason').value
  })));
}
document.getElementById('sync-fail').addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/hubspot-sync', { action: 'fail' })));
document.getElementById('sync-success').addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/hubspot-sync', { action: 'succeed' })));
document.getElementById('sync-recovery').addEventListener('click', event => run(event.currentTarget, () => post('/api/mock/payments/hubspot-sync', { action: 'recover' })));
document.querySelector('.skip-link').addEventListener('click', event => { event.preventDefault(); document.getElementById('main').focus(); });
refresh().catch(error => { status.textContent = error.message; });