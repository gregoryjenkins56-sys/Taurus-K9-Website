import { HttpError, rateLimit, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json } from './http.ts';
import { isClean, requireScanner, scanLimit, scannerKey } from './scan.ts';

// R2 has no real folders: the "/" separators in each key display as folders in the dashboard.
export const RECORDS_ROOT = 'CLIENT BOARD & TRAIN VET RECORDS';
export const MAX_RECORD_BYTES = 15 * 1024 * 1024;
const recordTypes = ['VACCINATION', 'RABIES', 'BORDETELLA', 'HEARTWORM', 'SPAY-NEUTER', 'MEDICAL', 'OTHER'];
const contentTypes: Record<string, string> = {
  pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', heic: 'image/heic'
};
type Dog = { id: string; name: string; household_id: string; contact_name: string };

function maxBytes(env: Env) { return Math.min(MAX_RECORD_BYTES, scanLimit(env)); }

function bucket(env: Env) {
  if (!env.VET_RECORDS) throw new HttpError(503, 'Veterinary uploads are not configured. Contact Taurus K9.');
  return env.VET_RECORDS;
}

function clean(value: string, fallback: string, max: number) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'")
    .replace(/[^A-Za-z0-9 '-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim() || fallback;
}

export function dogFolder(name: string) {
  return `${RECORDS_ROOT}/${clean(name, 'UNNAMED DOG', 60).toUpperCase()}/`;
}

// The file's leading bytes decide its type; the browser-supplied name and MIME type do not.
export function detectType(bytes: Uint8Array) {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (ascii(0, 5) === '%PDF-') return 'pdf';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte)) return 'png';
  if (ascii(4, 8) === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(ascii(8, 12))) return 'heic';
  return null;
}

async function readFile(request: Request, limit: number) {
  const tooLarge = () => new HttpError(413, `Each file must be ${Math.floor(limit / 100_000) / 10} MB or smaller.`);
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  if (!request.body) throw new HttpError(400, 'Choose a file to upload.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw tooLarge(); }
    chunks.push(value);
  }
  if (!size) throw new HttpError(400, 'This file is empty.');
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

async function ownedDog(env: Env, identity: Identity, id: string) {
  const dog = await env.DB.prepare(
    `SELECT d.id, d.name, d.household_id, h.contact_name FROM dogs d
     JOIN households h ON h.id = d.household_id
     JOIN memberships m ON m.household_id = d.household_id WHERE d.id = ? AND m.user_id = ?`
  ).bind(id, identity.id).first<Dog>();
  if (!dog) throw new HttpError(404, 'Dog not found.');
  return dog;
}

function describe(object: R2Object) {
  const meta = object.customMetadata || {};
  return {
    id: meta.recordId, dog: object.key.split('/')[1], type: meta.recordType,
    scanned: meta.scanStatus === 'clean', fileName: object.key.split('/').pop(), size: object.size, uploadedAt: object.uploaded.toISOString()
  };
}

async function listAll(env: Env, prefix: string) {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket(env).list({ prefix, cursor, include: ['customMetadata'] });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime());
}

// Dogs that share a name share a folder, so ownership is always decided by the stored dog ID.
async function dogRecords(env: Env, dog: Dog) {
  return (await listAll(env, dogFolder(dog.name))).filter(object => object.customMetadata?.dogId === dog.id);
}

function audit(env: Env, user: string, action: string, resource: string) {
  return env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
    .bind(crypto.randomUUID(), user, action, resource).run();
}

async function download(env: Env, identity: Identity, match: R2Object | undefined) {
  if (match && match.customMetadata?.scanStatus !== 'clean') throw new HttpError(409, 'This file has not been virus scanned and cannot be downloaded.');
  const object = match && await bucket(env).get(match.key);
  if (!object) throw new HttpError(404, 'Record not found.');
  await audit(env, identity.id, 'vet_record.downloaded', object.customMetadata?.recordId || 'unknown');
  return new Response(object.body, { headers: {
    'content-type': object.httpMetadata?.contentType || 'application/octet-stream',
    'content-length': String(object.size),
    'content-disposition': `attachment; filename="${object.key.split('/').pop()}"`
  } });
}

async function upload(request: Request, env: Env, identity: Identity, dog: Dog) {
  const store = bucket(env);
  await requireScanner(env);
  await rateLimit(request, env, `vet-upload:${identity.id}`, 40, 3600);
  const query = new URL(request.url).searchParams;
  const type = query.get('type') || '';
  if (!recordTypes.includes(type)) throw new HttpError(400, 'Choose a record type.');
  const bytes = await readFile(request, maxBytes(env));
  const extension = detectType(bytes);
  if (!extension) throw new HttpError(415, 'Upload a PDF, JPG, PNG or HEIC file.');
  if (!await isClean(env, bytes, extension)) {
    await audit(env, identity.id, 'vet_record.blocked_by_scan', dog.id);
    throw new HttpError(422, 'This file failed the virus scan and was not saved.');
  }
  const recordId = crypto.randomUUID();
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const lastName = clean(dog.contact_name.includes('@') ? '' : dog.contact_name, 'Client', 120).split(' ').pop();
  const original = clean((query.get('name') || '').slice(0, 255).replace(/\.[^.]*$/, ''), 'record', 60).replace(/[ ']+/g, '-');
  const key = `${dogFolder(dog.name)}${date}_${type}_${lastName}_${original}_${recordId.slice(0, 8)}.${extension}`;
  const stored = await store.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: contentTypes[extension] },
    customMetadata: { recordId, dogId: dog.id, householdId: dog.household_id, uploadedBy: identity.id, recordType: type,
      scanStatus: 'clean', scannedAt: new Date().toISOString(), scanner: 'cloudmersive' }
  });
  if (!stored) throw new HttpError(409, 'The file could not be saved. Please try again.');
  try { await audit(env, identity.id, 'vet_record.uploaded', recordId); }
  catch (error) { await store.delete(key); throw error; }
  return json({ record: { id: recordId, fileName: key.split('/').pop() } }, 201);
}

export async function recordRoutes(request: Request, env: Env, path: string, identity: Identity) {
  const client = path.match(/^\/api\/dogs\/([A-Za-z0-9_-]{1,80})\/records(?:\/([a-f0-9-]{36}))?$/);
  if (client) {
    const dog = await ownedDog(env, identity, client[1]);
    if (!client[2] && request.method === 'POST') return upload(request, env, identity, dog);
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const records = await dogRecords(env, dog);
    if (client[2]) return download(env, identity, records.find(object => object.customMetadata?.recordId === client[2]));
    return json({ records: records.map(describe), maxBytes: maxBytes(env), uploadsOpen: Boolean(await scannerKey(env)) });
  }
  const staff = path.match(/^\/api\/admin\/vet-records(?:\/([a-f0-9-]{36}))?$/);
  if (staff) {
    requireStaff(identity);
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const records = await listAll(env, `${RECORDS_ROOT}/`);
    if (staff[1]) return download(env, identity, records.find(object => object.customMetadata?.recordId === staff[1]));
    return json({ folder: RECORDS_ROOT, records: records.map(describe) });
  }
  return null;
}
