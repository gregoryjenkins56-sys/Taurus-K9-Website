import { HttpError } from './auth.ts';
import type { Env } from './auth.ts';

const endpoint = 'https://api.cloudmersive.com/virus/scan/file';
const unavailable = () => new HttpError(503, 'The security scan is unavailable, so this file was not saved. Please try again later.');

// Must not exceed the scanner plan's file limit: 3.5 MB on Cloudmersive's free plan.
export function scanLimit(env: Env) {
  const limit = Number(env.VET_SCAN_MAX_BYTES);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 3_500_000;
}

export function requireScanner(env: Env) {
  if (!env.CLOUDMERSIVE_API_KEY) throw new HttpError(503, 'Uploads are not open yet. Contact Taurus K9.');
  return env.CLOUDMERSIVE_API_KEY;
}

// Resolves true only on an explicit clean verdict and false only on an explicit unclean one.
// Every other outcome throws, so a file is never saved without a completed scan.
export async function isClean(env: Env, bytes: Uint8Array, extension: string) {
  const key = requireScanner(env);
  for (let attempt = 0; ; attempt++) {
    let verdict: unknown;
    try {
      const body = new FormData();
      // Neutral name: client and dog names are not sent to the scanner.
      body.append('inputFile', new Blob([bytes as Uint8Array<ArrayBuffer>]), `record.${extension}`);
      const response = await fetch(endpoint, { method: 'POST', headers: { Apikey: key }, body, signal: AbortSignal.timeout(30000) });
      if (response.status === 429 && attempt === 0) {
        void response.body?.cancel();
        await new Promise(resolve => setTimeout(resolve, 1200));
        continue;
      }
      if (!response.ok) {
        console.error('vet_scan_failed', { status: response.status });
        void response.body?.cancel();
        throw unavailable();
      }
      verdict = (await response.json() as { CleanResult?: unknown } | null)?.CleanResult;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.error('vet_scan_failed', { name: error instanceof Error ? error.name : 'UnknownError' });
      throw unavailable();
    }
    if (typeof verdict !== 'boolean') { console.error('vet_scan_failed', { name: 'UnexpectedResponse' }); throw unavailable(); }
    return verdict;
  }
}
