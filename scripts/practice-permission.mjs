import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import timers from 'node:timers/promises';
import { MIMEType } from 'node:util';
import { Script } from 'node:vm';
import { load } from 'cheerio';
import robotsParser from 'robots-parser';
import ts from 'typescript';
import { crawlInterval, homeOutcome, mediaType } from './diagnose-practice-proxy.mjs';
import { decodeJson } from './install-browsers.mjs';
import { probeEvidence } from './browser-acceptance.mjs';
import { collectorIdentity } from '../dist/contracts/client-identity.js';
import { isChallenge } from '../dist/backends/impit.js';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { PracticeFiles } from './practice-files.mjs';
import { maximumIntervalMs, minimumIntervalMs as minimum, negativeDigest, practiceWindowMs,
  preflight, preflightTimeoutMs, targets } from './practice-plan.mjs';
import { content, digest, legacyOrigin as origin, legacyTargets } from './practice-source.mjs';

const agent = 'web-collector-core';
const robotsUrl = origin + '/robots.txt';

// Match the SDK's run_started fields, including the two transitive packages
// checked by A28 and A29. The doctor and collector share a local installation,
// so agreement between those two observations alone cannot establish the pin.
export function checkPracticeVersions(installed, packages) {
  const expected = { node: process.version };
  for (const name of ['@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio',
    'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax']) {
    const version = packages['node_modules/' + name].version;
    assert.ok(typeof version === 'string' && version.length > 0);
    expected[name] = version;
  }
  assert.deepEqual(installed, expected);
}

// A07 uses all three backends. A manifest digest alone does not establish
// that either browser can launch or enforce the request guard.
export function checkPracticeRuntime(doctor, manifest, lock, inputs) {
  assert.equal(doctor.node_supported, true);
  assert.equal(doctor.storage_available, true);
  assert.equal(doctor.data_directory.checked, true);
  assert.equal(doctor.data_directory.writable, true);
  assert.deepEqual(doctor.versions, inputs.versions);
  const probes = probeEvidence(doctor, manifest, lock, manifest.chromium.build, inputs.platform);
  // The public receipt binds the Chromium version to the headless pin.
  assert.equal(probes.chromium.version, lock.builds['chromium-headless'].version);
}

function policyInterval(rules, text, floor) {
  // crawlInterval rounds the original decimal up once. Compare in seconds
  // so a value such as 4.001 does not become 4001.0000000000005 ms.
  const interval = Math.max(floor, crawlInterval(text));
  assert.ok(interval <= maximumIntervalMs && (rules.getCrawlDelay(agent) ?? 0) <= interval / 1000);
  return interval;
}

