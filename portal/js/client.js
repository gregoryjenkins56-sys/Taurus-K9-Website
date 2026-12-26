const main = document.getElementById('content');
const announcement = document.getElementById('route-status');
const householdSelect = document.getElementById('household');
let account;
let sequence = 0;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
const notice = message => el('div', { class: 'notice' }, message);
const card = (title, ...children) => el('section', { class: 'card' }, el('h2', {}, title), ...children);
const link = (path, title) => el('a', { href: `#${path}` }, title);

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { 'x-csrf-token': account.csrfToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new ApiError(response.status, data.error || 'The request could not be completed.');
  return data;
}

function unavailable() {
  return [notice('This feature is not configured. Agreement downloads, signing, and payments are unavailable. No sample data is used.'),
    el('p', {}, 'Contact Taurus K9 if you need assistance. No provider actions can be submitted here.')];
}
function field(label, name, value = '', required = false, maxLength = 120, type = 'text') {
  const input = el('input', { name, type, maxlength: String(maxLength), value, autocomplete: 'off' });
  if (required) input.required = true;
  return el('label', {}, label, input);
}
function editor(fields, submitLabel, save) {
  const form = el('form', { method: 'post', action: '/api/unavailable' }, fields);
  const result = el('p', { role: 'status' });
  const button = el('button', { type: 'submit' }, submitLabel);
  form.append(button, result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    button.disabled = true;
    result.textContent = 'Saving...';
    try {
      await save(Object.fromEntries(new FormData(form)));
      result.textContent = 'Saved.';
      await loadAccount();
      await render();
    } catch (error) {
      result.textContent = error instanceof ApiError ? error.message : 'Unable to save. Please try again.';
      if (!(error instanceof ApiError)) console.error('portal_save_failed');
    } finally { button.disabled = false; }
  });
  return form;
}
function table(title, headers, rows) {
  return el('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': title },
    el('table', {}, el('caption', {}, title),
      el('thead', {}, el('tr', {}, headers.map(label => el('th', { scope: 'col' }, label)))),
      el('tbody', {}, rows.map(row => el('tr', {}, row.map(value => el('td', {}, value)))))));
}

