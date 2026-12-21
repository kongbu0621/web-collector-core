import { z } from 'zod';

// Zod's URL check calls trim(), which drops URL data such as a trailing
// non-breaking space. Keep the previous ASCII cleanup for SDK callers and
// adapter seed hashes. Measure the original string before any cleanup.
const asciiWhitespace = /[ \t\n\v\f\r]/;
export const seedUrlSchema = z.string().max(8192, { abort: true })
  // Removing a tab or newline can join two lone surrogates into a valid
  // pair. Check the original seed before it can acquire another URL's identity.
  .refine(value => !/[\uD800-\uDFFF]/u.test(value), { abort: true })
  .overwrite(value => {
    let start = 0, end = value.length;
    while (start < end && asciiWhitespace.test(value[start]!)) start++;
    while (end > start && asciiWhitespace.test(value[end - 1]!)) end--;
    return value.slice(start, end).replace(/[\t\n\r]/g, '');
  })
  .refine(value => URL.canParse(value))
  .meta({ format: 'uri' });
