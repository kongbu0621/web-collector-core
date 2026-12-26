// This is the practice site's advertised exercise, never a general URL or
// arbitrary configuration supplied on the command line.
import { createHash } from 'node:crypto';
import { validateConfig, validateRequest } from '../dist/index.js';

export const origin = 'https://www.scrapingcourse.com';
export const targets = {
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

export function configuration({ kind, mode }, interval) {
  const { path, selector } = targets[kind];
  const source = validateConfig({
    schema_version: '4', source_id: 'scrapingcourse-validation', mode,
    allowed_hosts: ['www.scrapingcourse.com'], respect_robots_txt: true,
    browser: { omit_assets: ['external', 'images'], wait_selector: selector },
    limits: { min_interval_ms: interval, max_pages: 1, max_redirects: 0, max_attempts_per_request: 1,
      max_total_attempts: 1, max_browser_requests: 45, http_timeout_ms: 14000,
      browser_timeout_ms: 90000, run_timeout_ms: 110000, challenge_wait_ms: kind === 'antibot' ? 15000 : 3000 },
    extraction: { adapter: 'html', item_selector: selector, fields: { text: { selector: ':scope' } }, required_fields: ['text'] },
  });
  const request = validateRequest({ schema_version: '4', source_id: source.source_id, seed_urls: [origin + path] }, source);
  return { source, request };
}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Do not accept a loading indicator, a page template, an echoed title or
// an arbitrary set of product names. Review changed reference data separately.
export function content(kind, texts) {
  const values = texts.map(t => t.replace(/\s+/gu, ' ').trim()).sort();
  const contentSha256 = digest(JSON.stringify(values));
  const target = targets[kind];
  const matched = kind === 'antibot'
    ? values.length === 1 && /^(?:congratulations[!,]? )?(?:you(?:'ve| have)? )?(?:successfully )?bypassed (?:the |our )?anti[- ]?bot challenge[!.]?$/i.test(values[0])
    : values.length === target.count && contentSha256 === target.digest;
  return { contentSha256, matched };
}