function signingSetup() {
  return el('aside', { class: 'adobe-setup', 'aria-label': 'Adobe Sign availability' },
    el('strong', {}, 'Adobe Acrobat Sign'),
    el('span', {}, 'Setup pending. Live signing and signed-PDF downloads are not connected.'));
}
async function agreementList(completed = false) {
  try {
    const { agreements } = await api(completed ? '/api/documents' : '/api/agreements');
    return { agreements, unavailable: false };
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) return { agreements: [], unavailable: true };
    throw error;
  }
}
function agreementRecord(agreement) {
  const statuses = { assigned: 'Awaiting review', in_progress: 'In progress', signed: 'Completed' };
  return el('article', { class: 'portal-agreement-row' },
    el('div', {}, el('p', { class: 'eyebrow' }, `AGREEMENT / ${agreement.version}`),
      el('h2', {}, agreement.title), el('p', { class: 'muted' }, `${agreement.dog} / ${agreement.service}`),
      el('p', { class: 'agreement-summary-progress' }, `${agreement.progress.completed} of ${agreement.progress.required} acknowledgments recorded`)),
    el('div', { class: 'portal-agreement-actions' },
      el('span', { class: `status ${agreement.status === 'signed' ? 'status-completed' : 'status-pending'}` }, statuses[agreement.status] || 'Awaiting review'),
      el('a', { class: 'button', href: `#/agreement/${encodeURIComponent(agreement.id)}` }, agreement.status === 'signed' ? 'View agreement' : 'Review agreement')));
}
async function agreementsPage(completed = false) {
  const { agreements, unavailable: notEnabled } = await agreementList(completed);
  const heading = completed ? 'No completed agreements yet' : 'No agreements assigned yet';
  return [signingSetup(), notEnabled ? notice('Agreement records are not enabled for this portal yet. Contact Taurus K9 for your agreement.') :
    agreements.length ? el('div', { class: 'portal-agreement-list' }, agreements.map(agreementRecord)) :
      el('section', { class: 'portal-empty' }, el('h2', {}, heading), el('p', { class: 'muted' }, completed ? 'Completed agreement records will appear here when available.' : 'Taurus K9 will assign your agreement after confirming your training enrollment.')),
    el('p', { class: 'portal-footnote' }, 'Only agreements assigned to your signed-in account are shown. Signing and downloads require Adobe setup.')];
}
async function reviewAgreement(agreementId) {
  const { snapshot, status, progress } = await api(`/api/agreements/${encodeURIComponent(agreementId)}`);
  const button = el('button', { type: 'button', disabled: '', 'aria-describedby': 'adobe-signing-status' }, 'Continue with Adobe Sign');
  return [link('/agreement', 'Back to My Agreement'), signingSetup(),
    el('section', { class: 'portal-agreement-summary' }, el('p', { class: 'eyebrow' }, `AGREEMENT / ${snapshot.version}`), el('h2', {}, snapshot.title),
      el('dl', { class: 'facts' }, el('dt', {}, 'Client'), el('dd', {}, snapshot.client.name), el('dt', {}, 'Dog'), el('dd', {}, snapshot.dog.name),
        el('dt', {}, 'Program'), el('dd', {}, snapshot.service.name), el('dt', {}, 'Record status'), el('dd', {}, status === 'signed' ? 'Completed' : status === 'in_progress' ? 'In progress' : 'Awaiting review')),
      el('p', { class: 'muted' }, `${progress.completed} of ${progress.required} acknowledgments recorded`)),
    snapshot.isPlaceholder ? notice('This record contains draft placeholder terms. It cannot be sent for signing.') : null,
    el('div', { class: 'portal-contract-sections' }, snapshot.sections.map((section, index) =>
      el('section', { 'aria-labelledby': `contract-${section.sectionId}` }, el('p', { class: 'eyebrow' }, `SECTION ${String(index + 1).padStart(2, '0')}`),
        el('h2', { id: `contract-${section.sectionId}` }, section.heading), el('p', { class: 'agreement-text' }, section.content)))),
    ...snapshot.optionalConsents.map(consent => el('section', { class: 'portal-contract-consent' }, el('h2', {}, consent.heading), el('p', { class: 'agreement-text' }, consent.content), el('p', { class: 'muted' }, 'Optional consent. No selection is submitted in this read-only view.'))),
    el('section', { class: 'portal-contract-consent' }, el('h2', {}, 'Electronic-signing disclosure'), el('p', { class: 'agreement-text' }, snapshot.electronicDisclosure.content)),
    el('section', { class: 'portal-signing-action' }, el('h2', {}, 'Signing with Adobe Acrobat Sign'), el('p', { id: 'adobe-signing-status' }, 'Live Adobe signing is not configured. This view is read-only and does not record initials, consent, or signatures.'), button)];
}

const recordTypes = [['VACCINATION', 'Vaccination record'], ['RABIES', 'Rabies certificate'], ['BORDETELLA', 'Bordetella (kennel cough)'],
  ['HEARTWORM', 'Heartworm test'], ['SPAY-NEUTER', 'Spay / neuter'], ['MEDICAL', 'Medical history or medication'], ['OTHER', 'Other']];
