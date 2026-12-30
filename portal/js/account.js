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

// Details found in the client's HubSpot file. Nothing is saved until the client chooses to use it.
function prefillSection(offer, household, existingDogs, send) {
  const known = new Set(existingDogs.map(dog => String(dog.name).toLowerCase()));
  const suggestions = offer.dogs.filter(dog => !known.has(dog.name.toLowerCase()));
  const hasDetails = !offer.detailsUsed && Boolean(offer.name || offer.phone || offer.city);
  if (!hasDetails && !suggestions.length) return null;
  const status = el('p', { role: 'status' });
  const act = async (path, body, message) => {
    status.textContent = 'Saving...';
    try {
      await send(path, 'POST', body);
      flash = message;
      await loadAccount();
      await render();
    } catch (error) {
      status.textContent = error instanceof ApiError ? error.message : 'Unable to save. Please try again.';
    }
  };
  const children = [el('p', { class: 'help' }, 'We found these details in your Taurus K9 file. Please check them before you use them.')];
  if (hasDetails) {
    const rows = [['Name', offer.name], ['Phone', offer.phone], ['City', offer.city]].filter(([, value]) => value);
    const use = el('button', { type: 'button' }, 'Use these details');
    use.addEventListener('click', () => act('/api/prefill/accept', { householdId: household.id }, 'Your details were saved.'));
    children.push(el('ul', {}, rows.map(([label, value]) => el('li', {}, `${label}: ${value}`))), use);
  }
  if (suggestions.length) {
    children.push(el('p', {}, 'Dogs in your file. Choose one to start the Add a dog form below:'));
    children.push(el('div', { class: 'quick' }, suggestions.map(dog => {
      const button = el('button', { type: 'button' }, `Add ${dog.name}`);
      button.addEventListener('click', () => {
        const name = main.querySelector('input[name="name"]');
        const breed = main.querySelector('input[name="breed"]');
        const age = main.querySelector('input[name="approximateAge"]');
        if (!name || !breed || !age) return;
        name.value = dog.name;
        breed.value = dog.breed;
        age.focus();
        status.textContent = `Enter ${dog.name}'s birth date or approximate age, then choose Add dog.`;
      });
      return button;
    })));
  }
  const dismiss = el('button', { type: 'button' }, 'No thanks');
  dismiss.addEventListener('click', () => act('/api/prefill/dismiss', {}, 'We will not suggest these again.'));
  children.push(dismiss, status);
  return section('We found your details', ...children);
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
    const [dogsResult, prefill] = await Promise.all([
      attempt(() => api(`/api/households/${household.id}/dogs`)),
      attempt(() => api('/api/prefill'))
    ]);
    const dogs = dogsResult.data ? dogsResult.data.dogs : [];
    const send = (path, method, body) => api(path, { method, csrf: account.csrfToken, body });
    const offer = prefill.data && prefill.data.offer ? prefillSection(prefill.data.offer, household, dogs, send) : null;
    main.replaceChildren(...[
      heading,
      message,
      offer,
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
        ], 'Add dog', data => send(`/api/households/${household.id}/dogs`, 'POST', data)))
    ].filter(Boolean));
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
