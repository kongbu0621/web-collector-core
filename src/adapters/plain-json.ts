import { CollectorError } from '../contracts/errors.js';

// Check declarations before schema defaults can turn inherited, hidden or
// computed values into ordinary own properties. Optional fields may be absent.
export function dataField(parent: unknown, key: string | symbol): unknown {
  if (!parent || typeof parent !== 'object' || !(key in parent)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(parent, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('Expected a data field.');
  return descriptor.value;
}

// Snapshot a strict option object without invoking getters. Invalid input
// must not become undefined, which would select defaults on optional fields.
export function explicitFields(...keys: (string | symbol)[]) {
  const allowed = new Set(keys);
  function snapshot<T extends object>(value: T): T | null;
  function snapshot(value: unknown): Record<string, unknown> | null;
  function snapshot(value: unknown) {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const copy: Record<string | symbol, unknown> = Object.create(null);
      for (const key of Object.getOwnPropertyNames(value)) if (!allowed.has(key)) return null;
      // Include only explicitly requested symbols (the internal batch permit).
      for (const key of keys) if (key in value) copy[key] = dataField(value, key);
      // Preserve strict rejection of enumerable prototype keys.
      for (const key in value) if (!Object.hasOwn(copy, key)) return null;
      return copy;
    } catch { return null; }
  }
  return snapshot;
}

// Check the bound before touching the first element. Do not use a caller's
// iterator, species or inherited elements to select jobs or cleanup targets.
export function explicitItems(value: unknown, max: number): unknown[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const length = value.length;
    if (!Number.isSafeInteger(length) || length < 1 || length > max) return null;
    return Array.from({ length }, (_, index) => dataField(value, String(index)));
  } catch { return null; }
}

// Compare decimal values, not their spelling. For example 0.120e1 and 1.2
// have the same coefficient and exponent. Never expand an input exponent.
function decimalForm(token: string): string {
  const [mantissa, power] = token.replace(/^-/, '').split(/[eE]/);
  const digits = mantissa!.replace('.', '');
  const point = mantissa!.indexOf('.');
  let end = digits.length;
  while (end && digits[end - 1] === '0') end--;
  if (!end) return '0';
  const exponent = Number(power ?? 0) + (point === -1 ? digits.length : point) - end;
  return digits.slice(0, end).replace(/^0+/, '') + 'e' + exponent;
}

// Node 24's JSON reviver supplies the original token before binary64
// conversion. In particular a tiny nonzero retention period can become 0.
export function roundTripsAsNumber(value: number, token: string): boolean {
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return false;
  const serialized = String(value);
  return token === serialized || decimalForm(token) === decimalForm(serialized);
}

// Native JSON.parse keeps only the last occurrence of a member, including
// escaped aliases. In valid JSON each colon outside strings introduces one
// member. Comparing this count with the decoded tree catches lost members
// without a second grammar, a key set per object, or decoding keys by hand.
export function parseUniqueJson(text: string, convert?: (value: number, token: string) => unknown): unknown {
  if (!convert) {
    // The journal writer uses JSON.stringify. Its exact output is unambiguous,
    // including historical numbers already rounded by earlier collectors.
    const stored: unknown = JSON.parse(text);
    if (JSON.stringify(stored) === text) return stored;
  }
  let members = 0;
  const value: unknown = JSON.parse(text, (_key: string, item: unknown, context?: { source?: string }) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) members += Object.keys(item).length;
    if (typeof item !== 'number') return item;
    const token = context?.source;
    if (!token) throw new SyntaxError('Missing JSON number token.');
    if (convert) return convert(item, token);
    if (!Number.isFinite(item) || (token !== String(item) && decimalForm(token) !== decimalForm(String(item))))
      throw new SyntaxError('JSON number would lose precision.');
    return item;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === '\\') i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ':') members--;
  }
  if (members !== 0) throw new SyntaxError('Duplicate JSON member.');
  return value;
}

// Validate before Zod/stringify: no getters, toJSON, nonfinite numbers, holes or deep/cyclic graphs.
// The byte count is a lower bound; the serialized byte count is checked separately.
export function checkPlainJson(value: unknown, maxBytes: number, maxDepth = 48): void {
  const ancestors = new Set<object>(); let nodes = 0, bytes = 0;
  const walk = (item: unknown, depth: number): void => {
    if (++nodes > 200000 || depth > maxDepth) throw new Error('JSON structure limit');
    if (item === null || typeof item === 'boolean') bytes += 4;
    else if (typeof item === 'string') bytes += Buffer.byteLength(item);
    else if (typeof item === 'number' && Number.isFinite(item)) {
      if (Number.isInteger(item) && !Number.isSafeInteger(item))
        throw new CollectorError('CONTENT_INVALID', 'validation', 'Supply integers outside the safe range as strings.');
      bytes += 1;
    }
    else if (typeof item === 'object') {
      if (ancestors.has(item)) throw new Error('JSON cycle');
      const array = Array.isArray(item), prototype = Object.getPrototypeOf(item);
      if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) throw new Error('JSON prototype');
      if (Object.getOwnPropertySymbols(item).length) throw new Error('JSON symbols');
      const keys = Object.getOwnPropertyNames(item);
      if (array && (keys.length !== item.length + 1 || item.length > 200000)) throw new Error('JSON array holes or properties');
      ancestors.add(item);
      for (const key of keys) {
        if (array && key === 'length') continue;
        const property = Object.getOwnPropertyDescriptor(item, key)!;
        if (!property.enumerable || !Object.hasOwn(property, 'value') || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('JSON property');
        // Array indices are not serialized as JSON member names.
        if (!array) bytes += Buffer.byteLength(key) + 3;
        walk(property.value, depth + 1);
      }
      ancestors.delete(item);
    } else throw new Error('Not JSON');
    if (bytes > maxBytes) throw new Error('JSON byte limit');
  };
  walk(value, 0);
}
export function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === 'object') { for (const child of Object.values(value)) freezeJson(child); Object.freeze(value); }
  return value;
}