const maxRecordFiles = 6;
const megabytes = bytes => `${Math.floor(bytes / 100000) / 10} MB`;
// Phone photos are often over the scanner's limit, so oversized ones are resized before upload.
async function fitPhoto(file, limit) {
  if (file.size <= limit || !['image/jpeg', 'image/png'].includes(file.type)) return file;
  try {
    const image = await createImageBitmap(file);
    const scale = Math.min(1, 3000 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    return blob ? new File([blob], file.name, { type: 'image/jpeg' }) : file;
  } catch { return file; }
}
const recordFile = (record, href) => record.scanned ? el('a', { href, download: '' }, record.fileName)
  : `${record.fileName} (not virus scanned, download blocked)`;
const recordTypeName = type => (recordTypes.find(([value]) => value === type) || ['', 'Other'])[1];
const recordDate = value => new Date(value).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
function select(label, name, options) {
  const input = el('select', { name, required: '' }, options.map(([value, title]) => el('option', { value }, title)));
  return el('label', {}, label, input);
}
async function sendRecord(dogId, type, file) {
  const query = new URLSearchParams({ type, name: file.name });
  const response = await fetch(`/api/dogs/${encodeURIComponent(dogId)}/records?${query}`, {
    method: 'POST', credentials: 'same-origin', body: file,
    headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': account.csrfToken }
  });
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data.error || 'The file could not be uploaded.');
}
function recordUploader(dogs, maxBytes, refresh) {
  const files = el('input', { name: 'files', type: 'file', multiple: '', required: '', accept: '.pdf,.jpg,.jpeg,.png,.heic,.heif', 'aria-describedby': 'record-file-help' });
  const button = el('button', { type: 'submit' }, 'Upload records');
  const result = el('div', { role: 'status' });
  const form = el('form', { method: 'post', action: '/api/unavailable' },
    select('Dog', 'dog', dogs.map(dog => [dog.id, dog.name])), select('Record type', 'type', recordTypes),
    el('label', {}, 'Files', files), el('p', { class: 'help', id: 'record-file-help' }, `PDF, JPG, PNG or HEIC. Up to 6 files, ${megabytes(maxBytes)} each. Large JPG and PNG photos are resized for you. Every file is virus scanned before it is saved.`), button, result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const chosen = [...files.files];
    if (chosen.length > maxRecordFiles) { result.textContent = `Choose up to ${maxRecordFiles} files at a time.`; return; }
    const { dog, type } = Object.fromEntries(new FormData(form));
    const failures = [];
    button.disabled = true;
    for (const [index, original] of chosen.entries()) {
      result.textContent = `Uploading and scanning ${index + 1} of ${chosen.length}...`;
      try {
        const file = await fitPhoto(original, maxBytes);
        if (file.size > maxBytes) throw new ApiError(413, `Each file must be ${megabytes(maxBytes)} or smaller.`);
        await sendRecord(dog, type, file);
      } catch (error) {
        failures.push(`${original.name}: ${error instanceof ApiError ? error.message : 'Upload failed. Check your connection and try again.'}`);
      }
    }
    const saved = chosen.length - failures.length;
    result.replaceChildren(...(saved ? [el('p', {}, `${saved} ${saved === 1 ? 'file' : 'files'} uploaded.`)] : []),
      ...failures.map(message => el('p', { class: 'record-error' }, message)));
    files.value = '';
    button.disabled = false;
    if (saved) await refresh();
  });
  return form;
}
async function recordsPage(household) {
  if (!household) return [notice('No household is assigned. Contact Taurus K9.')];
  const { dogs } = await api(`/api/households/${household.id}/dogs`);
  if (!dogs.length) return [notice('Add your dog first, then you can upload vet records.'), link('/dogs', 'Add a dog')];
  const list = el('div');
  const refresh = async () => {
    try {
      const groups = await Promise.all(dogs.map(async dog => ({ dog, records: (await api(`/api/dogs/${dog.id}/records`)).records })));
      list.replaceChildren(...groups.map(({ dog, records }) => records.length
        ? table(`${dog.name}'s records`, ['Uploaded', 'Type', 'File'], records.map(record => [recordDate(record.uploadedAt), recordTypeName(record.type),
          recordFile(record, `/api/dogs/${dog.id}/records/${record.id}`)]))
        : notice(`No records uploaded for ${dog.name} yet.`)));
    } catch (error) {
      list.replaceChildren(notice(error instanceof ApiError ? error.message : 'Your records could not be loaded. Refresh to try again.'));
    }
  };
  const { maxBytes, uploadsOpen } = await api(`/api/dogs/${dogs[0].id}/records`);
  await refresh();
  return [uploadsOpen ? card('Upload vet records', recordUploader(dogs, maxBytes, refresh)) : notice('Uploads are not open yet. Contact Taurus K9 if you need to send records.'), list];
}
async function staffRecordsPage() {
  const { folder, records } = await api('/api/admin/vet-records');
  const byDog = Map.groupBy(records, record => record.dog);
  return [notice(`Folder: ${folder}`),
    ...(records.length ? [...byDog.keys()].sort().map(dog => table(dog, ['Uploaded', 'Type', 'File'], byDog.get(dog).map(record =>
      [recordDate(record.uploadedAt), recordTypeName(record.type), recordFile(record, `/api/admin/vet-records/${record.id}`)])))
      : [notice('No vet records uploaded yet.')])];
}

