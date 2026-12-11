import { X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { describe, expect, it } from "vitest";
import { pemOf, selfSigned } from "./self-signed.js";

// The hand-written test certificate helper: every certificate it makes parses in Node and loads
// into a TLS context, whatever the random serial, key and signature lengths.

const NAME_SETS: string[][] = [
  // the set whose 384-byte certificates used to fail (a base64 body of exactly 8 x 64 characters)
  ["ws.example", "ws2.example", "gw.internal", "rebind.example"],
  ["a.example"],
  // SAN and extension lengths around the 127 / 255 short and long DER length boundaries
  ...[100, 110, 118, 122, 126, 130, 240, 250, 254, 258].map((total) => {
    const names: string[] = [];
    let left = total;
    for (let n = 0; left > 0; n++) {
      const label = Math.min(left, 60);
      names.push(`${"x".repeat(Math.max(1, label - 8))}${n}.test`);
      left -= label;
    }
    return names;
  }),
];

describe("selfSigned", () => {
  it.each(NAME_SETS.map((names) => [names.join(",").length, names] as const))(
    "makes certificates Node and OpenSSL accept (SAN text of %i characters)",
    (_length, names) => {
      for (let n = 0; n < 40; n++) {
        const { cert, key } = selfSigned(names, ["127.0.0.1"]);
        const parsed = new X509Certificate(cert);
        expect(parsed.subjectAltName).toContain(`DNS:${names[0]}`);
        expect(() => createSecureContext({ cert, key })).not.toThrow();
      }
    },
  );

  it("wraps a body whose base64 length is a multiple of 64 without an empty line", () => {
    // 384 bytes: exactly 8 lines of 64 base64 characters
    const lines = pemOf(Buffer.alloc(48 * 8, 1))
      .trimEnd()
      .split("\n");
    expect(lines).not.toContain("");
    expect(lines.slice(1, -1).map((line) => line.length)).toEqual(Array(8).fill(64));
  });
});
