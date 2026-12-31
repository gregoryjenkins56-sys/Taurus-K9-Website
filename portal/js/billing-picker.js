import { api, ApiError, attempt, el, money } from './common.js';

const errorText = error => error instanceof ApiError ? error.message : 'Unable to complete the request. Please try again.';

export async function billingPicker(csrf) {
  const [leadsResult, servicesResult] = await Promise.all([
    attempt(() => api('/api/admin/billing/leads')),
    attempt(() => api('/api/admin/billing/services'))
  ]);
  if (leadsResult.error || servicesResult.error) return el('p', { role: 'alert' }, errorText(leadsResult.error || servicesResult.error));
  const { leads } = leadsResult.data;
  const { services } = servicesResult.data;
  const lead = el('select', { required: '' }, el('option', { value: '' }, 'Choose a lead'),
    leads.map(item => el('option', { value: item.id }, `${[item.firstname, item.lastname].filter(Boolean).join(' ') || 'Unnamed'} (${item.email || 'no email'}) - ${item.hs_lead_status}`)));
  const service = el('select', { required: '' }, el('option', { value: '' }, 'Choose a service'),
    services.map(item => el('option', { value: item.priceId }, `${item.name} - ${money(item.amountMinor, item.currency)}`)));
  const dog = el('input', { type: 'text', required: '', maxlength: '100' });
  const previewButton = el('button', { type: 'submit' }, 'Preview');
  const confirmButton = el('button', { type: 'button', hidden: '' }, 'Confirm and Create Draft');
  const preview = el('div', {});
  const status = el('p', { role: 'status' });
  const form = el('form', { class: 's-form', 'aria-label': 'Create a draft invoice from a lead' },
    el('label', {}, 'Lead', lead), el('label', {}, 'Service', service), el('label', {}, 'Dog name', dog),
    previewButton, preview, confirmButton, status);
  let requestId = '';
  let previewDigest = '';
  let inFlight = false;
  const reset = () => {
    confirmButton.hidden = true;
    preview.replaceChildren();
    status.textContent = '';
    requestId = '';
    previewDigest = '';
  };
  lead.addEventListener('change', () => {
    dog.value = leads.find(item => item.id === lead.value)?.dogName || '';
    reset();
  });
  service.addEventListener('change', reset);
  dog.addEventListener('input', reset);
  const values = () => ({ contactId: lead.value, priceId: service.value, dogName: dog.value.trim() });
  const busy = value => {
    inFlight = value;
    lead.disabled = value;
    service.disabled = value;
    dog.disabled = value;
    previewButton.disabled = value;
    confirmButton.disabled = value;
  };
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (inFlight) return;
    reset();
    busy(true);
    status.textContent = 'Loading preview...';
    try {
      const result = await api('/api/admin/billing/invoice-preview', { method: 'POST', csrf, body: values() });
      preview.replaceChildren(
        el('p', {}, `Owner: ${result.ownerName}`), el('p', {}, `Email: ${result.email}`),
        el('p', {}, `Dog: ${result.dogName}`), el('p', {}, `Service: ${result.service.name}`),
        el('p', {}, `Amount: ${money(result.service.amountMinor, result.service.currency)}`),
        el('p', {}, result.existingCustomer ? 'Existing customer' : 'A new Stripe customer will be created'));
      requestId = crypto.randomUUID();
      previewDigest = result.previewDigest;
      confirmButton.hidden = false;
      status.textContent = 'Nothing has been created or sent.';
    } catch (error) { status.textContent = errorText(error); }
    finally { busy(false); }
  });
  confirmButton.addEventListener('click', async () => {
    if (inFlight || !requestId) return;
    busy(true);
    status.textContent = 'Creating draft...';
    try {
      const result = await api('/api/admin/billing/invoice-draft', {
        method: 'POST', csrf, idempotencyKey: requestId, invoicePreview: previewDigest, body: { ...values(), confirmed: true }
      });
      confirmButton.hidden = true;
      status.replaceChildren('Draft created. Nothing was finalized or emailed. ',
        el('a', { href: result.dashboardUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Stripe'));
      requestId = '';
    } catch (error) { status.textContent = errorText(error); }
    finally { busy(false); }
  });
  return form;
}
