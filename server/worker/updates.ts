import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { duplicateRoutes } from './duplicates.ts';
import { json } from './http.ts';
import { prefillRoutes } from './prefill.ts';

type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
const identifier = /^[A-Za-z0-9_-]{1,80}$/;

function unavailable(error: unknown): never {
  if (String(error).includes('no such table')) throw new HttpError(503, 'Training updates are not set up yet.');
  throw error;
}

function clean(value: unknown) {
  const bad = (char: string) => {
    const code = char.charCodeAt(0);
    return (code < 32 && code !== 10) || code === 127;
  };
  if (typeof value !== 'string') throw new HttpError(400, 'Enter an update for the owner.');
  const message = value.replace(/\r\n/g, '\n').trim();
  if (!message || message.length > 1000 || Array.from(message).some(bad)) {
    throw new HttpError(400, 'Enter an update of 1 to 1000 characters.');
  }
  return message;
}

export async function updateRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  // HubSpot prefill offers and the staff duplicates page share this dispatcher so the main router stays unchanged.
  const prefillResponse = await prefillRoutes(request, env, path, identity, input);
  if (prefillResponse) return prefillResponse;
  const duplicateResponse = await duplicateRoutes(request, env, path, identity);
  if (duplicateResponse) return duplicateResponse;
  if (path === '/api/admin/dogs') {
    requireStaff(identity, true);
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const { results } = await env.DB.prepare(
      `SELECT d.id, d.name, h.contact_name AS contactName FROM dogs d
       JOIN households h ON h.id = d.household_id ORDER BY h.contact_name, d.name LIMIT 500`
    ).all();
    return json({ dogs: results, limit: 500 });
  }
  if (path === '/api/admin/dog-updates') {
    requireStaff(identity, true);
    if (request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare(
          `SELECT u.id, u.message, u.created_at AS createdAt, d.name AS dogName, h.contact_name AS contactName
           FROM dog_updates u JOIN dogs d ON d.id = u.dog_id JOIN households h ON h.id = d.household_id
           ORDER BY u.created_at DESC, u.id LIMIT 20`
        ).all();
        return json({ updates: results, limit: 20 });
      } catch (error) {
        return unavailable(error);
      }
    }
    if (request.method === 'POST') {
      const data = await input(request, ['dogId', 'message'], 4096);
      const dogId = typeof data.dogId === 'string' && identifier.test(data.dogId) ? data.dogId : '';
      if (!dogId) throw new HttpError(400, 'Choose a dog.');
      const message = clean(data.message);
      if (!await env.DB.prepare('SELECT id FROM dogs WHERE id = ?').bind(dogId).first()) throw new HttpError(404, 'Dog not found.');
      const id = crypto.randomUUID();
      try {
        await env.DB.batch([
          env.DB.prepare('INSERT INTO dog_updates(id, dog_id, author_id, message) VALUES (?, ?, ?, ?)').bind(id, dogId, identity.id, message),
          env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
            .bind(crypto.randomUUID(), identity.id, 'dog.update_posted', id)
        ]);
      } catch (error) {
        return unavailable(error);
      }
      return json({ id }, 201);
    }
    throw new HttpError(405, 'Method not allowed.');
  }
  if (path === '/api/dog-updates') {
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    try {
      const { results } = await env.DB.prepare(
        `SELECT u.id, u.dog_id AS dogId, d.name AS dogName, u.message, u.created_at AS createdAt
         FROM dog_updates u JOIN dogs d ON d.id = u.dog_id
         JOIN memberships m ON m.household_id = d.household_id
         WHERE m.user_id = ? ORDER BY u.created_at DESC, u.id LIMIT 100`
      ).bind(identity.id).all();
      return json({ updates: results, limit: 100 });
    } catch (error) {
      return unavailable(error);
    }
  }
  return null;
}
