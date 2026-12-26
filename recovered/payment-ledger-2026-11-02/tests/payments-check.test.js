import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChecks, boundedCommand } from '../scripts/payments-check.mjs';

test('payment orchestration continues independent checks and skips failed dependencies', async () => {
  const invoked = [];
  const results = await runChecks([
    { id: 'failed', run: async () => ({ status: 'FAIL', detail: 'Expected failure.' }) },
    { id: 'dependent', dependsOn: ['failed'], run: async () => { invoked.push('dependent'); return { status: 'PASS' }; } },
    { id: 'independent', run: async () => { invoked.push('independent'); return { status: 'PASS' }; } }
  ]);
  assert.deepEqual(results.map(result => result.status), ['FAIL', 'NOT RUN', 'PASS']);
  assert.deepEqual(invoked, ['independent']);
});

test('command failures and output cannot leak raw diagnostics', async () => {
  const result = await boundedCommand(process.execPath, ['-e', 'console.error("private fixture");process.exit(1)']);
  assert.equal(result.status, 'FAIL');
  assert.equal(JSON.stringify(result).includes('private fixture'), false);
});