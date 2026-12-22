import { relative, sep } from 'node:path';

// A file with no registered tests gets a synthetic file-level TAP pass.
// Only the isolated test process can supply its own per-file summary.
export default async function* cases(events) {
  for await (const { type, data } of events) {
    if (type !== 'test:summary' || !data.entryFile) continue;
    const file = relative(process.cwd(), data.entryFile).split(sep).join('/');
    yield JSON.stringify({ file, success: data.success, counts: data.counts }) + '\n';
  }
}