const money = (minor, currency) => new Intl.NumberFormat('en-US', { style: 'currency', currency: (currency || 'usd').toUpperCase() }).format(minor / 100);
const invoiceStatuses = { open: 'Payment due', paid: 'Paid', uncollectible: 'Past due' };
async function paymentsPage() {
  let data;
  try {
    data = await api('/api/payments');
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) return unavailable();
    throw error;
  }
  if (!data.linked) return [notice('Your account is not linked to a billing record yet. Contact Taurus K9 if you expect to see an invoice here.')];
  if (!data.invoices.length) return [notice('No invoices yet. Invoices appear here once Taurus K9 sends them.')];
  return [table('Invoices', ['Date', 'Invoice', 'Description', 'Amount', 'Status', 'Action'], data.invoices.map(invoice => [
    recordDate(invoice.createdAt), invoice.number || invoice.id, invoice.description, money(invoice.totalMinor, invoice.currency),
    invoiceStatuses[invoice.status] || invoice.status,
    invoice.payUrl ? el('a', { href: invoice.payUrl, rel: 'noopener noreferrer' }, 'Pay now')
      : invoice.receiptUrl ? el('a', { href: invoice.receiptUrl, rel: 'noopener noreferrer' }, 'View receipt') : ''
  ])), el('p', { class: 'portal-footnote' }, 'Payments are processed securely by Stripe. Only invoices for your account are shown.')];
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
async function billingPage() {
  let data;
  try {
    data = await api('/api/admin/billing-links');
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) return [notice('Add the STRIPE_KEY secret to turn on billing links.')];
    throw error;
  }
  const { households, customers } = data;
  if (!households.length) return [notice('No client households yet.')];
  const rows = households.map(household => {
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
        await api('/api/admin/stripe-links', 'POST', { householdId: household.id, stripeCustomerId: choice.value });
        status.textContent = 'Linked';
      } catch (error) {
        status.textContent = error instanceof ApiError ? error.message : 'Unable to save. Please try again.';
      } finally { button.disabled = false; }
    });
    return [household.contactName, household.phone || '', household.city || '', choice, el('span', {}, status, ' ', button)];
  });
  return [notice('Pick the Stripe customer for each household. Suggestions match on phone number, name or HubSpot deal name, and each dropdown option lists that customer\'s HubSpot deals. Confirm each match before saving. Clients only see invoices for the customer linked here.'),
    table('Households', ['Household', 'Phone', 'City', 'Stripe customer', 'Status'], rows)];
}

