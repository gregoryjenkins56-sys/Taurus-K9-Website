import { HttpError, requireStaff, hash } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json, text } from './http.ts';

type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
type BillingEnv = Env & { STRIPE_KEY?: string };
type Contact = { id: string; properties: Record<string, string | null> };
type Price = {
  id: string; active: boolean; type: string; currency: string; unit_amount: number | null;
  billing_scheme: string; product: string | { name: string; active: boolean };
};

const CONTACT_DOG_NAME_PROPERTY = 'dog_name';
const LEAD_STATUSES = ['NEW', 'OPEN', 'IN_PROGRESS', 'ATTEMPTED_TO_CONTACT', 'CONNECTED', 'OPEN_DEAL'];
const CONTACT_PROPERTIES = ['firstname', 'lastname', 'email', 'phone', 'hs_lead_status', 'stripe_customer_id'];
const contactIdPattern = /^\d{1,20}$/;
const priceIdPattern = /^price_[A-Za-z0-9]{6,60}$/;
const customerIdPattern = /^cus_[A-Za-z0-9]{6,60}$/;
const requestIdPattern = /^[A-Za-z0-9-]{8,64}$/;
const cache = new Map<string, { expires: number; leads: object[] }>();

async function cacheKey(env: BillingEnv) {
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  if (!token) throw new HttpError(503, 'HubSpot is not connected.');
  return hash(token);
}

