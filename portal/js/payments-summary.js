import { ApiError, el, money, notice, table } from './common.js';
import { invoiceBuilder } from './invoice-builder.js';

const statusText = { open: 'Payment due', paid: 'Paid', uncollectible: 'Past due' };
const cash = value => money(value, 'usd');
const dogText = row => row.dogName || 'No dog named on invoice';

export function paymentsSummaryBody(result) {
  const builder = invoiceBuilder();
  if (result.error) return [builder, notice(result.error instanceof ApiError ? result.error.message : 'The payments summary could not be loaded.')];
  const { totals, rows, truncated } = result.data;
  const notes = [];
  if (totals.draftCount) notes.push(`${totals.draftCount} draft ${totals.draftCount === 1 ? 'invoice' : 'invoices'} (${cash(totals.draftMinor)}) not counted until sent.`);
  if (totals.skippedCurrency) notes.push(`${totals.skippedCurrency} non-USD ${totals.skippedCurrency === 1 ? 'invoice is' : 'invoices are'} not included.`);
  if (truncated) notes.push('Only the 500 most recent invoices are included.');
  if (!rows.length) {
    return [builder, notice('No sent invoices yet. Totals appear here once an invoice is sent from Stripe.'), notes.length ? el('p', { class: 's-hint' }, notes.join(' ')) : null];
  }
  return [
    builder,
    table('All payments', ['Invoiced', 'Paid', 'Due', 'Past due'], [[cash(totals.invoicedMinor), cash(totals.paidMinor), cash(totals.dueMinor), cash(totals.pastDueMinor)]]),
    notes.length ? el('p', { class: 's-hint' }, notes.join(' ')) : null,
    table('By dog', ['Dog', 'Household', 'Invoiced', 'Paid', 'Due', 'Past due'], rows.map(row => [
      dogText(row), row.contactName, cash(row.invoicedMinor), cash(row.paidMinor), cash(row.dueMinor), cash(row.pastDueMinor)
    ])),
    table('Invoice detail', ['Dog', 'Household', 'Invoice', 'Service', 'Status', 'Paid', 'Due'],
      rows.flatMap(row => row.items.map(item => [
        dogText(row), row.contactName, item.number || item.invoiceId, item.description,
        statusText[item.status] || item.status, cash(item.paidMinor), cash(item.dueMinor + item.pastDueMinor)
      ]))),
    el('p', { class: 's-hint' }, 'To show a dog here, name it on the Stripe invoice: end the line description with a dash and the dog name (for example Board & Train 6-8 Weeks \u2014 River) or set the invoice metadata key dog to the dog name. It must match one dog in the household exactly.')
  ];
}
