import { api, ApiError, attempt, el, notice, signInLinks, wireLogout } from './common.js';
import { liveSigningAvailable, validSignatureValue } from './agreement-model.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const viewed = new Set();
let account;
let agreementId;
let agreements = [];
let view;
let dialog;
let current = 0;
let busy = false;

const pad = number => String(number).padStart(2, '0');
const sections = () => view.snapshot.sections;
const needsAck = section => section.acknowledgmentType !== 'none';
const typeName = section => (section.acknowledgmentType === 'initials' ? 'initials' : 'typed signature');
const when = value => new Date(value).toLocaleString();

function recordOf(section) {
  const record = view.state.acknowledgments[section.sectionId];
  return record && record.sectionHash === section.contentHash ? record : null;
}

function progress() {
  const required = sections().filter(section => section.required && needsAck(section));
  return { required: required.length, completed: required.filter(recordOf).length };
}

function sectionState(section) {
  if (needsAck(section)) return recordOf(section) ? 'done' : viewed.has(section.sectionId) ? 'read' : 'new';
  return viewed.has(section.sectionId) ? 'done' : 'new';
}

function statusText(section) {
  const state = sectionState(section);
  if (!needsAck(section)) return state === 'done' ? 'Read' : 'Tap to read';
  if (state === 'done') return section.acknowledgmentType === 'initials' ? 'Initialed' : 'Signed';
  if (state === 'read') return `Read - needs ${typeName(section)}`;
  return section.required ? `Needs ${typeName(section)}` : `Optional ${typeName(section)}`;
}

function fact(label, value) {
  return el('div', {}, el('dt', {}, label), el('dd', {}, value));
}

function tile(section, index) {
  const button = el('button', {
    type: 'button', class: 'agreement-tile', 'data-index': index, 'data-state': sectionState(section),
    'aria-label': `Section ${index + 1}: ${section.heading}. ${statusText(section)}`
  }, el('span', { class: 'agreement-tile-number' }, pad(index + 1)),
  el('span', { class: 'agreement-tile-title' }, section.heading),
  el('span', { class: 'agreement-tile-status' }, statusText(section)));
  button.addEventListener('click', () => openSection(index));
  return el('li', {}, button);
}

function printCopy() {
  const { snapshot } = view;
  return el('div', { class: 'agreement-print' },
    el('h2', {}, `${snapshot.title} (${snapshot.version})`),
    el('p', {}, `Client: ${snapshot.client.name}. Dog: ${snapshot.dog.name}. Service: ${snapshot.service.name}.`),
    liveSigningAvailable(snapshot) ? null : el('p', { class: 'agreement-print-mark' }, 'DRAFT - NOT FOR SIGNING'),
    sections().map((section, index) => {
      const record = recordOf(section);
      return el('section', {},
        el('h3', {}, `${pad(index + 1)}. ${section.heading}`),
        el('p', { class: 'agreement-text' }, section.content),
        record ? el('p', { class: 'agreement-print-mark' }, `${record.type === 'initials' ? 'Initials' : 'Signature'} recorded: ${record.value} on ${when(record.recordedAt)}`) : null);
    }),
    el('p', {}, `Document fingerprint: ${snapshot.contentHash}`));
}

function finalCard(summary) {
  const complete = summary.required === 0 || summary.completed === summary.required;
  const printButton = el('button', { type: 'button' }, 'Print or save as PDF');
  printButton.addEventListener('click', () => window.print());
  return el('section', { class: 'agreement-final-card agreement-draft-hide' },
    el('h2', {}, 'Final signature'),
    el('p', {}, complete ? 'Every required section is complete.' : `${summary.required - summary.completed} required ${summary.required - summary.completed === 1 ? 'section is' : 'sections are'} still waiting.`),
    el('p', { class: 'help' }, 'The final signature step is not turned on yet. It opens once the agreement is approved and a signing service is connected.'),
    el('div', { class: 'agreement-actions' }, printButton));
}

