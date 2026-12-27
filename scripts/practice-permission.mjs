import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { load } from 'cheerio';
import robotsParser from 'robots-parser';
import ts from 'typescript';
import { crawlInterval, homeOutcome, mediaType } from './diagnose-practice-proxy.mjs';
import { decodeJson } from './install-browsers.mjs';
import { collectorIdentity } from '../dist/contracts/client-identity.js';
import { isChallenge } from '../dist/backends/impit.js';
import { join } from 'node:path';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { PracticeFiles } from './practice-files.mjs';
import { negativeDigest } from './practice-plan.mjs';
import { content, digest, legacyOrigin as origin, legacyTargets, quotes, sandbox, targets } from './practice-source.mjs';

const agent = 'web-collector-core';
const robotsUrl = origin + '/robots.txt';

// Historical offline fixtures only. No request is dispatched to the former site.
export function checkRules(text) {
  assert.ok(text.length && text.length <= 2097152 && /^\s*user-agent\s*:/im.test(text));
  const rules = robotsParser(robotsUrl, text);
  const interval = Math.max(2200, crawlInterval(text));
  assert.ok(interval <= 10000 && (rules.getCrawlDelay(agent) ?? 0) * 1000 <= interval);
  for (const path of [...Object.values(legacyTargets).map(t => t.path), '/ajax/products/json'])
    assert.equal(rules.isAllowed(origin + path, agent), true);
  return interval;
}

export function checkExercises(html) {
  assert.equal(homeOutcome(html), 'CONTENT');
  const $ = load(html);
  $('script, style, template, noscript').remove();
  assert.match($('body').text(), /demo (websites|pages)/i);
  const elements = sel => $(sel).toArray().filter(e => e.namespace === 'http://www.w3.org/1999/xhtml');
  const base = new URL(elements('base[href]')[0]?.attribs.href ?? '', origin + '/');
  const links = elements('a[href]').map(e => URL.parse(e.attribs.href, base)?.href);
  for (const { path } of [legacyTargets.dynamic, legacyTargets.antibot]) assert.ok(links.includes(origin + path));
}

const directory = 'https://toscrape.com';
const headerPath = targets.antibot.path;
const limit = 524288;
const minimum = 3000;
const checks = [
  ['catalog-rules', directory + '/robots.txt', ['/']],
  ['catalog', directory + '/'],
  ['quote-rules', quotes + '/robots.txt', ['/', '/js/', '/static/jquery.js']],
  ['unrendered', quotes + '/js/'],
  ['exercise-rules', sandbox + '/robots.txt', ['/pages/', '/pages/advanced/', headerPath]],
  ['exercises', sandbox + '/pages/'],
  ['advanced', sandbox + '/pages/advanced/'],
  ['negative', sandbox + headerPath],
];

export function permittedInterval(url, paths, text) {
  // A label followed only by a comment or a newline is not an agent.
  const agents = text.split(/[\r\n]/).map(line => line.split('#', 1)[0].trim())
    .filter(line => /^user-agent\s*:/i.test(line));
  assert.ok(agents.length && agents.every(line => /^user-agent\s*:\s*\S/i.test(line)));
  const rules = robotsParser(url, text);
  const interval = Math.max(minimum, crawlInterval(text));
  assert.ok(interval <= 10000 && (rules.getCrawlDelay(agent) ?? 0) * 1000 <= interval);
  for (const path of paths) assert.equal(rules.isAllowed(new URL(path, url).href, agent), true);
  return interval;
}

// Read only a top-level declaration in the fixed exercise. Never evaluate
// the script, including any expressions embedded in its data initializer.
export function unrenderedAuthors($) {
  assert.equal($('.quote .author').length, 0);
  const declarations = [];
  for (const element of $('script:not([src]):not([nomodule])').toArray()) {
    const { type, language } = element.attribs;
    const mime = type ?? (language ? 'text/' + language : '');
    if (element.namespace !== 'http://www.w3.org/1999/xhtml' ||
        !/^(?:(?:text|application)\/(?:java|ecma)script|module)?$/i.test(mime.trim())) continue;
    const script = ts.createSourceFile('exercise.js', $(element).text(), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    assert.equal(script.parseDiagnostics.length, 0);
    for (const statement of script.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'data') continue;
        assert.equal(statement.declarationList.flags & ts.NodeFlags.BlockScoped, 0);
        assert.ok(declaration.initializer && ts.isArrayLiteralExpression(declaration.initializer));
        declarations.push(declaration.initializer.getText(script));
      }
    }
  }
  assert.equal(declarations.length, 1);
  const entries = decodeJson(Buffer.from(declarations[0]), 'exercise data', false);
  return entries.map(entry => entry.author.name);
}

