import { api, ApiError, attempt, dateText, el, notice, signInLinks, table, wireLogout } from './common.js';
import { duplicatesView } from './duplicates.js';
import { paymentsSummaryBody } from './payments-summary.js';
import { websitePanel } from './site-requests.js';
import { billingPicker } from './billing-picker.js';

const main = document.getElementById('content');
const heading = document.getElementById('s-title');
const navBox = document.getElementById('s-nav');
const userChip = document.getElementById('s-user');
const clockChip = document.getElementById('s-clock');
const announce = document.getElementById('route-status');
const recordTypes = {
  VACCINATION: 'Vaccination record', RABIES: 'Rabies certificate', BORDETELLA: 'Bordetella (kennel cough)',
  HEARTWORM: 'Heartworm test', 'SPAY-NEUTER': 'Spay / neuter', MEDICAL: 'Medical history or medication', OTHER: 'Other'
};
const weekMs = 7 * 24 * 60 * 60 * 1000;
const dash = '\u2014';
const SVG = 'http://www.w3.org/2000/svg';
const iconPaths = {
  calendar: ['M8 2v4', 'M16 2v4', 'M3 10h18', 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'],
  users: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
  paw: ['M12 14c-2.5 0-5 1.8-5 4 0 1.5 1.2 2.5 2.7 2.5 1 0 1.5-.5 2.3-.5s1.3.5 2.3.5c1.5 0 2.7-1 2.7-2.5 0-2.2-2.5-4-5-4z', 'M5.5 12a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M9 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M15 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M18.5 12a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z'],
  clipboard: ['M9 2h6v4H9z', 'M7 4H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2', 'M8 12h8', 'M8 16h5'],
  plus: ['M12 5v14', 'M5 12h14'],
  card: ['M2 5h20v14H2z', 'M2 10h20'],
  link: ['M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7', 'M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7'],
  chat: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  chart: ['M4 20V10', 'M10 20V4', 'M16 20v-7', 'M22 20H2'],
  shield: ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z'],
  gear: ['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', 'M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3', 'M4.9 4.9L7 7', 'M17 17l2.1 2.1', 'M4.9 19.1L7 17', 'M17 7l2.1-2.1'],
  pencil: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z']
};
const navGroups = [
  [
    { path: '/today', label: 'Today', icon: 'calendar', roles: ['admin', 'reviewer'] },
    { path: '/clients', label: 'Clients & Households', icon: 'users', roles: ['admin'] },
    { path: '/dogs', label: 'Dogs in Program', icon: 'paw', roles: ['admin'] },
    { path: '/duplicates', label: 'Duplicates', icon: 'users', roles: ['admin'] },
    { path: '/training-log', label: 'Training Log', icon: 'clipboard', roles: ['admin'], soon: true },
    { path: '/schedule', label: 'Schedule', icon: 'calendar', roles: ['admin'], soon: true },
    { path: '/vet-records', label: 'Vet Records', icon: 'plus', roles: ['admin', 'reviewer'] }
  ],
  [{ path: '/billing-links', label: 'Billing Links', icon: 'link', roles: ['admin'] }],
  [
    { path: '/leads', label: 'Leads', icon: 'chat', roles: ['admin'] },
    { path: '/reports', label: 'Reports', icon: 'chart', roles: ['admin'], soon: true },
    { path: '/audit', label: 'Audit History', icon: 'shield', roles: ['admin'] },
    { path: '/settings', label: 'Settings', icon: 'gear', roles: ['admin'], soon: true }
  ]
];
const navItems = navGroups.flat();
let account;
let sequence = 0;

function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  const attrs = { viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
  for (const d of iconPaths[name]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const failed = result => result.error instanceof ApiError ? result.error.message : 'Could not be loaded.';
const pill = (text, tone) => el('span', { class: `s-pill s-pill-${tone}` }, text);
const tile = (name, tone, label, value, note) => el('div', { class: 's-tile' },
  el('span', { class: `s-tile-icon tone-${tone}` }, icon(name)),
  el('div', {}, el('span', { class: 's-tile-label' }, label), el('strong', {}, value), el('small', {}, note)));
const panel = (title, name, ...children) => el('section', { class: 's-panel' }, el('h2', {}, icon(name), title), ...children);
const linkedPanel = (title, name, href, linkText, ...children) => el('section', { class: 's-panel' },
  el('div', { class: 's-panel-head' }, el('h2', {}, icon(name), title), el('a', { href }, linkText)), ...children);

function opsTiles(ops) {
  if (!ops) return [tile('paw', 'gold', 'Dogs in board & train', dash, 'Admin only'), tile('chat', 'blue', 'Open leads', dash, 'Admin only')];
  if (ops.error) return [tile('paw', 'gold', 'Dogs in board & train', dash, 'Could not be loaded'), tile('chat', 'blue', 'Open leads', dash, 'Could not be loaded')];
  const { pipeline, leads } = ops.data;
  const dogs = pipeline.intake.length + pipeline.training.length + pipeline.ready.length;
  return [tile('paw', 'gold', 'Dogs in board & train', String(dogs), 'Live from HubSpot'),
    tile('chat', 'blue', 'Open leads', String(leads.length), 'Live from HubSpot')];
}

function todayTiles(admin, clients, links, vet, households, linked, ops) {
  const tiles = opsTiles(ops);
  if (admin) {
    tiles.push(clients.error || links.error ? tile('card', 'green', 'Households to link', dash, 'Could not be loaded')
      : tile('card', 'green', 'Households to link', String(households.filter(item => !linked.has(item.id)).length), 'Need a Stripe customer'));
  }
  tiles.push(vet.error ? tile('plus', 'purple', 'Vet records to review', dash, 'Could not be loaded')
    : tile('plus', 'purple', 'Vet records to review', String(vet.data.records.filter(record => Date.parse(record.uploadedAt) > Date.now() - weekMs).length), 'Uploaded this week'));
  return el('div', { class: 's-tiles' }, ...tiles);
}

const dealLine = deal => el('p', { class: 's-item' }, el('strong', {}, deal.name), ' ',
  el('small', {}, deal.updatedAt ? `${deal.stage} \u00b7 updated ${dateText(deal.updatedAt)}` : deal.stage));

function pipelinePanel(ops, full) {
  if (ops.error) return panel('Dog Pipeline', 'paw', notice(failed(ops)));
  const { pipeline, pipelineTruncated } = ops.data;
  const cap = full ? 100 : 6;
  const columns = [['Intake', 'intake'], ['In Training', 'training'], ['Ready for Handoff', 'ready']];
  return panel('Dog Pipeline', 'paw',
    el('div', { class: 's-columns' }, columns.map(([name, tone]) => {
      const deals = pipeline[tone];
      return el('div', { class: `s-column s-col-${tone}` },
        el('h3', {}, `${name} (${deals.length})`),
        deals.length ? deals.slice(0, cap).map(dealLine) : el('p', { class: 's-empty' }, 'No dogs here.'),
        deals.length > cap ? el('p', { class: 's-hint' }, `+${deals.length - cap} more`) : null);
    })),
    el('p', { class: 's-hint' }, pipelineTruncated ? 'Live from your HubSpot Training Delivery / Ops pipeline. Showing the 100 most recently updated deals.' : 'Live from your HubSpot Training Delivery / Ops pipeline.'));
}

function dailyUpdatePanel(dogsResult, updatesResult) {
  if (dogsResult.error) return panel('Quick daily update', 'pencil', notice(failed(dogsResult)));
  const dogs = dogsResult.data.dogs;
  if (!dogs.length) {
    return panel('Quick daily update', 'pencil', el('p', { class: 's-empty' }, 'No client dogs yet. Dogs appear here after a client adds them.'));
  }
  const dog = el('select', { required: '' }, el('option', { value: '' }, 'Choose a dog'),
    dogs.map(item => el('option', { value: item.id }, `${item.name} (${item.contactName})`)));
  const message = el('textarea', { rows: '3', maxlength: '1000', required: '' });
  const status = el('p', { class: 's-hint', role: 'status' });
  const button = el('button', { type: 'submit' }, 'Send to owner');
  const form = el('form', { class: 's-form', 'aria-label': 'Quick daily update' },
    el('label', {}, 'Dog', dog), el('label', {}, 'Update for owner', message), button);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!dog.value || !message.value.trim()) { status.textContent = 'Choose a dog and write an update first.'; return; }
    button.disabled = true;
    status.textContent = 'Sending...';
    try {
      await api('/api/admin/dog-updates', { method: 'POST', csrf: account.csrfToken, body: { dogId: dog.value, message: message.value } });
      message.value = '';
      status.textContent = 'Sent. The owner will see it on their dashboard.';
    } catch (error) {
      status.textContent = error instanceof ApiError ? error.message : 'Unable to send. Please try again.';
    } finally { button.disabled = false; }
  });
  const recent = updatesResult.error ? el('p', { class: 's-hint' }, failed(updatesResult))
    : updatesResult.data.updates.slice(0, 5).map(update => el('p', { class: 's-item' },
      el('strong', {}, `${update.dogName} (${update.contactName})`), ' ', el('small', {}, dateText(update.createdAt)), el('br'), update.message));
  return panel('Quick daily update', 'pencil', form, status, el('h3', {}, 'Recently sent'), recent);
}

