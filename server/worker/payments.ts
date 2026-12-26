import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';

type PaymentsEnv = Env & { STRIPE_KEY?: string };
type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
interface StripeInvoice {
  id: string; number: string | null; description: string | null; status: string; currency: string;
  total: number; amount_due: number; amount_paid: number; due_date: number | null; created: number;
  hosted_invoice_url: string | null; status_transitions?: { paid_at: number | null };
  lines?: { data?: { description?: string | null }[] };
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
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (!keyed.STRIPE_KEY) throw new HttpError(503, 'Payments are not configured. Add the Stripe key first.');
    const { results: households } = await env.DB.prepare(
      `SELECT h.id, h.contact_name AS contactName, h.phone, h.city, l.stripe_customer_id AS stripeCustomerId
       FROM households h LEFT JOIN stripe_customer_links l ON l.household_id = h.id
       ORDER BY h.created_at DESC, h.id LIMIT 200`
    ).all();
    return json({ households, customers: await stripeCustomers(keyed), limit: 200 });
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
  if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  if (!keyed.STRIPE_KEY) throw new HttpError(503, 'Payments are not configured. Contact Taurus K9.');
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
