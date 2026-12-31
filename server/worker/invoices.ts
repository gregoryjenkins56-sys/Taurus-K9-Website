import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json } from './http.ts';

type InvoiceEnv = Env & { STRIPE_KEY?: string };
type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
interface StripePrice {
  id: string; active: boolean; type: string; currency: string; unit_amount: number | null; billing_scheme: string;
  product: string | { id: string; name: string; active: boolean };
}
interface Deal {
  id: string;
  properties: { dealname?: string; dealstage?: string; pipeline?: string; dog_name?: string };
  associations?: { contacts?: { results?: { id: string | number }[] } };
}
interface Contact { id: string; properties: { firstname?: string; lastname?: string; email?: string; phone?: string } }
interface StripeInvoice {
  id: string; status: string; customer: string | null; customer_name?: string | null; total: number; currency: string;
  created: number; metadata?: Record<string, string> | null; lines?: { data?: { description?: string | null }[] };
}

const salesPipeline = 'default';
const leadStages = ['appointmentscheduled', 'qualifiedtobuy', 'presentationscheduled'];
const stageNames: Record<string, string> = {
  appointmentscheduled: 'New Inquiry', qualifiedtobuy: 'Contacted', presentationscheduled: 'Meeting Scheduled'
};
const source = 'taurus-portal';
const dash = '\u2014';
const idPattern = /^\d{1,20}$/;
const pricePattern = /^price_[A-Za-z0-9]{6,60}$/;
const requestPattern = /^[A-Za-z0-9-]{8,64}$/;
const invoicePattern = /^in_[A-Za-z0-9]{6,60}$/;

const audit = (env: Env, user: string, action: string, resource: string) =>
  env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
    .bind(crypto.randomUUID(), user, action, resource);

// Turns an unexpected failure into a message that names the step and the error type only (no keys, bodies or customer data).
async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error('invoice_step_failed', { step: label, name });
    throw new HttpError(502, `${label} could not be completed (${name}).`);
  }
}

