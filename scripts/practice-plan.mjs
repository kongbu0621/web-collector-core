// Shared by the private runner and the independent public receipt verifier.
export const quotes = 'https://quotes.toscrape.com';
export const sandbox = 'https://www.scrapethissite.com';
export const runTimeoutMs = 110000;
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
