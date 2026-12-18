import { types } from 'node:util';

// These built-ins keep their contents outside ordinary data properties.
// Copying their keys can turn a supplied policy into {} and enable defaults.
// Native checks also work across realms without reading caller getters.
const opaqueValues = [
  types.isMap, types.isSet, types.isWeakMap, types.isWeakSet,
  types.isPromise, types.isDate, types.isBoxedPrimitive,
  types.isAnyArrayBuffer, types.isArrayBufferView,
];

// Check declarations before schema defaults can turn inherited, hidden or
// computed values into ordinary own properties. Optional fields may be absent.
export function dataField(parent: unknown, key: string | symbol): unknown {
  if (!parent || typeof parent !== 'object' || !(key in parent)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(parent, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('Expected a data field.');
  return descriptor.value;
}

// A schema can handle unknown keys itself (strict, strip or passthrough).
// Direct SDK options instead supply a fixed allowlist.
export function snapshotFields(value: unknown, keys: readonly (string | symbol)[], allowed?: ReadonlySet<string | symbol>) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || opaqueValues.some(test => test(value))) return null;
    // Wrapped collections and lazy inputs may lack their native brand.
    // Check for the protocols without calling or reading their methods.
    if (Symbol.iterator in value || Symbol.asyncIterator in value) return null;
    // A derived public schema can explicitly declare "then" as a data field.
    if ('then' in value && !keys.includes('then')) return null;
    const copy: Record<string | symbol, unknown> = Object.create(null);
    for (const key of Object.getOwnPropertyNames(value)) {
      if (allowed && !allowed.has(key)) return null;
      copy[key] = dataField(value, key);
    }
    // Check even non-enumerable inherited declarations. Only explicitly
    // requested symbols (e.g. the batch permit) are carried over.
    for (const key of keys) {
      if (!(key in value)) continue;
      if (typeof key === 'symbol') copy[key] = dataField(value, key);
      else if (!Object.hasOwn(copy, key)) return null;
    }
    for (const key in value) if (!Object.hasOwn(copy, key)) return null;
    return copy;
  } catch { return null; }
}

// Invalid input must not become undefined and select optional defaults.
export function explicitFields(...keys: (string | symbol)[]) {
  const allowed = new Set(keys);
  function snapshot<T extends object>(value: T): T | null;
  function snapshot(value: unknown): Record<string, unknown> | null;
  function snapshot(value: unknown) {
    return snapshotFields(value, keys, allowed);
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
