import { api, ApiError, attempt, dateText, el, isStatus, money, notice, section, signInLinks, stat, table, wireLogout } from './common.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const statuses = { open: 'Payment due', paid: 'Paid', uncollectible: 'Past due' };
const catalog = ['Board & Train 6-8 Weeks', 'Board & Train 8 week off leash', 'Board & Train 8\u201312 Weeks', 'Training Deposit', 'Private Lessons'];
const allServices = 'All services';

// An invoice line may end with a dash and the dog's name, so match the service by its leading text.
const serviceOf = invoice => catalog.find(name => invoice.description === name || invoice.description.startsWith(`${name} `)) || invoice.description;

function action(invoice) {
  if (invoice.payUrl) return el('a', { class: 'button', href: invoice.payUrl, rel: 'noopener noreferrer' }, 'Pay now');
  if (invoice.receiptUrl) return el('a', { href: invoice.receiptUrl, rel: 'noopener noreferrer' }, 'View receipt');
  return '';
}

function invoiceRow(invoice) {
  return [
    dateText(invoice.createdAt), invoice.number || invoice.id, invoice.description,
    money(invoice.totalMinor, invoice.currency), invoice.dueAt ? dateText(invoice.dueAt) : '',
    statuses[invoice.status] || invoice.status, action(invoice)
  ];
}

const headers = ['Date', 'Invoice', 'Description', 'Amount', 'Due', 'Status', 'Action'];

function details(invoices) {
  if (!invoices.length) return [notice('No invoices for this service.')];
  const open = invoices.filter(invoice => invoice.status === 'open');
  const due = open.reduce((sum, invoice) => sum + invoice.amountDueMinor, 0);
  const paid = invoices.filter(invoice => invoice.status === 'paid');
  return [
    el('div', { class: 'stats' },
      stat('Balance due', money(due, open.length ? open[0].currency : invoices[0].currency), open.length ? `${open.length} open ${open.length === 1 ? 'invoice' : 'invoices'}` : 'Nothing due'),
      stat('Paid invoices', String(paid.length), paid.length ? 'Receipts are available below' : 'None yet')),
    open.length ? section('Payment due', table('Invoices that need payment', headers, open.map(invoiceRow))) : null,
    section('All invoices', table('All invoices', headers, invoices.map(invoiceRow)))
  ];
}

function body(result) {
  if (result.error) {
    return [notice(isStatus(result, 503)
      ? 'Online payments are not set up yet. Contact Taurus K9 to arrange payment.'
      : 'Your payments could not be loaded. Refresh to try again.')];
  }
  if (!result.data.linked) {
    return [notice('Your billing account is not linked yet. Contact Taurus K9 and we will connect it so your invoices appear here.')];
  }
  const invoices = result.data.invoices;
  if (!invoices.length) return [notice('No invoices yet. Invoices appear here once Taurus K9 sends them.')];
  const extra = [...new Set(invoices.map(serviceOf))].filter(name => !catalog.includes(name)).sort();
  const choice = el('select', { id: 'service-filter' }, el('option', { value: allServices }, allServices),
    [...catalog, ...extra].map(name => el('option', { value: name }, name)));
  const list = el('div', {});
  const show = () => list.replaceChildren(...details(choice.value === allServices ? invoices : invoices.filter(invoice => serviceOf(invoice) === choice.value)));
  choice.addEventListener('change', show);
  show();
  return [
    el('div', { class: 'service-filter' }, el('label', { for: 'service-filter' }, 'Service'), choice),
    list,
    el('p', { class: 'help' }, 'Payments are processed securely by Stripe on its own page. Taurus K9 never sees or stores your card details. Only invoices linked to your account are shown.')
  ];
}

async function start() {
  let account;
  try {
    account = await api('/api/me');
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    main.replaceChildren(el('h1', {}, signedOut ? 'Sign in required' : 'Payments unavailable'),
      signedOut ? signInLinks() : el('p', { role: 'alert' }, 'Payments are unavailable. Please try again later.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  if (account.user.role) {
    location.replace('/portal/staff.html');
    return;
  }
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  const result = await attempt(() => api('/api/payments'));
  main.replaceChildren(el('h1', {}, 'Payments'), ...body(result));
  main.setAttribute('aria-busy', 'false');
  announce.textContent = 'Payments loaded.';
}

start();