function videoPanel(dogsResult, videosResult) {
  if (dogsResult.error) return panel('Training videos', 'link', notice(failed(dogsResult)));
  const dogs = dogsResult.data.dogs;
  if (!dogs.length) {
    return panel('Training videos', 'link', el('p', { class: 's-empty' }, 'No client dogs yet. Dogs appear here after a client adds them.'));
  }
  const dog = el('select', { required: '' }, el('option', { value: '' }, 'Choose a dog'),
    dogs.map(item => el('option', { value: item.id }, `${item.name} (${item.contactName})`)));
  const title = el('input', { type: 'text', maxlength: '120', required: '' });
  const link = el('input', { type: 'url', maxlength: '300', required: '', placeholder: 'https://youtu.be/...' });
  const status = el('p', { class: 's-hint', role: 'status' });
  const button = el('button', { type: 'submit' }, 'Add video');
  const form = el('form', { class: 's-form', 'aria-label': 'Add training video' },
    el('label', {}, 'Dog', dog), el('label', {}, 'Video title', title), el('label', {}, 'YouTube link (unlisted)', link), button);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!dog.value || !title.value.trim() || !link.value.trim()) { status.textContent = 'Choose a dog, enter a title and paste the YouTube link.'; return; }
    button.disabled = true;
    status.textContent = 'Adding...';
    try {
      await api('/api/admin/dog-videos', { method: 'POST', csrf: account.csrfToken, body: { dogId: dog.value, title: title.value, url: link.value } });
      title.value = '';
      link.value = '';
      status.textContent = 'Added. The owner will see it on their dashboard. Reload this page to see it in the list.';
    } catch (error) {
      status.textContent = error instanceof ApiError ? error.message : 'Unable to add. Please try again.';
    } finally { button.disabled = false; }
  });
  const recent = videosResult.error ? el('p', { class: 's-hint' }, failed(videosResult))
    : videosResult.data.videos.slice(0, 5).map(video => {
      const remove = el('button', { type: 'button' }, 'Remove');
      const row = el('p', { class: 's-item' }, el('strong', {}, `${video.dogName} (${video.contactName})`), ' ', el('small', {}, dateText(video.createdAt)), el('br'),
        el('a', { href: `https://youtu.be/${video.youtubeId}`, rel: 'noopener noreferrer', target: '_blank' }, video.title), ' ', remove);
      remove.addEventListener('click', async () => {
        if (!remove.dataset.armed) {
          remove.dataset.armed = '1';
          remove.textContent = 'Click again to remove';
          return;
        }
        remove.disabled = true;
        try {
          await api(`/api/admin/dog-videos/${encodeURIComponent(video.id)}`, { method: 'DELETE', csrf: account.csrfToken });
          row.remove();
        } catch (error) {
          remove.disabled = false;
          status.textContent = error instanceof ApiError ? error.message : 'Unable to remove. Please try again.';
        }
      });
      return row;
    });
  return panel('Training videos', 'link', form, status, el('h3', {}, 'Recently added'), recent);
}

