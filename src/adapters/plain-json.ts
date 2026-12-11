// Validate before Zod/stringify: no getters, toJSON, nonfinite numbers, holes or deep/cyclic graphs.
// The byte count is a lower bound; the serialized byte count is checked separately.
export function checkPlainJson(value: unknown, maxBytes: number, maxDepth = 48): void {
  const ancestors = new Set<object>(); let nodes = 0, bytes = 0;
  const walk = (item: unknown, depth: number): void => {
    if (++nodes > 200000 || depth > maxDepth) throw new Error('JSON structure limit');
    if (item === null || typeof item === 'boolean') bytes += 4;
    else if (typeof item === 'string') bytes += Buffer.byteLength(item);
    else if (typeof item === 'number' && Number.isFinite(item)) bytes += 1;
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