const routes = {
  '/dashboard': { title: 'Your dashboard', async view(household) {
    const data = household ? await api(`/api/households/${household.id}/dogs`) : { dogs: [] };
    const agreements = await agreementList();
    return [el('p', {}, `Welcome, ${account.user.name}.`),
      household ? notice(`Household: ${household.contact_name}`) : notice('No household is assigned. Contact Taurus K9 to arrange access.'),
      el('section', { class: 'portal-next-step' }, el('p', { class: 'eyebrow' }, 'YOUR TRAINING JOURNEY'), el('h2', {}, 'Your agreement'),
        el('p', {}, agreements.unavailable ? 'Agreement setup is pending.' : agreements.agreements.length ? `${agreements.agreements.length} agreement records assigned to your account.` : 'No agreement has been assigned yet.'),
        link('/agreement', 'Go to My Agreement')),
      household && !household.phone && !household.city
        ? notice('Welcome to Taurus K9! Finish setting up your account: add your contact details under Owner information, then add your dogs.')
        : null,
      el('div', { class: 'grid' },
        card('My Dogs', el('p', {}, `${data.dogs.length} dogs in the selected household.`), link('/dogs', 'Manage dogs')),
        card('Owner information', link('/profile', 'Manage contact information')),
        card('My Agreement', link('/agreement', 'Review your assigned agreements')),
        card('Veterinary Records', link('/records', 'Upload and view vet records')),
        card('Completed Documents', link('/documents', 'View completed agreement records')),
        card('Payments', link('/payments', 'View invoices and payments'))),
      notice('Training readiness is unavailable until records, agreements, and payments have verified backend workflows.')];
  } },
  '/profile': { title: 'Owner information', async view(household) {
    if (!household) return [notice('No household is assigned. Contact Taurus K9.')];
    return [editor([
      field('Contact name', 'contactName', household.contact_name, true),
      field('Phone (optional)', 'phone', household.phone, false, 40, 'tel'),
      field('City (optional)', 'city', household.city)
    ], 'Save household information', data => api(`/api/households/${household.id}`, 'PATCH', data))];
  } },
  '/dogs': { title: 'My Dogs', async view(household) {
    if (!household) return [notice('No household is assigned. Contact Taurus K9.')];
    const { dogs } = await api(`/api/households/${household.id}/dogs`);
    return [
      dogs.length ? el('div', { class: 'grid' }, dogs.map(dog => card(dog.name,
        el('p', {}, dog.breed || 'Breed not provided'),
        el('p', {}, dog.birth_date ? `Birth date: ${dog.birth_date}` : `Approximate age: ${dog.approximate_age}`))))
        : notice('No dogs yet. Add your first dog below.'),
      card('Add a dog', el('p', {}, 'Enter either a birth date or an approximate age, not both.'),
        editor([field('Dog name', 'name', '', true, 100), field('Breed / mix (optional)', 'breed'),
          field('Birth date (optional)', 'birthDate', '', false, 10, 'date'),
          field('Approximate age (if birth date is unknown)', 'approximateAge', '', false, 80)],
        'Add dog', data => api(`/api/households/${household.id}/dogs`, 'POST', data)))
    ];
  } },
  '/records': { title: 'Veterinary Records', view: recordsPage },
  '/agreement': { title: 'My Agreement', view: () => agreementsPage() },
  '/payments': { title: 'Payments', view: paymentsPage },
  '/documents': { title: 'Completed Documents', view: () => agreementsPage(true) },
  '/admin/clients': { title: 'Client directory', role: 'admin', async view() {
    const { clients } = await api('/api/admin/clients');
    return [notice('Showing up to 100 households. Clients create their own account and household when they first sign in; staff roles are assigned only by the database operator.'),
      clients.length ? table('Client households', ['Contact name', 'Phone', 'City'], clients.map(row => [row.contact_name, row.phone, row.city])) : notice('No client households yet.')];
  } },
  '/admin/billing': { title: 'Billing links', role: 'admin', view: billingPage },
  '/admin/vet-records': { title: 'Client vet records', role: 'reviewer', view: staffRecordsPage },
  '/admin/audit': { title: 'Audit history', role: 'admin', async view() {
    const { events } = await api('/api/admin/audit');
    return [notice('Showing up to 100 most recent events. No contact details or tokens are recorded in these events.'),
      events.length ? table('Administrative and account audit', ['Timestamp (UTC)', 'Actor ID', 'Action', 'Resource ID'],
        events.map(row => [row.created_at, row.actor_id, row.action, row.resource_id])) : notice('No audit events yet.')];
  } }
};
function permitted(route) {
  return !route.role || account.user.role === 'admin' || (route.role === 'reviewer' && account.user.role === 'reviewer');
}
async function loadAccount() {
  const selected = householdSelect.value;
  account = await api('/api/me');
  householdSelect.replaceChildren(...account.households.map(household => el('option', { value: household.id }, household.contact_name)));
  if (account.households.some(household => household.id === selected)) householdSelect.value = selected;
  householdSelect.hidden = account.households.length < 2;
  document.querySelector('label[for="household"]').hidden = householdSelect.hidden;
  document.getElementById('logout').hidden = false;
  const staff = document.querySelector('.staff-preview');
  staff.hidden = !account.user.role;
  for (const id of ['portal-nav', 'staff-nav']) document.getElementById(id).replaceChildren();
  for (const [path, route] of Object.entries(routes)) {
    if (permitted(route)) document.getElementById(route.role ? 'staff-nav' : 'portal-nav').append(link(path, route.title));
  }
}