function render() {
  const { snapshot } = view;
  const summary = progress();
  const live = liveSigningAvailable(snapshot);
  const others = agreements.length > 1
    ? el('p', {}, 'Your agreements: ', agreements.map(item => el('a', { href: `agreement.html?id=${encodeURIComponent(item.id)}`, class: 'agreement-draft-hide' }, `${item.title} for ${item.dog} `)))
    : null;
  main.replaceChildren(
    el('h1', {}, snapshot.title),
    el('p', { class: 'muted' }, `Version ${snapshot.version}`),
    live ? null : el('div', { class: 'agreement-draft', role: 'note' }, el('strong', {}, 'Draft - not for signing'), 'The wording below is placeholder text until the approved agreement is added. You can look around, but nothing can be signed yet.'),
    others,
    el('dl', { class: 'agreement-facts' }, fact('Client', snapshot.client.name), fact('Dog', snapshot.dog.name), fact('Service', snapshot.service.name), fact('Status', view.status === 'signed' ? 'Signed' : summary.completed ? 'In progress' : 'Not started')),
    el('div', { class: 'agreement-meter' },
      el('label', { for: 'agreement-meter' }, `${summary.completed} of ${summary.required} required sections complete`),
      el('progress', { id: 'agreement-meter', max: Math.max(1, summary.required), value: summary.completed })),
    el('p', { class: 'agreement-draft-hide' }, 'Choose a section box to read it. Each one opens in its own window.'),
    el('ul', { class: 'agreement-grid' }, sections().map(tile)),
    finalCard(summary),
    printCopy());
  main.setAttribute('aria-busy', 'false');
}

async function send(section, method, value) {
  if (busy) return;
  busy = true;
  const message = dialog.querySelector('.agreement-message');
  message.dataset.tone = '';
  message.textContent = 'Saving...';
  try {
    const body = { expectedRevision: view.state.revision, agreementHash: view.snapshot.contentHash };
    if (method === 'POST') body.value = value;
    view = await api(`/api/agreements/${encodeURIComponent(agreementId)}/sections/${encodeURIComponent(section.sectionId)}`, { method, csrf: account.csrfToken, body });
    busy = false;
    paintDialog(method === 'POST' ? 'Saved. This section is complete.' : 'Removed. You can record it again.');
  } catch (error) {
    busy = false;
    message.dataset.tone = 'error';
    message.textContent = error instanceof ApiError ? error.message : 'This could not be saved. Check your connection and try again.';
  }
}

function ackArea(section, record, live) {
  if (!needsAck(section)) return null;
  if (record) {
    const remove = el('button', { type: 'button', class: 'agreement-secondary' }, 'Remove and redo');
    remove.addEventListener('click', () => send(section, 'DELETE'));
    return el('div', { class: 'agreement-final-card' }, el('p', {}, `${record.type === 'initials' ? 'Initials' : 'Signature'} recorded: ${record.value} (${when(record.recordedAt)})`), remove);
  }
  if (!live) return notice('Recording your ' + typeName(section) + ' opens once the approved agreement is added.');
  const confirmRead = el('input', { type: 'checkbox', id: 'ack-read' });
  const input = el('input', { type: 'text', id: 'ack-value', maxlength: section.acknowledgmentType === 'initials' ? '12' : '160', autocomplete: 'off' });
  const form = el('form', { novalidate: '' },
    el('label', { class: 'agreement-check', for: 'ack-read' }, confirmRead, el('span', {}, 'I have read this section.')),
    el('label', { class: 'agreement-field', for: 'ack-value' }, section.acknowledgmentType === 'initials' ? 'Your initials' : 'Your typed signature', input),
    el('button', { type: 'submit' }, section.acknowledgmentType === 'initials' ? 'Record my initials' : 'Record my signature'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const message = dialog.querySelector('.agreement-message');
    if (!confirmRead.checked) { message.dataset.tone = 'error'; message.textContent = 'Please confirm you have read this section.'; return; }
    if (!validSignatureValue(input.value.trim(), section.acknowledgmentType)) { message.dataset.tone = 'error'; message.textContent = `Enter your ${typeName(section)}.`; input.focus(); return; }
    send(section, 'POST', input.value.trim());
  });
  return form;
}

