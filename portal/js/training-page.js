import { api, ApiError, attempt, card, dateText, el, isStatus, notice, signInLinks, wireLogout } from './common.js';

const main = document.getElementById('content');
const announce = document.getElementById('route-status');
const embedSandbox = 'allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox';
let player;

function lines(message) {
  return message.split('\n').flatMap((line, index) => index ? [el('br'), line] : [line]);
}

function byDog(items) {
  const dogs = new Map();
  for (const item of items) {
    if (!dogs.has(item.dogId)) dogs.set(item.dogId, { name: item.dogName, items: [] });
    dogs.get(item.dogId).items.push(item);
  }
  return [...dogs.values()];
}

function openVideo(video) {
  if (!player) {
    player = el('dialog', { class: 'video-dialog', 'aria-labelledby': 'video-title' });
    player.addEventListener('close', () => player.replaceChildren());
    player.addEventListener('click', event => { if (event.target === player) player.close(); });
    document.body.append(player);
  }
  const close = el('button', { type: 'button', class: 'video-close' }, 'Close');
  close.addEventListener('click', () => player.close());
  player.replaceChildren(
    el('div', { class: 'video-head' }, el('h2', { id: 'video-title' }, video.title), close),
    el('iframe', {
      class: 'video-frame', title: `${video.title} (training video)`,
      src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.youtubeId)}?rel=0&playsinline=1`,
      referrerpolicy: 'strict-origin-when-cross-origin', sandbox: embedSandbox,
      allow: 'encrypted-media; picture-in-picture; fullscreen', allowfullscreen: ''
    }));
  player.showModal();
}

function statusBody(result) {
  if (result.error) {
    return notice(isStatus(result, 503)
      ? 'Training updates will appear here once they are turned on.'
      : 'Training updates could not be loaded. Refresh to try again.');
  }
  const groups = byDog(result.data.updates);
  if (!groups.length) return notice('No training updates yet. Taurus K9 will post them here.');
  return el('div', { class: 'dash-grid' }, groups.map(group => card(group.name,
    group.items.map(update => el('p', {}, el('small', { class: 'muted' }, dateText(update.createdAt)), el('br'), lines(update.message))))));
}

function videosBody(result) {
  if (result.error) {
    return notice(isStatus(result, 503)
      ? 'Training videos will appear here once they are turned on.'
      : 'Training videos could not be loaded. Refresh to try again.');
  }
  const groups = byDog(result.data.videos);
  if (!groups.length) return notice('No training videos yet. Taurus K9 will post them here.');
  return el('div', { class: 'dash-grid' }, groups.map(group => card(group.name,
    el('ul', { class: 'video-list' }, group.items.map(video => {
      const watch = el('button', { type: 'button', class: 'video-watch' }, `Watch: ${video.title}`);
      watch.addEventListener('click', () => openVideo(video));
      return el('li', {}, watch, el('small', { class: 'muted' }, dateText(video.createdAt)));
    })))));
}

const pages = {
  status: { title: 'Training status', path: '/api/dog-updates', body: statusBody },
  videos: { title: 'Training videos', path: '/api/dog-videos', body: videosBody }
};

async function start() {
  const config = pages[document.body.dataset.page];
  if (!config) return;
  let account;
  try {
    account = await api('/api/me');
  } catch (error) {
    const signedOut = error instanceof ApiError && error.status === 401;
    main.replaceChildren(el('h1', {}, signedOut ? 'Sign in required' : `${config.title} unavailable`),
      signedOut ? signInLinks() : el('p', { role: 'alert' }, 'This page is unavailable. Please try again later.'));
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
  const result = await attempt(() => api(config.path));
  main.replaceChildren(el('h1', {}, config.title), config.body(result));
  main.setAttribute('aria-busy', 'false');
  announce.textContent = `${config.title} loaded.`;
}

start();