function billingSnapshot(clients, links, households, linked) {
  const body = clients.error || links.error
    ? notice(clients.error ? failed(clients) : failed(links))
    : households.length ? table('Billing links', ['Household', 'Stripe customer', 'Status'], households.slice(0, 5).map(item => {
      const customer = links.data.links.find(link => link.householdId === item.id);
      return [item.contact_name, customer ? `${customer.stripeCustomerId.slice(0, 12)}\u2026` : dash,
        linked.has(item.id) ? pill('Linked', 'ok') : pill('Not linked', 'warn')];
    })) : notice('No client households yet.');
  return linkedPanel('Billing links', 'card', '#/billing-links', 'View all \u2192', body);
}

function leadsPanel(ops, full) {
  if (ops.error) return panel('Leads', 'chat', notice(failed(ops)));
  const { leads, leadsTruncated } = ops.data;
  const cap = full ? 100 : 6;
  return panel('Leads', 'chat',
    leads.length ? leads.slice(0, cap).map(dealLine) : el('p', { class: 's-empty' }, 'No open leads right now.'),
    leads.length > cap ? el('p', { class: 's-hint' }, `+${leads.length - cap} more`) : null,
    el('p', { class: 's-hint' }, leadsTruncated ? 'Live from HubSpot: New Inquiry, Contacted and Meeting Scheduled. Showing the 100 most recently updated.' : 'Live from HubSpot: New Inquiry, Contacted and Meeting Scheduled.'));
}

