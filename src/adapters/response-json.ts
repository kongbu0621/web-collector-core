import { CollectorError } from '../contracts/errors.js';

// Response byte limits are enforced by the transport. Bound the parsed structure
// before hashing or Zod's recursive JSON validation, and reject numeric overflow.
// Ordinary JSON member names remain data, including "constructor" metadata.
// Reject __proto__ explicitly: the record validator would omit it and change
// the payload after its content hash had already been calculated.
export function parseResponseJson(text: string): unknown {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new CollectorError('PARSE_ERROR', 'parse', 'The JSON response is malformed.'); }
  let nodes = 0;
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 200000 || depth > 48)
      throw new CollectorError('BUDGET_EXCEEDED', 'parse', 'JSON response exceeds structural limits.');
    if (typeof item === 'number' && !Number.isFinite(item))
      throw new CollectorError('PARSE_ERROR', 'parse', 'JSON response contains a number outside the finite supported range.');
    if (item !== null && typeof item === 'object') {
      if (Object.hasOwn(item, '__proto__'))
        throw new CollectorError('PARSE_ERROR', 'parse', 'JSON response contains a member unsupported by the record contract.');
      for (const child of Object.values(item)) visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return value;
}
