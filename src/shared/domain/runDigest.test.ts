import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson, fnv1a64, runDigest } from "./runDigest";

interface DigestFixture {
  fnv1a64: {
    offsetBasis: string;
    prime: string;
    vectors: { utf8: string; digest: string }[];
  };
  canonicalJson: { value: unknown; expected: string }[];
  cases: { lines: string[]; digest: string }[];
}

/**
 * The cross-language fixture, written by the Rust side and read here unchanged.
 *
 * It is the only thing that can prove the two implementations agree, so it is
 * never hand-authored on this side. Until Rust has written it the parity suite
 * stands aside rather than passing on a made-up answer.
 */
const FIXTURE_PATH = "fixtures/canvas-run-digest.json";
const fixture = existsSync(FIXTURE_PATH)
  ? (JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as DigestFixture)
  : null;

/** FNV-1a 64 as its reference states it, independent of any project fixture. */
const PUBLISHED_VECTORS: readonly [string, string][] = [
  ["", "fnv1a64:cbf29ce484222325"],
  ["a", "fnv1a64:af63dc4c8601ec8c"],
  ["foobar", "fnv1a64:85944171f73967e8"],
];

describe("canvas run digests", () => {
  it("hashes the published FNV-1a 64 vectors over UTF-8 bytes", () => {
    for (const [text, digest] of PUBLISHED_VECTORS) {
      expect(fnv1a64(text)).toBe(digest);
    }
    // Multi-byte text is hashed by its bytes, never by UTF-16 code units.
    expect(fnv1a64("灯火")).toMatch(/^fnv1a64:[0-9a-f]{16}$/);
    expect(fnv1a64("灯火")).not.toBe(fnv1a64("灯"));
  });

  it("sorts every object's keys by UTF-8 bytes and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: 2, C: 3 })).toBe('{"C":3,"a":2,"b":1}');
    expect(canonicalJson({ é: 1, e: 2 })).toBe('{"e":2,"é":1}');
    expect(
      canonicalJson({ list: [3, 1, 2], nested: { z: null, a: [1] } }),
    ).toBe('{"list":[3,1,2],"nested":{"a":[1],"z":null}}');
  });

  it("joins the canonical lines with a newline before hashing", () => {
    expect(runDigest(["one", "two"])).toBe(fnv1a64("one\ntwo"));
    expect(runDigest([])).toBe(fnv1a64(""));
    expect(runDigest(["one", "", "two"])).toBe(fnv1a64("one\n\ntwo"));
  });
});

describe.skipIf(fixture === null)("shared Rust fixture parity", () => {
  it("is handed a fixture that actually pins something", () => {
    // An empty file would let every parity assertion below pass without
    // comparing anything at all.
    expect(fixture!.fnv1a64.vectors.length).toBeGreaterThan(0);
    expect(fixture!.canonicalJson.length).toBeGreaterThan(0);
    expect(fixture!.cases.length).toBeGreaterThan(0);
  });

  it("matches every shared FNV-1a 64 UTF-8 vector", () => {
    const held = fixture!;
    expect(held.fnv1a64.offsetBasis).toBe("cbf29ce484222325");
    expect(held.fnv1a64.prime).toBe("100000001b3");
    for (const vector of held.fnv1a64.vectors) {
      expect(fnv1a64(vector.utf8)).toBe(vector.digest);
      expect(fnv1a64(vector.utf8)).toMatch(/^fnv1a64:[0-9a-f]{16}$/);
    }
  });

  it("matches shared canonical JSON, including nested keys and array order", () => {
    for (const test of fixture!.canonicalJson) {
      expect(canonicalJson(test.value)).toBe(test.expected);
    }
  });

  it("matches every shared canonical-lines digest", () => {
    for (const test of fixture!.cases) {
      expect(runDigest(test.lines)).toBe(test.digest);
    }
  });
});
