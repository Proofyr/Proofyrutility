// Deterministic JSON: the same value always serializes to the same bytes, so
// hashes computed by the poster, the arbiter, the API and anyone verifying match.
//
// Rules: object keys sorted by UTF-16 code unit; no whitespace; only null,
// booleans, strings, safe integers, arrays and plain objects. Anything else
// (floats, NaN, undefined, functions, class instances) is rejected instead of
// silently changing the hash.

export class CanonicalJsonError extends Error {}

export function canonicalJson(value: unknown): string {
  return encode(value, '$');
}

function encode(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isSafeInteger(value)) throw new CanonicalJsonError(`${path}: only safe integers are allowed`);
      return String(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((v, i) => encode(v, `${path}[${i}]`)).join(',')}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalJsonError(`${path}: only plain objects are allowed`);
      }
      const keys = Object.keys(value as object).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const v = (value as Record<string, unknown>)[k];
        if (v === undefined) throw new CanonicalJsonError(`${path}.${k}: undefined is not allowed`);
        parts.push(`${JSON.stringify(k)}:${encode(v, `${path}.${k}`)}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      throw new CanonicalJsonError(`${path}: unsupported type ${typeof value}`);
  }
}
