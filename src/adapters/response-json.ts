import { CollectorError } from '../contracts/errors.js';
import { roundTripsAsNumber } from './plain-json.js';

// Keep discovery numbers distinct from URL strings. Private storage also
// prevents a configured JSON path from traversing into the token.
export class ExactNumber {
  #token: string;
  constructor(token: string) { this.#token = token; }
  toString(): string { return this.#token; }
}

// Response byte limits are enforced by the transport. Bound the parsed structure
// before hashing or Zod's recursive JSON validation, and reject numeric overflow.
// Ordinary JSON member names remain data, including "constructor" metadata.
// Reject __proto__ explicitly: the record validator would omit it and change
// the payload after its content hash had already been calculated.
export function parseResponseJson(text: string, purpose: 'records' | 'discovery' = 'records'): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text, (_key: string, item: unknown, context?: { source?: string }) => {
      if (typeof item !== 'number' || !Number.isFinite(item)) return item;
      // Node 24 supplies the original numeric token, before binary64 rounding.
      if (!context?.source) throw new Error('Missing numeric token');
      if (roundTripsAsNumber(item, context.source)) return item;
      return purpose === 'records' ? context.source : new ExactNumber(context.source);
    });
  } catch (error) {
    if (error instanceof RangeError)
      throw new CollectorError('BUDGET_EXCEEDED', 'parse', 'JSON response exceeds structural limits.');
    throw new CollectorError('PARSE_ERROR', 'parse', 'The JSON response is malformed.');
  }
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
