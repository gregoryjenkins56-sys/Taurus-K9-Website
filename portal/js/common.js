export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
  }
  return node;
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', csrf, body, idempotencyKey, invoicePreview } = {}) {
  const headers = {};
  if (csrf) headers['x-csrf-token'] = csrf;
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  if (invoicePreview) headers['x-invoice-preview'] = invoicePreview;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, (data && data.error) || 'The request could not be completed.');
  return data;
}

export async function attempt(job) {
  try {
    return { data: await job(), error: null };
  } catch (error) {
    return { data: null, error };
  }
}

export const isStatus = (result, status) => result.error instanceof ApiError && result.error.status === status;
export const notice = (...children) => el('div', { class: 'notice' }, ...children);
export const card = (title, ...children) => el('section', { class: 'card' }, el('h2', {}, title), ...children);
export const section = (title, ...children) => el('section', { class: 'dash-section' }, el('h2', {}, title), ...children);
export const stat = (label, value, note) => el('div', { class: 'stat' }, el('span', {}, label), el('strong', {}, value), el('small', {}, note));

export function table(title, headers, rows) {
  return el('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': title },
    el('table', {}, el('caption', {}, title),
      el('thead', {}, el('tr', {}, headers.map(label => el('th', { scope: 'col' }, label)))),
      el('tbody', {}, rows.map(row => el('tr', {}, row.map(value => el('td', {}, value)))))));
}

export const money = (minor, currency = 'usd') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency).toUpperCase() }).format(minor / 100);

export function dateText(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

export function signInLinks() {
  return el('p', {},
    el('a', { href: '/api/auth/login', class: 'button' }, 'Sign in'), ' ',
    el('a', { href: '/api/auth/signup', class: 'button' }, 'Create a client account'));
}

export function wireLogout(button, getCsrf) {
  button.addEventListener('click', async () => {
    try {
      const data = await api('/api/auth/logout', { method: 'POST', csrf: getCsrf() });
      location.replace(data && typeof data.redirect === 'string' ? data.redirect : '/');
    } catch {
      button.textContent = 'Sign out failed. Try again.';
    }
  });
}
