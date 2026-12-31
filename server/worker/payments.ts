import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { summarize } from './payments-summary.ts';
import type { SummaryDog, SummaryLink } from './payments-summary.ts';

type PaymentsEnv = Env & { STRIPE_KEY?: string };
type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
interface StripeInvoice {
  id: string; number: string | null; description: string | null; status: string; currency: string;
  total: number; amount_due: number; amount_paid: number; due_date: number | null; created: number;
  hosted_invoice_url: string | null; status_transitions?: { paid_at: number | null };
  lines?: { data?: { description?: string | null }[] };
  customer?: string | null; amount_remaining?: number; metadata?: Record<string, string> | null;
}
interface StripeCustomer { id: string; name: string | null; email: string | null; phone: string | null }

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const customerPattern = /^cus_[A-Za-z0-9]{6,60}$/;
const identifier = /^[A-Za-z0-9_-]{1,80}$/;
const iso = (seconds: number | null | undefined) => typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;

async function stripeInvoices(env: PaymentsEnv, customer: string) {
  const url = new URL('https://api.stripe.com/v1/invoices');
  url.search = new URLSearchParams({ customer, limit: '50' }).toString();
  const response = await fetch(url, { headers: { authorization: `Bearer ${env.STRIPE_KEY}` }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    console.error('stripe_invoice_request_failed', { status: response.status });
    throw new HttpError(502, 'Payments are temporarily unavailable. Please try again later.');
  }
  const body = await response.json() as { data?: StripeInvoice[] };
  return body.data ?? [];
}

// Read-only: lists up to 500 invoices across all customers for the staff payments summary.
async function stripeAllInvoices(env: PaymentsEnv) {
  const invoices: StripeInvoice[] = [];
  let after = '';
  let truncated = false;
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ limit: '100' });
    if (after) params.set('starting_after', after);
    const response = await fetch(`https://api.stripe.com/v1/invoices?${params}`, { headers: { authorization: `Bearer ${env.STRIPE_KEY}` }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      console.error('stripe_invoice_summary_request_failed', { status: response.status });
      throw new HttpError(502, 'Invoices could not be loaded. Please try again later.');
    }
    const body = await response.json() as { data?: StripeInvoice[]; has_more?: boolean };
    const data = body.data ?? [];
    invoices.push(...data);
    if (!body.has_more || !data.length) break;
    after = data[data.length - 1].id;
    if (page === 4) truncated = true;
  }
  return { invoices, truncated };
}

async function stripeCustomers(env: PaymentsEnv) {
  const customers: StripeCustomer[] = [];
  let after = '';
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ limit: '100' });
    if (after) params.set('starting_after', after);
    const response = await fetch(`https://api.stripe.com/v1/customers?${params}`, { headers: { authorization: `Bearer ${env.STRIPE_KEY}` }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      console.error('stripe_customer_request_failed', { status: response.status });
      throw new HttpError(502, 'Stripe customers could not be loaded. Please try again later.');
    }
    const body = await response.json() as { data?: StripeCustomer[]; has_more?: boolean };
    const data = body.data ?? [];
    customers.push(...data.map(customer => ({ id: customer.id, name: customer.name, email: customer.email, phone: customer.phone })));
    if (!body.has_more || !data.length) break;
    after = data[data.length - 1].id;
  }
  return customers;
}

async function hubspotPost<T>(token: string, url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`hubspot_http_${response.status}`);
  }
  return await response.json() as T;
}

// Deal names are only a hint for staff matching households to Stripe customers; any failure returns no hints.
async function hubspotDeals(env: PaymentsEnv, customerIds: string[]): Promise<Record<string, string[]>> {
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  if (!token || !customerIds.length) return {};
  try {
    const contacts = new Map<string, string>();
    for (let index = 0; index < customerIds.length; index += 100) {
      const found = await hubspotPost<{ results?: { id: string; properties: { stripe_customer_id?: string } }[] }>(
        token, 'https://api.hubapi.com/crm/v3/objects/contacts/search', {
          filterGroups: [{ filters: [{ propertyName: 'stripe_customer_id', operator: 'IN', values: customerIds.slice(index, index + 100) }] }],
          properties: ['stripe_customer_id'],
          limit: 100
        });
      for (const contact of found.results ?? []) {
        if (contact.properties.stripe_customer_id) contacts.set(String(contact.id), contact.properties.stripe_customer_id);
      }
    }
    if (!contacts.size) return {};
    const links = await hubspotPost<{ results?: { from: { id: string | number }; to?: { toObjectId: string | number }[] }[] }>(
      token, 'https://api.hubapi.com/crm/v4/associations/contacts/deals/batch/read', { inputs: [...contacts.keys()].map(id => ({ id })) });
    const dealsByContact = new Map<string, string[]>();
    for (const link of links.results ?? []) dealsByContact.set(String(link.from.id), (link.to ?? []).map(target => String(target.toObjectId)));
    const dealIds = [...new Set([...dealsByContact.values()].flat())];
    const names = new Map<string, string>();
    for (let index = 0; index < dealIds.length; index += 100) {
      const batch = await hubspotPost<{ results?: { id: string; properties: { dealname?: string } }[] }>(
        token, 'https://api.hubapi.com/crm/v3/objects/deals/batch/read', {
          properties: ['dealname'],
          inputs: dealIds.slice(index, index + 100).map(id => ({ id }))
        });
      for (const deal of batch.results ?? []) if (deal.properties.dealname) names.set(String(deal.id), deal.properties.dealname.slice(0, 120));
    }
    const result: Record<string, string[]> = {};
    for (const [contact, customer] of contacts) {
      const list = (dealsByContact.get(contact) ?? []).map(id => names.get(id)).filter((name): name is string => !!name);
      if (list.length) result[customer] = [...(result[customer] ?? []), ...list].slice(0, 5);
    }
    return result;
  } catch (error) {
    console.error('hubspot_deal_lookup_failed', { reason: error instanceof Error ? error.message : 'unknown' });
    return {};
  }
}

