import { parseUniqueJson } from '../adapters/plain-json.js';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { CollectorError } from '../contracts/errors.js';
import type { CollectRequest, SourceConfig } from '../contracts/schemas.js';
import { readBoundedFile, readBoundedUtf8 } from '../storage/bounded-file.js';

const grant = z.strictObject({
  id: z.string(), version: z.string(), source_id: z.string(), url: z.string(),
  method: z.enum(['GET', 'HEAD']),
  value_from: z.union([
    z.strictObject({ env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }),
    z.strictObject({ file: z.string().refine(isAbsolute) }),
  ]),
});

// The caller supplies a trusted grant outside the source and the journal.
// Its endpoint, method and reference must agree even on a resumed run.
export async function resolveCredential(source: SourceConfig, request: CollectRequest, manifest?: string): Promise<string | undefined> {
  const ref = source.credential_ref;
  if (!ref) return;
  try {
    if (!manifest || !isAbsolute(manifest)) throw new Error();
    const g = grant.parse(parseUniqueJson(await readBoundedUtf8(manifest, 16384)));
    const url = new URL(g.url);
    if (g.id !== ref.id || g.version !== ref.version || g.source_id !== source.source_id ||
        g.method !== (source.http_request?.method ?? 'GET') || g.url !== url.href ||
        request.seed_urls.some(input => new URL(input).href !== g.url) ||
        (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error();
    const via = g.value_from;
    const value = 'env' in via ? process.env[via.env]
      : new TextDecoder('utf8', { fatal: true }).decode(await readBoundedFile(via.file, 8192, true)).replace(/\r?\n$/, '');
    if (!value || !/^[A-Za-z0-9._~+/-]{8,4096}={0,2}$/.test(value) ||
        JSON.stringify([source, request]).includes(value)) throw new Error();
    return value;
  } catch {
    throw new CollectorError('AUTH_REQUIRED', 'credentials', 'Missing, invalid or mismatched local credential grant.');
  }
}

export function rejectReflection(value: unknown, secret?: string): void {
  if (secret && JSON.stringify(value).includes(secret))
    throw new CollectorError('POLICY_DENIED', 'credentials', 'Credential reflection rejected.');
}
