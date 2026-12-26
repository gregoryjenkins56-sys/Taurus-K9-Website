import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let miniflare;
let db;

before(async () => {
  miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    d1Persist: false,
    script: 'export default { fetch() { return new Response("isolated schema test"); } }',
    compatibilityDate: '2026-10-19',
    d1Databases: ['DB']
  }));
  db = await miniflare.getD1Database('DB');
  for (const file of ['0001_foundation.sql', '0002_hubspot_sync.sql', '0003_contract_signing.sql', '0004_payment_ledger.sql']) {
    const schema = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    const statements = file === '0001_foundation.sql'
      ? schema.split(';')
      : schema.split('--> statement-breakpoint');
    for (const statement of statements.map(value => value.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
});

after(async () => { await miniflare?.dispose(); });

test('ordered additive migrations install HubSpot contact, deal, and payment ledger schemas', async () => {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(row => row.name);
  for (const table of ['hubspot_sync_jobs', 'hubspot_deal_mappings', 'stripe_customer_mappings', 'payment_requests',
    'payment_attempts', 'payment_records', 'payment_refunds', 'stripe_webhook_events', 'hubspot_payment_sync_jobs']) {
    assert.ok(tables.includes(table), `${table} should be installed`);
  }
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
  const migrations = ['0001_foundation.sql', '0002_hubspot_sync.sql', '0003_contract_signing.sql', '0004_payment_ledger.sql'];
  assert.equal(new Set(migrations.map(file => file.slice(0, 4))).size, migrations.length);
});

test('payment requests snapshot integer USD amounts and reject duplicate enrollment purposes', async () => {
  await db.prepare("INSERT INTO users(id,issuer,subject,display_name) VALUES ('admin','test','admin','Test admin'),('client','test','client','Test client')").run();
  await db.prepare("INSERT INTO staff_roles(user_id,role) VALUES ('admin','admin')").run();
  await db.prepare("INSERT INTO households(id,contact_name) VALUES ('household','Test household')").run();
  await db.prepare("INSERT INTO memberships(user_id,household_id) VALUES ('client','household')").run();
  await db.prepare("INSERT INTO dogs(id,household_id,name) VALUES ('dog','household','Test dog')").run();
  await db.prepare("INSERT INTO training_programs(id,name,price_minor,deposit_minor,currency) VALUES ('program','Test program',0,0,'USD')").run();
  await db.prepare("INSERT INTO enrollments(id,dog_id,program_id) VALUES ('enrollment','dog','program')").run();
  await db.prepare("INSERT INTO hubspot_deal_mappings(enrollment_id,household_id,hubspot_contact_id,hubspot_deal_id,configured_by_user_id,configured_at) VALUES ('enrollment','household','1001','2001','admin',1)").run();
  const insert = db.prepare(`INSERT INTO payment_requests(id,client_user_id,household_id,enrollment_id,purpose,description,amount_minor,currency,account_id,hubspot_contact_id,hubspot_deal_id,created_by_user_id,created_at,updated_at)
    VALUES ('request','client','household','enrollment','deposit','Test deposit',100,'USD','acct_test','1001','2001','admin',1,1)`);
  await insert.run();
  assert.equal((await db.prepare('SELECT amount_minor,currency FROM payment_requests WHERE id=?').bind('request').first()).amount_minor, 100);
  await assert.rejects(db.prepare(`INSERT INTO payment_requests(id,client_user_id,household_id,enrollment_id,purpose,description,amount_minor,currency,account_id,hubspot_contact_id,hubspot_deal_id,created_by_user_id,created_at,updated_at)
    VALUES ('duplicate','client','household','enrollment','deposit','Duplicate',100,'USD','acct_test','1001','2001','admin',1,1)`).run());
});