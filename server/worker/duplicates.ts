import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json } from './http.ts';
import { dogFolder } from './records.ts';

// Tables that point at a dog. A dog with any of these rows is never removed. Tables that do not
// exist yet (for example before a migration is applied) count as empty; the database's own
// foreign keys still block anything not listed here, such as signed agreements.
const dependents = [
  ['enrollments', 'training enrollments'],
  ['dog_updates', 'daily updates'],
  ['dog_videos', 'training videos'],
  ['video_entitlements', 'video access records']
] as const;
const identifier = /^[A-Za-z0-9_-]{1,80}$/;
const LIMIT = 60;

interface DogRow {
  id: string; household_id: string; name: string; breed: string;
  birth_date: string | null; approximate_age: string; created_at: string; contact_name?: string;
}
interface Attached { counts: Record<string, number>; vet: number | null }

async function countsBy(env: Env, table: string, ids: string[]) {
  const counts = new Map<string, number>();
  try {
    for (let start = 0; start < ids.length; start += 50) {
      const chunk = ids.slice(start, start + 50);
      const { results } = await env.DB.prepare(
        `SELECT dog_id, COUNT(*) AS n FROM ${table} WHERE dog_id IN (${chunk.map(() => '?').join(',')}) GROUP BY dog_id`
      ).bind(...chunk).all<{ dog_id: string; n: number }>();
      for (const row of results) counts.set(row.dog_id, row.n);
    }
  } catch (error) {
    if (!String(error).includes('no such table')) throw error;
  }
  return counts;
}

// Vet files live in R2 and are tied to a dog only by metadata, so the database cannot see them.
async function vetCounts(env: Env, dogs: DogRow[]) {
  if (!env.VET_RECORDS) return null;
  const ids = new Set(dogs.map(dog => dog.id));
  const counts = new Map<string, number>();
  for (const prefix of new Set(dogs.map(dog => dogFolder(dog.name)))) {
    let cursor: string | undefined;
    do {
      const page = await env.VET_RECORDS.list({ prefix, cursor, include: ['customMetadata'] });
      for (const object of page.objects) {
        const id = object.customMetadata?.dogId;
        if (id && ids.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return counts;
}

async function attachments(env: Env, dogs: DogRow[]) {
  const ids = dogs.map(dog => dog.id);
  const vet = await vetCounts(env, dogs);
  const tables = new Map<string, Map<string, number>>();
  for (const [table] of dependents) tables.set(table, await countsBy(env, table, ids));
  const result = new Map<string, Attached>();
  for (const dog of dogs) {
    const counts: Record<string, number> = {};
    for (const [table] of dependents) counts[table] = tables.get(table)?.get(dog.id) ?? 0;
    result.set(dog.id, { counts, vet: vet ? vet.get(dog.id) ?? 0 : null });
  }
  return result;
}

function describe(attached: Attached) {
  const parts: string[] = dependents.filter(([table]) => attached.counts[table]).map(([table, label]) => `${attached.counts[table]} ${label}`);
  if (attached.vet) parts.push(`${attached.vet} vet ${attached.vet === 1 ? 'file' : 'files'}`);
  return parts;
}

const removable = (attached: Attached) => attached.vet !== null && describe(attached).length === 0;

export async function duplicateRoutes(request: Request, env: Env, path: string, identity: Identity): Promise<Response | null> {
  if (path === '/api/admin/duplicates') {
    requireStaff(identity, true);
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const { results } = await env.DB.prepare(
      `SELECT d.id, d.household_id, d.name, d.breed, d.birth_date, d.approximate_age, d.created_at, h.contact_name
       FROM dogs d JOIN households h ON h.id = d.household_id
       WHERE EXISTS (SELECT 1 FROM dogs o WHERE o.household_id = d.household_id
         AND lower(trim(o.name)) = lower(trim(d.name)) AND o.id != d.id)
       ORDER BY h.contact_name, d.household_id, lower(trim(d.name)), d.created_at, d.id LIMIT ${LIMIT}`
    ).all<DogRow>();
    const info = await attachments(env, results);
    const groups = new Map<string, { householdId: string; contactName: string; name: string; dogs: unknown[] }>();
    for (const dog of results) {
      const key = `${dog.household_id}|${dog.name.trim().toLowerCase()}`;
      const group = groups.get(key) ?? { householdId: dog.household_id, contactName: dog.contact_name ?? '', name: dog.name.trim(), dogs: [] };
      const attached = info.get(dog.id) as Attached;
      const parts = describe(attached);
      group.dogs.push({
        id: dog.id, name: dog.name, breed: dog.breed, birthDate: dog.birth_date, approximateAge: dog.approximate_age,
        createdAt: dog.created_at, attached: parts, deletable: removable(attached),
        reason: attached.vet === null ? 'Vet records could not be checked.' : parts.length ? `Has ${parts.join(', ')}.` : ''
      });
      groups.set(key, group);
    }
    return json({ groups: [...groups.values()].filter(group => group.dogs.length > 1), limit: LIMIT });
  }
  const match = path.match(/^\/api\/admin\/duplicates\/dogs\/([A-Za-z0-9_-]{1,80})$/);
  if (match && identifier.test(match[1])) {
    requireStaff(identity, true);
    if (request.method !== 'DELETE') throw new HttpError(405, 'Method not allowed.');
    const dog = await env.DB.prepare(
      'SELECT id, household_id, name, breed, birth_date, approximate_age, created_at FROM dogs WHERE id = ?'
    ).bind(match[1]).first<DogRow>();
    if (!dog) throw new HttpError(404, 'Dog not found.');
    const kept = await env.DB.prepare(
      'SELECT id FROM dogs WHERE household_id = ? AND lower(trim(name)) = lower(trim(?)) AND id != ? ORDER BY created_at, id LIMIT 1'
    ).bind(dog.household_id, dog.name, dog.id).first<{ id: string }>();
    if (!kept) throw new HttpError(409, 'This is the only dog with this name in the household, so it is not a duplicate.');
    const attached = (await attachments(env, [dog])).get(dog.id) as Attached;
    if (attached.vet === null) throw new HttpError(503, 'Vet records could not be checked, so nothing was removed.');
    if (!removable(attached)) throw new HttpError(409, 'This dog has records attached. Keep it and remove the other copy instead.');
    const snapshot = JSON.stringify({ dog: { id: dog.id, household_id: dog.household_id, name: dog.name, breed: dog.breed,
      birth_date: dog.birth_date, approximate_age: dog.approximate_age, created_at: dog.created_at }, keptDogId: kept.id });
    try {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO removed_duplicates(id, kind, resource_id, snapshot_json, removed_by) VALUES (?, ?, ?, ?, ?)')
          .bind(crypto.randomUUID(), 'dog', dog.id, snapshot, identity.id),
        env.DB.prepare('DELETE FROM dogs WHERE id = ?').bind(dog.id),
        env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
          .bind(crypto.randomUUID(), identity.id, 'duplicate.dog_removed', dog.id)
      ]);
    } catch (error) {
      const message = String(error);
      if (message.includes('FOREIGN KEY')) throw new HttpError(409, 'This dog has records attached. Keep it and remove the other copy instead.');
      if (message.includes('no such table')) throw new HttpError(503, 'Duplicate cleanup is not set up yet. Apply the latest database migration first.');
      throw error;
    }
    return json({ removed: true });
  }
  return null;
}
