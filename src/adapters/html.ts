import { load, type Cheerio, type CheerioAPI, type CheerioOptions } from 'cheerio';
import { createRequire } from 'node:module';
import type { Token } from 'parse5';
import type { Htmlparser2TreeAdapterMap } from 'parse5-htmlparser2-tree-adapter';

export const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';
const mathNamespace = 'http://www.w3.org/1998/Math/MathML';
type Root = ReturnType<CheerioAPI['root']>;
type Element = ReturnType<Root['children']>[number];
type Item = Root[number] | Element;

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
const cheerioModules = createRequire(import.meta.resolve('cheerio'));
const { Parser, html } = cheerioModules('parse5') as typeof import('parse5');
const { select } = cheerioModules('cheerio-select') as typeof import('cheerio-select');
const selectorModules = createRequire(cheerioModules.resolve('cheerio-select'));
const { compile } = selectorModules('css-select') as typeof import('css-select');
const { parse, stringify, isTraversal, SelectorType, AttributeAction } = selectorModules('css-what') as typeof import('css-what');

type FormOwners = Map<Element, Element | null>;
type ParentNode = Htmlparser2TreeAdapterMap['parentNode'];

// parse5 7 pops a form opened directly in a table but keeps its form
// pointer. Foster parenting can also move later inputs before the table.
// Preserve the parser's order and ownership without changing attributes.
class FormParser extends Parser<Htmlparser2TreeAdapterMap> {
  readonly owners: FormOwners = new Map();

  // parse5 7 switches to a legacy insertion mode that drops markup in a
  // select. Keep parsing in the enclosing body, cell or table mode instead.
  private readonly selectModes = new Map<ParentNode, typeof this.insertionMode>();

  constructor(private readonly trackInputs: boolean) {
    super(options);
  }

  override _attachElementToTree(node: Element, location: Token.LocationWithAttributes | null) {
    super._attachElementToTree(node, location);
    if (node.name === 'select' && node.namespace === htmlNamespace)
      this.selectModes.set(node, this.insertionMode);
    if (this.trackInputs && !this.openElements.tmplCount && (node.attribs.id ||
        (node.name === 'input' && Object.hasOwn(node.attribs, 'checked'))))
      this.owners.set(node, this.formElement);
  }

  override onItemPop(node: ParentNode, isTop: boolean) {
    this.selectModes.delete(node);
    super.onItemPop(node, isTop);
  }

  // Closing a template or nested table can reset the insertion mode.
  override _resetInsertionModeForSelect(index: number) {
    const mode = this.selectModes.get(this.openElements.items[index]!);
    if (mode === undefined) super._resetInsertionModeForSelect(index);
    else this.insertionMode = mode;
  }

  override _startTagOutsideForeignContent(token: Token.TagToken) {
    const stack = this.openElements;
    const { SELECT, INPUT, OPTION, OPTGROUP, HR } = html.TAG_ID;
    const tag = token.tagID;
    if (this.selectModes.size && (tag === SELECT || tag === INPUT || tag === OPTGROUP || tag === HR) &&
        stack.hasInScope(SELECT)) {
      // An input ends the select. A second select ends it and is ignored.
      if (tag === SELECT || tag === INPUT) {
        stack.popUntilTagNamePopped(SELECT);
        if (tag === SELECT) return;
      } else {
        if (stack.currentTagId === OPTION) stack.pop();
        if (stack.currentTagId === OPTGROUP) stack.pop();
      }
    }
    super._startTagOutsideForeignContent(token);
    if (tag === SELECT && stack.current && this.selectModes.has(stack.current))
      this._resetInsertionModeForSelect(stack.stackTop);
  }

  override _endTagOutsideForeignContent(token: Token.TagToken) {
    if (token.tagID === html.TAG_ID.SELECT && this.selectModes.size) {
      if (this.openElements.hasInScope(html.TAG_ID.SELECT))
        this.openElements.popUntilTagNamePopped(html.TAG_ID.SELECT);
      return;
    }
    super._endTagOutsideForeignContent(token);
  }
}

export function asciiLower(value: string): string {
  if (!/[^\x00-\x7F]/.test(value)) return value.toLowerCase();
  return value.replace(/[A-Z]+/g, letters => letters.toLowerCase());
}

// Cheerio's recursive text readers can exceed the call stack on deeply
// nested markup. Field text follows textContent. The two Cheerio contains
// filters also count a br as a newline, before any whitespace folding.
export function htmlText(root: Item, lineBreaks = false): string {
  const pending: Htmlparser2TreeAdapterMap['node'][] = [root];
  let result = '';
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'text') result += node.data;
    else if (lineBreaks && 'name' in node && node.name === 'br') result += '\n';
    else if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
    }
  }
  return result;
}

