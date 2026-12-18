import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { collect, executeCleanup, planCleanup, sourceSchema, validateConfig } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const evidence = () => ({ raw: true, screenshot: false, max_files: 2, max_bytes: 8192, retain_seconds: 600 });
const retention = () => ({ retain_days: 1, source_max_days: 2 });
function input() {
  return source({ evidence: evidence(), retention: retention(), session_ref: 'local', session_idle_seconds: 1,
    session_clear_on_auth_failure: true });
}

for (const path of ['evidence', 'evidence.raw', 'evidence.screenshot', 'evidence.max_files', 'evidence.max_bytes',
  'evidence.retain_seconds', 'retention', 'retention.retain_days', 'retention.source_max_days',
  'session_ref', 'session_idle_seconds', 'session_clear_on_auth_failure']) {
  test('S5.3 public schema requires explicit ' + path, async () => {
    const [field, member] = path.split('.');
    for (const kind of ['inherited', 'nonenumerable prototype', 'hidden', 'getter', 'throwing getter']) {
      const config = input();
      const owner = member ? config[field] : config, key = member ?? field;
      const value = owner[key];
      let calls = 0;
      if (kind === 'inherited' || kind === 'nonenumerable prototype') {
        delete owner[key];
        Object.setPrototypeOf(owner, Object.defineProperty({}, key, { value, enumerable: kind === 'inherited' }));
      } else if (kind === 'hidden') Object.defineProperty(owner, key, { enumerable: false });
      else Object.defineProperty(owner, key, { enumerable: true, get() {
        calls++;
        if (kind === 'throwing getter') throw new Error('unexpected read');
        return value;
      } });
      assert.equal(sourceSchema.safeParse(config).success, false, kind);
      assert.throws(() => sourceSchema.parse(config), z.ZodError);
      assert.equal((await sourceSchema.safeParseAsync(config)).success, false);
      await assert.rejects(sourceSchema.parseAsync(config), z.ZodError);
      assert.ok((await sourceSchema['~standard'].validate(config)).issues?.length);
      if (member) {
        const nested = sourceSchema.shape[field].unwrap();
        assert.equal(nested.safeParse(owner).success, false);
      }
      assert.equal(calls, 0);
    }
  });
}

for (const [name, schema] of [
  ['original', sourceSchema], ['clone', sourceSchema.clone()], ['partial', sourceSchema.partial()],
  ['extend', sourceSchema.extend({ extra: z.string().optional() })],
  ['refine', sourceSchema.refine(() => true)],
]) {
  test('S5.3 public schema pins both policies before sibling reads / ' + name, () => {
    const config = source({ evidence: { ...evidence(), raw: false }, retention: retention() });
    Object.defineProperty(config.allowed_hosts, '0', { get() {
      config.evidence.raw = true;
      config.retention.retain_days = 0;
      return '127.0.0.1';
    } });
    const parsed = schema.parse(config);
    assert.equal(config.evidence.raw, true);
    assert.equal(config.retention.retain_days, 0);
    assert.equal(parsed.evidence.raw, false);
    assert.equal(parsed.retention.retain_days, 1);
  });
}

test('S5.3 public schema preserves object API, defaults and explicit extensions', () => {
  assert.ok(sourceSchema instanceof z.ZodObject);
  const frozen = values => Object.freeze(Object.assign(Object.create(null), values));
  const config = frozen(source({ evidence: frozen({ ...evidence(), screenshot: undefined }), retention: frozen({}) }));
  const parsed = sourceSchema.parse(config);
  assert.deepEqual(parsed.evidence, evidence());
  assert.deepEqual(parsed.retention, { retain_days: 7 });
  assert.deepEqual(sourceSchema.encode(parsed), parsed);
  assert.deepEqual(validateConfig(parsed), validateConfig(config));
  assert.deepEqual(sourceSchema.pick({ retention: true }).parse({ retention: {} }), { retention: { retain_days: 7 } });
  const other = sourceSchema.extend({ evidence: z.string(), retention: z.number() });
  assert.equal(other.parse(source({ evidence: 'external', retention: 5 })).evidence, 'external');
  const extra = source({ label: 'test' });
  assert.equal(sourceSchema.safeParse(extra).success, false);
  assert.equal(sourceSchema.loose().parse(extra).label, 'test');
  assert.equal(Object.hasOwn(sourceSchema.strip().parse(extra), 'label'), false);
  assert.equal(sourceSchema.safeParse(source({ evidence: { ...evidence(), max_files: 0 } })).error.issues[0].path.join('.'), 'evidence.max_files');
});

test('S5.3 implicit retention fails inside composite schemas without reading a getter', async () => {
  let calls = 0;
  const config = source({ retention: Object.defineProperty({}, 'retain_days', { enumerable: true, get() { calls++; return 0; } }) });
  const bundle = z.object({ sources: z.array(sourceSchema) });
  const result = await bundle.safeParseAsync({ sources: [source(), config] });
  assert.equal(result.success, false);
  assert.deepEqual(result.error.issues[0].path, ['sources', 1, 'retention']);
  assert.equal(calls, 0);
});

test('S5.3 recursive source extensions resolve lazily and check each child', () => {
  const tree = sourceSchema.extend({ get children() { return tree.array().optional(); } });
  const child = source({ retention: retention() });
  assert.deepEqual(tree.parse(source({ children: [child] })).children[0].retention, retention());
  Object.defineProperty(child.retention, 'retain_days', { enumerable: false });
  assert.equal(tree.safeParse(source({ children: [child] })).success, false);
});

for (const key of ['evidence', 'retention']) {
  test('S5.3 schema before collect cannot authorize implicit ' + key, async t => {
    const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 's53-schema-'));
    t.after(() => site.close());
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
    const run = config => Array.fromAsync(collect(request, { data_dir, source: sourceSchema.parse(config) }));
    const implicit = Object.assign(Object.create({ [key]: key === 'evidence' ? evidence() : { retain_days: 0 } }),
      source({ respect_robots_txt: false }));
    await assert.rejects(async () => run(implicit), z.ZodError);
    assert.deepEqual(site.hits, []);
    assert.deepEqual(await readdir(data_dir), []);
    const rows = await run(source({ respect_robots_txt: false, [key]: implicit[key] }));
    const id = rows[0].run_id;
    assert.equal(rows.at(-1).data.status, 'success');
    assert.equal(site.hits.length, 1);
    if (key === 'evidence') {
      assert.equal((await readdir(join(data_dir, 'runs', id, 'artifacts'))).length, 1);
      assert.equal((await planCleanup({ data_dir, run_ids: [id] })).totals.candidates, 0);
    } else if (process.platform === 'linux') {
      assert.equal((await executeCleanup({ data_dir, run_ids: [id] })).totals.deleted_runs, 1);
    }
  });
}
