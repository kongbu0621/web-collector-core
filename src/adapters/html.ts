import type { CheerioAPI } from 'cheerio';

export const htmlNamespace = 'http://www.w3.org/1999/xhtml';

export function clearTemplateContents($: CheerioAPI): void {
  // Cheerio descends into template.content. Clear the separate fragments
  // before selector evaluation, preserving each template and its siblings.
  $('template').filter((_, node) => node.namespace === htmlNamespace).contents().empty();
}
