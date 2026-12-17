import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adapterManifestSchema, collect, exportRun, hash, loadAdapterRegistry, readRun, requestSchema, resume,
  validateConfig, validateRequest } from '../dist/index.js';
import { discover, discoverPlugin } from '../dist/adapters/discover.js';
import { source } from './fixture.mjs';
import { adapterManifest } from './plugin-fixture.mjs';

const hits = [];
const invalid = { code: 'CONFIG_INVALID' };
let base, root;
const server = createServer(async (req, res) => {
  const data = [];
  for await (const part of req) data.push(part);
  hits.push([req.method, req.url, Buffer.concat(data).toString()]);
  if (req.url === '/catalog/start')
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 200, next: '\u3000', links: ['%E3%80%80'] }));
  if (req.url === '/catalog/%E3%80%80') {
    if (hits.length === 2) return res.writeHead(429, { 'retry-after': '0' }).end();
    return res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":200,"links":[]}');
  }
  if (req.url === '/base-link' || req.url === '/base-next' || req.url === '/catalog/')
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<base href="/catalog/"><h1>Books</h1><a href="&#1;">More</a>');
  if (req.url.startsWith('/pause') && hits.length === 1) return res.writeHead(429, { 'retry-after': '0' }).end();
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":200}');
});
before(async () => {
  root = await mkdtemp(join(tmpdir(), 's52-seeds-'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const request = (...seed_urls) => ({ schema_version: '4', source_id: 'fixture', seed_urls });
const manifest = (...seed_urls) => ({ schema_version: '1', adapters: [
  { id: 'books', version: '1', module: 'books.mjs', sha256: 'a'.repeat(64), seed_urls }
] });
function config(method, endpoint) {
  const spec = method === 'POST' ? { method, endpoint, json: { z: 0, q: '书' }, read_only: true, idempotent: true } : { method };
  return source({ respect_robots_txt: false, ...(method && { http_request: spec }),
    extraction: { adapter: 'json', fields: { code: ['status'] }, required_fields: ['code'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
}

for (const [label, schema, input, seeds] of [
  ['request', requestSchema, request, value => value.seed_urls],
  ['manifest', adapterManifestSchema, manifest, value => value.adapters[0].seed_urls]
]) {
  for (const cp of [0xa0, 0x1680, 0x2003, 0x2028, 0x202f, 0x3000, 0xfeff]) {
    test('S5.2 ' + label + ' keeps path and query data U+' + cp.toString(16), () => {
      const c = String.fromCodePoint(cp);
      const urls = [base + '/book' + c, base + '/item?q=x' + c, base + '/item?' + c + ' \t'];
      const parsed = seeds(schema.parse(input(...urls)));
      assert.deepEqual(parsed.map(s => new URL(s).href), urls.map(s => new URL(s).href));
    });
  }
  test('S5.2 ' + label + ' keeps ASCII cleanup at the original length limit', () => {
    const url = base + '/books';
    const exact = ('\t' + base + '/bo\noks').padEnd(8192);
    assert.deepEqual(seeds(schema.parse(input(exact, '\v' + url + '\r\f'))), [url, url]);
    assert.equal(schema.safeParse(input('/relative')).success, false);
  });
  test('S5.2 ' + label + ' rejects excess length before deleting spaces or newlines', () => {
    const url = base + '/books';
    for (const raw of [url.padEnd(8193), url + '\n'.repeat(8193 - url.length)])
      assert.equal(schema.safeParse(input(raw)).success, false);
  });
  test('S5.2 ' + label + ' rejects a non-breaking space before the protocol', () => {
    assert.equal(schema.safeParse(input('\u00a0' + base)).success, false);
  });

  test('S5.2 ' + label + ' rejects malformed UTF-16 before stripping ASCII controls', () => {
    for (const prefix of ['/item/', '/item?q=']) {
      for (const gap of ['\t', '\n', '\r', '\r\n', '\n\t\r']) {
        for (const [hi, lo] of [['\ud800', '\udc00'], ['\ud83d', '\ude00'], ['\udbff', '\udfff']]) {
          const raw = base + prefix + hi + gap + lo;
          assert.equal(schema.safeParse(input(raw)).success, false, JSON.stringify(raw));
        }
      }
      for (const unit of ['\ud800', '\udfff'])
        assert.equal(schema.safeParse(input(base + prefix + unit)).success, false);
    }
  });

  test('S5.2 ' + label + ' preserves intact pairs on both sides of ASCII controls', () => {
    const raw = base + '/\u{10000}\t😀\r\n\u{10ffff}?q=�';
    assert.deepEqual(seeds(schema.parse(input(raw))), [base + '/\u{10000}😀\u{10ffff}?q=�']);
  });
}

test('S5.2 registry refuses a split pair before it can alias a valid seed binding', async () => {
  const dir = await mkdtemp(join(root, 'registry-'));
  const seed = base + '/😀';
  const good = await loadAdapterRegistry(await adapterManifest(dir, { seeds: [seed] }));
  assert.equal(good.resolve('mixed-pages', '1.0.0').binding.seeds_hash, hash([seed]));
  const file = await adapterManifest(dir, { seeds: [base + '/\ud83d\n\ude00'] });
  await assert.rejects(loadAdapterRegistry(file), invalid);
});

test('S5.2 checks percent-encoded length with a trailing non-ASCII space', () => {
  const prefix = base + '/';
  const url = prefix + 'a'.repeat(8192 - prefix.length - 6) + '\u00a0';
  const cfg = validateConfig(config('HEAD'));
  assert.equal(new URL(url).href.length, 8192);
  validateRequest(request(url), cfg);
  assert.throws(() => validateRequest(request(url.slice(0, -1) + 'x\u00a0'), cfg), invalid);
});

async function checkRun(events) {
  const id = events[0].run_id;
  const rows = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.equal(events.at(-1).data.status, 'success');
  assert.deepEqual(await readRun(id, { data_dir: root }), events.at(-1).data);
  const report = await exportRun(id, { data_dir: root, format: 'json' });
  assert.deepEqual(JSON.parse(await readFile(join(root, report.path), 'utf8')), rows);
  return { pages: events.filter(e => e.type === 'page_result').map(e => e.data), rows };
}

function candidates(adapter, raw) {
  const page = { url: base + '/catalog/start', text: '' };
  const cfg = config('GET');
  if (adapter === 'html') {
    cfg.extraction = source().extraction;
    cfg.discovery = { next_selector: 'a', link_selectors: ['a'] };
    page.text = '<a href="' + raw + '">More</a>';
  } else if (adapter === 'json') {
    cfg.discovery = { json_next_path: ['next'], json_links_path: ['links'] };
    page.text = JSON.stringify({ next: raw, links: [raw] });
  } else {
    cfg.extraction = { adapter: 'plugin', id: 'books', version: '1' };
    return discoverPlugin(page, validateConfig(cfg), [{ kind: 'link', url: raw }, { kind: 'next', url: raw }]);
  }
  return discover(page, validateConfig(cfg));
}

for (const adapter of ['html', 'json', 'plugin']) {
  for (const [name, raw, path] of [
    ['non-breaking space', '\u00a0', '%C2%A0'],
    ['ideographic space', '\u3000', '%E3%80%80'],
    ['mixed padding', ' \t\ufeff\u202f \n', '%EF%BB%BF%E2%80%AF'],
    ['controls only', '\x01\t \x1f', null],
    ['ASCII whitespace', ' \t\n ', null],
    ['encoded controls', '%01%1F', '%01%1F'],
    ['8192 code points', '😀'.padEnd(8193), '%F0%9F%98%80'],
    ['8193 code points', '😀'.padEnd(8194), null],
    ['encoded URL too long', '😀'.repeat(683), null]
  ]) {
    test('S5.2 discovered URL / ' + adapter + ' / ' + name, () => {
      const batch = candidates(adapter, raw);
      const url = base + '/catalog/' + path;
      assert.deepEqual(batch.urls, path ? [{ url, kind: 'next' }, { url, kind: 'link' }] : []);
      assert.equal(batch.stats.invalid_urls, path ? 0 : 2);
      assert.equal(batch.stats.pagination_rejected, path ? 0 : 1);
      assert.equal(batch.stats.excluded_scope, 0);
    });
  }
}

for (const method of [undefined, 'GET']) {
  test('S5.2 discovered URL deduplicates and resumes / ' + (method ?? 'implicit GET'), async () => {
    const cfg = config(method);
    cfg.discovery = { json_next_path: ['next'], json_links_path: ['links'] };
    const first = '/catalog/start', next = '/catalog/%E3%80%80';
    const events = await Array.fromAsync(collect(request(base + first), { data_dir: root, source: cfg }));
    const pause = events.at(-1);
    assert.equal(pause.type, 'run_paused');
    assert.equal(pause.data.discovery.enqueued, 1);
    assert.equal(pause.data.discovery.duplicates, 1);
    assert.equal(pause.data.discovery.invalid_urls, 0);
    assert.equal(pause.data.discovery.pagination_rejected, 0);
    events.push(...await Array.fromAsync(resume(pause.run_id, { data_dir: root })));
    const { pages, rows } = await checkRun(events);
    assert.deepEqual(hits, [first, next, next].map(path => ['GET', path, '']));
    assert.deepEqual(pages.map(p => p.depth), [0, 0]);
    assert.deepEqual(pages.map(p => p.request_id), [first, next].map(path => hash(['fixture', 'GET', base + path])));
    assert.deepEqual(rows.map(r => r.url), [base + first, base + next]);
  });
}

for (const kind of ['link', 'next']) {
  test('S5.2 discovered URL must not schedule the HTML base for an empty target / ' + kind, async () => {
    const cfg = config('GET');
    cfg.extraction = source().extraction;
    cfg.discovery = kind === 'link' ? { link_selectors: ['a'] } : { next_selector: 'a' };
    const path = '/base-' + kind;
    const events = await Array.fromAsync(collect(request(base + path), { data_dir: root, source: cfg }));
    const last = events.at(-1);
    assert.deepEqual(hits, [['GET', path, '']]);
    assert.equal(last.data.discovery.invalid_urls, 1);
    assert.equal(last.data.discovery.pagination_rejected, Number(kind === 'next'));
    assert.equal(last.data.discovery.enqueued, 0);
    assert.deepEqual(await readRun(last.run_id, { data_dir: root }), last.data);
    assert.equal((await exportRun(last.run_id, { data_dir: root, format: 'json' })).records, 1);
  });
}

for (const method of [undefined, 'GET', 'HEAD']) {
  test('S5.2 only canonical equivalents share a request / ' + (method ?? 'implicit GET'), async () => {
    const plain = base + '/item?q=book', encoded = plain + '%C2%A0';
    const events = await Array.fromAsync(collect(request(plain + '\u00a0', plain, encoded),
      { data_dir: root, source: config(method) }));
    const { pages, rows } = await checkRun(events);
    const verb = method ?? 'GET';
    assert.deepEqual(hits, [[verb, '/item?q=book%C2%A0', ''], [verb, '/item?q=book', '']]);
    assert.deepEqual(pages.map(p => p.request_id), [encoded, plain].map(url => hash(['fixture', verb, url])));
    assert.deepEqual(rows.map(r => r.url), [encoded, plain]);
    assert.equal(new Set(rows.map(r => r.record_key)).size, 2);
  });
}

for (const suffix of ['\u00a0', '\u3000', '\ufeff']) {
  test('S5.2 POST rejects a different endpoint before dispatch U+' + suffix.charCodeAt(0).toString(16), async () => {
    const endpoint = base + '/books';
    const data_dir = await mkdtemp(join(root, 'reject-'));
    const job = { source: config('POST', endpoint), request: request(endpoint, endpoint + suffix) };
    await assert.rejects(Array.fromAsync(collect(job.request, { data_dir, source: job.source })), invalid);
    assert.deepEqual(hits, []);
    assert.deepEqual(await readdir(data_dir), []);
  });
}

for (const method of ['GET', 'HEAD', 'POST']) {
  test('S5.2 ' + method + ' rejects a split surrogate pair before deduplication or dispatch', async () => {
    const endpoint = base + '/item?q=%F0%9F%98%80';
    const raw = base + '/item?q=\ud83d\r\n\ude00';
    const data_dir = await mkdtemp(join(root, 'invalid-'));
    await assert.rejects(Array.fromAsync(collect(request(endpoint, raw),
      { data_dir, source: config(method, endpoint) })), invalid);
    assert.deepEqual(hits, []);
    assert.deepEqual(await readdir(data_dir), []);
  });
}

test('S5.2 batch rejects the entire job list before sending an earlier GET', async () => {
  const { collectMany } = await import('../dist/index.js');
  const data_dir = await mkdtemp(join(root, 'batch-'));
  const endpoint = base + '/books';
  const first = { source: { ...config('GET'), source_id: 'first' }, request: { ...request(endpoint), source_id: 'first' } };
  const second = { source: config('POST', endpoint), request: request(endpoint + '\u00a0') };
  await assert.rejects(Array.fromAsync(collectMany([first, second], { data_dir })), invalid);
  assert.deepEqual(hits, []);
  assert.deepEqual(await readdir(data_dir), []);
});

test('S5.2 POST preserves the matching endpoint, body and record key through resume', async () => {
  const path = '/pause?q=book%E3%80%80', endpoint = base + path;
  const cfg = config('POST', endpoint);
  const events = await Array.fromAsync(collect(request(base + '/pause?q=book\u3000', endpoint),
    { data_dir: root, source: cfg }));
  assert.equal(events.at(-1).type, 'run_paused');
  events.push(...await Array.fromAsync(resume(events[0].run_id, { data_dir: root })));
  const { pages, rows } = await checkRun(events);
  assert.deepEqual(hits, Array(2).fill(['POST', path, '{"q":"书","z":0}']));
  const key = hash(['fixture', 'POST', endpoint, hash(cfg.http_request.json)]);
  assert.deepEqual(pages.map(p => p.request_id), [key]);
  assert.deepEqual(rows.map(r => r.record_key), [hash([key, 'url-position', endpoint, 0])]);
});
