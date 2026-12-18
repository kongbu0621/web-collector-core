import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, collectMany, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { Channel } from '../dist/core/channel.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, path = '/items') {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-delivery-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false });
  config.extraction.item_selector = 'article';
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
  const events = async id => (await readFile(join(data_dir, 'runs', id, 'events.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  return { site, data_dir, request, config, events };
}

// The signal stops the work. A reader that keeps calling next() must still
// observe a failed delivery, including a failure after channel acceptance.
for (const stop of ['pause_signal', 'signal']) for (const accepted of [false, true])
for (const cut of ['attempt_started', 'attempt_result', 'record_committed', 'page_result', 'failed_page']) {
  test(`RF3 live delivery ${cut} accepted=${accepted} with ${stop}`, async t => {
    const failed = cut === 'failed_page', target = failed ? 'page_result' : cut;
    const { site, data_dir, request, config, events } = await setup(t, failed ? '/status/404' : '/items');
    const control = new AbortController(), seen = [];
    const fault = target === 'attempt_result' ? new CollectorError('HTTP_ERROR', 'output', 'Delivery failed.', true)
      : new CollectorError('INTERNAL_ERROR', 'output', 'Event consumer closed.');
    const { put } = Channel.prototype;
    let receipt;
    const mock = t.mock.method(Channel.prototype, 'put', async function (event, progress) {
      if (event.type !== target || receipt) return put.call(this, event, progress);
      receipt = progress;
      if (accepted) await put.call(this, event, progress);
      control.abort();
      throw fault;
    });
    await assert.rejects(async () => {
      for await (const e of collect(request, { source: config, data_dir, [stop]: control.signal })) seen.push(e);
    }, error => error === fault);
    mock.mock.restore();
    assert.equal(receipt.accepted, accepted);
    assert.equal(receipt.committed, true);
    assert.equal(receipt.derived, 1);
    const id = seen[0].run_id, log = await events(id), state = await readRun(id, { data_dir });
    assert.equal(state.lifecycle_state, 'running');
    assert.equal(state.resumable, true);
    assert.equal(state.seq, receipt.seq);
    assert.equal(log.at(-1).type, target);
    assert.deepEqual(seen, log.slice(0, log.length - Number(!accepted)));
    assert.equal(site.hits.length, Number(cut !== 'attempt_started'));
    const committed = target === 'record_committed' || target === 'page_result';
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, committed && !failed ? 2 : 0);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest[0].seq, state.seq + 1);
    assert.equal(rest.at(-1).data.status, failed ? 'failed' : 'success');
    assert.equal(rest.at(-1).data.counts.attempts, committed ? 1 : 2);
    assert.equal(site.hits.length, cut === 'attempt_result' ? 2 : 1);
    const full = await events(id);
    assert.deepEqual(full, [...log, ...rest]);
    assert.deepEqual(full.map(e => e.seq), full.map((_, i) => i + 1));
    assert.equal(full.filter(e => e.type === 'page_result').length, 1);
    assert.equal(full.filter(e => e.type === 'record_committed').length, failed ? 0 : 2);
    assert.deepEqual(await readRun(id, { data_dir }), rest.at(-1).data);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, failed ? 0 : 2);
  });
}

for (const stop of ['pause_signal', 'signal']) {
  for (const closeFault of [false, true]) {
    test(`RF3 batch delivery during ${stop} with storage failure=${closeFault}`, async t => {
      const { site, data_dir, request, config } = await setup(t);
      const control = new AbortController(), { put } = Channel.prototype;
      const { close } = RunStore.prototype;
      let id, records = 0;
      t.mock.method(Channel.prototype, 'put', async function (event, progress) {
        if (event.type === 'record_committed' && ++records === 2) {
          control.abort();
          throw new Error('raw channel diagnostic');
        }
        return put.call(this, event, progress);
      });
      if (closeFault) t.mock.method(RunStore.prototype, 'close', async function () {
        await close.call(this);
        throw new CollectorError('STORAGE_ERROR', 'close', 'Storage close failed.');
      });
      await assert.rejects(async () => {
        for await (const { event } of collectMany([{ source: config, request }], { data_dir, [stop]: control.signal }))
          id = event.run_id;
      }, error => {
        const output = closeFault ? error.cause.errors[0] : error;
        assert.equal(output.code, 'INTERNAL_ERROR');
        assert.equal(output.stage, 'output');
        assert.doesNotMatch(output.message, /raw channel diagnostic/);
        if (closeFault) assert.equal(error.code, 'STORAGE_ERROR');
        return true;
      });
      t.mock.restoreAll();
      assert.equal(records, 2);
      assert.equal((await readRun(id, { data_dir })).lifecycle_state, 'running');
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
      assert.equal(site.hits.length, 1);
    });
  }

  // Use the actual rejection from an unread put, with and without a reader
  // still draining the stream after the signal.
  for (const drain of [false, true]) {
    test(`RF3 pending record with ${stop} and drain=${drain}`, { timeout: 15000 }, async t => {
      const { site, data_dir, request, config, events } = await setup(t);
      const pending = Promise.withResolvers(), control = new AbortController(), { put } = Channel.prototype;
      t.mock.method(Channel.prototype, 'put', function (event, progress) {
        const sent = put.call(this, event, progress);
        if (event.type === 'record_committed') pending.resolve(progress);
        return sent;
      });
      const stream = collect(request, { source: config, data_dir, [stop]: control.signal });
      const first = (await stream.next()).value;
      assert.equal((await stream.next()).value.type, 'attempt_started');
      assert.equal((await stream.next()).value.type, 'attempt_result');
      const receipt = await pending.promise;
      assert.equal(receipt.accepted, false);
      control.abort();
      if (drain) await Array.fromAsync(stream);
      else await stream.return();
      assert.equal(receipt.accepted, drain);
      const id = first.run_id, log = await events(id), paused = stop === 'pause_signal';
      assert.equal(log.at(-1).type, paused ? 'run_paused' : 'run_finished');
      assert.equal(log.at(-1).data.lifecycle_state, paused ? 'paused' : 'cancelled');
      assert.deepEqual(await readRun(id, { data_dir }), log.at(-1).data);
      assert.equal(log.filter(e => e.type === 'record_committed').length, drain ? 2 : 1);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
      if (paused) {
        const rest = await Array.fromAsync(resume(id, { data_dir }));
        assert.equal(rest.filter(e => e.type === 'record_committed').length, drain ? 0 : 1);
        assert.equal(rest.at(-1).data.status, 'success');
      }
      assert.equal(site.hits.length, 1);
    });
  }
}
