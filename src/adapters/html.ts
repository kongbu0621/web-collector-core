import { load, type CheerioAPI, type CheerioOptions } from 'cheerio';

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

export function loadDocument(text: string): CheerioAPI {
  const $ = load(text, options);
  clearTemplateContents($);
  return $;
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