function present(invoice: StripeInvoice) {
  const link = invoice.hosted_invoice_url ?? '';
  const safeLink = link.startsWith('https://invoice.stripe.com/') ? link : null;
  return {
    id: invoice.id,
    number: invoice.number,
    description: invoice.description || invoice.lines?.data?.[0]?.description || 'Taurus K9 services',
    status: invoice.status,
    currency: invoice.currency,
    totalMinor: invoice.total,
    amountDueMinor: invoice.amount_due,
    amountPaidMinor: invoice.amount_paid,
    dueAt: iso(invoice.due_date),
    createdAt: iso(invoice.created),
    paidAt: iso(invoice.status_transitions?.paid_at),
    payUrl: invoice.status === 'open' ? safeLink : null,
    receiptUrl: invoice.status === 'paid' ? safeLink : null
  };
}

export async function paymentRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  const keyed = env as PaymentsEnv;
  if (path === '/api/admin/billing-links') {
    requireStaff(identity, true);
    if (!keyed.STRIPE_KEY) throw new HttpError(503, 'Payments are not configured. Add the Stripe key first.');
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const { results: households } = await env.DB.prepare(
      `SELECT h.id, h.contact_name AS contactName, h.phone, h.city, l.stripe_customer_id AS stripeCustomerId
       FROM households h LEFT JOIN stripe_customer_links l ON l.household_id = h.id
       ORDER BY h.created_at DESC, h.id LIMIT 200`
    ).all();
    const customers = await stripeCustomers(keyed);
    const deals = await hubspotDeals(keyed, customers.map(customer => customer.id));
    return json({ households, customers: customers.map(customer => ({ ...customer, deals: deals[customer.id] ?? [] })), limit: 200 });
  }
  if (path === '/api/admin/payments-summary') {
    requireStaff(identity, true);
    if (!keyed.STRIPE_KEY) throw new HttpError(503, 'Payments are not configured. Add the Stripe key first.');
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const [linked, dogRows] = await Promise.all([
      env.DB.prepare(
        `SELECT l.household_id AS householdId, l.stripe_customer_id AS customerId, h.contact_name AS contactName
         FROM stripe_customer_links l JOIN households h ON h.id = l.household_id LIMIT 500`
      ).all<SummaryLink>(),
      env.DB.prepare('SELECT id, household_id AS householdId, name FROM dogs LIMIT 2000').all<SummaryDog>()
    ]);
    const { invoices, truncated } = await stripeAllInvoices(keyed);
    return json(summarize(invoices, linked.results, dogRows.results, truncated));
  }
  if (path === '/api/admin/stripe-links') {
    requireStaff(identity, true);
    if (request.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT household_id AS householdId, stripe_customer_id AS stripeCustomerId, created_at AS createdAt FROM stripe_customer_links ORDER BY created_at DESC LIMIT 100'
      ).all();
      return json({ links: results, limit: 100 });
    }
    if (request.method === 'POST') {
      const data = await input(request, ['householdId', 'stripeCustomerId']);
      const household = typeof data.householdId === 'string' && identifier.test(data.householdId) ? data.householdId : '';
      const customer = typeof data.stripeCustomerId === 'string' && customerPattern.test(data.stripeCustomerId) ? data.stripeCustomerId : '';
      if (!household || !customer) throw new HttpError(400, 'Enter a valid household ID and Stripe customer ID.');
      if (!await env.DB.prepare('SELECT id FROM households WHERE id = ?').bind(household).first()) throw new HttpError(404, 'Household not found.');
      try {
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO stripe_customer_links(household_id, stripe_customer_id, linked_by) VALUES (?, ?, ?)
            ON CONFLICT(household_id) DO UPDATE SET stripe_customer_id = excluded.stripe_customer_id, linked_by = excluded.linked_by`)
            .bind(household, customer, identity.id),
          env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
            .bind(crypto.randomUUID(), identity.id, 'payments.stripe_link.set', household)
        ]);
      } catch (error) {
        if (String(error).includes('UNIQUE')) throw new HttpError(409, 'That Stripe customer is already linked to another household.');
        throw error;
      }
      return json({ linked: true }, 201);
    }
    throw new HttpError(405, 'Method not allowed.');
  }
  if (path !== '/api/payments') return null;
  if (!keyed.STRIPE_KEY) throw new HttpError(503, 'Payments are not configured. Contact Taurus K9.');
  if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT l.stripe_customer_id AS customer FROM stripe_customer_links l
     JOIN memberships m ON m.household_id = l.household_id WHERE m.user_id = ? LIMIT 5`
  ).bind(identity.id).all<{ customer: string }>();
  if (!results.length) return json({ linked: false, invoices: [], limit: 50 });
  const invoices: StripeInvoice[] = [];
  for (const row of results) invoices.push(...await stripeInvoices(keyed, row.customer));
  const visible = invoices.filter(invoice => invoice.status !== 'draft' && invoice.status !== 'void')
    .sort((left, right) => right.created - left.created).map(present);
  return json({ linked: true, invoices: visible, limit: 50 });
}