function paintDialog(note = '') {
  const section = sections()[current];
  const total = sections().length;
  const live = liveSigningAvailable(view.snapshot);
  viewed.add(section.sectionId);
  const close = el('button', { type: 'button', class: 'agreement-dialog-close' }, 'Close');
  close.addEventListener('click', () => dialog.close());
  const previous = el('button', { type: 'button', class: 'agreement-secondary' }, 'Previous');
  const next = el('button', { type: 'button', class: 'agreement-secondary' }, 'Next');
  if (current === 0) previous.setAttribute('disabled', '');
  if (current === total - 1) next.setAttribute('disabled', '');
  previous.addEventListener('click', () => go(current - 1));
  next.addEventListener('click', () => go(current + 1));
  const message = el('p', { class: 'agreement-message', role: 'status', 'aria-live': 'polite' }, note);
  dialog.replaceChildren(
    el('div', { class: 'agreement-dialog-head' },
      el('div', {}, el('h2', { id: 'agreement-dialog-title', tabindex: '-1' }, `${pad(current + 1)}  ${section.heading}`), el('p', {}, `Section ${current + 1} of ${total}`)),
      close),
    el('div', { class: 'agreement-dialog-body' }, el('p', { class: 'agreement-text' }, section.content), ackArea(section, recordOf(section), live), message),
    el('div', { class: 'agreement-dialog-foot' }, el('div', {}, previous, next), el('span', { class: 'muted' }, statusText(section))));
}

function go(index) {
  current = Math.min(Math.max(index, 0), sections().length - 1);
  paintDialog();
  dialog.querySelector('#agreement-dialog-title').focus();
  dialog.querySelector('.agreement-dialog-body').scrollTop = 0;
}

function openSection(index) {
  current = index;
  paintDialog();
  dialog.showModal();
  dialog.querySelector('#agreement-dialog-title').focus();
}

function buildDialog() {
  dialog = el('dialog', { class: 'agreement-dialog', 'aria-labelledby': 'agreement-dialog-title' });
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    render();
    main.querySelector(`.agreement-tile[data-index="${current}"]`)?.focus();
    announce.textContent = 'Section closed.';
  });
  document.body.append(dialog);
}

function unavailable(error) {
  const heading = el('h1', {}, 'My agreement');
  if (error instanceof ApiError && error.status === 401) main.replaceChildren(el('h1', {}, 'Sign in required'), signInLinks());
  else if (error instanceof ApiError && error.status === 503) main.replaceChildren(heading, notice('Agreements are not open yet. Taurus K9 will let you know when yours is ready.'));
  else main.replaceChildren(heading, el('p', { role: 'alert' }, 'Your agreement could not be loaded. Please try again later.'));
  main.setAttribute('aria-busy', 'false');
}

async function start() {
  try {
    account = await api('/api/me');
  } catch (error) {
    unavailable(error);
    return;
  }
  if (account.user.role) {
    location.replace('/portal/staff.html');
    return;
  }
  const logout = document.getElementById('logout');
  logout.hidden = false;
  wireLogout(logout, () => account.csrfToken);
  const list = await attempt(() => api('/api/agreements'));
  if (list.error) { unavailable(list.error); return; }
  agreements = list.data.agreements;
  if (!agreements.length) {
    main.replaceChildren(el('h1', {}, 'My agreement'), notice('No agreement has been assigned to you yet. Taurus K9 will assign yours when you enroll.'));
    main.setAttribute('aria-busy', 'false');
    return;
  }
  const wanted = new URLSearchParams(location.search).get('id');
  agreementId = (agreements.find(item => item.id === wanted) || agreements[0]).id;
  const loaded = await attempt(() => api(`/api/agreements/${encodeURIComponent(agreementId)}`));
  if (loaded.error) { unavailable(loaded.error); return; }
  view = loaded.data;
  buildDialog();
  render();
  announce.textContent = 'Agreement loaded.';
}

start();