async function hubspot<T>(env: InvoiceEnv, path: string, body?: unknown): Promise<T> {
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  if (!token) throw new HttpError(503, 'HubSpot is not connected. Add the HubSpot access token first.');
  const response = await fetch(`https://api.hubapi.com${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? { authorization: `Bearer ${token}` } : { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.error('hubspot_invoice_request_failed', { status: response.status });
    if (response.status === 404) throw new HttpError(404, 'That lead was not found in HubSpot.');
    if (response.status === 401 || response.status === 403) throw new HttpError(502, 'HubSpot did not allow reading leads or contacts. Check the HubSpot access token permissions.');
    throw new HttpError(502, 'HubSpot could not be reached. Please try again later.');
  }
  return await response.json() as T;
}

async function stripe<T>(env: InvoiceEnv, method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string> = {}, idempotencyKey = ''): Promise<T> {
  const key = env.STRIPE_KEY?.trim();
  if (!key) throw new HttpError(503, 'Stripe is not connected. Add the Stripe key first.');
  const url = new URL(`https://api.stripe.com${path}`);
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  const init: RequestInit = { method, headers, signal: AbortSignal.timeout(10000) };
  if (method === 'GET') url.search = new URLSearchParams(params).toString();
  if (method === 'POST') {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(params).toString();
  }
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const response = await fetch(url, init);
  if (!response.ok) {
    await response.body?.cancel();
    console.error('stripe_invoice_request_failed', { status: response.status, method });
    if (response.status === 401 || response.status === 403) throw new HttpError(502, 'Stripe did not allow this. The Stripe key may need permission to create customers and invoices.');
    if (response.status === 404) throw new HttpError(404, 'Stripe could not find that record.');
    throw new HttpError(502, 'Stripe could not complete that request. Please try again later.');
  }
  return await response.json() as T;
}

const usable = (price: StripePrice) => price.active && price.type === 'one_time' && price.currency === 'usd' &&
  price.billing_scheme === 'per_unit' && typeof price.unit_amount === 'number' && price.unit_amount > 0 &&
  typeof price.product === 'object' && price.product.active;

function products(prices: StripePrice[]) {
  const list: { priceId: string; productId: string; name: string; amountMinor: number; currency: string }[] = [];
  for (const price of prices) {
    if (!usable(price) || typeof price.product !== 'object' || price.unit_amount === null) continue;
    list.push({ priceId: price.id, productId: price.product.id, name: price.product.name, amountMinor: price.unit_amount, currency: price.currency });
  }
  return list.sort((left, right) => left.name.localeCompare(right.name) || left.amountMinor - right.amountMinor);
}

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// HubSpot products are only compared by name so staff can see which still need a Stripe price. Any failure just skips the note.
async function hubspotOnlyProducts(env: InvoiceEnv, stripeNames: string[]) {
  try {
    const found = await hubspot<{ results?: { properties: { name?: string } }[] }>(env, '/crm/v3/objects/products?limit=100&properties=name');
    const have = new Set(stripeNames.map(slug));
    const names = (found.results ?? []).map(item => (item.properties.name ?? '').trim()).filter(name => name && !have.has(slug(name)));
    return { checked: true, names: names.slice(0, 100) };
  } catch {
    return { checked: false, names: [] as string[] };
  }
}

async function contactsFor(env: InvoiceEnv, dealIds: string[]) {
  const links = await hubspot<{ results?: { from: { id: string | number }; to?: { toObjectId: string | number }[] }[] }>(
    env, '/crm/v4/associations/deals/contacts/batch/read', { inputs: dealIds.map(id => ({ id })) });
  const firstContact = new Map<string, string>();
  for (const link of links.results ?? []) {
    const target = link.to?.[0];
    if (target) firstContact.set(String(link.from.id), String(target.toObjectId));
  }
  const contactIds = [...new Set(firstContact.values())];
  const contacts = new Map<string, Contact>();
  if (contactIds.length) {
    const batch = await hubspot<{ results?: Contact[] }>(env, '/crm/v3/objects/contacts/batch/read', {
      properties: ['firstname', 'lastname', 'email', 'phone'], inputs: contactIds.map(id => ({ id }))
    });
    for (const contact of batch.results ?? []) contacts.set(String(contact.id), contact);
  }
  const byDeal = new Map<string, Contact>();
  for (const [deal, contact] of firstContact) {
    const found = contacts.get(contact);
    if (found) byDeal.set(deal, found);
  }
  return byDeal;
}

async function leads(env: InvoiceEnv) {
  const search = await hubspot<{ results?: Deal[]; total?: number }>(env, '/crm/v3/objects/deals/search', {
    filterGroups: [{ filters: [
      { propertyName: 'pipeline', operator: 'EQ', value: salesPipeline },
      { propertyName: 'dealstage', operator: 'IN', values: leadStages }
    ] }],
    properties: ['dealname', 'dealstage', 'dog_name'],
    sorts: [{ propertyName: 'hs_lastmodifieddate', direction: 'DESCENDING' }],
    limit: 100
  });
  const deals = search.results ?? [];
  const contacts = deals.length ? await contactsFor(env, deals.map(deal => String(deal.id))) : new Map<string, Contact>();
  const list = deals.map(deal => {
    const contact = contacts.get(String(deal.id));
    const email = (contact?.properties.email ?? '').trim();
    const owner = [contact?.properties.firstname, contact?.properties.lastname].filter(Boolean).join(' ').trim() || email;
    const dogName = (deal.properties.dog_name ?? '').trim().slice(0, 60);
    return {
      dealId: String(deal.id), dealName: (deal.properties.dealname || 'Untitled deal').slice(0, 120),
      stage: stageNames[deal.properties.dealstage ?? ''] ?? 'Other', dogName, ownerName: owner.slice(0, 120),
      ownerEmail: email, ready: !!dogName && !!email
    };
  });
  return { leads: list, leadsTruncated: (search.total ?? deals.length) > deals.length };
}

async function options(env: InvoiceEnv) {
  const [found, prices] = await Promise.all([
    step('HubSpot leads', () => leads(env)),
    step('Stripe prices', () => stripe<{ data?: StripePrice[] }>(env, 'GET', '/v1/prices', { active: 'true', type: 'one_time', currency: 'usd', limit: '100', 'expand[]': 'data.product' }))
  ]);
  const list = products(prices.data ?? []);
  const scan = await hubspotOnlyProducts(env, list.map(item => item.name));
  return { ...found, products: list, hubspotChecked: scan.checked, hubspotOnly: scan.names };
}

async function createDraft(env: InvoiceEnv, identity: Identity, data: Record<string, unknown>) {
  const dealId = typeof data.dealId === 'string' && idPattern.test(data.dealId) ? data.dealId : '';
  const priceId = typeof data.priceId === 'string' && pricePattern.test(data.priceId) ? data.priceId : '';
  const requestId = typeof data.requestId === 'string' && requestPattern.test(data.requestId) ? data.requestId : '';
  if (!dealId || !priceId || !requestId) throw new HttpError(400, 'Choose a lead and a service.');
  const deal = await step('HubSpot deal', () => hubspot<Deal>(env, `/crm/v3/objects/deals/${dealId}?properties=dealname,dealstage,pipeline,dog_name&associations=contacts`));
  if (deal.properties.pipeline !== salesPipeline || !leadStages.includes(deal.properties.dealstage ?? '')) {
    throw new HttpError(409, 'That deal is no longer an open lead.');
  }
  const dogName = (deal.properties.dog_name ?? '').trim().slice(0, 60);
  if (!dogName) throw new HttpError(409, "Add the dog's name to this deal in HubSpot first.");
  const contactId = String(deal.associations?.contacts?.results?.[0]?.id ?? '');
  if (!idPattern.test(contactId)) throw new HttpError(409, 'This deal has no contact in HubSpot.');
  const contact = await step('HubSpot contact', () => hubspot<Contact>(env, `/crm/v3/objects/contacts/${contactId}?properties=firstname,lastname,email,phone`));
  const email = (contact.properties.email ?? '').trim().toLowerCase();
  if (!email) throw new HttpError(409, "Add the owner's email to the HubSpot contact first.");
  const ownerName = ([contact.properties.firstname, contact.properties.lastname].filter(Boolean).join(' ').trim() || email).slice(0, 120);
  const price = await step('Stripe price', () => stripe<StripePrice>(env, 'GET', `/v1/prices/${priceId}`, { 'expand[]': 'product' }));
  if (!usable(price) || typeof price.product !== 'object' || price.unit_amount === null) {
    throw new HttpError(409, 'That service is not available in Stripe any more.');
  }
  const productName = price.product.name;
  const existing = await step('Stripe customer lookup', () => stripe<{ data?: { id: string }[] }>(env, 'GET', '/v1/customers', { email, limit: '1' }));
  let customerId = existing.data?.[0]?.id ?? '';
  let createdCustomer = false;
  if (!customerId) {
    const params: Record<string, string> = { email, name: ownerName, 'metadata[source]': source, 'metadata[hubspot_contact_id]': contactId };
    const phone = (contact.properties.phone ?? '').trim();
    if (phone) params.phone = phone;
    customerId = (await step('Stripe customer creation', () => stripe<{ id: string }>(env, 'POST', '/v1/customers', params, `tk9-customer-${contactId}`))).id;
    createdCustomer = true;
  }
  const invoice = await step('Stripe invoice', () => stripe<{ id: string }>(env, 'POST', '/v1/invoices', {
    customer: customerId, collection_method: 'send_invoice', days_until_due: '30', auto_advance: 'false',
    pending_invoice_items_behavior: 'exclude', 'metadata[source]': source, 'metadata[dog]': dogName,
    'metadata[hubspot_deal_id]': dealId, 'metadata[created_by]': identity.id
  }, `tk9-invoice-${requestId}`));
  try {
    await step('Stripe invoice line', () => stripe(env, 'POST', '/v1/invoiceitems', {
      customer: customerId, invoice: invoice.id, price: priceId, description: `${productName} ${dash} ${dogName}`, 'metadata[dog]': dogName
    }, `tk9-item-${requestId}`));
  } catch (error) {
    try {
      await stripe(env, 'DELETE', `/v1/invoices/${invoice.id}`);
    } catch {
      console.error('stripe_draft_cleanup_failed');
    }
    throw error;
  }
  const statements = [audit(env, identity.id, 'invoice.draft_created', invoice.id)];
  if (createdCustomer) statements.push(audit(env, identity.id, 'payments.customer_created', customerId));
  await env.DB.batch(statements);
  return {
    invoiceId: invoice.id, customerId, createdCustomer, productName, amountMinor: price.unit_amount, currency: price.currency,
    dogName, ownerName, dashboardUrl: `https://dashboard.stripe.com/invoices/${invoice.id}`
  };
}

async function drafts(env: InvoiceEnv) {
  const result = await step('Stripe drafts list', () => stripe<{ data?: StripeInvoice[] }>(env, 'GET', '/v1/invoices', { status: 'draft', limit: '50' }));
  const { results } = await step('Linked customers lookup', () => env.DB.prepare('SELECT stripe_customer_id AS customerId FROM stripe_customer_links LIMIT 500').all<{ customerId: string }>());
  const linked = new Set(results.map(row => row.customerId));
  return (result.data ?? []).filter(invoice => invoice.metadata?.source === source).map(invoice => ({
    id: invoice.id, customerName: invoice.customer_name ?? null, dogName: invoice.metadata?.dog ?? '',
    description: invoice.lines?.data?.[0]?.description ?? '', totalMinor: invoice.total, currency: invoice.currency,
    createdAt: new Date(invoice.created * 1000).toISOString(), linked: !!invoice.customer && linked.has(invoice.customer),
    dashboardUrl: `https://dashboard.stripe.com/invoices/${invoice.id}`
  }));
}

async function finalize(env: InvoiceEnv, identity: Identity, data: Record<string, unknown>) {
  const id = typeof data.invoiceId === 'string' && invoicePattern.test(data.invoiceId) ? data.invoiceId : '';
  if (!id) throw new HttpError(400, 'Choose a draft invoice.');
  const invoice = await step('Stripe invoice lookup', () => stripe<StripeInvoice>(env, 'GET', `/v1/invoices/${id}`));
  if (invoice.metadata?.source !== source) throw new HttpError(409, 'Only drafts created here can be finalized here. Finalize other invoices in Stripe.');
  if (invoice.status !== 'draft') throw new HttpError(409, 'This invoice is not a draft any more.');
  const done = await step('Stripe finalize', () => stripe<{ id: string; status: string }>(env, 'POST', `/v1/invoices/${id}/finalize`, { auto_advance: 'false' }));
  await audit(env, identity.id, 'invoice.finalized', id).run();
  const link = invoice.customer
    ? await env.DB.prepare('SELECT household_id FROM stripe_customer_links WHERE stripe_customer_id = ?').bind(invoice.customer).first()
    : null;
  return { invoiceId: done.id, status: done.status, linked: !!link };
}

export async function invoiceRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  const reading = path === '/api/admin/invoice-options' || path === '/api/admin/draft-invoices';
  const writing = path === '/api/admin/invoices' || path === '/api/admin/draft-invoices/finalize';
  if (!reading && !writing) return null;
  requireStaff(identity, true);
  const keyed = env as InvoiceEnv;
  if (!keyed.STRIPE_KEY?.trim()) throw new HttpError(503, 'Stripe is not connected. Add the Stripe key first.');
  if (request.method !== (reading ? 'GET' : 'POST')) throw new HttpError(405, 'Method not allowed.');
  if (path === '/api/admin/invoice-options') return json(await options(keyed));
  if (path === '/api/admin/draft-invoices') return json({ drafts: await drafts(keyed) });
  if (path === '/api/admin/invoices') return json(await createDraft(keyed, identity, await input(request, ['dealId', 'priceId', 'requestId'])), 201);
  return json(await finalize(keyed, identity, await input(request, ['invoiceId'])));
}