async function render() {
  const current = ++sequence;
  const path = location.hash.slice(1) || '/dashboard';
  const agreementMatch = path.match(/^\/agreement\/([A-Za-z0-9_-]{1,80})$/);
  const route = Object.hasOwn(routes, path) ? routes[path] : agreementMatch ? { title: 'Review agreement', view: () => reviewAgreement(agreementMatch[1]) } : null;
  const title = route ? route.title : 'Page not found';
  document.title = `${title} | Taurus K9`;
  main.setAttribute('aria-busy', 'true');
  main.replaceChildren(el('h1', {}, title), el('p', { role: 'status' }, 'Loading...'));
  try {
    if (!account) await loadAccount();
    if (route && !permitted(route)) throw new ApiError(403, 'You do not have permission to access this area.');
    const household = account.households.find(household => household.id === householdSelect.value);
    const body = route ? await route.view(household) : [link('/dashboard', 'Back to dashboard')];
    if (current !== sequence) return;
    main.replaceChildren(el('h1', {}, title), ...body);
    document.querySelectorAll('.sidebar nav a').forEach(anchor => {
      if (anchor.getAttribute('href') === `#${agreementMatch ? '/agreement' : path}`) anchor.setAttribute('aria-current', 'page');
      else anchor.removeAttribute('aria-current');
    });
    if (path.startsWith('/admin/') && route) document.querySelector('.staff-preview').open = true;
  } catch (error) {
    if (current !== sequence) return;
    const message = error instanceof ApiError ? error.message : 'The portal is unavailable. Please try again later.';
    if (!(error instanceof ApiError)) console.error('portal_load_failed');
    main.replaceChildren(el('h1', {}, title), el('p', { role: 'alert' }, message));
    if (error instanceof ApiError && error.status === 401) {
      account = null;
      document.getElementById('portal-nav').replaceChildren();
      document.getElementById('staff-nav').replaceChildren();
      document.querySelector('.staff-preview').hidden = true;
      document.getElementById('logout').hidden = true;
      main.append(el('a', { href: '/api/auth/login', class: 'button' }, 'Sign in'), ' ',
        el('a', { href: '/api/auth/signup', class: 'button' }, 'Create a client account'));
    }
  } finally {
    if (current === sequence) {
      main.setAttribute('aria-busy', 'false');
      announcement.textContent = `${title}.`;
      if (document.activeElement !== householdSelect) main.focus({ preventScroll: true });
    }
  }
}
document.getElementById('logout').addEventListener('click', async () => {
  try {
    const data = await api('/api/auth/logout', 'POST');
    account = null;
    // The server ends the app session, then supplies the identity-provider logout URL
    // (which returns to the public site) so the provider's sign-in session ends too.
    location.replace(data && typeof data.redirect === 'string' ? data.redirect : '/');
  } catch (error) {
    announcement.textContent = error instanceof ApiError ? error.message : 'Unable to sign out. Try again.';
  }
});
document.querySelector('.skip-link').addEventListener('click', event => { event.preventDefault(); main.focus(); });
householdSelect.addEventListener('change', render);
window.addEventListener('hashchange', render);
render();
