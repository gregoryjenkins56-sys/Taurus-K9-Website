import { api, ApiError, attempt, dateText, el, notice, section, signInLinks, table, wireLogout } from './common.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const picker = document.getElementById('household');
const pickerLabel = document.querySelector('label[for="household"]');
const recordTypes = [['VACCINATION', 'Vaccination record'], ['RABIES', 'Rabies certificate'], ['BORDETELLA', 'Bordetella (kennel cough)'],
  ['HEARTWORM', 'Heartworm test'], ['SPAY-NEUTER', 'Spay / neuter'], ['MEDICAL', 'Medical history or medication'], ['OTHER', 'Other']];
const maxFiles = 6;
let account;

const megabytes = bytes => `${Math.floor(bytes / 100000) / 10} MB`;
const typeName = type => (recordTypes.find(([value]) => value === type) || ['', 'Other'])[1];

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
  } catch {
    return file;
  }
}

async function sendRecord(dogId, type, file) {
  const query = new URLSearchParams({ type, name: file.name });
  const response = await fetch(`/api/dogs/${encodeURIComponent(dogId)}/records?${query}`, {
    method: 'POST', credentials: 'same-origin', body: file,
    headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': account.csrfToken }
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, (data && data.error) || 'The file could not be uploaded.');
}

function recordFile(record, href) {
  return record.scanned ? el('a', { href, download: '' }, record.fileName) : `${record.fileName} (not virus scanned, download blocked)`;
}

function selectField(label, name, options) {
  return el('label', {}, label, el('select', { name, required: '' }, options.map(([value, title]) => el('option', { value }, title))));
}

function uploader(dogs, maxBytes, refresh) {
  const files = el('input', { name: 'files', type: 'file', multiple: '', required: '', accept: '.pdf,.jpg,.jpeg,.png,.heic,.heif', 'aria-describedby': 'record-file-help' });
  const button = el('button', { type: 'submit' }, 'Upload records');
  const result = el('div', { role: 'status' });
  const form = el('form', { method: 'post', action: '/api/unavailable' },
    selectField('Dog', 'dog', dogs.map(dog => [dog.id, dog.name])), selectField('Record type', 'type', recordTypes),
    el('label', {}, 'Files', files),
    el('p', { class: 'help', id: 'record-file-help' }, `PDF, JPG, PNG or HEIC. Up to ${maxFiles} files, ${megabytes(maxBytes)} each. Large JPG and PNG photos are resized for you. Every file is virus scanned before it is saved.`),
    button, result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const chosen = [...files.files];
    if (chosen.length > maxFiles) {
      result.textContent = `Choose up to ${maxFiles} files at a time.`;
      return;
    }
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

async function render() {
  main.setAttribute('aria-busy', 'true');
  const heading = el('h1', {}, 'Vet records');
  const household = account.households.find(item => item.id === picker.value);
  if (!household) {
    main.replaceChildren(heading, notice('No household is assigned. Contact Taurus K9 to arrange access.'));
  } else {
    const dogsResult = await attempt(() => api(`/api/households/${household.id}/dogs`));
    if (dogsResult.error) {
      main.replaceChildren(heading, notice('Your dogs could not be loaded. Refresh to try again.'));
    } else if (!dogsResult.data.dogs.length) {
      main.replaceChildren(heading, notice('Add your dog first, then you can upload vet records.'), el('p', {}, el('a', { class: 'button', href: 'account.html' }, 'Add a dog')));
    } else {
      const dogs = dogsResult.data.dogs;
      const list = el('div');
      const refresh = async () => {
        const groups = await Promise.all(dogs.map(async dog => ({ dog, result: await attempt(() => api(`/api/dogs/${dog.id}/records`)) })));
        list.replaceChildren(...groups.map(({ dog, result }) => result.error
          ? notice(`Records for ${dog.name} could not be loaded. Refresh to try again.`)
          : result.data.records.length
            ? table(`${dog.name}'s records`, ['Uploaded', 'Type', 'File'], result.data.records.map(record =>
              [dateText(record.uploadedAt), typeName(record.type), recordFile(record, `/api/dogs/${dog.id}/records/${record.id}`)]))
            : notice(`No records uploaded for ${dog.name} yet.`)));
      };
      const settings = await attempt(() => api(`/api/dogs/${dogs[0].id}/records`));
      await refresh();
      main.replaceChildren(heading,
        !settings.error && settings.data.uploadsOpen
          ? section('Upload vet records', uploader(dogs, settings.data.maxBytes, refresh))
          : notice('Uploads are not open yet. Contact Taurus K9 if you need to send records.'),
        section('Your records', list));
    }
  }
  main.setAttribute('aria-busy', 'false');
  announce.textContent = 'Vet records loaded.';
}

async function start() {
  try {
    account = await api('/api/me');
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    main.replaceChildren(el('h1', {}, signedOut ? 'Sign in required' : 'Vet records unavailable'),
      signedOut ? signInLinks() : el('p', { role: 'alert' }, 'This page is unavailable. Please try again later.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  if (account.user.role) {
    location.replace('/portal/staff.html');
    return;
  }
  picker.replaceChildren(...account.households.map(item => el('option', { value: item.id }, item.contact_name)));
  picker.hidden = pickerLabel.hidden = account.households.length < 2;
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  picker.addEventListener('change', render);
  await render();
}

start();
