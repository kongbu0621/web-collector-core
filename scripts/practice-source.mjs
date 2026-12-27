// Fixed exercises only. The previous source remains an offline regression fixture.
import { createHash } from 'node:crypto';
import { validateConfig, validateRequest } from '../dist/index.js';

export const quotes = 'https://quotes.toscrape.com';
export const sandbox = 'https://www.scrapethissite.com';
const authors = { origin: quotes, selector: '.quote .author', count: 10,
  digest: '0de786036d0ee5aad5b9308a590389aa1187ad1cb1b4607a57fbb343d3f65e65' };
export const targets = {
  static: { ...authors, path: '/' },
  dynamic: { ...authors, path: '/js/' },
  antibot: { origin: sandbox, path: '/pages/advanced/?gotcha=headers', selector: 'body > div.container', count: 1,
    digest: '07a7dc63ec893b555d4a88c67553b39ca1d7a37b2e9e2e50c39591b5fded840f' },
};
export const legacyOrigin = 'https://www.scrapingcourse.com';
export const legacyTargets = {
  static: { path: '/', selector: 'h1', count: 1,
    digest: '165affc569bc48d360d0a3c7ba43f298488dad0616d374756ef925355811a552' },
  dynamic: { path: '/javascript-rendering', selector: '.product-name', count: 12,
    digest: '387f99991713c02054e42025c0596747a2d5910b0094e8bdbb9a8e2f71da1d16' },
  antibot: { path: '/antibot-challenge', selector: 'h2' },
};
export const modes = { http: 'impit', browser: 'chromium', stealth: 'camoufox' };
export const plan = [{ kind: 'static', mode: 'http', repeat: 1 }];
for (const kind of ['dynamic', 'antibot'])
  for (let repeat = 1; repeat <= (kind === 'dynamic' ? 1 : 3); repeat++)
    for (const mode of ['browser', 'stealth']) plan.push({ kind, mode, repeat });

export const configuration = (spec, interval) => build(spec, interval, targets);
export const legacyConfiguration = (spec, interval) => build(spec, interval, legacyTargets);

function build({ kind, mode }, interval, profile) {
  const { path, selector, origin = legacyOrigin } = profile[kind];
  const current = profile === targets;
  const source = validateConfig({
    schema_version: '4', source_id: current ? 'public-practice-' + kind : 'scrapingcourse-validation', mode,
    allowed_hosts: [new URL(origin).hostname], respect_robots_txt: true,
    ...(current && { identify_collector: true, retention: { retain_days: 1 } }),
    browser: { omit_assets: ['external', 'images'], wait_selector: selector,
      ...(current && { auth_selector: 'form input[type="password"]' }) },
    limits: { min_interval_ms: interval, max_pages: 1, max_redirects: 0, max_attempts_per_request: 1,
      max_total_attempts: 1, max_browser_requests: 45, http_timeout_ms: current ? 20000 : 14000,
      browser_timeout_ms: 90000, run_timeout_ms: 110000, challenge_wait_ms: current ? 0 : kind === 'antibot' ? 15000 : 3000,
      ...(current && { max_depth: 0, max_response_bytes: 1048576 }) },
    extraction: { adapter: 'html', item_selector: selector, fields: { text: { selector: ':scope' } }, required_fields: ['text'] },
  });
  const request = validateRequest({ schema_version: '4', source_id: source.source_id, seed_urls: [origin + path] }, source);
  return { source, request };
}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Verify all ordered values including duplicates. Never derive a new reference
// from the content of the exercise being evaluated.
export function content(kind, texts) {
  const values = texts.map(t => t.replace(/\s+/gu, ' ').trim());
  const contentSha256 = digest(JSON.stringify(values));
  const target = targets[kind];
  return { contentSha256, matched: values.length === target.count && contentSha256 === target.digest };
}

export function legacyContent(kind, texts) {
  const values = texts.map(t => t.replace(/\s+/gu, ' ').trim()).sort();
  const contentSha256 = digest(JSON.stringify(values));
  const target = legacyTargets[kind];
  const matched = kind === 'antibot'
    ? values.length === 1 && /^(?:congratulations[!,]? )?(?:you(?:'ve| have)? )?(?:successfully )?bypassed (?:the |our )?anti[- ]?bot challenge[!.]?$/i.test(values[0])
    : values.length === target.count && contentSha256 === target.digest;
  return { contentSha256, matched };
}
