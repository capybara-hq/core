import { refuse } from "./reasons.js";

/**
 * The guard's strict JSON reader (spec §2.2): the guard, HAProxy and dockerd must never read one
 * body differently. On top of RFC 8259 it refuses:
 * - a body over its bound, invalid UTF-8, a byte-order mark, a lone surrogate;
 * - anything but whitespace after the value;
 * - a duplicate key, and two keys of one object that differ only in case. dockerd decodes with Go's
 *   encoding/json, which matches struct fields case-insensitively, so `networkmode` is read as
 *   `NetworkMode`;
 * - a non-ASCII key: Go also folds some non-ASCII runes onto ASCII letters (U+017F onto `S`), so
 *   only ASCII keys can be compared the way dockerd compares them (the ACL refuses them too).
 *
 * Objects are built without a prototype, so `__proto__` stays an ordinary key.
 */
export type StrictObject = Record<string, unknown>;

const MAX_DEPTH = 64;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
// A JSON string: no raw control character (below U+0020), no unknown escape.
const STRING = /"(?:[\x20\x21\x23-\x5b\x5d-\uffff]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const ASCII = /^[\x20-\x7e]*$/;

export function parseStrictJson(bytes: Uint8Array, maxBytes: number): unknown {
  if (bytes.length > maxBytes) refuse("json_invalid");
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    refuse("json_invalid");
  }
  let at = 0;

  function space() {
    while (at < text.length) {
      const c = text.charCodeAt(at);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
      at++;
    }
  }

  function token(pattern: RegExp): string {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) refuse("json_invalid");
    at = pattern.lastIndex;
    return match[0];
  }

  function string(): string {
    const value = JSON.parse(token(STRING)) as string;
    if (LONE_SURROGATE.test(value)) refuse("json_invalid");
    return value;
  }

  function parseObject(depth: number): StrictObject {
    at++;
    const object: StrictObject = Object.create(null);
    const folded = new Set<string>();
    space();
    if (text[at] === "}") {
      at++;
      return object;
    }
    for (;;) {
      space();
      const key = string();
      const fold = key.toLowerCase();
      if (!ASCII.test(key) || folded.has(fold)) refuse("json_invalid");
      folded.add(fold);
      space();
      if (text[at] !== ":") refuse("json_invalid");
      at++;
      object[key] = value(depth + 1);
      space();
      if (text[at] === ",") {
        at++;
        continue;
      }
      if (text[at] === "}") {
        at++;
        return object;
      }
      refuse("json_invalid");
    }
  }

  function parseArray(depth: number): unknown[] {
    at++;
    const array: unknown[] = [];
    space();
    if (text[at] === "]") {
      at++;
      return array;
    }
    for (;;) {
      array.push(value(depth + 1));
      space();
      if (text[at] === ",") {
        at++;
        continue;
      }
      if (text[at] === "]") {
        at++;
        return array;
      }
      refuse("json_invalid");
    }
  }

  function value(depth: number): unknown {
    if (depth > MAX_DEPTH) refuse("json_invalid");
    space();
    const c = text[at];
    if (c === "{") return parseObject(depth);
    if (c === "[") return parseArray(depth);
    if (c === '"') return string();
    for (const [literal, result] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(literal, at)) {
        at += literal.length;
        return result;
      }
    }
    return Number(token(NUMBER));
  }

  const result = value(0);
  space();
  if (at !== text.length) refuse("json_invalid");
  return result;
}

export function isStrictObject(value: unknown): value is StrictObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A field of a strictly parsed object, matched the way dockerd's decoder matches a struct field:
 * case-insensitively. The parse already refused case conflicts, so at most one key matches.
 * Anything that is not an object has no fields.
 */
export function jsonField(object: unknown, name: string): unknown {
  if (!isStrictObject(object)) return undefined;
  const fold = name.toLowerCase();
  for (const key of Object.keys(object)) if (key.toLowerCase() === fold) return object[key];
  return undefined;
}