export function advertised(key, html) {
  assert.ok(!isChallenge(html, 'text/html'));
  const $ = load(html);
  $('template, noscript').remove();
  assert.equal($('base[href],input[type="password"]').length, 0);
  if (key === 'unrendered') {
    assert.ok(content('dynamic', unrenderedAuthors($)).matched);
    return;
  }
  $('script, style').remove();
  if (key === 'catalog' || key === 'exercises')
    assert.ok($('h1').toArray().some(e => e.namespace === 'http://www.w3.org/1999/xhtml' &&
      /^web scraping sandbox$/i.test($(e).text().trim())));
  const links = $('a[href]').toArray().filter(e => e.namespace === 'http://www.w3.org/1999/xhtml');
  function linked(path, label) {
    assert.ok(links.some(e => e.attribs.href === path && label.test($(e).text().trim())));
  }
  switch (key) {
    case 'catalog':
      // The directory lists HTTP links. Only the fixed HTTPS destinations are ever visited.
      linked('http://quotes.toscrape.com/', /^default$/i);
      linked('http://quotes.toscrape.com/js', /^javascript$/i);
      break;
    case 'exercises':
      linked('/pages/advanced/', /^advanced topics/i);
      break;
    case 'advanced':
      linked(headerPath, /^spoofing headers$/i);
      break;
    default: assert.fail('Unknown practice page');
  }
}

const networkErrors = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED']);

async function get(key, url) {
  let response;
  try {
    response = await fetch(url, { redirect: 'manual', credentials: 'omit',
      headers: { 'user-agent': collectorIdentity }, signal: AbortSignal.timeout(20000) });
  } catch (error) {
    const code = error?.cause?.code;
    console.error('preflight', key, error?.name === 'TimeoutError' ? 'timeout' : networkErrors.has(code) ? code : 'transport');
    throw error;
  }
  const challenge = response.headers.has('cf-mitigated');
  console.error('preflight', key, 'HTTP ' + response.status + (challenge ? ' challenge' : ''));
  if (challenge || (response.status >= 300 && response.status < 400) || [401, 403, 429].includes(response.status)) {
    await response.body?.cancel();
    assert.fail('Preflight stopped');
  }
  const header = response.headers.get('content-type');
  const type = header ? mediaType(header) : undefined;
  if (type === '') {
    await response.body?.cancel();
    assert.fail('Ambiguous preflight media type');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    assert.ok(size <= limit);
    chunks.push(chunk);
  }
  return { status: response.status, type, bytes: Buffer.concat(chunks) };
}

export function verifyResponse(key, status, type, bytes) {
  const [, url, paths] = checks.find(([id]) => id === key);
  assert.ok(bytes.length <= limit);
  if (type !== undefined) {
    assert.equal(typeof type, 'string');
    assert.equal(type, mediaType(type));
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (paths) {
    if (status === 404 || status === 410) {
      assert.notEqual(key, 'exercise-rules');
      // A gateway may label a challenge page as plain text or omit its
      // media type. Only genuine missing-policy responses are acceptable.
      assert.ok(!isChallenge(text, 'text/html'));
      assert.equal(load(text)('input[type="password"]').length, 0);
      return minimum;
    }
    assert.equal(status, 200);
    assert.equal(type, 'text/plain');
    return permittedInterval(url, paths, text);
  }
  assert.equal(type, 'text/html');
  if (key === 'negative') {
    // A normal identified HTTP client must receive this exercise's specific
    // 400 response. An arbitrary error or an unconditional success is invalid.
    assert.equal(status, 400);
    assert.equal(digest(bytes), negativeDigest);
  } else {
    assert.equal(status, 200);
    advertised(key, text);
  }
  return minimum;
}

// Missing robots responses need not have a Content-Type. JSON omits
// undefined members, so live and replay must both omit this property.
export function policyEntry(key, url, { started, finished, status, type }, bytes) {
  return { key, url, started, finished, status, ...(type === undefined ? {} : { type }), sha256: digest(bytes) };
}

// Re-parse the same bounded, private responses on replay. No URL, filename
// or network-mode decision can come from data in the supplied report.
export async function permission(dataDir, { live = false, saved }, files = new PracticeFiles()) {
  assert.equal(typeof live, 'boolean');
  assert.ok(live ? saved === undefined : Array.isArray(saved?.entries) && saved.entries.length === checks.length);
  const dir = join(dataDir, 'practice-policy');
  if (live) mkdirSync(dir, { mode: 0o700 });
  assert.ok(lstatSync(dir).isDirectory());
  let interval = minimum;
  const entries = [];
  for (const [key, url] of checks) {
    const file = join(dir, key);
    let row, bytes;
    if (live) {
      if (entries.length) await sleep(interval + 100);
      const started = new Date().toISOString();
      const response = await get(key, url);
      bytes = response.bytes;
      row = policyEntry(key, url, { ...response, started, finished: new Date().toISOString() }, bytes);
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    } else {
      bytes = files.read(file, limit);
      row = policyEntry(key, url, saved.entries[entries.length], bytes);
    }
    for (const time of [row.started, row.finished]) assert.equal(new Date(time).toISOString(), time);
    assert.ok(Date.parse(row.started) <= Date.parse(row.finished));
    if (entries.length) assert.ok(Date.parse(row.started) - Date.parse(entries.at(-1).finished) >= interval);
    interval = Math.max(interval, verifyResponse(key, row.status, row.type, bytes));
    entries.push(row);
  }
  const policy = { started: entries[0].started, checked: entries.at(-1).finished, client: collectorIdentity, interval, entries };
  if (!live) assert.deepEqual(saved, policy);
  return policy;
}