async function todayView() {
  const admin = account.user.role === 'admin';
  const [clients, links, vet, ops, dogsList, updates, videos] = await Promise.all([
    admin ? attempt(() => api('/api/admin/clients')) : null,
    admin ? attempt(() => api('/api/admin/stripe-links')) : null,
    attempt(() => api('/api/admin/vet-records')),
    admin ? attempt(() => api('/api/admin/operations')) : null,
    admin ? attempt(() => api('/api/admin/dogs')) : null,
    admin ? attempt(() => api('/api/admin/dog-updates')) : null,
    admin ? attempt(() => api('/api/admin/dog-videos')) : null
  ]);
  const households = clients && clients.data ? clients.data.clients : [];
  const linked = new Set(links && links.data ? links.data.links.map(link => link.householdId) : []);
  return [
    todayTiles(admin, clients, links, vet, households, linked, ops),
    admin ? el('div', { class: 's-grid' }, el('div', {}, pipelinePanel(ops, false)),
      el('div', {}, dailyUpdatePanel(dogsList, updates), videoPanel(dogsList, videos), panel('Website changes', 'gear', websitePanel(account.csrfToken)), billingSnapshot(clients, links, households, linked), leadsPanel(ops, false))) : notice('Dog pipeline and leads are available to administrators.')
  ];
}

async function dogsView() {
  return [pipelinePanel(await attempt(() => api('/api/admin/operations')), true)];
}

async function leadsView() {
  return [leadsPanel(await attempt(() => api('/api/admin/operations')), true)];
}

async function clientsView() {
  const result = await attempt(() => api('/api/admin/clients'));
  if (result.error) return [notice(failed(result))];
  const { clients } = result.data;
  return [notice('Showing up to 100 households. Clients create their own account and household when they first sign in.'),
    clients.length ? table('Client households', ['Contact name', 'Phone', 'City'], clients.map(row => [row.contact_name, row.phone || '', row.city || '']))
      : notice('No client households yet.')];
}

