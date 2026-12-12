import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectMany } from '../../dist/index.js';
import { fixture, source } from '../fixture.mjs';

const browser_manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(browser_manifest);

test('A15 real browsers share one reservation through shutdown, no live engine after batch', async t => {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'bounded-engines-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  let live = 0, peak = 0, total = 0;
  for (const engine of [chromium, firefox]) {
    const launch = engine.launch;
    t.mock.method(engine, 'launch', async function(...args) {
      const instance = await launch.apply(this, args);
      peak = Math.max(peak, ++live); total++;
      instance.once('disconnected', () => { live--; });
      return instance;
    });
  }
  const jobs = ['browser','stealth','http'].map(mode => ({
    source: source({ mode, source_id: mode, browser: { wait_selector: 'h1' }, limits: { run_timeout_ms: 90000, min_interval_ms: 0 } }),
    request: { schema_version: '4', source_id: mode, seed_urls: [site.base + (mode === 'http' ? '/ok' : '/dynamic')] },
  }));
  const events = await Array.fromAsync(collectMany(jobs, { data_dir, browser_manifest, limits: { max_browsers: 1 } }));
  assert.equal(events.filter(e => e.event.type === 'run_finished' && e.event.data.status === 'success').length, 3);
  assert.deepEqual({ live, peak, total }, { live: 0, peak: 1, total: 2 });
});
