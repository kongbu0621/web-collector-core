import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, resume, readRun, exportRun, loadAdapterRegistry, planCleanup, validateConfig } from '../dist/index.js';
import { discover, discoverPlugin } from '../dist/adapters/discover.js';
import { discoverySource } from './discovery-fixture.mjs';
import { pluginSource, adapterManifest, moduleCode } from './plugin-fixture.mjs';

const origin = 'http://127.0.0.1';
const page = { url: origin + '/books/start?sort=recent' };
const selectors = { next_selector: '.next', link_selectors: ['.detail'] };
function source(adapter, limit = 2) {
  const common = {
    respect_robots_txt: false, limits: { max_links_per_page: limit, min_interval_ms: 0 },
    discovery: { include_path_prefixes: ['/books/'] }
  };
  if (adapter === 'plugin') return pluginSource(common);
  return discoverySource({ ...common, discovery: { ...common.discovery, ...selectors } });
}
const anchor = (cls, url) => '<a class="' + cls + '" href="' + url.replaceAll('&', '&amp;') + '">Go</a>';
const controls = (next, links) => links.map(url => anchor('detail', url)).join('') + next.map(url => anchor('next', url)).join('');

for (const adapter of ['html', 'plugin']) {
  const config = validateConfig(source(adapter));
  function run(next, links = [], cfg = config) {
    if (adapter === 'html') return discover({ ...page, text: controls(next, links) }, cfg);
    return discoverPlugin(page, cfg, [
      ...links.map(url => ({ kind: 'link', url })), ...next.map(url => ({ kind: 'next', url }))
    ]);
  }

  for (const [label, a, b] of [
    ['dot path', 'two', './two'],
    ['absolute path', 'two', '/books/two'],
    ['absolute URL', 'two', origin + '/books/two'],
    ['default port and scheme case', 'two', 'HTTP://127.0.0.1:80/books/two'],
    ['query only', '?p=2&x=1&x=2', 'start?p=2&x=1&x=2'],
    ['escaped dot', 'two', 'folder/%2e%2E/two'],
    ['Unicode', '书😀', '%E4%B9%A6%F0%9F%98%80'],
    ['non-ASCII space', '\u3000', '%E3%80%80'],
    ['ASCII cleanup', ' two\t ', '/books/two'],
    ['encoded path space', 'a b', 'a%20b'],
    ['explicit empty query', 'two?', origin + '/books/two?'],
  ]) test(adapter + ' counts one resolved next target / ' + label, () => {
    const expected = run([a], ['item']);
    assert.deepEqual(expected.urls, [
      { kind: 'next', url: new URL(a, page.url).href }, { kind: 'link', url: origin + '/books/item' }
    ]);
    for (const pair of [[a, b, a], [b, a, b]]) assert.deepEqual(run(pair, ['item']), expected);
  });

  for (const [label, a, b] of [
    ['different paths', 'two', 'three'],
    ['ports', 'two', 'http://127.0.0.1:81/books/two'],
    ['protocols', 'two', 'https://127.0.0.1/books/two'],
    ['empty query marker', 'two?', 'two'],
    ['repeated parameter order', '?x=1&x=2', '?x=2&x=1'],
    ['query encoding', '?q=+', '?q=%20'],
    ['escaped slash', 'a%2Fb', 'a/b'],
    ['fragment', 'two', 'two#'],
    ['excluded path', '/other', 'two'],
    ['missing reference', '', 'start?sort=recent'],
    ['malformed URL', 'http://[', 'two'],
    ['different malformed URLs', 'http://[', 'http://]'],
    ['unpaired surrogate', '\ud800', '\ufffd'],
    ['overlong input', 'two'.padEnd(8193), 'two'],
    ['overlong result', '书'.repeat(1000), './' + '书'.repeat(1000)],
  ]) test(adapter + ' keeps ambiguous pagination atomic / ' + label, () => {
    for (const pair of [[a, b], [b, a]]) assert.throws(() => run(pair, ['item']),
      { code: 'CONTENT_INVALID', stage: 'discovery' });
  });

  for (const [label, first, second] of [
    ['prefix', '../other', '/other'],
    ['host', '//example.invalid/books/2', 'http://example.invalid/books/2'],
    ['fragment', 'two#part', './two#part'],
    ['disallowed parameter', 'two?api_key=x', '/books/two?api_key=x']
  ]) test(adapter + ' charges one rejected next / ' + label, () => {
    const result = run([first, second], ['item', 'extra']);
    assert.deepEqual(result, run([first], ['item', 'extra']));
    assert.equal(result.stats.pagination_rejected, 1);
    assert.equal(result.stats.excluded_scope, 1);
    assert.equal(result.stats.link_limited, 1);
    assert.deepEqual(result.urls, [{ kind: 'link', url: origin + '/books/item' }]);
  });
  test(adapter + ' distinguishes absent and malformed next at a one-link budget', () => {
    const cfg = validateConfig(source(adapter, 1));
    assert.equal(run([], ['item'], cfg).urls[0].kind, 'link');
    for (const url of ['', ' ', 'http://[']) {
      const result = run([url, url], ['item'], cfg);
      assert.deepEqual(result.urls, []);
      assert.equal(result.stats.invalid_urls, 1);
      assert.equal(result.stats.pagination_rejected, 1);
      assert.equal(result.stats.link_limited, 1);
    }
  });
  test(adapter + ' keeps ordinary links separate from equivalent next controls', () => {
    const result = run(['two', '/books/two'], ['./two', 'item']);
    assert.deepEqual(result.urls.map(x => x.kind), ['next', 'link']);
    assert.equal(result.urls[0].url, result.urls[1].url);
    assert.equal(result.stats.link_limited, 1);
  });
}