async function vetView() {
  const result = await attempt(() => api('/api/admin/vet-records'));
  if (result.error) return [notice(failed(result))];
  const { folder, records } = result.data;
  const latest = [...records].sort((left, right) => Date.parse(right.uploadedAt) - Date.parse(left.uploadedAt));
  return [notice(`Folder: ${folder}`),
    latest.length ? table('Vet records', ['Uploaded', 'Dog', 'Type', 'File'], latest.map(record => [
      dateText(record.uploadedAt), record.dog, recordTypes[record.type] || 'Other',
      record.scanned ? el('a', { href: `/api/admin/vet-records/${encodeURIComponent(record.id)}`, download: '' }, record.fileName) : `${record.fileName} (not virus scanned, download blocked)`
    ])) : notice('No vet records uploaded yet.')];
}

async function auditView() {
  const result = await attempt(() => api('/api/admin/audit'));
  if (result.error) return [notice(failed(result))];
  const { events } = result.data;
  return [notice('Showing up to 100 most recent events. No contact details or tokens are recorded in these events.'),
    events.length ? table('Administrative and account audit', ['Timestamp (UTC)', 'Actor ID', 'Action', 'Resource ID'],
      events.map(row => [row.created_at, row.actor_id, row.action, row.resource_id])) : notice('No audit events yet.')];
}

const digits = value => String(value || '').replace(/\D/g, '').slice(-10);
const sameText = (left, right) => !!left && !!right && left.trim().toLowerCase() === right.trim().toLowerCase();
const words = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean);

function suggestCustomer(household, customers) {
  const phone = digits(household.phone);
  const byPhone = phone.length === 10 ? customers.find(customer => digits(customer.phone) === phone) : null;
  if (byPhone) return { customer: byPhone, reason: 'phone' };
  const byName = customers.find(customer => sameText(customer.name, household.contactName));
  if (byName) return { customer: byName, reason: 'name' };
  const needed = words(household.contactName);
  const byDeal = needed.length > 1 ? customers.find(customer => customer.deals.some(deal => {
    const have = words(deal);
    return needed.every(word => have.includes(word));
  })) : null;
  return byDeal ? { customer: byDeal, reason: 'HubSpot deal name' } : null;
}

function billingRow(household, customers) {
  const suggestion = household.stripeCustomerId ? null : suggestCustomer(household, customers);
  const choice = el('select', { 'aria-label': `Stripe customer for ${household.contactName}` },
    el('option', { value: '' }, 'Choose a Stripe customer'),
    customers.map(customer => el('option', { value: customer.id },
      `${customer.name || 'No name'} (${customer.email || 'no email'})${customer.deals.length ? ` - Deals: ${customer.deals.join('; ')}` : ''}`)));
  choice.value = household.stripeCustomerId || (suggestion ? suggestion.customer.id : '');
  const status = el('span', { role: 'status' }, household.stripeCustomerId ? 'Linked' : suggestion ? `Suggested match (${suggestion.reason})` : 'Not linked');
  const button = el('button', { type: 'button' }, 'Save link');
  button.addEventListener('click', async () => {
    if (!choice.value) { status.textContent = 'Choose a customer first.'; return; }
    button.disabled = true;
    status.textContent = 'Saving...';
    try {
      await api('/api/admin/stripe-links', { method: 'POST', csrf: account.csrfToken, body: { householdId: household.id, stripeCustomerId: choice.value } });
      status.textContent = 'Linked';
    } catch (error) {
      status.textContent = error instanceof ApiError ? error.message : 'Unable to save. Please try again.';
    } finally { button.disabled = false; }
  });
  return [household.contactName, household.phone || '', household.city || '', choice, el('span', {}, status, ' ', button)];
}

