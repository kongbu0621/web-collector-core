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
const { parse, stringify, SelectorType } = selectorModules('css-what') as typeof import('css-what');
const { compile } = selectorModules('css-select') as typeof import('css-select');

export function htmlName(name: string): string {
  return name.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

// Cheerio lowercases names before inspecting the element. Keep its traversal,
// scope and positional filters, but choose the name test at each actual node.
function documentSelectors(pseudos: NonNullable<CheerioOptions['pseudos']>) {
  const cache = new Map<string, string>();
  let next = 0;
  function transform(groups: ReturnType<typeof parse>): void {
    for (const group of groups) for (const [index, token] of group.entries()) {
      const name = 'collector' + next;
      if (token.type === 'tag' || token.type === 'attribute') {
        const folded = htmlName(token.name);
        const exact = compile([[{ ...token }]], { xmlMode: true });
        // HTML mode retains e.g. input[type=RADIO] value matching, but
        // its Unicode lowercasing would conflate data-Ä with data-ä.
        const html = compile([[{ ...token, name: folded }]], { xmlMode: /[^\x00-\x7F]/.test(folded) });
        pseudos[name] = node => node.namespace === htmlNamespace ? html(node) : exact(node);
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
    if (/^(?:[a-z][a-z0-9-]*|[.#][\w-]+)$/.test(selector)) return selector;
    const cached = cache.get(selector);
    if (cached !== undefined) return cached;
    const groups = parse(selector);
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
