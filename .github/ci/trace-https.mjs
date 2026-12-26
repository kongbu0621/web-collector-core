// Standalone PR #23 diagnostic. Never used to compute acceptance or TAP counts.
import { beforeEach, afterEach } from 'node:test';
import { ResourceScope } from '../../dist/core/resource-scope.js';
import { BrowserBackend } from '../../dist/backends/browser.js';
import { BrowserResources } from '../../dist/backends/browser-resources.js';
import { BrowserRequestGate } from '../../dist/backends/request-gate.js';
import { ImpitBackend } from '../../dist/backends/impit.js';
import { RunStore } from '../../dist/storage/run-store.js';

const active = new Set();
function observe(type, methods) {
  for (const method of methods) {
    const original = type.prototype[method];
    type.prototype[method] = function (...args) {
      const result = original.apply(this, args);
      const entry = { operation: type.name + '.' + method, owner: this };
      active.add(entry);
      const done = () => active.delete(entry);
      result.then(done, done);
      return result;
    };
  }
}
observe(ResourceScope, ['close']);
observe(BrowserBackend, ['fetch', 'saveSession', 'close']);
observe(BrowserResources, ['start', 'newPage', 'interrupt', 'close']);
observe(BrowserRequestGate, ['bind', 'idle', 'unbind', 'close']);
observe(ImpitBackend, ['checkRobots', 'fetchPage', 'close']);
observe(RunStore, ['commitPage', 'appendEvent', 'close']);

// Print labels and resource types only. No URLs, request data or credentials.
let stage = 'setup';
const watchdog = setTimeout(() => {
  console.error('Diagnostic stalled:', stage);
  process.exit(1);
}, 100000).unref();
beforeEach(t => { stage = t.name; watchdog.refresh(); console.error('Starting:', stage); });
afterEach(() => { stage = 'teardown'; watchdog.refresh(); });
setInterval(() => {
  const pending = Array.from(active, ({ operation, owner }) => owner instanceof ResourceScope
    ? owner.entries.filter(e => e.started && !e.done).map(e => e.name) : operation);
  console.error(JSON.stringify({ stage, pending, resources: process.getActiveResourcesInfo() }));
}, 15000).unref();
await import('../../tests/browser/https-policy.test.mjs');
