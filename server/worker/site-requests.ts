import { HttpError, rateLimit, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';
import { json } from './http.ts';

type Input = (request: Request, allowed: string[], limit?: number) => Promise<Record<string, unknown>>;

const repo = 'gregoryjenkins56-sys/Taurus-K9-Website';
const copilot = 'copilot-swe-agent[bot]';
// The repository is public, so contact details must never reach an issue.
const email = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const phone = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}/;

function clean(value: unknown) {
  const bad = (char: string) => {
    const code = char.charCodeAt(0);
    return (code < 32 && code !== 10) || code === 127;
  };
  if (typeof value !== 'string') throw new HttpError(400, 'Type the website change you want.');
  const message = value.replace(/\r\n/g, '\n').trim();
  if (message.length < 10 || message.length > 2000 || Array.from(message).some(bad)) {
    throw new HttpError(400, 'Describe the change in 10 to 2000 characters.');
  }
  if (email.test(message) || phone.test(message)) {
    throw new HttpError(400, 'Remove email addresses and phone numbers. Requests are public on GitHub.');
  }
  return message;
}

function createIssue(token: string, payload: Record<string, unknown>) {
  return fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'taurus-k9-portal',
      'x-github-api-version': '2022-11-28'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000)
  });
}

export async function siteRequestRoutes(request: Request, env: Env, path: string, identity: Identity, input: Input): Promise<Response | null> {
  if (path !== '/api/admin/site-requests') return null;
  requireStaff(identity, true);
  if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const data = await input(request, ['message'], 8192);
  const message = clean(data.message);
  const token = env.GITHUB_REQUEST_TOKEN;
  if (!token) throw new HttpError(503, 'Sending to Copilot is not set up yet.');
  await rateLimit(request, env, `site-request:${identity.id}`, 5);

  // Quoting as code stops @mentions and links in the text from doing anything on GitHub.
  const fence = '`'.repeat(Math.max(3, ...(message.match(/`+/g) || []).map(run => run.length + 1)));
  const issue = {
    title: `Website request: ${message.split('\n')[0].slice(0, 80).replace(/@/g, '(at)')}`,
    body: `Requested from the Taurus K9 staff portal.\n\n${fence}text\n${message}\n${fence}`
  };
  let response: Response;
  try {
    response = await createIssue(token, { ...issue, assignees: [copilot], agent_assignment: { target_repo: repo, base_branch: 'main' } });
    // A token that may only write issues cannot assign Copilot; still save the request.
    if (response.status === 403 || response.status === 422) response = await createIssue(token, issue);
  } catch {
    throw new HttpError(502, 'GitHub did not answer. Check GitHub before sending again.');
  }
  if (response.status !== 201) throw new HttpError(502, 'GitHub did not accept the request. Ask the owner to check the GitHub token.');
  const created = await response.json() as { number: number; html_url: string; assignees?: { login: string }[] };
  const assigned = !!created.assignees?.some(user => user.login.toLowerCase().startsWith('copilot'));
  await env.DB.prepare('INSERT INTO audit_logs(id, actor_id, action, resource_id) VALUES (?, ?, ?, ?)')
    .bind(crypto.randomUUID(), identity.id, 'site.request_created', `issue-${Number(created.number)}`).run();
  return json({ number: created.number, url: created.html_url, assigned }, 201);
}
