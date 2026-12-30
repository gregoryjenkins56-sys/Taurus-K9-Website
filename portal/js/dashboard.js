import { api, ApiError, attempt, card, dateText, el, isStatus, money, notice, section, signInLinks, stat, table, wireLogout } from './common.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const picker = document.getElementById('household');
const pickerLabel = document.querySelector('label[for="household"]');
const invoiceStatuses = { open: 'Payment due', paid: 'Paid', uncollectible: 'Past due' };
const quickLinks = [
  ['/portal/account.html', 'Manage dogs'],
  ['/portal/records.html', 'Vet records'],
  ['/portal/agreement.html', 'My agreement'],
  ['/portal/payments.html', 'Invoices and payments'],
  ['/portal/account.html', 'Owner information']
];
let account;

function billingStat(result) {
  if (result.error) return stat('Balance due', '\u2014', isStatus(result, 503) ? 'Payments are not set up yet' : 'Could not be loaded');
  if (!result.data.linked) return stat('Balance due', '\u2014', 'Billing is not linked yet');
  const open = result.data.invoices.filter(invoice => invoice.status === 'open');
  const due = open.reduce((sum, invoice) => sum + invoice.amountDueMinor, 0);
  const note = open.length ? `${open.length} open ${open.length === 1 ? 'invoice' : 'invoices'}` : 'Nothing due';
  return stat('Balance due', money(due, open.length ? open[0].currency : 'usd'), note);
}

function agreementStat(result) {
  if (result.error) return stat('Agreements', '\u2014', isStatus(result, 503) ? 'Setup pending' : 'Could not be loaded');
  const count = result.data.agreements.length;
  return stat('Agreements', String(count), count ? 'Assigned to your account' : 'None assigned yet');
}

function recordsStat(results) {
  if (!results.length) return stat('Vet records', '0', 'Add a dog first');
  if (results.some(result => result.error)) return stat('Vet records', '\u2014', 'Could not be loaded');
  const total = results.reduce((sum, result) => sum + result.data.records.length, 0);
  return stat('Vet records', String(total), total ? 'On file for your dogs' : 'None uploaded yet');
}

function dogCard(dog, result) {
  const count = result.error ? null : result.data.records.length;
  const records = count === null ? 'Records could not be loaded.' : `${count} vet ${count === 1 ? 'record' : 'records'} on file`;
  return card(dog.name,
    el('p', {}, dog.breed || 'Breed not provided'),
    el('p', { class: 'muted' }, dog.birth_date ? `Birth date: ${dog.birth_date}` : `Approximate age: ${dog.approximate_age}`),
    el('p', {}, records));
}

function lines(message) {
  return message.split('\n').flatMap((line, index) => index ? [el('br'), line] : [line]);
}

function trainingSection(dogs, result) {
  if (!dogs.length) return null;
  if (result.error) {
    return section('Training status', notice(isStatus(result, 503)
      ? 'Training updates will appear here once they are turned on.'
      : 'Training updates could not be loaded. Refresh to try again.'));
  }
  const updates = result.data.updates;
  return section('Training status', el('div', { class: 'dash-grid' }, dogs.map(dog => {
    const mine = updates.filter(update => update.dogId === dog.id).slice(0, 3);
    return card(dog.name, mine.length
      ? mine.map(update => el('p', {}, el('small', { class: 'muted' }, dateText(update.createdAt)), el('br'), lines(update.message)))
      : el('p', { class: 'muted' }, 'No updates yet. Taurus K9 will post training updates here.'));
  })));
}

function invoiceSection(result) {
  if (result.error || !result.data.linked) return null;
  const invoices = result.data.invoices.slice(0, 5);
  if (!invoices.length) return section('Recent invoices', notice('No invoices yet. Invoices appear here once Taurus K9 sends them.'));
  return section('Recent invoices', table('Invoices', ['Date', 'Invoice', 'Description', 'Amount', 'Status', 'Action'], invoices.map(invoice => [
    dateText(invoice.createdAt), invoice.number || invoice.id, invoice.description, money(invoice.totalMinor, invoice.currency),
    invoiceStatuses[invoice.status] || invoice.status,
    invoice.payUrl ? el('a', { href: invoice.payUrl, rel: 'noopener noreferrer' }, 'Pay now')
      : invoice.receiptUrl ? el('a', { href: invoice.receiptUrl, rel: 'noopener noreferrer' }, 'View receipt') : ''
  ])), el('p', { class: 'help' }, 'Payments are processed securely by Stripe. Only invoices linked to your account are shown.'));
}

async function render() {
  main.setAttribute('aria-busy', 'true');
  const heading = el('h1', {}, `Welcome, ${account.user.name}`);
  const household = account.households.find(item => item.id === picker.value);
  if (!household) {
    main.replaceChildren(heading, notice('No household is assigned. Contact Taurus K9 to arrange access.'));
  } else {
    const dogsResult = await attempt(() => api(`/api/households/${household.id}/dogs`));
    const dogs = dogsResult.data ? dogsResult.data.dogs : [];
    const [payments, agreements, updates, ...recordResults] = await Promise.all([
      attempt(() => api('/api/payments')),
      attempt(() => api('/api/agreements')),
      attempt(() => api('/api/dog-updates')),
      ...dogs.map(dog => attempt(() => api(`/api/dogs/${dog.id}/records`)))
    ]);
    main.replaceChildren(
      heading,
      el('p', { class: 'muted' }, `Household: ${household.contact_name}`),
      el('div', { class: 'stats' }, stat('Dogs', String(dogs.length), dogs.length ? 'In your household' : 'Add your first dog'),
        recordsStat(recordResults), billingStat(payments), agreementStat(agreements)),
      dogsResult.error ? notice('Your dogs could not be loaded. Refresh to try again.') : null,
      section('My dogs', dogs.length
        ? el('div', { class: 'dash-grid' }, dogs.map((dog, index) => dogCard(dog, recordResults[index])))
        : notice('No dogs yet. Add your first dog from Owner information and dogs.')),
      trainingSection(dogs, updates),
      invoiceSection(payments),
      section('Quick links', el('div', { class: 'quick' }, quickLinks.map(([href, label]) => el('a', { class: 'button', href }, label)))));
  }
  main.setAttribute('aria-busy', 'false');
  announce.textContent = 'Dashboard loaded.';
}

async function start() {
  try {
    account = await api('/api/me');
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    main.replaceChildren(el('h1', {}, signedOut ? 'Sign in required' : 'Dashboard unavailable'),
      signedOut ? signInLinks() : el('p', { role: 'alert' }, 'The dashboard is unavailable. Please try again later.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  if (account.user.role) {
    location.replace('/portal/staff.html');
    return;
  }
  picker.replaceChildren(...account.households.map(item => el('option', { value: item.id }, item.contact_name)));
  picker.hidden = pickerLabel.hidden = account.households.length < 2;
  document.getElementById('staff-link').hidden = !account.user.role;
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  picker.addEventListener('change', render);
  await render();
}

start();
