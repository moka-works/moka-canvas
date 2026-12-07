const FNV1A64_OFFSET = 0xcbf29ce484222325n;
const FNV1A64_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

/**
 * FNV-1a 64 over the UTF-8 bytes of `text`.
 *
 * Run digests are shared with Rust, so this deliberately hashes bytes rather
 * than JavaScript UTF-16 code units. The prefixed, fixed-width form also makes
 * an old 32-bit display digest impossible to mistake for a run stamp.
 */
export function fnv1a64(text: string): string {
  let hash = FNV1A64_OFFSET;
  for (const byte of new TextEncoder().encode(text)) {
    hash = ((hash ^ BigInt(byte)) * FNV1A64_PRIME) & UINT64_MASK;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

/** UTF-8 byte order, matching Rust's ordering of JSON object keys. */
function compareKeys(one: string, other: string): number {
  const left = new TextEncoder().encode(one);
  const right = new TextEncoder().encode(other);
  const length = Math.min(left.length, right.length);
  for (let at = 0; at < length; at += 1) {
    if (left[at] !== right[at]) return left[at] - right[at];
  }
  return left.length - right.length;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort(compareKeys)
      .map((key) => [key, sorted(record[key])]),
  );
}

/** Compact JSON with every object's keys recursively sorted; arrays keep order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value));
}

/** The exact canonical line payload hashed by the Rust and TypeScript runners. */
export function runDigest(lines: readonly string[]): string {
  return fnv1a64(lines.join("\n"));
}
