import { api, ApiError, attempt, card, el, notice, section, signInLinks, wireLogout } from './common.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const picker = document.getElementById('household');
const pickerLabel = document.querySelector('label[for="household"]');
let account;
let flash = '';

function field(label, name, value, { required = false, maxLength = 120, type = 'text' } = {}) {
  const input = el('input', { name, type, maxlength: String(maxLength), value: value || '', autocomplete: 'off' });
  if (required) input.required = true;
  return el('label', {}, label, input);
}

function editor(fields, submitLabel, save) {
  const form = el('form', { method: 'post', action: '/api/unavailable' }, fields);
  const button = el('button', { type: 'submit' }, submitLabel);
  const result = el('p', { role: 'status' });
  form.append(button, result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    button.disabled = true;
    result.textContent = 'Saving...';
    try {
      await save(Object.fromEntries(new FormData(form)));
      flash = 'Saved.';
      await loadAccount();
      await render();
    } catch (error) {
      result.textContent = error instanceof ApiError ? error.message : 'Unable to save. Please try again.';
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

function dogCard(dog) {
  return card(dog.name,
    el('p', {}, dog.breed || 'Breed not provided'),
    el('p', { class: 'muted' }, dog.birth_date ? `Birth date: ${dog.birth_date}` : `Approximate age: ${dog.approximate_age}`));
}

async function loadAccount() {
  const selected = picker.value;
  account = await api('/api/me');
  picker.replaceChildren(...account.households.map(item => el('option', { value: item.id }, item.contact_name)));
  if (account.households.some(item => item.id === selected)) picker.value = selected;
  picker.hidden = pickerLabel.hidden = account.households.length < 2;
}

async function render() {
  main.setAttribute('aria-busy', 'true');
  const heading = el('h1', {}, 'Owner information and dogs');
  const household = account.households.find(item => item.id === picker.value);
  const message = flash ? el('p', { role: 'status', class: 'notice' }, flash) : null;
  flash = '';
  if (!household) {
    main.replaceChildren(heading, notice('No household is assigned. Contact Taurus K9 to arrange access.'));
  } else {
    const dogsResult = await attempt(() => api(`/api/households/${household.id}/dogs`));
    const dogs = dogsResult.data ? dogsResult.data.dogs : [];
    const send = (path, method, body) => api(path, { method, csrf: account.csrfToken, body });
    main.replaceChildren(
      heading,
      message,
      section('Owner information', editor([
        field('Contact name', 'contactName', household.contact_name, { required: true }),
        field('Phone (optional)', 'phone', household.phone, { maxLength: 40, type: 'tel' }),
        field('City (optional)', 'city', household.city)
      ], 'Save owner information', data => send(`/api/households/${household.id}`, 'PATCH', data))),
      section('My dogs', dogsResult.error ? notice('Your dogs could not be loaded. Refresh to try again.')
        : dogs.length ? el('div', { class: 'dash-grid' }, dogs.map(dogCard)) : notice('No dogs yet. Add your first dog below.')),
      section('Add a dog', el('p', { class: 'help' }, 'Enter either a birth date or an approximate age, not both.'),
        editor([
          field('Dog name', 'name', '', { required: true, maxLength: 100 }),
          field('Breed / mix (optional)', 'breed'),
          field('Birth date (optional)', 'birthDate', '', { maxLength: 10, type: 'date' }),
          field('Approximate age (if birth date is unknown)', 'approximateAge', '', { maxLength: 80 })
        ], 'Add dog', data => send(`/api/households/${household.id}/dogs`, 'POST', data))));
  }
  main.setAttribute('aria-busy', 'false');
  announce.textContent = 'Owner information and dogs loaded.';
}

async function start() {
  try {
    await loadAccount();
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    main.replaceChildren(el('h1', {}, signedOut ? 'Sign in required' : 'Page unavailable'),
      signedOut ? signInLinks() : el('p', { role: 'alert' }, 'This page is unavailable. Please try again later.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  document.getElementById('staff-link').hidden = !account.user.role;
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  picker.addEventListener('change', render);
  await render();
}

start();
