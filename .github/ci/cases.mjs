import { relative, sep } from 'node:path';
import { tap } from 'node:test/reporters';
import { sha } from './evidence.mjs';

// Render pass events with Node's own escaping. Ignore variable timings and
// diagnostics, retaining the name, nesting and ordinal of each result.
async function passDigest(passes) {
  let text = '';
  for await (const chunk of tap(passes)) text += chunk;
  const lines = text.split(/\r?\n/).filter(line => /^ *ok \d+ - /.test(line));
  return sha(JSON.stringify(lines));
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
