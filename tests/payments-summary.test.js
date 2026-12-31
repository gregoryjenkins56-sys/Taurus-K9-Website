import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../server/worker/payments-summary.ts';

const links = [
  { householdId: 'h1', customerId: 'cus_1', contactName: 'Test One' },
  { householdId: 'h2', customerId: 'cus_2', contactName: 'Test Two' }
];
const dogs = [
  { id: 'd-river', householdId: 'h1', name: 'River' },
  { id: 'd-luna', householdId: 'h1', name: 'Luna' },
  { id: 'd-bear-1', householdId: 'h2', name: 'Bear' },
  { id: 'd-bear-2', householdId: 'h2', name: ' bear ' }
];
const invoice = (id, status, customer, total, paid, description, extra = {}) => ({
  id, number: id.toUpperCase(), customer, status, currency: 'usd', total, amount_due: total, amount_paid: paid,
  amount_remaining: status === 'paid' ? 0 : total - paid, description: null, lines: { data: [{ description }] }, ...extra
});
const invoices = [
  invoice('in_1', 'open', 'cus_1', 175000, 50000, 'Board & Train 6-8 Weeks \u2014 River'),
  invoice('in_2', 'paid', 'cus_1', 10000, 10000, 'Private Lessons', { metadata: { dog: ' LUNA ' } }),
  invoice('in_3', 'open', 'cus_1', 10000, 0, 'Private Lessons'),
  invoice('in_4', 'draft', 'cus_1', 250000, 0, 'Board & Train \u2014 Intermediate'),
  invoice('in_5', 'void', 'cus_1', 175000, 0, 'Board & Train 6-8 Weeks'),
  invoice('in_6', 'uncollectible', 'cus_2', 20000, 0, 'Training \u2014 Bear'),
  invoice('in_7', 'open', 'cus_x', 5000, 0, 'Private Lessons')
];
const result = summarize(invoices, links, dogs);
const row = key => result.rows.find(item => item.key === key);

test('totals count only sent invoices and keep drafts and voids out', () => {
  assert.deepEqual(result.totals, {
    invoicedMinor: 220000, paidMinor: 60000, dueMinor: 140000, pastDueMinor: 20000,
    invoiceCount: 5, draftCount: 1, draftMinor: 250000, skippedCurrency: 0
  });
  assert.equal(result.truncated, false);
});

test('a dog named after a dash or in metadata gets its own paid and due amounts', () => {
  const river = row('dog:d-river');
  assert.equal(river.dogName, 'River');
  assert.equal(river.invoicedMinor, 175000);
  assert.equal(river.paidMinor, 50000);
  assert.equal(river.dueMinor, 125000);
  assert.equal(river.items.length, 1);
  const luna = row('dog:d-luna');
  assert.equal(luna.paidMinor, 10000);
  assert.equal(luna.dueMinor, 0);
});

test('invoices that do not clearly name one dog stay with the household or the unlinked customer', () => {
  const household = row('household:h1');
  assert.equal(household.dogName, null);
  assert.equal(household.dueMinor, 10000);
  const duplicates = row('household:h2');
  assert.equal(duplicates.pastDueMinor, 20000);
  assert.equal(duplicates.dueMinor, 0);
  const unlinked = row('customer:cus_x');
  assert.equal(unlinked.contactName, 'Not linked to a household');
  assert.equal(unlinked.dueMinor, 5000);
});

test('metadata beats the description, other currencies are skipped and truncation is reported', () => {
  const mixed = summarize([
    invoice('in_8', 'open', 'cus_1', 10000, 0, 'Private Lessons \u2014 River', { metadata: { dog: 'Luna' } }),
    invoice('in_9', 'open', 'cus_1', 10000, 0, 'Private Lessons', { currency: 'cad' })
  ], links, dogs, true);
  assert.equal(mixed.rows.length, 1);
  assert.equal(mixed.rows[0].dogName, 'Luna');
  assert.equal(mixed.totals.skippedCurrency, 1);
  assert.equal(mixed.truncated, true);
});

test('two different dogs named on one invoice are not guessed', () => {
  const both = summarize([
    { ...invoice('in_10', 'open', 'cus_1', 20000, 0, 'Private Lessons \u2014 River'), lines: { data: [{ description: 'Lesson \u2014 River' }, { description: 'Lesson \u2014 Luna' }] } }
  ], links, dogs);
  assert.equal(both.rows[0].dogName, null);
  assert.equal(both.rows[0].key, 'household:h1');
});
