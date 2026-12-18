import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Admission } from '../dist/core/admission.js';
import { CollectorError } from '../dist/index.js';

const limits = { concurrency: 2, per_origin_concurrency: 2, max_total_attempts: 1, max_browsers: 0 };
const outcome = promise => promise.then(() => 'ready', error => error.code);
const status = promise => Promise.race([promise, new Promise(resolve => setImmediate(resolve, 'waiting'))]);

for (const concurrency of [1, 2]) {
  test('S5.4 disjoint sources settle on final commit even at capacity ' + concurrency, async t => {
    const pool = new Admission({ ...limits, concurrency }, []);
    const holder = await pool.acquire(['a'], t.signal);
    t.after(holder);
    const queued = outcome(pool.acquire(['b'], t.signal));
    assert.equal(await status(queued), 'waiting');
    holder.commit();
    const later = outcome(pool.acquire(['c'], t.signal));
    assert.equal(await status(queued), 'BUDGET_EXCEEDED');
    assert.equal(await status(later), 'BUDGET_EXCEEDED');
    assert.equal(pool.running, 1);
    assert.equal(pool.attempts, 1);
    assert.equal(pool.queue.length, 0);
  });
}

for (const ending of ['release', '429', 'cancel', 'pause']) {
  test('S5.4 only the shared resource host overlaps / ' + ending, async t => {
    const pool = new Admission(limits, []);
    const holder = await pool.acquire(['a', 'asset'], t.signal);
    const stop = new AbortController();
    t.after(holder);
    const queued = outcome(pool.acquire(['b', 'asset'], stop.signal));
    holder.commit();
    assert.equal(await status(queued), 'waiting');
    if (ending === '429') pool.limited(['a', 'asset'], Date.now() + 60000);
    else if (ending === 'release') holder();
    else stop.abort(new CollectorError(ending === 'cancel' ? 'CANCELLED' : 'PAUSED', 'runtime', 'Stopped.'));
    assert.equal(await status(queued), { '429': 'RATE_LIMITED', release: 'BUDGET_EXCEEDED',
      cancel: 'CANCELLED', pause: 'PAUSED' }[ending]);
    holder();
    assert.equal(pool.running, 0);
    assert.equal(pool.queue.length, 0);
    assert.equal(pool.attempts, 1);
  });
}

test('S5.4 overlapping contenders observe the last relevant holder, independent of spare slots', async t => {
  const pool = new Admission({ ...limits, max_total_attempts: 3, concurrency: 4 }, []);
  const first = await pool.acquire(['a'], t.signal);
  const second = await pool.acquire(['b'], t.signal);
  const last = await pool.acquire(['c'], t.signal);
  t.after(() => { first(); second(); last(); });
  const pending = outcome(pool.acquire(['a', 'b'], t.signal));
  first.commit(); second.commit(); last.commit();
  first();
  assert.equal(await status(pending), 'waiting');
  second();
  assert.equal(await status(pending), 'BUDGET_EXCEEDED');
  assert.equal(pool.running, 1);
  assert.equal(pool.queue.length, 0);
});

for (const late of [false, true]) {
  test('S5.4 exhaustion interrupts only retry waits / ' + (late ? 'after commit' : 'before commit'), async t => {
    const pool = new Admission(limits, []);
    const holder = await pool.acquire(['a'], t.signal);
    const stop = new AbortController();
    t.after(() => { stop.abort(); holder(); });
    if (late) holder.commit();
    const retry = outcome(pool.wait(['b'], 60000, stop.signal, 'retry'));
    const pacing = outcome(pool.wait(['a'], 60000, stop.signal, 'pace'));
    if (!late) {
      assert.equal(await status(retry), 'waiting');
      holder.commit();
    }
    assert.equal(await status(retry), 'ready');
    assert.equal(await status(pacing), 'waiting');
    pool.limited(['a'], Date.now() + 60000);
    assert.equal(await status(pacing), 'ready');
    assert.equal(pool.sleeping.size, 0);
  });
}

test('S5.4 a returned reservation cannot shorten retry backoff', async t => {
  const pool = new Admission(limits, []);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const first = await pool.acquire(['a'], stop.signal);
  const pending = outcome(pool.wait(['b'], 60000, stop.signal, 'retry'));
  first(); first.commit();
  assert.equal(await status(pending), 'waiting');
  const replacement = await pool.acquire(['c'], stop.signal);
  assert.equal(await status(pending), 'waiting');
  replacement.commit(); replacement.commit(); replacement();
  assert.equal(await status(pending), 'ready');
  assert.equal(pool.attempts, 1);
  assert.equal(pool.reserved, 0);
  assert.equal(pool.running, 0);
  assert.equal(pool.sleeping.size, 0);
});

test('S5.4 simultaneous retry wake and caller cancellation preserve the caller stop', async t => {
  const pool = new Admission(limits, []);
  const holder = await pool.acquire(['a'], t.signal);
  const stop = new AbortController();
  const pending = outcome(pool.wait(['a'], 60000, stop.signal, 'retry'));
  holder.commit();
  stop.abort();
  assert.equal(await pending, 'CANCELLED');
  assert.equal(pool.sleeping.size, 0);
  holder();
});