async function hubspot<T>(env: BillingEnv, path: string, method = 'GET', body?: unknown, allowMissing = false): Promise<T | null> {
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  if (!token) throw new HttpError(503, 'HubSpot is not connected.');
  const response = await fetch(`https://api.hubapi.com${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (allowMissing && response.status === 404) return null;
    if (response.status === 404) throw new HttpError(404, 'HubSpot record not found.');
    throw new HttpError(502, 'HubSpot could not complete the request. Check its connection and permissions.');
  }
  return await response.json() as T;
}

async function stripe<T>(env: BillingEnv, method: 'GET' | 'POST', path: string, params: Record<string, string> = {}, key?: string): Promise<T> {
  const secret = env.STRIPE_KEY?.trim();
  if (!secret) throw new HttpError(503, 'Stripe is not connected.');
  const url = new URL(`https://api.stripe.com${path}`);
  const headers: Record<string, string> = { authorization: `Bearer ${secret}` };
  if (method === 'GET') url.search = new URLSearchParams(params).toString();
  else headers['content-type'] = 'application/x-www-form-urlencoded';
  if (key) headers['idempotency-key'] = key;
  const response = await fetch(url, {
    method, headers, body: method === 'POST' ? new URLSearchParams(params).toString() : undefined,
    redirect: 'error', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 403) throw new HttpError(403, 'Stripe key needs more permissions.');
    if (response.status === 404) throw new HttpError(404, 'Stripe record not found.');
    throw new HttpError(502, 'Stripe could not complete the request. Check its connection and permissions.');
  }
  return await response.json() as T;
}

async function contactProperties(env: BillingEnv) {
  const dog = await hubspot<unknown>(env, `/crm/v3/properties/contacts/${CONTACT_DOG_NAME_PROPERTY}`, 'GET', undefined, true);
  return dog ? [...CONTACT_PROPERTIES, CONTACT_DOG_NAME_PROPERTY] : CONTACT_PROPERTIES;
}

async function listLeads(env: BillingEnv) {
  const key = await cacheKey(env);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.leads;
  for (const [cachedKey, value] of cache) if (value.expires <= Date.now()) cache.delete(cachedKey);
  const properties = await contactProperties(env);
  const result = await hubspot<{ results: Contact[] }>(env, '/crm/v3/objects/contacts/search', 'POST', {
    filterGroups: [{ filters: [{ propertyName: 'hs_lead_status', operator: 'IN', values: LEAD_STATUSES }] }],
    properties, limit: 100
  });
  const leads = (result?.results ?? []).filter(contact => LEAD_STATUSES.includes(contact.properties.hs_lead_status ?? '')).map(contact => ({
    id: contact.id, firstname: contact.properties.firstname ?? '', lastname: contact.properties.lastname ?? '',
    email: contact.properties.email ?? '', phone: contact.properties.phone ?? '',
    hs_lead_status: contact.properties.hs_lead_status, stripe_customer_id: contact.properties.stripe_customer_id ?? '',
    dogName: contact.properties[CONTACT_DOG_NAME_PROPERTY] ?? ''
  }));
  if (cache.size >= 20) cache.delete(cache.keys().next().value!);
  cache.set(key, { expires: Date.now() + 60000, leads });
  return leads;
}

function service(price: Price) {
  if (!price.active || price.type !== 'one_time' || price.currency !== 'usd' || price.billing_scheme !== 'per_unit' ||
      typeof price.unit_amount !== 'number' || price.unit_amount < 0 ||
      typeof price.product !== 'object' || !price.product.active || !price.product.name) return null;
  return { priceId: price.id, name: price.product.name, amountMinor: price.unit_amount, currency: price.currency };
}

async function customerFor(env: BillingEnv, contact: Contact, email: string) {
  const id = (contact.properties.stripe_customer_id ?? '').trim();
  if (id) {
    if (!customerIdPattern.test(id)) throw new HttpError(409, 'The HubSpot Stripe customer ID is invalid.');
    return id;
  }
  const result = await stripe<{ data: { id: string; email: string | null; deleted?: boolean }[]; has_more: boolean }>(
    env, 'GET', '/v1/customers', { email, limit: '100' });
  const match = result.data.find(customer => !customer.deleted && customer.email === email);
  if (match) return match.id;
  if (result.has_more) throw new HttpError(409, 'Too many Stripe customers matched this email. Check Stripe before proceeding.');
  return '';
}

async function details(env: BillingEnv, data: Record<string, unknown>) {
  const contactId = typeof data.contactId === 'string' && contactIdPattern.test(data.contactId) ? data.contactId : '';
  const priceId = typeof data.priceId === 'string' && priceIdPattern.test(data.priceId) ? data.priceId : '';
  const dogName = text(data.dogName, 'dog name', 100);
  if (!contactId || !priceId) throw new HttpError(400, 'Choose a valid lead and service.');
  const [contact, price] = await Promise.all([
    hubspot<Contact>(env, `/crm/v3/objects/contacts/${contactId}?properties=${CONTACT_PROPERTIES.join(',')}`),
    stripe<Price>(env, 'GET', `/v1/prices/${priceId}`, { 'expand[]': 'product' })
  ]);
  if (!contact || !LEAD_STATUSES.includes(contact.properties.hs_lead_status ?? '')) throw new HttpError(409, 'That contact is no longer an eligible lead.');
  const email = (contact.properties.email ?? '').trim();
  const ownerName = [contact.properties.firstname, contact.properties.lastname].filter(Boolean).join(' ').trim();
  if (!ownerName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new HttpError(409, 'Add a valid owner name and email to the HubSpot contact.');
  const selected = service(price);
  if (!selected || selected.priceId !== priceId) throw new HttpError(409, 'That service is no longer available.');
  const customerId = await customerFor(env, contact, email);
  return { contactId, priceId, dogName, ownerName, email, service: selected, customerId };
}

const previewDigest = (info: Awaited<ReturnType<typeof details>>) => hash(JSON.stringify(info));

async function createDraft(env: BillingEnv, identity: Identity, data: Record<string, unknown>, requestId: string, preview: string) {
  if (data.confirmed !== true) throw new HttpError(400, 'Confirm the invoice details before creating a draft.');
  const info = await details(env, data);
  if (preview && preview !== await previewDigest(info)) throw new HttpError(409, 'Invoice details changed. Preview them again before creating a draft.');
  const operation = requestId || await hash(JSON.stringify([identity.id, info.contactId, info.priceId, info.dogName]));
  let customer = info.customerId;
  if (!customer) {
    const customerKey = await hash(JSON.stringify([info.contactId, info.email, info.ownerName]));
    customer = (await stripe<{ id: string }>(env, 'POST', '/v1/customers', {
      name: info.ownerName, email: info.email, 'metadata[hubspot_contact_id]': info.contactId
    }, `billing-customer-${customerKey}`)).id;
    try {
      await hubspot(env, `/crm/v3/objects/contacts/${info.contactId}`, 'PATCH', { properties: { stripe_customer_id: customer } });
    } catch {
      throw new HttpError(502, 'The Stripe customer was created, but HubSpot could not be updated. Check both systems before retrying.');
    }
  }
  let invoice: { id: string; status: string; livemode?: boolean };
  try {
    invoice = await stripe(env, 'POST', '/v1/invoices', {
      customer, collection_method: 'send_invoice', days_until_due: '30', auto_advance: 'false',
      pending_invoice_items_behavior: 'exclude', 'metadata[dog]': info.dogName,
      'metadata[hubspot_contact_id]': info.contactId, 'metadata[source]': 'taurus-portal'
    }, `billing-invoice-${operation}`);
  } catch (error) {
    const permission = error instanceof HttpError && error.status === 403;
    throw new HttpError(permission ? 403 : 502, `${permission ? 'Stripe key needs more permissions. ' : ''}The invoice may have been created. Check Stripe before retrying.`);
  }
  if (invoice.status !== 'draft') throw new HttpError(409, 'The invoice is no longer a draft. Check Stripe before retrying.');
  try {
    await stripe(env, 'POST', '/v1/invoiceitems', {
      customer, invoice: invoice.id, price: info.priceId, description: `${info.service.name} - ${info.dogName}`
    }, `billing-item-${operation}`);
    await env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
      .bind(crypto.randomUUID(), identity.id, 'invoice.draft_created', invoice.id).run();
    const note = `Draft Stripe invoice ${invoice.id} created for ${info.dogName}.`;
    const safeNote = note.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
    await hubspot(env, '/crm/v3/objects/notes', 'POST', {
      properties: { hs_timestamp: new Date().toISOString(), hs_note_body: safeNote },
      associations: [{ to: { id: info.contactId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] }]
    });
    await hubspot(env, `/crm/v3/objects/contacts/${info.contactId}`, 'PATCH', { properties: { hs_lead_status: 'OPEN_DEAL' } });
    cache.delete(await cacheKey(env));
  } catch (error) {
    const permission = error instanceof HttpError && error.status === 403;
    throw new HttpError(permission ? 403 : 502, `${permission ? 'Stripe key needs more permissions. ' : ''}Draft ${invoice.id} may have been created, but follow-up failed. Check Stripe and HubSpot before retrying.`);
  }
  return { invoiceId: invoice.id, dashboardUrl: `https://dashboard.stripe.com/${invoice.livemode === false ? 'test/' : ''}invoices/${invoice.id}` };
}

export async function billingPickerRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  const paths = ['/api/admin/billing/leads', '/api/admin/billing/services', '/api/admin/billing/invoice-preview', '/api/admin/billing/invoice-draft'];
  if (!paths.includes(path)) return null;
  requireStaff(identity, true);
  const reading = path.endsWith('/leads') || path.endsWith('/services');
  if (request.method !== (reading ? 'GET' : 'POST')) throw new HttpError(405, 'Method not allowed.');
  if (path.endsWith('/leads')) return json({ leads: await listLeads(env) });
  if (path.endsWith('/services')) {
    const services: NonNullable<ReturnType<typeof service>>[] = [];
    let after = '';
    do {
      const params: Record<string, string> = { active: 'true', type: 'one_time', currency: 'usd', limit: '100', 'expand[]': 'data.product' };
      if (after) params.starting_after = after;
      const result = await stripe<{ data: Price[]; has_more: boolean }>(env, 'GET', '/v1/prices', params);
      services.push(...result.data.map(service).filter(item => item !== null));
      const next = result.has_more ? result.data.at(-1)?.id : undefined;
      if (result.has_more && (!next || next === after)) throw new HttpError(502, 'Stripe returned an incomplete price list.');
      after = next ?? '';
    } while (after);
    return json({ services });
  }
  const data = await input(request, path.endsWith('/invoice-draft') ? ['contactId', 'priceId', 'dogName', 'confirmed'] : ['contactId', 'priceId', 'dogName']);
  if (path.endsWith('/invoice-preview')) {
    const info = await details(env, data);
    return json({ ownerName: info.ownerName, email: info.email, dogName: info.dogName, service: info.service, existingCustomer: !!info.customerId, previewDigest: await previewDigest(info) });
  }
  const requestId = request.headers.get('idempotency-key') ?? '';
  if (requestId && !requestIdPattern.test(requestId)) throw new HttpError(400, 'Invalid request identifier.');
  const preview = request.headers.get('x-invoice-preview') ?? '';
  if (preview && !/^[a-f0-9]{64}$/.test(preview)) throw new HttpError(400, 'Invalid invoice preview.');
  return json(await createDraft(env, identity, data, requestId, preview), 201);
}
