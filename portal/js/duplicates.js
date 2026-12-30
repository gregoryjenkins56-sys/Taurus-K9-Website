import { api, ApiError, attempt, dateText, el, notice, table } from './common.js';

const dash = '\u2014';

const ageText = dog => dog.birthDate ? `Born ${dog.birthDate}` : dog.approximateAge || dash;

function actionCell(dog, buttons, status, getCsrf) {
  if (!dog.deletable) return el('span', {}, el('strong', {}, 'Keep'), ' ', el('small', {}, dog.reason));
  const remove = el('button', { type: 'button' }, 'Remove this copy');
  buttons.push(remove);
  remove.addEventListener('click', async () => {
    if (!remove.dataset.armed) {
      remove.dataset.armed = '1';
      remove.textContent = 'Click again to remove';
      return;
    }
    for (const button of buttons) button.disabled = true;
    status.textContent = 'Removing...';
    try {
      await api(`/api/admin/duplicates/dogs/${encodeURIComponent(dog.id)}`, { method: 'DELETE', csrf: getCsrf() });
      remove.textContent = 'Removed';
      status.textContent = `Removed the extra copy of ${dog.name}. Reload this page to refresh the list.`;
    } catch (error) {
      for (const button of buttons) {
        button.disabled = false;
        delete button.dataset.armed;
        button.textContent = 'Remove this copy';
      }
      status.textContent = error instanceof ApiError ? error.message : 'Unable to remove. Please try again.';
    }
  });
  return remove;
}

function groupPanel(group, status, getCsrf) {
  const buttons = [];
  const rows = group.dogs.map(dog => [
    dog.name, dog.breed || dash, ageText(dog), dateText(dog.createdAt),
    dog.attached.length ? dog.attached.join(', ') : 'Nothing attached',
    actionCell(dog, buttons, status, getCsrf)
  ]);
  return el('section', { class: 's-panel' },
    table(`${group.name} \u2014 ${group.contactName}`, ['Dog', 'Breed', 'Age', 'Added', 'Attached records', 'Action'], rows));
}

export async function duplicatesView(getCsrf) {
  const result = await attempt(() => api('/api/admin/duplicates'));
  if (result.error) return [notice(result.error instanceof ApiError ? result.error.message : 'Duplicates could not be loaded.')];
  const { groups, limit } = result.data;
  if (!groups.length) {
    return [notice('No duplicate dogs found. A duplicate is two dogs with the same name in the same household.')];
  }
  const status = el('p', { class: 's-hint', role: 'status' });
  return [
    notice('Each group is two or more dogs with the same name in one household. Only a copy with nothing attached can be removed: no training enrollments, daily updates, videos, signed agreements or vet files. Every removal is saved so it can be restored, and it is recorded in the audit history.'),
    ...groups.map(group => groupPanel(group, status, getCsrf)),
    el('p', { class: 's-hint' }, `Showing up to ${limit} dogs.`),
    status
  ];
}
