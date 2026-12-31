import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const code = await readFile(new URL('../js/hubspot-tracking.js', import.meta.url), 'utf8');

function page(consent) {
  const handlers = {};
  const added = [];
  const context = {
    CONSENT: consent,
    setTimeout: fn => fn(),
    document: {
      body: { appendChild: node => added.push(node) },
      createElement: () => ({}),
      getElementById: id => ({ addEventListener: (type, fn) => { handlers[id] = fn; } })
    }
  };
  vm.runInNewContext(code, context);
  return { click: id => handlers[id](), added };
}

test('nothing loads before the visitor makes a choice', () => {
  const site = page({ analytics: true, marketing: false });
  assert.equal(site.added.length, 0);
});

test('Accept all loads the HubSpot script once', () => {
  const consent = { analytics: true, marketing: false };
  const site = page(consent);
  consent.analytics = true;
  consent.marketing = true;
  site.click('ckAccept');
  site.click('ckSave');
  assert.equal(site.added.length, 1);
  assert.equal(site.added[0].src, 'https://js.hs-scripts.com/242184033.js');
});

test('Save with both options off loads nothing', () => {
  const consent = { analytics: true, marketing: false };
  const site = page(consent);
  consent.analytics = false;
  site.click('ckSave');
  assert.equal(site.added.length, 0);
});

test('the home page loads the tracking file after script.js and the privacy page does not load it', async () => {
  const home = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const privacy = await readFile(new URL('../privacy.html', import.meta.url), 'utf8');
  assert.ok(home.indexOf('js/script.js') > -1);
  assert.ok(home.indexOf('js/hubspot-tracking.js') > home.indexOf('js/script.js'));
  assert.ok(!privacy.includes('hubspot-tracking'));
});
