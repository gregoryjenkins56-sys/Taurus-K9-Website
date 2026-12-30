import type { Env } from './auth.ts';

export interface PrefillDog { name: string; breed: string }
export interface PrefillOffer { name: string; phone: string; city: string; dogs: PrefillDog[] }

interface Contact { id?: string; properties?: Record<string, unknown> }
interface Deal { properties?: Record<string, unknown> }

const hubspotApi = 'https://api.hubapi.com';
const deadlineMs = 8000;

// Read-only lookups. Off unless the flag is set and a HubSpot token exists.
export function prefillEnabled(env: Env) {
  return env.HUBSPOT_PREFILL_ENABLED === 'true' && !!env.HUBSPOT_ACCESS_TOKEN?.trim();
}

function clean(value: unknown, max: number) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('').trim();
}

// HubSpot often holds ALL CAPS values; show them in normal capitalization.
function tidyCase(value: string) {
  if (value.length < 3 || value !== value.toUpperCase() || value === value.toLowerCase()) return value;
  return value.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, part => part.toUpperCase());
}

function cleanPhone(value: unknown) {
  const text = clean(value, 40);
  const digits = text.replace(/\D/g, '');
  return digits.length === 10 || (digits.length === 11 && digits.startsWith('1')) ? text : '';
}

async function hubspotPost(env: Env, path: string, body: unknown, signal: AbortSignal) {
  const response = await fetch(`${hubspotApi}${path}`, {
    method: 'POST',
    headers: { authorization: ['Bearer', env.HUBSPOT_ACCESS_TOKEN?.trim()].join(' '), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal
  });
  // Never keep provider bodies or headers: they can contain client details.
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`hubspot_http_${response.status}`);
  }
  return await response.json() as Record<string, unknown>;
}

export async function lookupOffer(env: Env, email: string): Promise<PrefillOffer | null> {
  const signal = AbortSignal.timeout(deadlineMs);
  const found = await hubspotPost(env, '/crm/v3/objects/contacts/search', {
    filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email.trim().toLowerCase() }] }],
    properties: ['firstname', 'lastname', 'phone', 'city'],
    limit: 2
  }, signal) as { results?: Contact[] };
  const contacts = found.results ?? [];
  const contact = contacts[0];
  if (contacts.length !== 1 || typeof contact.id !== 'string' || !/^\d{1,30}$/.test(contact.id)) return null;
  const props = contact.properties ?? {};
  if (/sample contact/i.test(clean(props.lastname, 120))) return null;
  const name = tidyCase(clean(`${clean(props.firstname, 60)} ${clean(props.lastname, 60)}`, 120));

  const links = await hubspotPost(env, '/crm/v4/associations/contacts/deals/batch/read', { inputs: [{ id: contact.id }] }, signal) as
    { results?: { to?: { toObjectId?: number | string }[] }[] };
  const dealIds = (links.results?.[0]?.to ?? []).map(item => String(item.toObjectId)).filter(id => /^\d{1,30}$/.test(id)).slice(0, 20);
  const dogs: PrefillDog[] = [];
  if (dealIds.length) {
    const deals = await hubspotPost(env, '/crm/v3/objects/deals/batch/read', {
      properties: ['dog_name', 'dog_breed_contract'],
      inputs: dealIds.map(id => ({ id }))
    }, signal) as { results?: Deal[] };
    const seen = new Set<string>();
    for (const deal of deals.results ?? []) {
      const dog = tidyCase(clean(deal.properties?.dog_name, 100));
      const key = dog.toLowerCase();
      if (!dog || seen.has(key) || dogs.length >= 5) continue;
      seen.add(key);
      dogs.push({ name: dog, breed: clean(deal.properties?.dog_breed_contract, 120) });
    }
  }
  const offer = { name, phone: cleanPhone(props.phone), city: tidyCase(clean(props.city, 120)), dogs };
  return offer.name || offer.phone || offer.city || offer.dogs.length ? offer : null;
}

// Called once per user at sign-in. Only a provider-verified email is ever used, the email is
// not stored, and any failure leaves no row so the next sign-in tries again. It never blocks sign-in.
export async function recordPrefillOffer(env: Env, userId: string, claims: { email?: unknown; email_verified?: unknown }) {
  try {
    if (!prefillEnabled(env) || claims.email_verified !== true || typeof claims.email !== 'string' || claims.email.length > 254) return;
    if (await env.DB.prepare('SELECT 1 AS found FROM hubspot_prefill_offers WHERE user_id = ?').bind(userId).first()) return;
    const offer = await lookupOffer(env, claims.email);
    await env.DB.prepare('INSERT INTO hubspot_prefill_offers(user_id, payload, status) VALUES (?, ?, ?) ON CONFLICT(user_id) DO NOTHING')
      .bind(userId, JSON.stringify(offer ?? {}), offer ? 'offered' : 'none').run();
  } catch (error) {
    console.error('hubspot_prefill_failed', { name: error instanceof Error ? error.name : 'UnknownError' });
  }
}
