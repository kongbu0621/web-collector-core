// Shared by the private runner and the independent public receipt verifier.
export const quotes = 'https://quotes.toscrape.com';
export const sandbox = 'https://www.scrapethissite.com';
export const runTimeoutMs = 110000;
export const preflightTimeoutMs = 20000;
export const practiceWindowMs = 30 * 60 * 1000;
export const minimumIntervalMs = 3000;
export const maximumIntervalMs = 10000;

// Each successful exercise starts cold. The robots request and the seed
// share an origin, so at least one full interval must fit inside the run.
// The SDK rounds active time up. That rounding cannot shorten the gap.
export function validRunDuration(elapsed, span, minimum) {
  return Number.isSafeInteger(elapsed) && elapsed >= minimum && span >= minimum &&
    elapsed <= runTimeoutMs && elapsed <= span + 1;
}

const authors = { origin: quotes, selector: '.quote .author', count: 10,
  digest: '0de786036d0ee5aad5b9308a590389aa1187ad1cb1b4607a57fbb343d3f65e65' };
export const targets = {
  static: { ...authors, path: '/' },
  dynamic: { ...authors, path: '/js/' },
  antibot: { origin: sandbox, path: '/pages/advanced/?gotcha=headers', selector: 'body > div.container', count: 1,
    digest: '07a7dc63ec893b555d4a88c67553b39ca1d7a37b2e9e2e50c39591b5fded840f' },
};

export const modes = { http: 'impit', browser: 'chromium', stealth: 'camoufox' };
export const plan = [{ kind: 'static', mode: 'http', repeat: 1 }];
for (const kind of ['dynamic', 'antibot'])
  for (let repeat = 1; repeat <= (kind === 'dynamic' ? 1 : 3); repeat++)
    for (const mode of ['browser', 'stealth']) plan.push({ kind, mode, repeat });

export const negativeDigest = '5d8ed51245f08ae41f7be02dfbf5f35e975d2bdc5e94494dabb568cd86131be8';

const directory = 'https://toscrape.com';
const headerPath = targets.antibot.path;
export const preflight = [
  ['catalog-rules', directory + '/robots.txt', ['/']],
  ['catalog', directory + '/'],
  ['quote-rules', quotes + '/robots.txt', ['/', '/js/', '/static/jquery.js']],
  ['unrendered', quotes + '/js/'],
  ['exercise-rules', sandbox + '/robots.txt', ['/pages/', '/pages/advanced/', headerPath]],
  ['exercises', sandbox + '/pages/'],
  ['advanced', sandbox + '/pages/advanced/'],
  ['negative', sandbox + headerPath],
];

// The public receipt does not disclose individual policy responses.
// By the last robots check the final interval is known and applies to
// every remaining gap. Earlier gaps are bounded by the common minimum.
const lastRules = preflight.findLastIndex(([, , paths]) => paths);
export function minimumPreflightMs(interval) {
  return lastRules * minimumIntervalMs + (preflight.length - 1 - lastRules) * interval;
}
