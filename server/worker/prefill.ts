import { HttpError } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json } from './http.ts';

type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
const identifier = /^[A-Za-z0-9_-]{1,80}$/;

interface OfferRow { payload: string; status: string }

function parse(payload: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(payload);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const str = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';

export async function prefillRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  if (path === '/api/prefill') {
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    try {
      const row = await env.DB.prepare(
        "SELECT payload, status FROM hubspot_prefill_offers WHERE user_id = ? AND status IN ('offered', 'accepted')"
      ).bind(identity.id).first<OfferRow>();
      if (!row) return json({ offer: null });
      const offer = parse(row.payload);
      const dogs = Array.isArray(offer.dogs) ? offer.dogs.slice(0, 5).map(dog => {
        const item = (dog && typeof dog === 'object' ? dog : {}) as Record<string, unknown>;
        return { name: str(item.name, 100), breed: str(item.breed, 120) };
      }).filter(dog => dog.name) : [];
      return json({
        offer: { name: str(offer.name, 120), phone: str(offer.phone, 40), city: str(offer.city, 120), dogs, detailsUsed: row.status === 'accepted' }
      });
    } catch (error) {
      if (String(error).includes('no such table')) return json({ offer: null });
      throw error;
    }
  }
  if (path === '/api/prefill/accept') {
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const data = await input(request, ['householdId'], 1024);
    const householdId = typeof data.householdId === 'string' && identifier.test(data.householdId) ? data.householdId : '';
    if (!householdId) throw new HttpError(400, 'Choose a household.');
    if (!await env.DB.prepare('SELECT 1 AS found FROM memberships WHERE user_id = ? AND household_id = ?').bind(identity.id, householdId).first()) {
      throw new HttpError(404, 'Household not found.');
    }
    const row = await env.DB.prepare("SELECT payload, status FROM hubspot_prefill_offers WHERE user_id = ? AND status = 'offered'")
      .bind(identity.id).first<OfferRow>();
    if (!row) throw new HttpError(404, 'There are no details to use.');
    const offer = parse(row.payload);
    // The details came from HubSpot, so this update is not queued back to HubSpot.
    await env.DB.batch([
      env.DB.prepare('UPDATE households SET contact_name = COALESCE(?, contact_name), phone = COALESCE(?, phone), city = COALESCE(?, city) WHERE id = ?')
        .bind(str(offer.name, 120) || null, str(offer.phone, 40) || null, str(offer.city, 120) || null, householdId),
      env.DB.prepare("UPDATE hubspot_prefill_offers SET status = 'accepted' WHERE user_id = ? AND status = 'offered'").bind(identity.id),
      env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
        .bind(crypto.randomUUID(), identity.id, 'prefill.accepted', householdId)
    ]);
    return json({ accepted: true });
  }
  if (path === '/api/prefill/dismiss') {
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    await input(request, [], 64);
    await env.DB.batch([
      env.DB.prepare("UPDATE hubspot_prefill_offers SET status = 'dismissed', payload = '{}' WHERE user_id = ? AND status IN ('offered', 'accepted')")
        .bind(identity.id),
      env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
        .bind(crypto.randomUUID(), identity.id, 'prefill.dismissed', identity.id)
    ]);
    return json({ dismissed: true });
  }
  return null;
}
