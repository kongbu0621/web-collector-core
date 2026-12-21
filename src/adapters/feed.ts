import { MIMEType } from 'node:util';
import sax, { type QualifiedTag, type QualifiedAttribute } from 'sax';
import type { SourceConfig, CollectedRecord } from '../contracts/schemas.js';
import type { HttpPage } from '../backends/impit.js';
import { CollectorError } from '../contracts/errors.js';

const ATOM = 'http://www.w3.org/2005/Atom';
const CONTENT = 'http://purl.org/rss/1.0/modules/content/';
const DC = 'http://purl.org/dc/elements/1.1/';
const XML = 'http://www.w3.org/XML/1998/namespace';
const XMLNS = 'http://www.w3.org/2000/xmlns/';
interface Element { name: string; local: string; prefix: string; uri: string; attrs: QualifiedAttribute[]; base: string; parts: Array<Element | string> }
type Payload = CollectedRecord['payload'];
const invalid = (message: string): never => { throw new CollectorError('CONTENT_INVALID', 'feed', message); };
const children = (node: Element, local: string, uri = '') => node.parts.filter((part): part is Element => typeof part !== 'string' && part.local === local && part.uri === uri);
function single(node: Element, local: string, uri = ''): Element | undefined {
  const matches = children(node, local, uri);
  if (matches.length > 1) invalid(`Feed contains more than one ${local} element where only one is allowed.`);
  return matches[0];
}
// Only trim the complete field. Whitespace at nested element boundaries may
// be the only separator between two words.
const innerText = (node: Element): string => node.parts.map(p => typeof p === 'string' ? p : innerText(p)).join('');
const text = (node?: Element): string | null => node ? innerText(node).trim() || null : null;
// Keep the existing blank-ID policy, but strip only XML whitespace around
// an identifier. Non-ASCII spaces can distinguish two otherwise equal IDs.
function identifier(node?: Element): string | null {
  if (!node) return null;
  const value = innerText(node);
  if (!/\S/.test(value)) return null;
  let start = 0, end = value.length;
  while (start < end && /[ \t\r\n]/.test(value[start]!)) start++;
  while (end > start && /[ \t\r\n]/.test(value[end - 1]!)) end--;
  return value.slice(start, end);
}
function atomAuthors(node: Element): string[] | undefined {
  const authors = children(node, 'author', ATOM);
  // Only an absent author list inherits names. An empty name still blocks fallback.
  if (!authors.length) return undefined;
  return authors.map(a => text(single(a, 'name', ATOM))).filter((v): v is string => v !== null);
}
const attr = (node: Element, local: string, uri = '') => node.attrs.find(a => a.local === local && a.uri === uri)?.value;
// A literal CR would become LF on reparse. In attributes, literal tabs and
// line breaks would also become spaces. Preserve references in XHTML output.
const escapeXml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll('\r', '&#13;');
const escapeAttribute = (s: string) => escapeXml(s).replaceAll('\t', '&#9;').replaceAll('\n', '&#10;');
interface TextBudget { remaining: number }
function bounded(value: string, budget: TextBudget): string {
  const bytes = Buffer.byteLength(value);
  if (bytes > budget.remaining) throw new CollectorError('BUDGET_EXCEEDED', 'feed', 'Serialized Atom markup exceeds the response-size budget.');
  budget.remaining -= bytes; return value;
}
function serialize(node: Element, budget: TextBudget): string {
  const attrs = new Map(node.attrs.map(a => [a.name, a.value]));
  if (node.uri) attrs.set(node.prefix ? 'xmlns:' + node.prefix : 'xmlns', node.uri);
  for (const a of node.attrs) if (a.prefix && a.prefix !== 'xmlns' && a.prefix !== 'xml') attrs.set('xmlns:' + a.prefix, a.uri);
  const parts = [bounded('<' + node.name, budget)];
  for (const [name,value] of attrs) parts.push(bounded(` ${name}="${escapeAttribute(value)}"`, budget));
  parts.push(bounded('>', budget));
  for (const part of node.parts) parts.push(typeof part === 'string' ? bounded(escapeXml(part), budget) : serialize(part, budget));
  parts.push(bounded('</' + node.name + '>', budget)); return parts.join('');
}
function mediaType(value: string | undefined): MIMEType | undefined {
  if (!value?.includes('/')) return undefined;
  try { return new MIMEType(value); } catch { return undefined; }
}
function body(node: Element | undefined, budget: TextBudget): string | null {
  if (!node) return null;
  const type = attr(node, 'type');
  // Only atom:content accepts XML media types in addition to the XHTML
  // text construct. Flattening these to text loses attributes and structure.
  const mime = node.local === 'content' ? mediaType(type) : undefined;
  const xml = mime && (mime.subtype === 'xml' || mime.subtype.endsWith('+xml') ||
    mime.essence === 'application/xml-external-parsed-entity' || mime.essence === 'text/xml-external-parsed-entity');
  if (type !== 'xhtml' && !xml) return text(node);
  return node.parts.map(p => typeof p === 'string' ? bounded(escapeXml(p), budget) : serialize(p, budget)).join('').trim() || null;
}
// Match discovery's URL handling. Only ASCII padding is discarded by URL.
// In particular, a non-breaking space by itself is a relative path.
const hasLink = (value?: string | null): value is string => !!value && /[^\x00-\x20]/.test(value);
const maxLinkLength = 8192;
function validLink(url: URL): boolean {
  return url.href.length <= maxLinkLength && (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username && !url.password &&
    ![...url.searchParams.keys()].some(k => /(token|password|passwd|secret|signature|api[-_]?key|authorization|credential)/i.test(k));
}
// Only extraction can resolve a reference against xml:base. Replaying a
// stored URL must preserve its exact spelling, including empty ? and #.
export function isStoredFeedLink(value: string): boolean {
  if (value.length > maxLinkLength) return false;
  const url = URL.parse(value);
  return url !== null && url.href === value && validLink(url);
}
function link(value: string | undefined | null, base: string): string | null {
  if (!hasLink(value)) return null;
  let url: URL; try { url = new URL(value, base); } catch { return invalid('Feed link is not a valid URL.'); }
  if (!validLink(url))
    return invalid('Feed link uses an unsupported protocol or contains credentials.');
  return url.href;
}
function atomLink(item: Element): string | null {
  let selected: Element | undefined;
  for (const candidate of children(item, 'link', ATOM)) {
    // Atom relation names are case-sensitive, including the IANA long form.
    const rel = attr(candidate, 'rel') ?? 'alternate';
    if (rel !== 'alternate' && rel !== 'http://www.iana.org/assignments/relation/alternate') continue;
    if (!hasLink(attr(candidate, 'href'))) continue;
    selected ??= candidate;
    // Compare the media type without parameters. Keep document order on ties.
    if (mediaType(attr(candidate, 'type'))?.essence === 'text/html') {
      selected = candidate;
      break;
    }
  }
  return selected ? link(attr(selected, 'href'), selected.base) : null;
}
function malformed(): never {
  throw new CollectorError('PARSE_ERROR', 'feed', 'Feed XML is not well formed.');
}
// XML 1.0 NameStartChar without colon. Processing instruction targets in a
// namespace-aware document are NCNames, including supplementary characters.
const nameStart = /[A-Z_a-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02ff\u0370-\u037d\u037f-\u1fff\u200c-\u200d\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd\u{10000}-\u{effff}]/u;
function checkInstruction(body: string, atStart: boolean): void {
  const space = body.search(/[ \t\n]/);
  const target = space < 0 ? body : body.slice(0, space);
  if (!target) malformed();
  if (/^xml$/i.test(target)) {
    // The XML declaration is allowed only at the start, after an optional BOM.
    const declaration = body.replace(/[ \t\n]+/g, ' ');
    if (!atStart || !/^xml version ?= ?(['"])1\.\d+\1(?: encoding ?= ?(['"])[A-Za-z][A-Za-z0-9._-]*\2)?(?: standalone ?= ?(['"])(?:yes|no)\3)? ?$/.test(declaration)) malformed();
    return;
  }
  let first = true;
  for (const ch of target) {
    if (!nameStart.test(ch) && (first || !/[.0-9\-\u00b7\u0300-\u036f\u203f-\u2040]/.test(ch))) malformed();
    first = false;
  }
}
// SAX passes through literal line breaks and attribute whitespace. XML 1.0
// sections 2.11 and 3.3.3 require normalization before references expand.
// Send unchanged spans directly to SAX, skipping markup inside literal blocks.
function writeXml(parser: sax.SAXParser, input: string): void {
  const xml = input.replace(/\r\n?/g, '\n');
  function blockEnd(content: number, delimiter: string): number {
    const close = xml.indexOf(delimiter, content);
    if (close < 0) malformed();
    return close + delimiter.length - 1;
  }
  let start = 0, tag = false;
  for (let i = 0; i < xml.length; i++) {
    const ch = xml[i]!;
    if (!tag) {
      if (ch === ']' && xml.startsWith(']]>', i)) malformed();
      if (ch !== '<') continue;
      if (xml.startsWith('<!--', i)) { i = blockEnd(i + 4, '-->'); continue; }
      if (xml.startsWith('<![CDATA[', i)) { i = blockEnd(i + 9, ']]>'); continue; }
      if (xml.startsWith('<?', i)) {
        const end = blockEnd(i + 2, '?>');
        checkInstruction(xml.slice(i + 2, end - 1), i === 0 || (i === 1 && xml[0] === '\ufeff'));
        // SAX can read past the first ?> when the data ends in '?'.
        // Keep the text boundary but never pass instruction data as markup.
        parser.write(xml.slice(start, i));
        parser.write('<?pi?>');
        start = end + 1;
        i = end;
        continue;
      }
      // The only other declaration we recognize is a DTD, rejected by SAX.
      if (xml.startsWith('<!', i)) {
        if (!xml.startsWith('<!DOCTYPE', i)) malformed();
        break;
      }
      // SAX tolerates whitespace before both opening and closing tag names.
      if (/[ \t\n]/.test(xml[i + (xml[i + 1] === '/' ? 2 : 1)]!)) malformed();
      tag = true;
    } else if (ch === '>') tag = false;
    else if (ch === '<') malformed();
    else if (ch === '"' || ch === "'") {
      const close = xml.indexOf(ch, i + 1);
      if (close < 0) malformed();
      const value = xml.slice(i + 1, close);
      if (value.includes('<')) malformed();
      if (/[\t\n]/.test(value)) {
        parser.write(xml.slice(start, i + 1));
        parser.write(value.replace(/[\t\n]/g, ' '));
        start = close;
      }
      i = close;
    }
  }
  parser.write(xml.slice(start)).close();
}
function checkName(name: string): void {
  // SAX checks XML Name characters but splits qualified names at colons.
  // Require one local name and at most one nonempty prefix.
  const split = name.indexOf(':');
  if (split < 0) return;
  if (!split || split !== name.lastIndexOf(':') || split === name.length - 1 ||
      !nameStart.test(name[split + 1]!)) malformed();
}
// XML 1.0 Char applies to both input and decoded feed values. Match code
// points so a valid supplementary character is never split into surrogates.
export function isXmlText(value: unknown): value is string {
  return typeof value === 'string' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value);
}
function parse(page: HttpPage): Element {
  if (!isXmlText(page.text))
    throw new CollectorError('PARSE_ERROR', 'feed', 'Feed contains characters forbidden in XML 1.0.');
  let root: Element | undefined, count = 0, parts = 0; const stack: Element[] = [];
  const options = { xmlns: true, strictEntities: true, position: false };
  const parser = sax.parser(true, options);
  parser.onerror = malformed;
  // Even in strict mode SAX retries an unknown entity in lowercase. Check
  // its original spelling at lookup, leaving CDATA and comments untouched.
  parser.ENTITIES = new Proxy(parser.ENTITIES, {
    get(table, key) {
      if (typeof key !== 'string') return undefined;
      if (/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(key)) return undefined;
      if (!['amp', 'lt', 'gt', 'quot', 'apos'].includes(key)) malformed();
      return table[key];
    }
  });
  parser.onopencdata = () => { if (!stack.length) malformed(); };
  parser.onsgmldeclaration = malformed;
  parser.ondoctype = () => invalid('DTD and entity declarations are not supported.');
  // SAX inherits child bindings from the parent's ns object. Start the root
  // with only the two built-ins, so JS property names are ordinary prefixes.
  parser.onopentagstart = raw => {
    if (!stack.length) (raw as QualifiedTag).ns = Object.assign(Object.create(null), { xml: XML, xmlns: XMLNS });
  };
  // The tag's attribute object has already overwritten duplicate names.
  // Attribute events still expose every value with its resolved namespace.
  let attributes: QualifiedAttribute[] = [];
  const names = new Set<string>();
  parser.onattribute = raw => {
    const attribute = raw as QualifiedAttribute;
    checkName(attribute.name);
    if (attribute.prefix === 'xmlns') {
      // Only the default namespace (empty local name) can be cleared in XML 1.0.
      const { local, value } = attribute;
      if ((local !== '' && value === '') || local === 'xmlns' || value === XMLNS ||
          (local === 'xml') !== (value === XML)) malformed();
    }
    const name = attribute.uri + '\0' + attribute.local;
    if (names.has(name)) malformed();
    if (attributes.length >= 128) throw new CollectorError('BUDGET_EXCEEDED', 'feed', 'Feed XML exceeds structural limits.');
    names.add(name);
    attributes.push(attribute);
  };
  parser.onopentag = raw => {
    const tag = raw as QualifiedTag;
    checkName(tag.name);
    if (tag.prefix === 'xmlns') malformed();
    if (++count > 100000 || stack.length >= 64)
      throw new CollectorError('BUDGET_EXCEEDED', 'feed', 'Feed XML exceeds structural limits.');
    const parent = stack.at(-1);
    let base = parent?.base ?? page.url;
    const xmlBase = attributes.find(a => a.local === 'base' && a.uri === XML)?.value;
    if (xmlBase !== undefined) { try { base = new URL(xmlBase, base).href; } catch { invalid('Feed xml:base is invalid.'); } }
    const node: Element = { name: tag.name, local: tag.local, prefix: tag.prefix, uri: tag.uri, attrs: attributes, base, parts: [] };
    attributes = [];
    names.clear();
    if (parent) parent.parts.push(node); else { if (root) invalid('Feed XML must have one root element.'); root = node; }
    stack.push(node);
  };
  const append = (value: string) => {
    if (++parts > 100000) throw new CollectorError('BUDGET_EXCEEDED', 'feed', 'Feed XML has too many text fragments.');
    stack.at(-1)?.parts.push(value);
  };
  parser.ontext = append; parser.oncdata = append;
  parser.onclosetag = () => { stack.pop(); };
  try { writeXml(parser, page.text); }
  catch (error) { if (error instanceof CollectorError) throw error; throw new CollectorError('PARSE_ERROR', 'feed', 'Feed XML could not be parsed.'); }
  if (!root || stack.length) return invalid('Feed XML has no complete root.');
  return root;
}
export function extractFeed(page: HttpPage, source: SourceConfig): { payloads: Payload[]; ids: Array<string | null> } {
  if (source.extraction.adapter !== 'feed') throw new Error('Wrong adapter');
  const fields = source.extraction.fields;
  if (!['application/rss+xml', 'application/atom+xml', 'application/xml', 'text/xml'].includes(page.media_type))
    return invalid('Feed adapter requires an RSS, Atom or XML media type.');
  const root = parse(page); let items: Element[], atom = false;
  if (root.local === 'rss' && root.uri === '' && attr(root, 'version') === '2.0') {
    const channels = children(root, 'channel');
    if (channels.length !== 1) return invalid('RSS 2.0 must contain one channel.');
    const channel = channels[0]!;
    if (!single(channel, 'title') || !single(channel, 'link') || !single(channel, 'description')) return invalid('RSS channel metadata is incomplete.');
    items = children(channel, 'item');
  } else if (root.local === 'feed' && root.uri === ATOM) {
    atom = true; items = children(root, 'entry', ATOM);
    if (!text(single(root, 'id', ATOM)) || !single(root, 'title', ATOM) || !text(single(root, 'updated', ATOM))) return invalid('Atom feed metadata is incomplete.');
  } else return invalid('Only RSS 2.0 and Atom 1.0 feeds are supported.');
  if (items.length > source.limits.max_records_per_page) throw new CollectorError('BUDGET_EXCEEDED', 'feed', 'Feed exceeds the record limit.');
  const ids: Array<string | null> = [];
  const markupBudget: TextBudget = {remaining: source.limits.max_response_bytes};
  const feedAuthors = atom ? atomAuthors(root) : undefined;
  const payloads = items.map(item => {
    let normalized: Payload;
    if (atom) {
      const url = atomLink(item);
      const id = identifier(single(item, 'id', ATOM)), title = single(item, 'title', ATOM), updated = text(single(item, 'updated', ATOM));
      if (!id || !title || !updated) return invalid('Atom entry metadata is incomplete.');
      const content = single(item, 'content', ATOM), summary = single(item, 'summary', ATOM);
      const src = content && attr(content, 'src');
      if (content && src !== undefined && content.parts.some(p => typeof p !== 'string' || p.trim()))
        return invalid('External Atom content cannot also carry an inline body.');
      // Validate each author list even when another level takes precedence.
      const origin = single(item, 'source', ATOM);
      const sourceAuthors = origin && atomAuthors(origin);
      const authors = atomAuthors(item) ?? sourceAuthors ?? feedAuthors?.slice() ?? [];
      normalized = { id, link: url, title: body(title, markupBudget), summary: body(summary, markupBudget),
        content: src === undefined ? body(content, markupBudget) : null,
        content_type: content ? attr(content, 'type') ?? (src === undefined ? 'text' : null) : null,
        content_url: content && src !== undefined ? link(src, content.base) : null,
        published: text(single(item, 'published', ATOM)), updated, authors,
        categories: children(item, 'category', ATOM).map(c => attr(c, 'term')).filter((v): v is string => v !== undefined) };
    } else {
      const title = text(single(item, 'title')), summary = text(single(item, 'description'));
      if (!title && !summary) return invalid('RSS item requires a title or description.');
      const itemLink = single(item, 'link'), guid = single(item, 'guid');
      const id = identifier(guid);
      const url = itemLink ? link(innerText(itemLink), itemLink.base) : guid && attr(guid, 'isPermaLink') !== 'false' ? link(id, guid.base) : null;
      // Keep the existing first-value policy for RSS extension modules.
      normalized = { id: id ?? url, link: url, title, summary, content: text(children(item, 'encoded', CONTENT)[0]) ?? summary,
        content_type: 'html', content_url: null, published: text(single(item, 'pubDate')) ?? text(children(item, 'date', DC)[0]), updated: null,
        authors: [...children(item, 'author'), ...children(item, 'creator', DC)].map(a => text(a)).filter((v): v is string => v !== null),
        categories: children(item, 'category').map(c => text(c)).filter((v): v is string => v !== null) };
    }
    ids.push(normalized.id as string | null);
    return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, normalized[field as string] ?? null])) as Payload;
  });
  return { payloads, ids };
}
