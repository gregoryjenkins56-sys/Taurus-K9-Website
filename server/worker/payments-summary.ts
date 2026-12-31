// Pure helpers for the staff payments summary. Nothing here touches Stripe, HubSpot or the database.
export interface SummaryInvoice {
  id: string; number?: string | null; customer?: string | null; status: string; currency: string;
  total: number; amount_due: number; amount_paid: number; amount_remaining?: number;
  description?: string | null; metadata?: Record<string, string> | null;
  lines?: { data?: { description?: string | null }[] };
}
export interface SummaryLink { householdId: string; customerId: string; contactName: string }
export interface SummaryDog { id: string; householdId: string; name: string }
export interface SummaryItem {
  invoiceId: string; number: string | null; status: string; description: string;
  totalMinor: number; paidMinor: number; dueMinor: number; pastDueMinor: number;
}
export interface SummaryRow {
  key: string; householdId: string | null; contactName: string; dogId: string | null; dogName: string | null;
  invoicedMinor: number; paidMinor: number; dueMinor: number; pastDueMinor: number; items: SummaryItem[];
}
export interface PaymentsSummary {
  currency: 'usd';
  totals: {
    invoicedMinor: number; paidMinor: number; dueMinor: number; pastDueMinor: number;
    invoiceCount: number; draftCount: number; draftMinor: number; skippedCurrency: number;
  };
  rows: SummaryRow[];
  truncated: boolean;
}

const counted = new Set(['open', 'paid', 'uncollectible']);
const dashSplit = /\s+[\u2014\u2013-]\s+/;
const normal = (value: unknown) => String(value ?? '').trim().toLowerCase();
const tail = (text: string | null | undefined) => {
  const parts = String(text ?? '').split(dashSplit);
  return parts.length > 1 ? normal(parts[parts.length - 1]) : '';
};

// A dog is named on an invoice either in the invoice metadata (key: dog) or after a dash in a
// description, for example "Board & Train 6-8 Weeks \u2014 River". Metadata wins when present.
function dogNames(invoice: SummaryInvoice) {
  const tagged = normal(invoice.metadata?.dog);
  if (tagged) return [tagged];
  const texts = [invoice.description, ...(invoice.lines?.data ?? []).map(line => line.description)];
  return [...new Set(texts.map(tail).filter(Boolean))];
}

// Only an exact, unambiguous match counts. Two dogs with the same name, or two different dogs
// named on one invoice, leave the invoice with the household instead of guessing.
function resolveDog(invoice: SummaryInvoice, dogs: SummaryDog[]) {
  const hits = new Map<string, SummaryDog>();
  for (const name of dogNames(invoice)) {
    const matches = dogs.filter(dog => normal(dog.name) === name);
    if (matches.length > 1) return null;
    if (matches.length === 1) hits.set(matches[0].id, matches[0]);
  }
  return hits.size === 1 ? [...hits.values()][0] : null;
}

export function summarize(invoices: SummaryInvoice[], links: SummaryLink[], dogs: SummaryDog[], truncated = false): PaymentsSummary {
  const byCustomer = new Map(links.map(link => [link.customerId, link]));
  const dogsByHousehold = new Map<string, SummaryDog[]>();
  for (const dog of dogs) dogsByHousehold.set(dog.householdId, [...(dogsByHousehold.get(dog.householdId) ?? []), dog]);
  const totals = { invoicedMinor: 0, paidMinor: 0, dueMinor: 0, pastDueMinor: 0, invoiceCount: 0, draftCount: 0, draftMinor: 0, skippedCurrency: 0 };
  const rows = new Map<string, SummaryRow>();
  for (const invoice of invoices) {
    if (invoice.status === 'void') continue;
    if (invoice.currency !== 'usd') { totals.skippedCurrency++; continue; }
    if (invoice.status === 'draft') { totals.draftCount++; totals.draftMinor += invoice.total; continue; }
    if (!counted.has(invoice.status)) continue;
    const link = invoice.customer ? byCustomer.get(invoice.customer) : undefined;
    const dog = link ? resolveDog(invoice, dogsByHousehold.get(link.householdId) ?? []) : null;
    const key = dog ? `dog:${dog.id}` : link ? `household:${link.householdId}` : `customer:${invoice.customer ?? 'unknown'}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        key, householdId: link?.householdId ?? null, contactName: link?.contactName ?? 'Not linked to a household',
        dogId: dog?.id ?? null, dogName: dog ? dog.name.trim() : null,
        invoicedMinor: 0, paidMinor: 0, dueMinor: 0, pastDueMinor: 0, items: []
      };
      rows.set(key, row);
    }
    const paid = Math.max(0, invoice.amount_paid);
    const remaining = invoice.status === 'paid' ? 0 : Math.max(0, invoice.amount_remaining ?? invoice.amount_due - invoice.amount_paid);
    const due = invoice.status === 'open' ? remaining : 0;
    const pastDue = invoice.status === 'uncollectible' ? remaining : 0;
    row.invoicedMinor += invoice.total;
    row.paidMinor += paid;
    row.dueMinor += due;
    row.pastDueMinor += pastDue;
    row.items.push({
      invoiceId: invoice.id, number: invoice.number ?? null, status: invoice.status,
      description: invoice.description || invoice.lines?.data?.[0]?.description || 'Taurus K9 services',
      totalMinor: invoice.total, paidMinor: paid, dueMinor: due, pastDueMinor: pastDue
    });
    totals.invoiceCount++;
    totals.invoicedMinor += invoice.total;
    totals.paidMinor += paid;
    totals.dueMinor += due;
    totals.pastDueMinor += pastDue;
  }
  const sorted = [...rows.values()].sort((left, right) => left.contactName.localeCompare(right.contactName)
    || Number(left.dogName === null) - Number(right.dogName === null)
    || (left.dogName ?? '').localeCompare(right.dogName ?? ''));
  return { currency: 'usd', totals, rows: sorted, truncated };
}
