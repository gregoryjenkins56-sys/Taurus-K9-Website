import { api, ApiError, attempt, dateText, el, notice, section, signInLinks, stat, table, wireLogout } from './common.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const recordTypes = {
  VACCINATION: 'Vaccination record', RABIES: 'Rabies certificate', BORDETELLA: 'Bordetella (kennel cough)',
  HEARTWORM: 'Heartworm test', 'SPAY-NEUTER': 'Spay / neuter', MEDICAL: 'Medical history or medication', OTHER: 'Other'
};
const weekMs = 7 * 24 * 60 * 60 * 1000;
const dash = '\u2014';
let account;

const failed = result => result.error instanceof ApiError ? result.error.message : 'Could not be loaded.';

function clientStats(clients, links) {
  if (clients.error) return [stat('Client households', dash, failed(clients))];
  const rows = [stat('Client households', String(clients.data.clients.length), 'Newest 100 shown')];
  if (links.error) return [...rows, stat('Stripe links', dash, failed(links))];
  const linked = new Set(links.data.links.map(link => link.householdId));
  const missing = clients.data.clients.filter(client => !linked.has(client.id)).length;
  return [...rows, stat('Need a Stripe link', String(missing), 'Households without billing')];
}

function vetStats(vet) {
  if (vet.error) return [stat('Vet records', dash, failed(vet))];
  const records = vet.data.records;
  const recent = records.filter(record => Date.parse(record.uploadedAt) > Date.now() - weekMs).length;
  const unscanned = records.filter(record => !record.scanned).length;
  return [stat('Vet records', String(records.length), `${recent} uploaded this week`), stat('Not virus scanned', String(unscanned), 'Downloads are blocked')];
}

function unlinkedTable(clients, links) {
  if (clients.error || links.error) return null;
  const linked = new Set(links.data.links.map(link => link.householdId));
  const missing = clients.data.clients.filter(client => !linked.has(client.id));
  if (!missing.length) return section('Billing links', notice('Every household shown has a Stripe link.'));
  return section('Households without a Stripe link',
    table(`Showing ${Math.min(10, missing.length)} of ${missing.length}`, ['Household', 'Phone', 'City', 'Action'],
      missing.slice(0, 10).map(client => [client.contact_name, client.phone || '', client.city || '', el('a', { href: '/portal/app.html#/admin/billing' }, 'Link in Billing links')])));
}

function vetTable(vet) {
  if (vet.error) return section('Latest vet records', notice(failed(vet)));
  const latest = [...vet.data.records].sort((left, right) => Date.parse(right.uploadedAt) - Date.parse(left.uploadedAt)).slice(0, 10);
  if (!latest.length) return section('Latest vet records', notice('No vet records uploaded yet.'));
  return section('Latest vet records', table('Most recent uploads', ['Uploaded', 'Dog', 'Type', 'File'], latest.map(record => [
    dateText(record.uploadedAt), record.dog, recordTypes[record.type] || 'Other',
    record.scanned ? el('a', { href: `/api/admin/vet-records/${encodeURIComponent(record.id)}`, download: '' }, record.fileName) : `${record.fileName} (not scanned)`
  ])));
}

function auditTable(audit) {
  if (audit.error) return section('Recent activity', notice(failed(audit)));
  const events = audit.data.events.slice(0, 10);
  if (!events.length) return section('Recent activity', notice('No audit events yet.'));
  return section('Recent activity', table('Latest audit events (UTC)', ['Timestamp', 'Action', 'Resource ID'],
    events.map(event => [event.created_at, event.action, event.resource_id])));
}

async function render() {
  const role = account.user.role;
  const heading = el('h1', {}, 'Staff tools');
  if (!role) {
    main.replaceChildren(heading, notice('Staff access is required. Return to your client dashboard.'), el('a', { class: 'button', href: './' }, 'My dashboard'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  const admin = role === 'admin';
  const [clients, links, audit, vet] = await Promise.all([
    admin ? attempt(() => api('/api/admin/clients')) : null,
    admin ? attempt(() => api('/api/admin/stripe-links')) : null,
    admin ? attempt(() => api('/api/admin/audit')) : null,
    attempt(() => api('/api/admin/vet-records'))
  ]);
  const shortcuts = [['/portal/app.html#/admin/vet-records', 'Client vet records'],
    ...(admin ? [['/portal/app.html#/admin/clients', 'Client directory'], ['/portal/app.html#/admin/billing', 'Billing links'], ['/portal/app.html#/admin/audit', 'Audit history']] : [])];
  main.replaceChildren(
    heading,
    el('p', { class: 'muted' }, `Signed in as ${account.user.name} (${role}).`),
    el('div', { class: 'stats' }, ...(admin ? clientStats(clients, links) : []), ...vetStats(vet)),
    admin ? unlinkedTable(clients, links) : null,
    vetTable(vet),
    admin ? auditTable(audit) : null,
    section('Staff shortcuts', el('div', { class: 'quick' }, shortcuts.map(([href, label]) => el('a', { class: 'button', href }, label)))));
  main.setAttribute('aria-busy', 'false');
  announce.textContent = 'Staff tools loaded.';
}

async function start() {
  try {
    account = await api('/api/me');
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    main.replaceChildren(el('h1', {}, signedOut ? 'Sign in required' : 'Staff tools unavailable'),
      signedOut ? signInLinks() : el('p', { role: 'alert' }, 'Staff tools are unavailable. Please try again later.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  document.getElementById('staff-link').hidden = !account.user.role;
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  await render();
}

start();
