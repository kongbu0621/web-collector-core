// Documentation audit probe. Run from a built source checkout; it uses only
// the repository's loopback fixture. It is not part of the runtime API.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { collect, readRun } from '../../dist/index.js';
import { Channel } from '../../dist/core/channel.js';
import { fixture, source } from '../../tests/fixture.mjs';

const limit = 2000, delay = 2300;
const rows = [];
for (const eventType of ['run_started', 'record_committed', 'run_finished']) {
  const site = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'collector-plan-budget-'));
  const original = Channel.prototype.put;
  let injected = 0;
  try {
    Channel.prototype.put = async function (event) {
      if (event.type === eventType && injected++ === 0) await sleep(delay);
      return original.call(this, event);
    };
    const start = performance.now();
    let last;
    for await (const event of collect(
      { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] },
      { source: source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: limit } }), data_dir: root },
    )) last = event;
    const wall = performance.now() - start;
    assert.equal(last.type, 'run_finished');
    assert.equal(injected, 1);
    assert.ok(wall >= delay);
    const saved = await readRun(last.run_id, { data_dir: root });
    assert.equal(saved.status, last.data.status);
    assert.equal(saved.elapsed_ms, last.data.elapsed_ms);
    assert.equal(saved.counts.records, 1);
    if (eventType === 'record_committed') {
      assert.equal(saved.status, 'partial');
      assert.equal(saved.coverage, 'capped');
      assert.equal(saved.stop_reason, 'run_timeout');
      assert.equal(saved.elapsed_ms, limit);
    } else {
      assert.equal(saved.status, 'success');
      assert.equal(saved.coverage, 'complete');
      assert.ok(saved.elapsed_ms < limit);
    }
    rows.push({ event: eventType, delay_ms: delay, run_timeout_ms: limit,
      wall_ms: Math.ceil(wall), elapsed_ms: saved.elapsed_ms,
      status: saved.status, coverage: saved.coverage, stop_reason: saved.stop_reason,
      records: saved.counts.records, assertion: 'PASS' });
  } finally {
    Channel.prototype.put = original;
    await site.close();
    await rm(root, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ probe: 'event-delivery-budget-windows', cases: rows }, null, 2));
