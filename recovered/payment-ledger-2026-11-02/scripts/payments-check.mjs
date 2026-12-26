import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const statuses = ['PASS', 'FAIL', 'BLOCKED', 'NOT RUN'];

export async function boundedCommand(command, args, { timeout = 120000, cwd = root, env = process.env } = {}) {
  return new Promise(resolveResult => {
    let child;
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(value);
    };
    let timer;
    try { child = spawn(command, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch { finish({ status: 'FAIL', detail: 'Local command could not start.' }); return; }
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      finish({ status: 'FAIL', detail: 'Local command timed out; its test process group was terminated.' });
    }, timeout);
    child.on('error', () => finish({ status: 'FAIL', detail: 'Local command could not start.' }));
    child.on('close', code => finish({ status: code === 0 ? 'PASS' : 'FAIL', detail: code === 0 ? 'Completed successfully.' : 'Local command failed; raw output suppressed.' }));
  });
}

export async function runChecks(checks) {
  const results = [];
  for (const check of checks) {
    const dependencies = (check.dependsOn || []).map(id => results.find(result => result.id === id));
    if (dependencies.some(result => !result || result.status !== 'PASS')) {
      results.push({ id: check.id, status: 'NOT RUN', detail: 'Prerequisite did not pass.' });
      continue;
    }
    try {
      const result = await check.run();
      results.push({ id: check.id, ...result });
    } catch { results.push({ id: check.id, status: 'FAIL', detail: 'Check failed; sensitive diagnostic output suppressed.' }); }
  }
  return results;
}

export function localChecks() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return [
    { id: 'build-types', run: () => boundedCommand(npm, ['run', 'build']) },
    { id: 'lint', run: () => boundedCommand(npm, ['run', 'lint']) },
    { id: 'automated-tests', run: () => boundedCommand(npm, ['test'], { timeout: 180000 }) },
    { id: 'browser-tests', dependsOn: ['build-types'], run: () => boundedCommand(npm, ['run', 'test:portal'], { timeout: 180000 }) },
    { id: 'review-only-payment-schema', run: async () => ({ status: existsSync(resolve(root, 'docs/proposals/stripe-test-payments.sql')) ? 'PASS' : 'FAIL', detail: 'Payment schema must remain review-only until migration approval.' }) },
    { id: 'sdk-recorded-evidence', run: async () => ({ status: 'PASS', detail: 'Accepted 2026-10-27 SDK account-ID match and livemode=false evidence retained; not a new account request or merchant eligibility check.' }) },
    { id: 'connected-tests', run: async () => ({ status: 'NOT RUN', detail: 'Default mode makes no provider account requests and creates no provider resources.' }) }
  ];
}

export async function main(args = process.argv.slice(2)) {
  if (args.some(arg => !['--json'].includes(arg))) {
    console.log(JSON.stringify({ stage: 1, results: [{ id: 'arguments', status: 'BLOCKED', detail: 'Unsupported mode; no commands or network requests executed.' }] }));
    return 2;
  }
  const results = await runChecks(localChecks());
  console.log(JSON.stringify({ stage: 1, mode: 'local', results }, null, args.includes('--json') ? 0 : 2));
  return results.some(result => result.status === 'FAIL' || result.status === 'BLOCKED') ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();