async function billingView() {
  const [summary, result, picker] = await Promise.all([
    attempt(() => api('/api/admin/payments-summary')),
    attempt(() => api('/api/admin/billing-links')),
    billingPicker(account.csrfToken)
  ]);
  const summaryPanel = panel('Payments summary', 'card', ...paymentsSummaryBody(summary));
  const pickerPanel = panel('Create a draft invoice', 'card', picker);
  if (result.error) {
    const missingKey = result.error instanceof ApiError && result.error.status === 503;
    return missingKey ? [pickerPanel, notice('Add the STRIPE_KEY secret to turn on billing links.')] : [pickerPanel, summaryPanel, notice(failed(result))];
  }
  const { households, customers } = result.data;
  if (!households.length) return [pickerPanel, summaryPanel, notice('No client households yet.')];
  return [pickerPanel, summaryPanel, notice('Pick the Stripe customer for each household. Suggestions match on phone number, name or HubSpot deal name. Confirm each match before saving. Clients only see invoices for the customer linked here.'),
    table('Households', ['Household', 'Phone', 'City', 'Stripe customer', 'Status'], households.map(household => billingRow(household, customers)))];
}

const soonView = item => [el('section', { class: 's-panel' }, el('h2', {}, icon(item.icon), item.label),
  el('p', {}, 'This section turns on after your real client and dog data is imported.'),
  el('p', { class: 's-hint' }, 'Nothing here is sample data, so it stays empty until then.'))];

const views = { '/today': todayView, '/clients': clientsView, '/dogs': dogsView, '/duplicates': () => duplicatesView(() => account.csrfToken), '/leads': leadsView, '/vet-records': vetView, '/billing-links': billingView, '/audit': auditView };

function renderNav(role) {
  navBox.replaceChildren(...navGroups.map(group => group.filter(item => item.roles.includes(role)))
    .filter(group => group.length)
    .map(group => el('div', { class: 's-nav-group' }, group.map(item => el('a', { href: `#${item.path}` }, icon(item.icon), item.label)))));
}

async function render() {
  const current = ++sequence;
  const role = account.user.role;
  const requested = location.hash.slice(1) || '/today';
  const item = navItems.find(entry => entry.path === requested && entry.roles.includes(role)) || navItems[0];
  heading.textContent = item.path === '/today' ? `Today \u2014 ${new Date().toLocaleDateString('en-US', { weekday: 'long' })}` : item.label;
  document.title = `${item.label} | Taurus K9 Staff`;
  main.setAttribute('aria-busy', 'true');
  main.replaceChildren(el('p', { role: 'status' }, 'Loading...'));
  for (const anchor of navBox.querySelectorAll('a')) {
    if (anchor.getAttribute('href') === `#${item.path}`) anchor.setAttribute('aria-current', 'page');
    else anchor.removeAttribute('aria-current');
  }
  try {
    const body = item.soon ? soonView(item) : await views[item.path]();
    if (current !== sequence) return;
    main.replaceChildren(...body);
  } catch (error) {
    if (current !== sequence) return;
    main.replaceChildren(el('p', { role: 'alert' }, error instanceof ApiError ? error.message : 'This page is unavailable. Please try again later.'));
  } finally {
    if (current === sequence) {
      main.setAttribute('aria-busy', 'false');
      announce.textContent = `${item.label} loaded.`;
    }
  }
}

async function start() {
  try {
    account = await api('/api/me');
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    heading.textContent = signedOut ? 'Sign in required' : 'Staff tools unavailable';
    main.replaceChildren(signedOut ? signInLinks() : el('p', { role: 'alert' }, 'Staff tools are unavailable. Please try again later.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  const role = account.user.role;
  if (!role) {
    heading.textContent = 'Staff access required';
    main.replaceChildren(notice('This area is for Taurus K9 staff. Return to your client dashboard.'), el('a', { class: 'button', href: './' }, 'Client dashboard'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  userChip.textContent = account.user.name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join('') || 'ST';
  userChip.setAttribute('aria-label', `Signed in as ${account.user.name} (${role})`);
  clockChip.textContent = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  renderNav(role);
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  window.addEventListener('hashchange', render);
  await render();
}

start();
