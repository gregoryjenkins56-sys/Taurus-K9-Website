import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json } from './http.ts';
import { youtubeId } from './youtube.ts';

type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;
const identifier = /^[A-Za-z0-9_-]{1,80}$/;

function unavailable(error: unknown): never {
  if (String(error).includes('no such table')) throw new HttpError(503, 'Training videos are not set up yet.');
  throw error;
}

function cleanTitle(value: unknown) {
  if (typeof value !== 'string') throw new HttpError(400, 'Enter a title for the video.');
  const title = value.trim();
  const bad = (char: string) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  };
  if (!title || title.length > 120 || Array.from(title).some(bad)) {
    throw new HttpError(400, 'Enter a title of 1 to 120 characters on one line.');
  }
  return title;
}

export async function dogVideoRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  if (path === '/api/admin/dog-videos') {
    requireStaff(identity, true);
    if (request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare(
          `SELECT v.id, v.title, v.youtube_id AS youtubeId, v.created_at AS createdAt, d.name AS dogName, h.contact_name AS contactName
           FROM dog_videos v JOIN dogs d ON d.id = v.dog_id JOIN households h ON h.id = d.household_id
           WHERE v.removed_at IS NULL ORDER BY v.created_at DESC, v.id LIMIT 20`
        ).all();
        return json({ videos: results, limit: 20 });
      } catch (error) {
        return unavailable(error);
      }
    }
    if (request.method === 'POST') {
      const data = await input(request, ['dogId', 'title', 'url'], 2048);
      const dogId = typeof data.dogId === 'string' && identifier.test(data.dogId) ? data.dogId : '';
      if (!dogId) throw new HttpError(400, 'Choose a dog.');
      const title = cleanTitle(data.title);
      const videoId = youtubeId(data.url);
      if (!videoId) throw new HttpError(400, 'Paste a full YouTube link, such as https://youtu.be/ followed by the video ID.');
      if (!await env.DB.prepare('SELECT id FROM dogs WHERE id = ?').bind(dogId).first()) throw new HttpError(404, 'Dog not found.');
      const id = crypto.randomUUID();
      try {
        await env.DB.batch([
          env.DB.prepare('INSERT INTO dog_videos(id, dog_id, author_id, title, youtube_id) VALUES (?, ?, ?, ?, ?)')
            .bind(id, dogId, identity.id, title, videoId),
          env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
            .bind(crypto.randomUUID(), identity.id, 'dog.video_added', id)
        ]);
      } catch (error) {
        return unavailable(error);
      }
      return json({ id }, 201);
    }
    throw new HttpError(405, 'Method not allowed.');
  }
  const removeMatch = path.match(/^\/api\/admin\/dog-videos\/([A-Za-z0-9_-]{1,80})$/);
  if (removeMatch) {
    requireStaff(identity, true);
    if (request.method !== 'DELETE') throw new HttpError(405, 'Method not allowed.');
    const id = removeMatch[1];
    try {
      if (!await env.DB.prepare('SELECT id FROM dog_videos WHERE id = ? AND removed_at IS NULL').bind(id).first()) {
        throw new HttpError(404, 'Video not found.');
      }
      await env.DB.batch([
        env.DB.prepare("UPDATE dog_videos SET removed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND removed_at IS NULL").bind(id),
        env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
          .bind(crypto.randomUUID(), identity.id, 'dog.video_removed', id)
      ]);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return unavailable(error);
    }
    return json({ removed: true });
  }
  if (path === '/api/dog-videos') {
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    try {
      const { results } = await env.DB.prepare(
        `SELECT v.id, v.dog_id AS dogId, d.name AS dogName, v.title, v.youtube_id AS youtubeId, v.created_at AS createdAt
         FROM dog_videos v JOIN dogs d ON d.id = v.dog_id
         JOIN memberships m ON m.household_id = d.household_id
         WHERE m.user_id = ? AND v.removed_at IS NULL ORDER BY v.created_at DESC, v.id LIMIT 100`
      ).bind(identity.id).all();
      return json({ videos: results, limit: 100 });
    } catch (error) {
      return unavailable(error);
    }
  }
  return null;
}
