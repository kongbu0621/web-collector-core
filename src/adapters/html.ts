import { load, type CheerioAPI, type CheerioOptions } from 'cheerio';
import { createRequire } from 'node:module';

export const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';

// parse5 separates the prefix from the local name. Cheerio's default tree
// adapter indexes attributes by local name alone, so e.g. href and xlink:href
// would overwrite each other before an extractor or selector could see them.
const adapter = load('').root().options.treeAdapter!;
const options: CheerioOptions = {
  treeAdapter: {
    ...adapter,
    createElement(tag, namespace, attrs) {
      if (namespace !== htmlNamespace && attrs.some(attr => attr.prefix))
        attrs = attrs.map(attr => attr.prefix ? { name: attr.prefix + ':' + attr.name, value: attr.value } : attr);
      return adapter.createElement(tag, namespace, attrs);
    },
  },
};

// Resolve the parser and matcher from their consumer, including installations
// where npm nests them under cheerio-select instead of hoisting them.
const selectorModules = createRequire(createRequire(import.meta.resolve('cheerio')).resolve('cheerio-select'));
const { parse, stringify, SelectorType, AttributeAction } = selectorModules('css-what') as typeof import('css-what');
const { compile } = selectorModules('css-select') as typeof import('css-select');

export function asciiLower(value: string): string {
  if (!/[^\x00-\x7F]/.test(value)) return value.toLowerCase();
  return value.replace(/[A-Z]+/g, letters => letters.toLowerCase());
}

const cssSpace = /[\t\n\f\r ]/;

// css-what omits U+0080..U+00AF from identifiers and consumes JS whitespace
// after a hex escape. Protect non-CSS spaces, even between two escapes.
export function selectorText(selector: string): string {
  const escapes = /\\(?:([\da-fA-F]{1,6})(?:\r\n|[\t\n\f\r ])?|[\s\S])|[\u0080-\u00af]|[^\S\t\n\f\r ]/g;
  return selector.replace(escapes, (part, hex: string | undefined, at: number) => {
    const last = part.at(-1)!;
    if (!hex && last !== '\u2028' && last !== '\u2029') return part.length === 1 ? '\\' + part : part;
    // Six digits keep the next character separate, including a hex digit.
    // Leave a terminator before a real space so it still acts as a combinator.
    const digits = hex ? hex.toLowerCase() : last.charCodeAt(0).toString(16);
    const separator = cssSpace.test(selector.charAt(at + part.length)) ? ' ' : '';
    return '\\' + digits.padStart(6, '0') + separator;
  });
}

// HTML's default ASCII-insensitive attribute values. An explicit i or s
// takes precedence, and these defaults do not extend into SVG or MathML.
const insensitiveValues = new Set([
  'accept', 'accept-charset', 'align', 'alink', 'axis', 'bgcolor', 'charset', 'checked', 'clear',
  'codetype', 'color', 'compact', 'declare', 'defer', 'dir', 'direction', 'disabled', 'enctype',
  'face', 'frame', 'hreflang', 'http-equiv', 'lang', 'language', 'link', 'media', 'method', 'multiple',
  'nohref', 'noresize', 'noshade', 'nowrap', 'readonly', 'rel', 'rev', 'rules', 'scope', 'scrolling',
  'selected', 'shape', 'target', 'text', 'type', 'valign', 'valuetype', 'vlink',
]);

function hasWord(text: string, word: string): boolean {
  if (!word || cssSpace.test(word)) return false;
  // Avoid splitting a potentially large response attribute into an array.
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) {
    const end = at + word.length;
    if ((at === 0 || cssSpace.test(text[at - 1]!)) && (end === text.length || cssSpace.test(text[end]!))) return true;
  }
  return false;
}

function matchesValue(action: import('css-what').AttributeAction, actual: string | undefined, value: string): boolean {
  // Retain Cheerio's non-standard != operator, including its missing-value rule.
  if (actual === undefined) return action === 'not' && value !== '';
  switch (action) {
    case AttributeAction.Exists: return true;
    case AttributeAction.Equals: return actual === value;
    case AttributeAction.Not: return actual !== value;
    case AttributeAction.Element: return hasWord(actual, value);
    case AttributeAction.Hyphen: return actual === value || actual.startsWith(value + '-');
    case AttributeAction.Start: return !!value && actual.startsWith(value);
    case AttributeAction.End: return !!value && actual.endsWith(value);
    case AttributeAction.Any: return !!value && actual.includes(value);
  }
}

// Cheerio lowercases names before inspecting the element. Keep its traversal,
// scope and positional filters, but choose the name test at each actual node.
function documentSelectors(pseudos: NonNullable<CheerioOptions['pseudos']>) {
  const cache = new Map<string, string>();
  let next = 0;
  function transform(groups: ReturnType<typeof parse>): void {
    for (const group of groups) for (const [index, token] of group.entries()) {
      const name = 'collector' + next;
      if (token.type === 'tag') {
        const folded = asciiLower(token.name);
        pseudos[name] = node => node.name === (node.namespace === htmlNamespace ? folded : token.name);
      } else if (token.type === 'attribute') {
        const folded = asciiLower(token.name);
        const defaultInsensitive = token.ignoreCase === null && insensitiveValues.has(folded);
        const lower = asciiLower(token.value);
        pseudos[name] = node => {
          const html = node.namespace === htmlNamespace;
          const key = html ? folded : token.name;
          const raw = Object.hasOwn(node.attribs, key) ? node.attribs[key] : undefined;
          if (raw !== undefined && token.action !== 'exists' && (token.ignoreCase === true || (html && defaultInsensitive)))
            return matchesValue(token.action, asciiLower(raw), lower);
          return matchesValue(token.action, raw, token.value);
        };
      } else if (token.type === 'pseudo' && (token.name === 'contains' || token.name === 'icontains')) {
        // Keep literal text (including escaped punctuation) out of stringify.
        pseudos[name] = compile([[token]]);
      } else {
        if (token.type === 'pseudo' && Array.isArray(token.data)) transform(token.data);
        continue;
      }
      group[index] = { type: SelectorType.Pseudo, name, data: null };
      next++;
    }
  }
  return (selector: string): string => {
    if (/^(?:[a-z][a-z0-9-]*|#[\w-]+)$/.test(selector)) return selector;
    const cached = cache.get(selector);
    if (cached !== undefined) return cached;
    const groups = parse(selectorText(selector));
    transform(groups);
    const query = stringify(groups);
    cache.set(selector, query);
    return query;
  };
}

export function loadDocument(text: string) {
  const pseudos = Object.create(null);
  const $ = load(text, { ...options, pseudos });
  clearTemplateContents($);
  return { $, css: documentSelectors(pseudos) };
}

export function linkHref(node: { type: string; namespace?: string; attribs?: Record<string, string> }): string | undefined {
  // An explicitly empty href takes precedence over legacy SVG links too.
  return node.attribs?.href ?? (node.namespace === svgNamespace ? node.attribs?.['xlink:href'] : undefined);
}

export function clearTemplateContents($: CheerioAPI): void {
  // Cheerio descends into template.content. Clear the separate fragments
  // before selector evaluation, preserving each template and its siblings.
  $('template').filter((_, node) => node.namespace === htmlNamespace).contents().empty();
}