// Historical offline fixtures only. No request is dispatched to the former site.
export function checkRules(text) {
  assert.ok(text.length && text.length <= 2097152 && /^\s*user-agent\s*:/im.test(text));
  const rules = robotsParser(robotsUrl, text);
  const interval = policyInterval(rules, text, 2200);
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

const headerPath = targets.antibot.path;
const limit = 524288;

function checkPolicyPage(text) {
  assert.ok(!isChallenge(text, 'text/html'));
  assert.equal(load(text)('input[type="password"]').length, 0);
}

export function permittedInterval(url, paths, text) {
  const lines = text.split(/\r\n?|\n/);
  const directives = lines.map(line => line.split('#', 1)[0].trim());
  if (directives.some(line => line.includes('<'))) {
    // A comment must not open an HTML element that masks the next line.
    // If '#' interrupted a tag, retain e.g. action="#login" for HTML only.
    const markup = directives.map((line, i) => /<[a-z][^<>]*$/i.test(line) ? lines[i] : line);
    checkPolicyPage(markup.join('\n'));
  }
  const agents = directives.filter(line => /^user-agent\s*:/i.test(line));
  // robots-parser keeps a leading wildcard or a product token. Other
  // prefixes would leave the group's rules attached to an empty name.
  assert.ok(agents.length && agents.every(line => /^user-agent\s*:\s*[*a-z_-]/i.test(line)));
  const rules = robotsParser(url, text);
  const interval = policyInterval(rules, text, minimum);
  for (const path of paths) assert.equal(rules.isAllowed(new URL(path, url).href, agent), true);
  return interval;
}

// The TypeScript parser accepts type annotations in JS and misses some
// early errors. Check the whole declaring script with the actual JS grammar.
// Compile classic scripts without a CommonJS wrapper. For modules use Node's
// syntax-only mode: no evaluation or import resolution, even for remote URLs.
function checkScript(source, module) {
  if (module) {
    const result = spawnSync(process.execPath, ['--check', '--input-type=module'], {
      input: source, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
    });
    assert.ok(!result.error && result.status === 0, 'Invalid exercise module');
  } else {
    try { new Script(source); }
    catch { assert.fail('Invalid exercise script'); }
  }
}

// Only the local name of a binding introduces a variable. A property
// called data can be renamed, nested in another pattern or skipped.
function bindsData(name) {
  if (ts.isIdentifier(name)) return name.text === 'data';
  return name.elements.some(item => ts.isBindingElement(item) && bindsData(item.name));
}

// The exercise requires a unique top-level binding across the inline scripts.
// Import aliases introduce their local name. Re-exports introduce no binding.
function competingDeclaration(statement) {
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
    return statement.name?.text === 'data';
  if (!ts.isImportDeclaration(statement) || !statement.importClause) return false;
  const { name, namedBindings } = statement.importClause;
  if (name?.text === 'data') return true;
  if (!namedBindings) return false;
  if (ts.isNamespaceImport(namedBindings)) return namedBindings.name.text === 'data';
  return namedBindings.elements.some(item => item.name.text === 'data');
}

function strictPrologue(script) {
  for (const statement of script.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    // An escaped string can have the same decoded text without enabling strict mode.
    if (/^(['"])use strict\1$/.test(statement.expression.getText(script))) return true;
  }
  return false;
}

// In non-strict classic scripts an ordinary block function can also
// introduce a script-wide var (Annex B), unless a lexical binding intervenes.
function legacyFunction(node) {
  return ts.isFunctionDeclaration(node) && !node.asteriskToken &&
    !node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
}

function shieldsData(node) {
  const declares = list => (list.flags & ts.NodeFlags.BlockScoped) && list.declarations.some(d => bindsData(d.name));
  const local = statement => ts.isVariableStatement(statement) ? declares(statement.declarationList)
    : !legacyFunction(statement) && competingDeclaration(statement);
  if (ts.isBlock(node)) return node.statements.some(local);
  if (ts.isCaseBlock(node)) return node.clauses.some(clause => clause.statements.some(local));
  if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node))
    return node.initializer && ts.isVariableDeclarationList(node.initializer) && declares(node.initializer);
  // A simple catch parameter, unlike a destructuring one, permits var redeclaration.
  if (ts.isCatchClause(node) && node.variableDeclaration)
    return !ts.isIdentifier(node.variableDeclaration.name) && bindsData(node.variableDeclaration.name);
  return false;
}

// Cheerio can select descendants of a template's document fragment even
// though its normal element ancestor selectors stop at that fragment.
function inExerciseDocument(element) {
  for (let parent = element.parent; parent; parent = parent.parent)
    if (parent.name === 'template' || parent.name === 'noscript') return false;
  return true;
}

// Match the JavaScript MIME essence names, without parameters. The legacy
// language attribute supplies a literal text/* name only when type is absent.
const classicType = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;

function scriptKind({ type, language, nomodule }) {
  // A07 excludes nomodule as evidence, but both engines can still run
  // modules with that attribute. Check them for competing bindings.
  if (type && /^[\t\n\f\r ]*module[\t\n\f\r ]*$/i.test(type))
    return { module: true, eligible: nomodule === undefined && /^module$/i.test(type) };
  if (nomodule !== undefined) return null;
  if (type === undefined && language && !classicType.test('text/' + language)) return null;
  if (!type) return { module: false, eligible: true };
  // Only Camoufox runs padded modules. Only Chromium trims these extra
  // spaces around classic types. A single-engine script cannot be evidence.
  const normalized = type.replace(/[\v\u1680\u2000-\u200a\u2028\u205f\u3000]/g, ' ');
  const name = /^[\t\n\f\r ]*(\S+)[\t\n\f\r ]*$/.exec(normalized)?.[1];
  if (!name || !classicType.test(name)) return null;
  return { module: false, eligible: type === normalized };
}

// Read only a top-level declaration in the fixed exercise. Never evaluate
// the script, including any expressions embedded in its data initializer.
export function unrenderedAuthors($) {
  assert.ok(!$('.quote .author').toArray().some(inExerciseDocument));
  const declarations = [];
  for (const element of $('script:not([src])').toArray()) {
    if (element.namespace !== 'http://www.w3.org/1999/xhtml' || !inExerciseDocument(element)) continue;
    const kind = scriptKind(element.attribs);
    if (!kind) continue;
    const source = $(element).text();
    const script = ts.createSourceFile('exercise.js', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    assert.equal(script.parseDiagnostics.length, 0);
    const legacy = !kind.module && !strictPrologue(script);
    function visit(node, top, hoist) {
      // A var declared in a loop or block still belongs to this script.
      // Function bodies and class static blocks have their own var scope.
      if (hoist && legacyFunction(node)) assert.notEqual(node.name?.text, 'data', 'Expected one top-level var data');
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (!ts.isVariableDeclarationList(node)) {
        const inner = hoist && !shieldsData(node);
        ts.forEachChild(node, child => visit(child, top, inner));
        return;
      }
      const scoped = node.flags & ts.NodeFlags.BlockScoped;
      if (scoped && node !== top) return;
      for (const declaration of node.declarations) {
        if (!bindsData(declaration.name)) continue;
        assert.ok(kind.eligible, 'Ambiguous exercise script type');
        assert.ok(node === top && !scoped && ts.isIdentifier(declaration.name), 'Expected one top-level var data');
        assert.ok(declaration.initializer && ts.isArrayLiteralExpression(declaration.initializer));
        declarations.push({ source, module: kind.module, data: declaration.initializer.getText(script) });
      }
    }
    for (const statement of script.statements) {
      assert.ok(!competingDeclaration(statement), 'Expected one top-level var data');
      visit(statement, ts.isVariableStatement(statement) ? statement.declarationList : undefined, legacy);
    }
  }
  assert.equal(declarations.length, 1);
  const [{ source, module, data }] = declarations;
  checkScript(source, module);
  const entries = decodeJson(Buffer.from(data), 'exercise data', false);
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

// Only an absent header is optional on a missing robots response. A present
// header must identify a concrete type, both on the wire and in saved data.
function preflightType(header) {
  assert.equal(typeof header, 'string');
  const type = mediaType(header);
  let parsed;
  try { parsed = new MIMEType(type); }
  catch { assert.fail('Ambiguous preflight media type'); }
  assert.ok(parsed.essence === type && parsed.type !== '*' && parsed.subtype !== '*',
    'Ambiguous preflight media type');
  return type;
}

async function get(key, url, budget) {
  const controller = new AbortController();
  const deadline = performance.now() + budget;
  const timeout = new DOMException('Preflight expired', 'TimeoutError');
  const check = () => {
    if (controller.signal.aborted || performance.now() >= deadline) throw timeout;
  };
  // Keep one referenced timer across both headers and body. A transport
  // can ignore cancellation, or finish a microtask ahead of an overdue timer.
  let timer, response, reader;
  const alarm = new Promise((_, reject) => { timer = setTimeout(() => reject(timeout), budget); });
  try {
    response = await Promise.race([alarm, fetch(url, { redirect: 'manual', credentials: 'omit',
      headers: { 'user-agent': collectorIdentity }, signal: controller.signal })]);
    check();
    const challenge = response.headers.has('cf-mitigated');
    console.error('preflight', key, 'HTTP ' + response.status + (challenge ? ' challenge' : ''));
    if (challenge || (response.status >= 300 && response.status < 400) || [401, 403, 429].includes(response.status))
      assert.fail('Preflight stopped');
    const header = response.headers.get('content-type');
    const type = header === null ? undefined : preflightType(header);
    reader = response.body?.getReader();
    const read = async () => {
      const chunks = [];
      let size = 0;
      while (reader) {
        check();
        const { done, value } = await reader.read();
        check();
        if (done) break;
        size += value.byteLength;
        assert.ok(size <= limit);
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    };
    const bytes = await Promise.race([alarm, read()]);
    check();
    return { status: response.status, type, bytes };
  } catch (error) {
    if (!response || error === timeout) {
      const code = error?.cause?.code;
      console.error('preflight', key, error?.name === 'TimeoutError' ? 'timeout' : networkErrors.has(code) ? code : 'transport');
    }
    // Do not let a stalled cancellation postpone a refusal or a deadline.
    void (reader ?? response?.body)?.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
    reader?.releaseLock();
  }
}

export function verifyResponse(key, status, type, bytes) {
  const [, url, paths] = preflight.find(([id]) => id === key);
  assert.ok(bytes.length <= limit);
  if (type !== undefined) assert.equal(type, preflightType(type));
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (paths) {
    if (status === 404 || status === 410) {
      assert.notEqual(key, 'exercise-rules');
      // A gateway may label a challenge page as plain text or omit its
      // media type. Only genuine missing-policy responses are acceptable.
      checkPolicyPage(text);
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

export function remainingWindow(started, previous, interval, now) {
  assert.ok(now >= Date.parse(previous) + interval);
  const remaining = practiceWindowMs - (now - Date.parse(started));
  assert.ok(remaining > 0);
  return remaining;
}

// Re-parse the same bounded, private responses on replay. No URL, filename
// or network-mode decision can come from data in the supplied report.
export async function permission(dataDir, { live = false, saved, checkCandidate, checkOutput }, files = new PracticeFiles()) {
  assert.equal(typeof live, 'boolean');
  assert.ok(live ? saved === undefined : Array.isArray(saved?.entries) && saved.entries.length === preflight.length);
  const dir = join(dataDir, 'practice-policy');
  if (live) mkdirSync(dir, { mode: 0o700 });
  files.trackDirectory(dir);
  let interval = minimum;
  const entries = [];
  for (const [key, url] of preflight) {
    const file = join(dir, key);
    let row, bytes;
    if (live) {
      if (entries.length) await timers.setTimeout(interval + 100);
      checkCandidate?.();
      checkOutput?.();
      files.recheck();
      const started = new Date().toISOString();
      const remaining = entries.length
        ? remainingWindow(entries[0].started, entries.at(-1).finished, interval, Date.parse(started))
        : practiceWindowMs;
      const response = await get(key, url, Math.min(remaining, preflightTimeoutMs));
      bytes = response.bytes;
      row = policyEntry(key, url, { ...response, started, finished: new Date().toISOString() }, bytes);
      files.trackDirectory(dir);
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      assert.ok(files.read(file, limit).equals(bytes));
    } else {
      bytes = files.read(file, limit);
      row = policyEntry(key, url, saved.entries[entries.length], bytes);
    }
    for (const time of [row.started, row.finished]) assert.equal(new Date(time).toISOString(), time);
    const from = Date.parse(row.started), to = Date.parse(row.finished);
    // Millisecond wall timestamps may round a sub-deadline read up to 20 s.
    assert.ok(to >= from && to - from <= preflightTimeoutMs);
    if (entries.length) {
      const remaining = remainingWindow(entries[0].started, entries.at(-1).finished, interval, from);
      assert.ok(to - from <= remaining);
    }
    interval = Math.max(interval, verifyResponse(key, row.status, row.type, bytes));
    entries.push(row);
  }
  files.recheck();
  const policy = { started: entries[0].started, checked: entries.at(-1).finished, client: collectorIdentity, interval, entries };
  if (!live) assert.deepEqual(saved, policy);
  return policy;
}
