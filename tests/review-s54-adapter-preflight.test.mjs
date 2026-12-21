import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { collectMany, loadAdapterRegistry, readRun, resume } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';
import { adapterManifest, moduleCode, validResult } from './plugin-fixture.mjs';

const unavailable = { code: 'CAPABILITY_UNAVAILABLE', stage: 'adapter_registry' };
const plugin = { adapter: 'plugin', id: 'mixed-pages', version: '1.0.0' };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 's54-registration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const data_dir = join(root, 'data');
  await mkdir(data_dir);
  // Reserve a browser slot without needing an installed browser. HTTP can
  // finish the first job while the second is still waiting for its slot.
  function job(source_id, extraction) {
    return {
      source: source({ source_id, mode: 'auto', allowed_backends: ['impit', 'chromium'], respect_robots_txt: false,
        ...(extraction && { extraction }) }),
      request: { schema_version: '4', source_id, seed_urls: [site.base + '/ok?' + source_id] },
    };
  }
  const jobs = [job('plain'), job('custom', { ...plugin })];
  const manifest = await adapterManifest(root, { code: moduleCode('return ' + validResult) });
  const registry = await loadAdapterRegistry(manifest);
  const options = { data_dir, limits: { max_browsers: 1 } };
  async function untouched() {
    assert.deepEqual(site.hits.map(hit => hit.url), []);
    assert.deepEqual(await readdir(data_dir), []);
  }
  async function reject(expected = unavailable) {
    const events = [];
    await assert.rejects(async () => {
      for await (const item of collectMany(jobs, options)) events.push(item.event.type);
    }, expected);
    assert.deepEqual(events, []);
    await untouched();
  }
  return { root, site, jobs, options, registry, manifest, reject, untouched };
}

for (const max_browsers of [1, 2]) for (const first of [false, true]) {
  test('S5.4 unregistered plugin before batch startup / slots ' + max_browsers + ' first ' + first, async t => {
    const { jobs, options, reject } = await setup(t);
    options.limits.max_browsers = max_browsers;
    if (first) jobs.reverse();
    await reject();
  });
}

for (const field of ['id', 'version']) {
  test('S5.4 check registered ' + field + ' for every job, even on a pre-paused batch', async t => {
    const { jobs, options, registry, reject } = await setup(t);
    jobs[0].source.extraction = { ...plugin };
    jobs[1].source.extraction[field] = 'unknown';
    options.adapter_registry = registry;
    options.pause_signal = AbortSignal.abort();
    await reject();
  });
}

for (const fault of ['duplicate', 'request', 'capacity']) {
  test('S5.4 structural checks precede registry lookup / ' + fault, async t => {
    const { jobs, options, reject } = await setup(t);
    jobs.reverse();
    if (fault === 'duplicate') jobs[1].source.source_id = jobs[1].request.source_id = 'custom';
    if (fault === 'request') jobs[1].request.seed_urls = [];
    if (fault === 'capacity') options.limits.max_browsers = 0;
    await reject({ code: 'CONFIG_INVALID' });
  });
}

for (const paused of [false, true]) {
  test('S5.4 registered plugin and built-in share one browser slot / pause ' + paused, async t => {
    const { jobs, options, registry, site } = await setup(t);
    options.adapter_registry = registry;
    if (paused) options.pause_signal = AbortSignal.abort();
    const batch = await Array.fromAsync(collectMany(jobs, options));
    if (paused) assert.equal(site.hits.length, 0);
    for (const { source: { source_id } } of jobs) {
      let events = batch.filter(row => row.source_id === source_id).map(row => row.event);
      const start = events[0], { data_dir } = options;
      assert.equal(start.type, 'run_started');
      assert.deepEqual(start.data.source_adapter, source_id === 'plain' ? null : registry.resolve(plugin.id, plugin.version).binding);
      if (paused) {
        assert.equal(events.at(-1).type, 'run_paused');
        events = await Array.fromAsync(resume(start.run_id, { data_dir, adapter_registry: registry }));
      }
      const end = events.at(-1).data;
      assert.equal(end.status, 'success');
      assert.equal(end.counts.records, 1);
      assert.equal(end.counts.network_requests, 1);
      assert.deepEqual(await readRun(start.run_id, { data_dir }), end);
    }
    assert.deepEqual(site.hits.map(hit => hit.url), ['/ok?plain', '/ok?custom']);
  });
}

for (const client of ['CLI', 'Python']) {
  test('S5.4 ' + client + ' rejects the batch without publishing earlier records', { timeout: 20000 }, async t => {
    const { root, jobs, manifest, options, untouched } = await setup(t);
    jobs[1].source.extraction.version = '2.0.0';
    const input = join(root, 'batch.json');
    await writeFile(input, JSON.stringify({ jobs, limits: options.limits }));
    const args = ['--jobs', input, '--data-dir', options.data_dir, '--adapters', manifest];
    const [command, ...prefix] = client === 'CLI' ? [process.execPath, 'dist/cli/index.js', 'batch'] :
      ['python3', 'examples/python-consumer.py'];
    await assert.rejects(promisify(execFile)(command, [...prefix, ...args], { signal: t.signal }), error => {
      assert.equal(error.code, 2, error.stderr);
      assert.match(error.stderr, /CAPABILITY_UNAVAILABLE/);
      if (client === 'CLI') {
        const row = JSON.parse(error.stdout);
        assert.equal(row.type, 'error');
        assert.equal(row.run_id, null);
        assert.equal(row.error.code, unavailable.code);
        assert.equal(row.error.stage, unavailable.stage);
      } else assert.equal(error.stdout, '');
      return true;
    });
    await untouched();
  });
}
