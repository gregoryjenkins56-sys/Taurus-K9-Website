import { api, ApiError, attempt, dateText, el, money, notice, table } from './common.js';

const dash = '\u2014';
const reason = error => error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';
const leadLabel = item => `${item.dogName || 'No dog name'} ${dash} ${item.ownerName || 'No contact'} (${item.stage})${item.ready ? '' : ` ${dash} needs the dog name and owner email in HubSpot`}`;

export function invoiceBuilder() {
  const box = el('div', {});
  refresh(box, '');
  return box;
}

async function refresh(box, message) {
  box.replaceChildren(el('h3', {}, 'Create a draft invoice'), el('p', { role: 'status' }, 'Loading invoice tools...'));
  const [me, found, drafts] = await Promise.all([
    attempt(() => api('/api/me')),
    attempt(() => api('/api/admin/invoice-options')),
    attempt(() => api('/api/admin/draft-invoices'))
  ]);
  if (me.error || found.error) {
    box.replaceChildren(el('h3', {}, 'Create a draft invoice'), notice(reason(me.error || found.error)));
    return;
  }
  const csrf = me.data.csrfToken;
  box.replaceChildren(el('h3', {}, 'Create a draft invoice'), createForm(box, csrf, found.data, message), draftList(box, csrf, drafts));
}

function createForm(box, csrf, found, message) {
  const { leads, products, hubspotChecked, hubspotOnly } = found;
  if (!products.length) return notice('No active one-time USD prices were found in Stripe, so there is nothing to invoice yet.');
  const lead = el('select', { id: 'invoice-lead', required: '' }, el('option', { value: '' }, 'Choose a lead'),
    leads.map(item => el('option', item.ready ? { value: item.dealId } : { value: item.dealId, disabled: '' }, leadLabel(item))));
  const product = el('select', { id: 'invoice-product', required: '' }, el('option', { value: '' }, 'Choose a service'),
    products.map(item => el('option', { value: item.priceId }, `${item.name} ${dash} ${money(item.amountMinor, item.currency)}`)));
  const status = el('p', { class: 's-hint', role: 'status' }, message);
  const button = el('button', { type: 'submit' }, 'Create draft invoice');
  const form = el('form', { class: 's-form', 'aria-label': 'Create a draft invoice' },
    el('label', {}, 'Lead', lead), el('label', {}, 'Service', product), button);
  let armed = false;
  const requestId = crypto.randomUUID();
  const reset = () => { armed = false; button.textContent = 'Create draft invoice'; };
  lead.addEventListener('change', reset);
  product.addEventListener('change', reset);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const chosenLead = leads.find(item => item.dealId === lead.value);
    const chosen = products.find(item => item.priceId === product.value);
    if (!chosenLead || !chosen) { status.textContent = 'Choose a lead and a service first.'; return; }
    if (!armed) {
      armed = true;
      button.textContent = 'Press again to confirm';
      status.textContent = `This creates a draft invoice in Stripe for ${money(chosen.amountMinor, chosen.currency)}: ${chosen.name} for ${chosenLead.dogName} (${chosenLead.ownerName}). A Stripe customer is created if the owner does not have one. Nothing is sent or charged.`;
      return;
    }
    button.disabled = true;
    status.textContent = 'Creating...';
    try {
      const result = await api('/api/admin/invoices', { method: 'POST', csrf, body: { dealId: lead.value, priceId: product.value, requestId } });
      await refresh(box, `Draft invoice created for ${result.dogName} (${result.ownerName}).${result.createdCustomer ? ' A new Stripe customer was created.' : ''} Finalize it below once they confirm.`);
    } catch (error) {
      status.textContent = reason(error);
      reset();
    } finally { button.disabled = false; }
  });
  const note = !hubspotChecked ? el('p', { class: 's-hint' }, 'HubSpot products could not be checked just now.')
    : hubspotOnly.length ? el('details', {}, el('summary', {}, `${hubspotOnly.length} HubSpot products have no Stripe price yet`),
      el('p', { class: 's-hint' }, `Add them in Stripe as one-time USD prices and they appear in the Service list after you reload this page. ${hubspotOnly.join('; ')}`))
      : null;
  return el('div', {}, form, status, note);
}

function draftList(box, csrf, result) {
  const heading = el('h3', {}, 'Drafts waiting for confirmation');
  if (result.error) return el('div', {}, heading, el('p', { class: 's-hint' }, reason(result.error)));
  const { drafts } = result.data;
  const hint = el('p', { class: 's-hint' }, 'Finalize once the client confirms. A finalized invoice is open with a Stripe pay link, and it shows on the client portal when its Stripe customer is linked to their household (use Save link below). Stripe does not email it unless you send it from Stripe.');
  if (!drafts.length) return el('div', {}, heading, el('p', { class: 's-empty' }, 'No drafts waiting.'), hint);
  const status = el('p', { class: 's-hint', role: 'status' });
  const rows = drafts.map(draft => {
    const button = el('button', { type: 'button' }, 'Finalize');
    button.addEventListener('click', async () => {
      if (!button.dataset.armed) {
        button.dataset.armed = '1';
        button.textContent = 'Press again to finalize';
        return;
      }
      button.disabled = true;
      try {
        const done = await api('/api/admin/draft-invoices/finalize', { method: 'POST', csrf, body: { invoiceId: draft.id } });
        await refresh(box, done.linked ? 'Invoice finalized. It now shows on the client portal.' : 'Invoice finalized. Link the household to this Stripe customer below so it shows on the client portal.');
      } catch (error) {
        button.disabled = false;
        delete button.dataset.armed;
        button.textContent = 'Finalize';
        status.textContent = reason(error);
      }
    });
    return [
      draft.customerName || dash, draft.dogName || dash, draft.description, money(draft.totalMinor, draft.currency), dateText(draft.createdAt),
      draft.linked ? 'Linked' : 'Not linked yet',
      el('span', {}, button, ' ', el('a', { href: draft.dashboardUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Stripe'))
    ];
  });
  return el('div', {}, heading, table('Draft invoices', ['Customer', 'Dog', 'Service', 'Amount', 'Created', 'Client portal', 'Action'], rows), status, hint);
}
