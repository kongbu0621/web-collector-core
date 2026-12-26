import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { load } from 'cheerio';
import robotsParser from 'robots-parser';
import { crawlInterval, homeOutcome } from './diagnose-practice-proxy.mjs';
import { digest, origin, targets } from './practice-source.mjs';

const agent = 'web-collector-core';
const robotsUrl = origin + '/robots.txt';

async function get(url, type) {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit',
    headers: { 'user-agent': agent }, signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cf-mitigated'), null);
  assert.equal(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase(), type);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    assert.ok(size <= 2097152);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), sha256: digest(bytes) };
}

export function checkRules(text) {
  assert.ok(text.length && text.length <= 2097152 && /^\s*user-agent\s*:/im.test(text));
  const rules = robotsParser(robotsUrl, text);
  const interval = Math.max(2200, crawlInterval(text));
  assert.ok(interval <= 10000 && (rules.getCrawlDelay(agent) ?? 0) * 1000 <= interval);
  for (const path of [...Object.values(targets).map(t => t.path), '/ajax/products/json'])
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
  for (const { path } of [targets.dynamic, targets.antibot]) assert.ok(links.includes(origin + path));
}

export async function permission() {
  const started = new Date().toISOString();
  const robots = await get(robotsUrl, 'text/plain');
  const interval = checkRules(robots.text);
  await sleep(interval);
  const home = await get(origin + '/', 'text/html');
  checkExercises(home.text);
  return { started, checked: new Date().toISOString(), origin, interval, robots: robots.sha256, home: home.sha256 };
}