test('HTML compares against the active base before consuming the link budget', () => {
  const text = '<template><base href="/draft/"></template><base href="../books/sub/">' +
    controls(['two', '/books/sub/two'], ['item']);
  const cfg = validateConfig(source('html'));
  const result = discover({ ...page, text }, cfg);
  assert.deepEqual(result.urls.map(x => x.url), [origin + '/books/sub/two', origin + '/books/sub/item']);
  assert.throws(() => discover({ ...page, text: text.replace('sub/two', 'two') }, cfg), { code: 'CONTENT_INVALID' });
});

const hits = [];
const targets = {
  '/books/start': ['two', './two', '/books/two'],
  '/books/conflict': ['two?x=1', './two?x=2'],
  '/books/self': ['self', './self'],
  '/books/outside': ['../other', '/other'],
  '/books/a': ['b', '/books/b'], '/books/b': ['a', './a']
};
const server = createServer((req, res) => {
  hits.push(req.url);
  if (req.url === '/go') return res.writeHead(302, { location: '/books/start' }).end();
  res.setHeader('content-type', 'text/html');
  res.end('<h1>' + req.url + '</h1>' + controls(targets[req.url] ?? [], req.url === '/books/start' ? ['item'] : []));
});
let root, address, registry;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-next-'));
  const code = moduleCode([
    'const path = new URL(context.page.url).pathname;',
    'const next = (' + JSON.stringify(targets) + ')[path] || [];',
    'const links = next.map(url => ({kind:"next",url}));',
    'if (path === "/books/start") links.unshift({kind:"link",url:"item"});',
    'return {api_version:"1",validation:"valid",records:[{id:path,payload:{title:path}}],links};'
  ].join('\n'));
  registry = await loadAdapterRegistry(await adapterManifest(join(root, 'adapter'), { code }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  address = origin + ':' + server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

for (const adapter of ['html', 'plugin']) {
  const options = () => ({ data_dir: root, adapter_registry: registry });
  const start = (paths, extra = {}) => collect({
    schema_version: '4', source_id: 'discovery', seed_urls: paths.map(path => address + path)
  }, { ...options(), source: source(adapter), ...extra });
  async function verify(end) {
    const id = end.run_id, data_dir = root;
    assert.deepEqual(await readRun(id, { data_dir }), end);
    const report = await exportRun(id, { data_dir, format: 'json' });
    const plan = await planCleanup({ data_dir, run_ids: [id], retain_days: 0 });
    assert.equal(plan.entries.find(e => e.run_id === id).decision, 'candidate');
    return JSON.parse(await readFile(join(root, report.path), 'utf8'));
  }
  test(adapter + ' preserves a single next edge and detail depth across redirect and resume', async () => {
    const offset = hits.length, pause = new AbortController(), events = [];
    for await (const event of start(['/go'], { pause_signal: pause.signal })) {
      events.push(event);
      if (event.type === 'page_result') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    assert.equal(paused.counts.pending_pages, 2);
    events.push(...await Array.fromAsync(resume(paused.run_id, options())));
    const end = events.at(-1).data;
    assert.equal(end.status, 'success');
    assert.equal(end.discovery.enqueued, 2);
    assert.equal(end.discovery.duplicates, 0);
    assert.deepEqual(hits.slice(offset), ['/go', '/books/start', '/books/two', '/books/item']);
    assert.deepEqual(events.filter(e => e.type === 'page_result').map(e => e.data.depth), [0, 0, 1]);
    assert.deepEqual((await verify(end)).map(r => r.payload.title), hits.slice(offset + 1));
  });
  for (const [paths, reason, counter] of [
    [['/books/self'], 'pagination_loop', 'pagination_loops'],
    [['/books/a', '/books/b'], 'pagination_loop', 'pagination_loops'],
    [['/books/outside'], 'pagination_target_rejected', 'pagination_rejected'],
    [['/books/conflict'], null, null],
  ]) test(adapter + ' persists the correct pagination outcome / ' + paths.join(','), async () => {
    const offset = hits.length;
    const end = (await Array.fromAsync(start(paths))).at(-1).data;
    assert.deepEqual(hits.slice(offset), paths);
    assert.equal(end.status, reason ? 'partial' : 'failed');
    if (reason) {
      assert.equal(end.stop_reason, reason);
      assert.equal(end.discovery[counter], 1);
      assert.equal(end.discovery.duplicates, paths.length - 1);
    } else assert.equal(end.errors.CONTENT_INVALID, 1);
    assert.deepEqual((await verify(end)).map(r => r.payload.title), reason ? paths : []);
  });
}
