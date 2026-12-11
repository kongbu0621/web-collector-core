import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { sourceSchema, requestSchema, recordSchema, pageSchema, summarySchema, eventSchema, exportSchema, cleanupSchema, cleanupResultSchema, adapterManifestSchema, adapterResultSchema } from '../dist/index.js';

const definitions = { 'adapter-manifest': adapterManifestSchema, 'adapter-result': adapterResultSchema, source: sourceSchema, request: requestSchema, record: recordSchema, page: pageSchema, summary: summarySchema, event: eventSchema, export: exportSchema, cleanup: cleanupSchema, 'cleanup-result': cleanupResultSchema };
await mkdir(new URL('../schemas/', import.meta.url), { recursive: true });
for (const [name, schema] of Object.entries(definitions)) {
  const text = JSON.stringify(z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }), null, 2) + '\n';
  const path = new URL(`../schemas/${name}.schema.json`, import.meta.url);
  if (process.argv.includes('--check')) {
    if (await readFile(path, 'utf8') !== text) throw new Error(`Generated schema drift: ${name}`);
  } else await writeFile(path, text);
}
console.log(`Schemas ${process.argv.includes('--check') ? 'verified' : 'generated'}: ${Object.keys(definitions).length}`);
