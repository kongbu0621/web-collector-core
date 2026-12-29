import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSessions } from './rf4-session.mjs';

test('RF4 session failures report the phase and approved error codes without disclosing private data', async () => {
  const secret = 'private data';
  const site = { base: secret, hits: [] };
  const run = collect => checkSessions({ old: { collect }, prior: 'rf3', site, source: () => ({}), data: secret });
  for (const code of ['TIMEOUT', 'CONTENT_INVALID', secret]) {
    await assert.rejects(run(async function* () {
      site.hits.push({ url: '/set-session', headers: { cookie: secret } });
      yield { type: 'run_started', data: { adapter_version: 'rf3' } };
      yield { type: 'page_result', data: { error: { code, message: secret } } };
      yield { type: 'run_finished', data: { status: 'failed' } };
    }), { message: 'RF4 session save collection ' + (code === secret ? 'UNCLASSIFIED' : code) + ' requests=1' });
  }
  await assert.rejects(run(async function* () {
    throw Object.assign(new Error(secret), { code: secret });
  }), { message: 'RF4 session save collection UNCLASSIFIED requests=0' });
});
