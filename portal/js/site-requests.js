import { api, ApiError, el } from './common.js';
import { betterPlatform, platforms } from './site-request-match.js';

const pages = {
  github: 'https://github.com/gregoryjenkins56-sys/Taurus-K9-Website/pulls',
  cloudflare: 'https://dash.cloudflare.com/?to=/:account/workers-and-pages',
  perplexity: 'https://www.perplexity.ai/'
};

function popup(title, text, ...actions) {
  const close = el('button', { type: 'button' }, actions.length ? 'Cancel' : 'Close');
  const dialog = el('dialog', { class: 's-dialog', 'aria-label': title },
    el('h3', {}, title), [text].flat().map(line => el('p', {}, line)), el('div', { class: 's-dialog-actions' }, actions, close));
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function websitePanel(csrf) {
  const message = el('textarea', { rows: '4', maxlength: '2000' });
  const status = el('p', { class: 's-hint', role: 'status' });
  const buttons = {};

  async function send() {
    const text = message.value.trim();
    if (text.length < 10) { status.textContent = 'Describe the change first (at least 10 characters).'; return; }
    buttons.copilot.disabled = true;
    status.textContent = 'Sending...';
    try {
      const result = await api('/api/admin/site-requests', { method: 'POST', csrf, body: { message: text } });
      message.value = '';
      status.replaceChildren(result.assigned ? 'Sent to Copilot. ' : 'Saved on GitHub. Open it and assign Copilot to start the work. ',
        el('a', { href: result.url, target: '_blank', rel: 'noopener noreferrer' }, `Open request #${result.number}`));
    } catch (error) {
      status.textContent = error instanceof ApiError ? error.message : 'Unable to send. Please try again.';
    } finally { buttons.copilot.disabled = false; }
  }

  function run(key) {
    if (key === 'copilot') { send(); return; }
    const text = message.value.trim();
    // Copy and open inside the click so the browser does not block the new tab.
    if (text && navigator.clipboard) {
      navigator.clipboard.writeText(text).then(
        () => { status.textContent = `Copied. Paste it into ${platforms[key].name}.`; },
        () => { status.textContent = 'Could not copy. Select the text and copy it yourself.'; });
    }
    window.open(pages[key], '_blank', 'noopener,noreferrer');
  }

  function choose(key) {
    const better = message.value.trim() ? betterPlatform(message.value, key) : null;
    if (!better) { run(key); return; }
    const use = el('button', { type: 'button' }, `Use ${platforms[better].name}`);
    const anyway = el('button', { type: 'button' }, `Use ${platforms[key].name} anyway`);
    const dialog = popup(`${platforms[better].name} may be a better fit`,
      [`${platforms[key].name}: ${platforms[key].role}`, `Try ${platforms[better].name}: ${platforms[better].role}`], use, anyway);
    use.addEventListener('click', () => { dialog.close(); run(better); });
    anyway.addEventListener('click', () => { dialog.close(); run(key); });
  }

  const choices = Object.entries(platforms).map(([key, platform]) => {
    buttons[key] = el('button', { type: 'button' }, key === 'copilot' ? 'Send to Copilot' : `Open ${platform.name}`);
    const help = el('button', { type: 'button', class: 's-help', 'aria-label': `What does ${platform.name} do?` }, '?');
    buttons[key].addEventListener('click', () => choose(key));
    help.addEventListener('click', () => popup(`What ${platform.name} does`, platform.role));
    return el('div', { class: 's-choice' }, buttons[key], help);
  });

  return el('div', { class: 's-form' },
    el('label', {}, 'What should change on the website?', message),
    el('p', { class: 's-hint' }, 'Requests are public. Do not include client names, dog names, phone numbers, emails or passwords.'),
    el('div', { class: 's-choices' }, choices), status);
}