function containsText(value: string, insensitive: boolean) {
  const needle = insensitive ? value.toLowerCase() : value;
  const matches = new WeakMap<Element, boolean>();
  return (node: Element): boolean => {
    const known = matches.get(node);
    if (known !== undefined) return known;
    const text = htmlText(node, true);
    const found = (insensitive ? text.toLowerCase() : text).includes(needle);
    // A chain of single-child wrappers has identical text. Avoid reading
    // the entire remaining subtree again at every depth.
    while (node.name !== 'br' && node.children.length === 1) {
      const child = node.children[0]!;
      if (!('attribs' in child)) break;
      matches.set(child, found);
      node = child;
    }
    return found;
  };
}

const cssSpace = /[\t\n\f\r ]/;

function cssScalar(code: number): number {
  return !code || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF) ? 0xFFFD : code;
}

function cssHex(code: number, terminate: boolean): string {
  // Pad to keep a following hex digit separate. A terminator protects
  // whitespace, including spaces revealed by removing a string continuation.
  return '\\' + cssScalar(code).toString(16).padStart(6, '0') + (terminate ? ' ' : '');
}

// css-what counts parentheses even in quoted :contains text, then unescapes
// the argument twice. Read it once, keeping unquoted Cheerio text literal
// (including apostrophes, comments and balanced nested parentheses).
function textArgument(text: string, start: number): [string, number] {
  let at = start;
  while (cssSpace.test(text.charAt(at))) at++;
  const quote = text[at] === '"' || text[at] === "'" ? text[at++] : undefined;
  if (!quote) at = start;
  let value = '', depth = 0;
  const hex = /[\da-f]{1,6}/iy;
  while (at < text.length) {
    const ch = text[at++]!;
    if (ch === '\\') {
      if (at === text.length) break;
      hex.lastIndex = at;
      const digits = hex.exec(text)?.[0];
      if (digits) {
        value += String.fromCodePoint(cssScalar(parseInt(digits, 16)));
        at = hex.lastIndex;
        if (cssSpace.test(text.charAt(at))) at++;
      } else if (text[at] === '\n') {
        if (!quote) throw new Error('Invalid CSS escape');
        at++;
      } else value += text[at++];
      continue;
    }
    if (quote && ch === '\n') throw new Error('Unescaped newline in CSS string');
    if (quote ? ch === quote : ch === ')' && depth === 0) {
      if (quote) {
        while (cssSpace.test(text.charAt(at))) at++;
        if (text[at++] !== ')') throw new Error('Expected end of CSS text argument');
      }
      // Quote both forms so literal quotes in the value cannot be stripped.
      const escaped = value.replace(/[\\()"]/g, c => c === '\\' ? '\\\\\\\\' : '\\' + c);
      return ['"' + escaped + '")', at];
    }
    if (!quote && ch === '(') depth++;
    if (!quote && ch === ')') depth--;
    value += ch;
  }
  throw new Error('Unterminated CSS text argument');
}

const nthName = /^nth-(?:last-)?(?:child|of-type)$/;
const nthRule = /^(?:odd|even|[+-]?(?:\d+|\d*n(?:[+-]\d+)?))$/;

// Read the integer and identifier separately before css-what unescapes
// them. An escaped digit can belong to the identifier n-1, but cannot
// start a number. Comments separate tokens, even without whitespace.
function nthArgument(text: string, start: number, identifier: RegExp): [string, number] {
  let at = start;
  function read(pattern: RegExp): string {
    pattern.lastIndex = at;
    const value = pattern.exec(text)?.[0] ?? '';
    at += value.length;
    return value;
  }
  const gap = /(?:[\t\n ]|\/\*[\s\S]*?\*\/)*/y;
  read(gap);
  const number = read(/[+-]?\d+/y);
  const plus = !number && text[at] === '+';
  if (plus) {
    at++;
    // The leading + in +n is a separate delimiter, with no space allowed.
    read(/(?:\/\*[\s\S]*?\*\/)*/y);
  }
  const raw = read(identifier);
  const word = raw.replace(/\\(?:([\da-f]{1,6})[\t\n ]?|([^\n]))/gi, (_, hex, simple) =>
    hex ? String.fromCodePoint(cssScalar(parseInt(hex, 16))) : simple).toLowerCase();
  const validWord = number || plus ? /^n(?:-\d*)?$/ : /^(?:odd|even|-?n(?:-\d*)?)$/;
  if (raw && !validWord.test(word))
    throw new Error('Invalid CSS position identifier');
  let formula = number + word;
  read(gap);
  if (word.endsWith('n') && (text[at] === '+' || text[at] === '-')) {
    formula += text[at++];
    read(gap);
  }
  if (formula.endsWith('-') || formula.endsWith('+')) {
    formula += read(/\d+/y);
    read(gap);
  }
  if (text[at] !== ')' || !nthRule.test(formula)) throw new Error('Invalid CSS position');
  return [formula + ')', at + 1];
}

// Normalize CSS input before css-what decodes escapes as UTF-16. Two
// independently escaped surrogate code points must never form one character.
function normalizedSelector(selector: string): string {
  if (!/[\\\0\n\v\f\r\u0080-\uFFFF:=]/.test(selector) && !selector.includes('/*')) return selector;
  const text = selector.replace(/[\0\uD800-\uDFFF]/gu, '\uFFFD').replace(/\r\n?|\f/g, '\n');
  const hex = /[\da-fA-F]{1,6}/y;
  const identifier = /(?:[\w-]|\\(?:[\da-f]{1,6}[\t\n ]?|[^\n]))+/iy;
  let quote = '', out = '', afterTraversal = false;
  let attribute: 'name' | 'value' | 'bare' | 'modifier' | undefined;
  for (let at = 0; at < text.length;) {
    let ch = text[at++]!;
    if (!quote && ch === '/' && text[at] === '*') {
      const end = text.indexOf('*/', at + 1);
      if (end < 0) throw new Error('Unterminated CSS comment');
      if (attribute) {
        if (attribute === 'bare') attribute = 'modifier';
        out += ' ';
        at = end + 2;
        continue;
      }
      out += text.slice(at - 1, end + 2);
      at = end + 2;
      // css-what otherwise reads the space after a comment as a second
      // combinator in e.g. "a > /* label */ span" and "a /* label */ span".
      if (afterTraversal) while (cssSpace.test(text.charAt(at))) at++;
      continue;
    }
    if (!quote) {
      if (ch === '[') attribute = 'name';
      else if (ch === ']') {
        if (attribute === 'value') throw new Error('Missing CSS attribute value');
        attribute = undefined;
      } else if (attribute === 'name' && ch === '=') attribute = 'value';
      else if (attribute === 'value' && !cssSpace.test(ch))
        attribute = ch === '"' || ch === "'" ? 'modifier' : 'bare';
      else if (attribute === 'bare' && cssSpace.test(ch)) attribute = 'modifier';
      else if (attribute === 'modifier' && ch === '\\') {
        // css-what only recognizes literal i/s flags. Decode the identifier
        // after a string or a separated bare value, never within the value.
        hex.lastIndex = at;
        const digits = hex.exec(text)?.[0];
        const flag = digits ? String.fromCodePoint(cssScalar(parseInt(digits, 16))) : text.charAt(at);
        if (!/^[is]$/i.test(flag)) throw new Error('Invalid CSS attribute modifier');
        at = digits ? hex.lastIndex : at + 1;
        out += flag;
        continue;
      }
      else if (!attribute && ch === ':') {
        identifier.lastIndex = at;
        const raw = identifier.exec(text)?.[0];
        if (raw && text[identifier.lastIndex] === '(') {
          const token = raw.includes('\\') ? parse(':' + raw)[0]?.[0] : undefined;
          const name = token?.type === 'pseudo' ? token.name : raw.toLowerCase();
          const nth = nthName.test(name);
          if (nth || name === 'contains' || name === 'icontains') {
            const start = identifier.lastIndex + 1;
            const [argument, end] = nth ? nthArgument(text, start, identifier) : textArgument(text, start);
            out += ':' + name + '(' + argument;
            at = end;
            afterTraversal = false;
            continue;
          }
        }
      }
    }
    afterTraversal = cssSpace.test(ch) || '>+~<'.includes(ch);
    if (ch === '"' || ch === "'") {
      if (!quote) quote = ch;
      else if (quote === ch) quote = '';
    }
    if (quote && ch === '\n') throw new Error('Unescaped newline in CSS string');
    if (ch === '\\') {
      if (at === text.length) { out += '\uFFFD'; continue; }
      if (text[at] === '\n') {
        if (!quote) throw new Error('Invalid CSS escape');
        at++;
        continue;
      }
      hex.lastIndex = at;
      const digits = hex.exec(text)?.[0];
      if (digits) {
        at = hex.lastIndex;
        if (cssSpace.test(text.charAt(at))) at++;
        out += cssHex(parseInt(digits, 16), !!quote || cssSpace.test(text.charAt(at)));
        continue;
      }
      ch = text[at++]!;
      if (ch !== '\u2028' && ch !== '\u2029') { out += '\\' + ch; continue; }
    }
    // css-what omits U+0080..U+00AF from names and consumes JS whitespace
    // after hex escapes. Keep non-CSS spaces part of the identifier.
    if (ch === '\u2028' || ch === '\u2029')
      out += cssHex(ch.charCodeAt(0), !!quote || cssSpace.test(text.charAt(at)));
    else out += /[\u0080-\u00af]|[^\S\t\n\f\r ]/.test(ch) ? '\\' + ch : ch;
  }
  return out;
}

type Group = ReturnType<typeof parse>[number];
const indexed = new Set(['eq', 'nth', 'lt', 'gt']);
const positions = new Set([...indexed, 'first', 'last', 'even', 'odd']);
const integer = /^[\t\n\f\r ]*[+-]?\d+[\t\n\f\r ]*$/;

// Cheerio stops compiling a positional query when its prefix finds no
// elements. Validate even the parts that an empty preflight DOM skips.
function checkSelector(groups: Group[], preflight = false, allowPosition = true): void {
  for (const group of groups) {
    if (isTraversal(group[group.length - 1]!)) throw new Error('Missing selector after combinator');
    for (const token of group) {
      if (token.type !== 'pseudo') {
        if (preflight && (token.type === 'pseudo-element' || token.type === 'column-combinator' ||
            ('namespace' in token && token.namespace !== null))) compile([[token]]);
        continue;
      }
      const { name, data } = token;
      if (Array.isArray(data)) {
        if (!['not', 'is', 'where', 'matches', 'has'].includes(name)) throw new Error('Unsupported CSS pseudo-class');
        checkSelector(data, preflight, allowPosition && name === 'not');
      } else if (positions.has(name)) {
        if (!allowPosition || (indexed.has(name) ? data === null || !integer.test(data) : data !== null))
          throw new Error('Invalid positional filter');
      } else if (nthName.test(name)) {
        // nth-check treats a missing sign in "2n 1" as a plus.
        if (data === null || !nthRule.test(data)) throw new Error('Invalid CSS position');
      } else if (name === 'contains' || name === 'icontains') {
        if (data === null) throw new Error('Expected a CSS text argument');
      } else {
        if (data !== null) throw new Error('Unexpected CSS pseudo-class argument');
        if (preflight) compile([[token]]);
      }
    }
  }
}

export function selectorText(selector: string): string {
  const text = normalizedSelector(selector);
  if (/[:>+~<]/.test(text)) checkSelector(parse(text), true);
  return text;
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

// Querying a parsed document exposes no visited history. An empty href
// still denotes a link; discovery checks the target separately.
function isLink(node: Element): boolean {
  if (linkHref(node) === undefined) return false;
  if (node.namespace === htmlNamespace) return node.name === 'a' || node.name === 'area';
  if (node.namespace === svgNamespace) return node.name === 'a';
  return node.namespace === mathNamespace;
}

const controls = new Set(['input', 'button', 'select', 'textarea', 'fieldset', 'optgroup', 'option']);

const typeFilters = new Set(['checkbox', 'radio', 'password', 'file', 'image', 'text', 'submit', 'reset', 'button']);

// Cheerio aliases several jQuery filters to [type=...], which also matches
// unrelated elements such as links. Keep raw attribute selectors independent.
function matchesControlType(node: Element, filter: string): boolean {
  // :button includes every button by tag name, regardless of its type.
  if (filter === 'button' && node.name === 'button') return true;
  if (node.namespace !== htmlNamespace) return false;
  if (node.name === 'input') {
    // :text accepts a missing type and explicit text, not an empty or
    // unrecognized attribute that happens to render as a text field.
    return asciiLower(node.attribs.type ?? 'text') === filter;
  }
  if (node.name !== 'button' || (filter !== 'submit' && filter !== 'reset')) return false;
  const type = asciiLower(node.attribs.type ?? '');
  if (type === 'reset' || type === 'submit' || type === 'button') return type === filter;

  // A button in the auto state defaults to submit except for command
  // buttons and direct children of a select.
  const parent = node.parent;
  return filter === 'submit' && !Object.hasOwn(node.attribs, 'command') && !Object.hasOwn(node.attribs, 'commandfor') &&
    !(parent && 'name' in parent && parent.namespace === htmlNamespace && parent.name === 'select');
}

function controlState(node: Element, legends: Map<Element, Element>): 'enabled' | 'disabled' | undefined {
  if (node.namespace !== htmlNamespace || !controls.has(node.name)) return undefined;
  if (Object.hasOwn(node.attribs, 'disabled')) return 'disabled';
  // Options inherit from their group, not from a disabled select or fieldset.
  if (node.name === 'optgroup') return 'enabled';
  if (node.name === 'option') {
    for (let p = node.parent; p && 'name' in p; p = p.parent) {
      if (p.namespace !== htmlNamespace) continue;
      if (p.name === 'optgroup') return Object.hasOwn(p.attribs, 'disabled') ? 'disabled' : 'enabled';
      if (p.name === 'select' || p.name === 'datalist' || p.name === 'option') break;
    }
    return 'enabled';
  }
  let child = node;
  for (let p = node.parent; p && 'name' in p; child = p, p = p.parent) {
    if (p.namespace !== htmlNamespace || p.name !== 'fieldset' || !Object.hasOwn(p.attribs, 'disabled')) continue;
    // The first direct legend exempts its subtree from this fieldset only.
    if (child.namespace !== htmlNamespace || child.name !== 'legend') return 'disabled';
    if (!legends.has(p)) {
      const first = p.children.find((n): n is Element =>
        'attribs' in n && n.namespace === htmlNamespace && n.name === 'legend');
      if (first) legends.set(p, first);
    }
    if (legends.get(p) !== child) return 'disabled';
  }
  return 'enabled';
}

const noRequiredState = new Set(['hidden', 'button', 'submit', 'reset', 'image', 'range', 'color']);

function requirement(node: Element): 'required' | 'optional' | undefined {
  if (node.namespace !== htmlNamespace) return undefined;
  if (node.name === 'input') {
    if (noRequiredState.has(asciiLower(node.attribs.type ?? ''))) return undefined;
  } else if (node.name !== 'textarea' && node.name !== 'select') return undefined;
  return Object.hasOwn(node.attribs, 'required') ? 'required' : 'optional';
}

// Cache both hits and misses while resolving a single document's groups.
function selectLookup() {
  const cache = new Map<Element, Element | undefined>();
  return (node: Element): Element | undefined => {
    const path: Element[] = [];
    let owner: Element | undefined;
    for (let p = node.parent; p && 'name' in p; p = p.parent) {
      if (p.namespace === htmlNamespace) {
        if (p.name === 'select') { owner = p; break; }
        if (p.name === 'datalist' || p.name === 'option') break;
      }
      if (cache.has(p)) { owner = cache.get(p); break; }
      path.push(p);
    }
    for (const parent of path) cache.set(parent, owner);
    return owner;
  };
}

// HTML parses an initial nonnegative integer, including a leading plus.
// Missing, invalid and overflowing sizes use a single select's default of 1.
function singleRow(select: Element): boolean {
  const size = Number(/^[\t\n\f\r ]*\+?(\d+)/.exec(select.attribs.size ?? '')?.[1] ?? 0);
  return size <= 1 || size > 0x7fffffff;
}

function selectedOptions($: CheerioAPI, legends: Map<Element, Element>): Set<Element> {
  const selectOf = selectLookup();
  const selected = new Set<Element>();
  const single = new Map<Element, Element | null>();
  for (const option of $('option')) {
    if (option.namespace !== htmlNamespace) continue;
    const explicit = Object.hasOwn(option.attribs, 'selected');
    const select = selectOf(option);
    if (!select || Object.hasOwn(select.attribs, 'multiple')) {
      if (explicit) selected.add(option);
    } else if (explicit) {
      // The last explicit option wins, even when disabled.
      single.set(select, option);
    } else if (!single.has(select) && controlState(option, legends) === 'enabled') {
      single.set(select, singleRow(select) ? option : null);
    }
  }
  for (const option of single.values()) if (option) selected.add(option);
  return selected;
}

function checkedRadios(parsed: FormOwners): Set<Element> {
  const owners = new Map<string, Element | undefined>();
  const pending = new Map<string, Element[]>();
  const unowned = new Map<string, Element>();
  const groups = new Map<Element | undefined, Map<string, Element>>([[undefined, unowned]]);
  function check(node: Element, owner: Element | undefined) {
    let group = groups.get(owner);
    if (!group) groups.set(owner, group = new Map());
    group.set(node.attribs.name!, node);
  }
  for (const [node, formOwner] of parsed) {
    const { id, form, name } = node.attribs;
    if (id && !owners.has(id)) {
      const owner = node.namespace === htmlNamespace && node.name === 'form' ? node : undefined;
      owners.set(id, owner);
      // Forward references start in the unowned group. Reassociation
      // cannot restore a radio already unchecked by another group member.
      if (owner) for (const radio of pending.get(id) ?? []) {
        if (unowned.get(radio.attribs.name!) !== radio) continue;
        unowned.delete(radio.attribs.name!);
        check(radio, owner);
      }
      pending.delete(id);
    }
    if (node.namespace !== htmlNamespace || node.name !== 'input' || !name ||
        !Object.hasOwn(node.attribs, 'checked') || asciiLower(node.attribs.type ?? '') !== 'radio') continue;
    if (form && !owners.has(form)) {
      let waiting = pending.get(form);
      if (!waiting) pending.set(form, waiting = []);
      waiting.push(node);
    }
    check(node, form === undefined ? formOwner ?? undefined : owners.get(form));
  }
  const radios = new Set<Element>();
  for (const group of groups.values()) for (const radio of group.values()) radios.add(radio);
  return radios;
}

const queryScope = { type: SelectorType.Pseudo, name: 'collectorscope', data: null } as const;

type Match = (node: Element) => boolean;
type Pseudos = NonNullable<CheerioOptions['pseudos']>;
type Relative = import('css-what').TraversalType;

// Bind only the outer combinators of :has() to the candidate. A compound
// such as :is(body a) must still be able to inspect the entire ancestry.
function related(relation: Relative, match: Match): Match {
  if (relation === SelectorType.Child)
    return node => node.children.some(child => 'attribs' in child && match(child));

  const memo = new WeakMap<Element, boolean>();
  if (relation === SelectorType.Sibling || relation === SelectorType.Adjacent) {
    return node => {
      const visited: Element[] = [];
      let found = false;
      for (let next = node.next; next; next = next.next) {
        if (!('attribs' in next)) continue;
        found = match(next);
        if (found || relation === SelectorType.Adjacent) break;
        const known = memo.get(next);
        if (known !== undefined) { found = known; break; }
        visited.push(next);
      }
      for (const sibling of visited) memo.set(sibling, found);
      return found;
    };
  }
  if (relation !== SelectorType.Descendant) throw new Error('Unsupported CSS combinator');
  return root => {
    const known = memo.get(root);
    if (known !== undefined) return known;
    // Visit children before parents without recursive DOM calls. Every
    // answer is for strict descendants, never the element itself.
    const nodes = [root];
    for (const node of nodes) for (const child of node.children)
      if ('attribs' in child && !memo.has(child)) nodes.push(child);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      memo.set(node, node.children.some(child => 'attribs' in child && (memo.get(child) || match(child))));
    }
    return memo.get(root)!;
  };
}

// Preserve Cheerio's nonstandard reverse combinator (<). Its search is
// confined to the candidates chosen by Cheerio, including in mixed lists.
function anchorParentExtension(groups: ReturnType<typeof parse>): void {
  // css-select's implicit descendant combinator includes the subject itself.
  // In :has(A B), A must be a strict descendant. Leave explicit >, +, ~ alone.
  const scope = { type: SelectorType.Pseudo, name: 'scope', data: null } as const;
  for (const group of groups) {
    if (!group.some(isTraversal) || isTraversal(group[0]!)) continue;
    group.unshift(scope, { type: SelectorType.Descendant },
      { type: SelectorType.Pseudo, name: 'not', data: [[scope]] });
  }
}

function hasRelative(groups: ReturnType<typeof parse>, pseudos: Pseudos): Match {
  const alternatives = groups.map(group => {
    let rest: Match | undefined;
    for (let end = group.length; end > 0;) {
      let start = end;
      while (start && !isTraversal(group[start - 1]!)) start--;
      const previous = group[start - 1];
      const relation = previous && isTraversal(previous) ? previous.type : SelectorType.Descendant;
      const test = compile<Element, Element>([group.slice(start, end)], { pseudos });
      const tail: Match | undefined = rest;
      rest = related(relation, node => test(node) && (!tail || tail(node)));
      end = start - 1;
    }
    return rest!;
  });
  return node => alternatives.some(match => match(node));
}

function isPosition(token: Group[number]): boolean {
  return token.type === 'pseudo' && (positions.has(token.name) ||
    (token.name === 'not' && Array.isArray(token.data) && token.data.some(group => group.some(isPosition))));
}

// Structural positions count element siblings, including the document's
// single html element. Index each sibling list once per direction and kind.
function siblingRank(name: string) {
  const reverse = name.startsWith('nth-last-');
  const byType = name.endsWith('-of-type');
  const ranks = new WeakMap<Element, number>();
  return (node: Element): number => {
    const known = ranks.get(node);
    if (known !== undefined) return known;
    const siblings = node.parent!.children;
    const counts = byType ? new Map<string, number>() : undefined;
    let index = 0;
    for (let i = 0; i < siblings.length; i++) {
      const sibling = siblings[reverse ? siblings.length - 1 - i : i]!;
      if (!('attribs' in sibling)) continue;
      if (counts) {
        const type = sibling.namespace + ':' + sibling.name;
        index = (counts.get(type) ?? 0) + 1;
        counts.set(type, index);
      } else index++;
      ranks.set(sibling, index);
    }
    return ranks.get(node)!;
  };
}

function structuralMatch(rank: (node: Element) => number, formula: string): Match {
  if (formula === 'odd') return node => rank(node) % 2 === 1;
  if (formula === 'even') return node => rank(node) % 2 === 0;
  const n = formula.indexOf('n');
  if (n < 0) {
    const position = Number(formula);
    return node => rank(node) === position;
  }
  // The input can exceed Number's precision. Rounding the offset by one
  // changes the entire sequence, even on a page with only two elements.
  const coefficient = formula.slice(0, n);
  const step = BigInt(coefficient === '-' ? '-1' : coefficient || '1');
  const offset = BigInt(formula.slice(n + 1) || '0');
  if (step === 1n && offset <= 1n) return () => true;
  if (step <= 0n && offset < 1n) return () => false;
  return node => {
    const delta = BigInt(rank(node)) - offset;
    if (delta === 0n) return true;
    return (delta > 0n ? step > 0n : step < 0n) && delta % step === 0n;
  };
}

// These Cheerio extensions count the current ordered matches, independently
// in each selector branch and each item. Negative indices start at the end.
function byIndex(nodes: Element[], name: string, argument: string | null): Element[] {
  const n = Number(argument);
  const index = n < 0 ? nodes.length + n : n;
  switch (name) {
    case 'first': return nodes.slice(0, 1);
    case 'last': return nodes.slice(-1);
    case 'even': return nodes.filter((_, i) => i % 2 === 0);
    case 'odd': return nodes.filter((_, i) => i % 2 === 1);
    case 'lt': return nodes.slice(0, Math.max(0, index));
    case 'gt': return nodes.slice(Math.max(0, index + 1));
    default: return index >= 0 && index < nodes.length ? [nodes[index]!] : [];
  }
}

// Enumerate once in document order. A scoped find('*') also walks the
// ancestry of every candidate, even though the subtree is already known.
function descendants(root: Item): Element[] {
  const nodes: Element[] = [];
  const pending = root.children.slice().reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (!('attribs' in node)) continue;
    nodes.push(node);
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
  return nodes;
}

// Expand each distinct sibling range or subtree once. The membership test
// replaces that combinator, so the following compound still applies in full.
function positionAnchors(nodes: Element[], part: Group): Set<Element> {
  const relation = part[0]!.type;
  if (relation !== SelectorType.Sibling && relation !== SelectorType.Descendant) return new Set(nodes);
  part.shift();
  const covered = new Set<Element>();
  for (const node of nodes) {
    if (covered.has(node)) continue;
    if (relation === SelectorType.Sibling) {
      for (let next = node.next; next; next = next.next)
        if ('attribs' in next) covered.add(next);
    } else {
      for (const child of descendants(node)) covered.add(child);
    }
  }
  return covered;
}

function positionalGroup(group: Group, candidates: Element[], pseudos: Pseudos): Element[] {
  let nodes = candidates;
  let start = 0;
  for (let i = 0; i <= group.length; i++) {
    const token = group[i];
    if (token && !isPosition(token)) continue;
    const part = group.slice(start, i);
    if (part.length) {
      let local = pseudos;
      const traversal = part.findIndex(isTraversal);
      if (start && traversal >= 0) {
        // A combinator searches the original domain, but only the filtered
        // elements can be its anchors. In particular + cannot skip a sibling.
        if (traversal) nodes = nodes.filter(compile<Element, Element>([part.splice(0, traversal)], { pseudos }));
        const anchors = positionAnchors(nodes, part);
        local = Object.create(pseudos);
        local.collectoranchor = node => anchors.has(node);
        part.unshift({ type: SelectorType.Pseudo, name: 'collectoranchor', data: null });
        nodes = candidates;
      }
      if (isTraversal(part.at(-1)!)) part.push({ type: SelectorType.Universal, namespace: null });
      nodes = nodes.filter(compile<Element, Element>([part], { pseudos: local }));
    }
    if (!nodes.length || token?.type !== 'pseudo') break;
    if (Array.isArray(token.data)) {
      const excluded = new Set<Element>();
      for (const branch of token.data)
        for (const node of positionalGroup(branch, nodes, pseudos)) excluded.add(node);
      nodes = nodes.filter(node => !excluded.has(node));
    } else nodes = byIndex(nodes, token.name, token.data);
    start = i + 1;
  }
  return nodes;
}

type Bindings = Map<string, (item: Item, pseudos: Pseudos) => Match>;

function documentSelectors($: CheerioAPI, pseudos: Pseudos, parsed: FormOwners) {
  const scoped = new Map<string, Bindings>();
  const cache = new Map<string, string>();
  const ranks = new Map<string, ReturnType<typeof siblingRank>>();
  const legends = new Map<Element, Element>();
  let selected: Set<Element> | undefined, radios: Set<Element> | undefined;
  function checked(node: Element, optionsOnly: boolean): boolean {
    if (node.namespace !== htmlNamespace) return false;
    if (node.name === 'option') return (selected ??= selectedOptions($, legends)).has(node);
    if (optionsOnly || node.name !== 'input' || !Object.hasOwn(node.attribs, 'checked')) return false;
    const type = asciiLower(node.attribs.type ?? '');
    return type === 'checkbox' || (type === 'radio' && (!node.attribs.name || (radios ??= checkedRadios(parsed)).has(node)));
  }
  let next = 0;
  function transform(groups: ReturnType<typeof parse>, bindings: Bindings): boolean {
    let usesScope = false;
    for (const group of groups) for (const [index, token] of group.entries()) {
      const name = 'collector' + next++;
      if (token.type === 'pseudo' && token.name === 'scope') {
        group[index] = queryScope;
        usesScope = true;
        continue;
      }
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
      } else if (token.type === 'pseudo' && nthName.test(token.name) && typeof token.data === 'string') {
        const rank = ranks.get(token.name) ?? siblingRank(token.name);
        ranks.set(token.name, rank);
        pseudos[name] = structuralMatch(rank, token.data);
      } else if (token.type === 'pseudo' && (token.name === 'link' || token.name === 'any-link')) {
        pseudos[name] = isLink;
      } else if (token.type === 'pseudo' && typeFilters.has(token.name)) {
        pseudos[name] = node => matchesControlType(node, token.name);
      } else if (token.type === 'pseudo' && (token.name === 'enabled' || token.name === 'disabled')) {
        pseudos[name] = node => controlState(node, legends) === token.name;
      } else if (token.type === 'pseudo' && (token.name === 'required' || token.name === 'optional')) {
        pseudos[name] = node => requirement(node) === token.name;
      } else if (token.type === 'pseudo' && (token.name === 'checked' || token.name === 'selected')) {
        pseudos[name] = node => checked(node, token.name === 'selected');
      } else if (token.type === 'pseudo' && (token.name === 'contains' || token.name === 'icontains')) {
        // Keep literal text (including escaped punctuation) out of stringify.
        if (typeof token.data !== 'string') throw new Error('Expected a CSS text argument');
        pseudos[name] = containsText(token.data, token.name === 'icontains');
      } else if (token.type === 'pseudo' && Array.isArray(token.data)) {
        const scopedArgument = transform(token.data, bindings);
        usesScope ||= scopedArgument;
        if (token.name !== 'has') continue;
        if (token.data.some(g => g.some(t => t.type === SelectorType.Parent))) {
          anchorParentExtension(token.data);
          continue;
        }
        if (scopedArgument) {
          const expression = stringify(token.data);
          bindings.set(name, (_, local) => hasRelative(parse(expression), local));
        }
        pseudos[name] = hasRelative(token.data, pseudos);
      } else continue;
      group[index] = { type: SelectorType.Pseudo, name, data: null };
    }
    return usesScope;
  }
  function css(selector: string): string {
    if (/^(?:[a-z][a-z0-9-]*|#[\w-]+)$/.test(selector)) return selector;
    const cached = cache.get(selector);
    if (cached !== undefined) return cached;
    const groups = parse(normalizedSelector(selector));
    checkSelector(groups);
    const bindings: Bindings = new Map();
    transform(groups, bindings);
    for (const group of groups) {
      if (isTraversal(group[0]!)) group.unshift(queryScope);
      if (!group.some(isPosition)) continue;
      const name = 'collector' + next++;
      const expression = stringify([group]);
      const bind = (item: Item, local: Pseudos): Match => {
        let selected: Set<Element> | undefined;
        return node => {
          selected ??= new Set(positionalGroup(parse(expression)[0]!, descendants(item), local));
          return selected.has(node);
        };
      };
      bindings.set(name, bind);
      pseudos[name] = bind($.root()[0]!, pseudos);
      group.splice(0, group.length, { type: SelectorType.Pseudo, name, data: null });
    }
    if (bindings.size) scoped.set(selector, bindings);
    const query = stringify(groups);
    cache.set(selector, query);
    return query;
  }
  function fieldPseudos(item: Item, selector: string): Pseudos {
    const local: Pseudos = Object.create(pseudos);
    local[queryScope.name] = node => node === item;
    // Bind scope-sensitive :has predicates before positional queries that use them.
    for (const [name, bind] of scoped.get(selector) ?? []) local[name] = bind(item, local);
    return local;
  }
  return { css, fieldPseudos };
}

export function loadDocument(text: string) {
  const pseudos: NonNullable<CheerioOptions['pseudos']> = Object.create(null);
  // Keep ordinary documents on Cheerio's direct path, without indexing
  // unrelated IDs. Only parsed tokens can change form or list membership.
  const parser = /<(?:input|select)\b/i.test(text) ? new FormParser(/<input\b/i.test(text)) : undefined;
  parser?.tokenizer.write(text, true);
  const $ = load(parser?.document ?? text, { ...options, pseudos });
  clearTemplateContents($);
  const root = $.root();
  const document = root[0]!;
  const html = root.children()[0];
  pseudos[queryScope.name] = node => node === html;
  const { css, fieldPseudos } = documentSelectors($, pseudos, parser?.owners ?? new Map());
  function findField(item: Item, selector: string): Cheerio<Item> {
    const query = css(selector);
    // A standalone :scope is the collector's shorthand for the item itself.
    if (query === ':' + queryScope.name) return $(item);
    if (item === document) return root.find(query).first();
    // Match ancestors against the full tree, but search only descendants of
    // this item. Cheerio's find(':scope + ...') also visits following siblings.
    const local = fieldPseudos(item, selector);
    const found = select(query, $(item).children().toArray(), { context: document, root: document, pseudos: local });
    return $(found).first();
  }
  return { $, css, findField };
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
