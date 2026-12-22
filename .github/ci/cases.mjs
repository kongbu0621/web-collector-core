import assert from 'node:assert/strict';
import { relative, sep } from 'node:path';
import { tap } from 'node:test/reporters';
import { sha } from './evidence.mjs';

// Use Node's escaping for the result line, but take test vs suite directly
// from the event, independently of the TAP metadata parsed at aggregation.
async function passDigest(passes) {
  let text = '';
  for await (const chunk of tap(passes)) text += chunk;
  const lines = text.split(/\r?\n/).filter(line => /^ *ok \d+ - /.test(line));
  assert.equal(lines.length, passes.length, 'Expected one result per pass event');
  return sha(JSON.stringify(lines.map((line, i) => [line, passes[i].data.details.type])));
}

export default async function* cases(events) {
  const pending = new Map();
  for await (const event of events) {
    const { type, data } = event;
    if (!data.entryFile) continue;
    if (type === 'test:pass') {
      if (!pending.has(data.entryFile)) pending.set(data.entryFile, []);
      pending.get(data.entryFile).push(event);
    }
    // Empty files can get a synthetic TAP pass without a file summary.
    if (type !== 'test:summary') continue;
    const file = relative(process.cwd(), data.entryFile).split(sep).join('/');
    const resultsSha256 = await passDigest(pending.get(data.entryFile) ?? []);
    pending.delete(data.entryFile);
    yield JSON.stringify({ file, success: data.success, counts: data.counts, resultsSha256 }) + '\n';
  }
}
