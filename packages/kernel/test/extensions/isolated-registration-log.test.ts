import { describe, expect, it } from "vitest";
import { registeredCallbacks, schemaPathLabel } from "../../src/extensions/isolated/revision.js";
import { createLogger } from "../../src/log.js";

// A key the child chose: long, with a newline, an escape, a format character and a line separator.
const rawKey = `evil\n\u001b[31m\u200bkey\u2028${"k".repeat(200)}`;

/** Runs a registration the way the revision does and returns its refusal warn lines. */
function refusalLog(list: unknown): string[] {
  const lines: string[] = [];
  const log = createLogger("info", { write: (line) => lines.push(line) });
  expect(() =>
    registeredCallbacks(list, ["lookup"], {
      refused: (descriptor, rule) =>
        log.warn("Isolated extension registration refused", { descriptor, rule }),
    }),
  ).toThrow();
  return lines;
}

describe("the refusal log of a child's callback list (#1895 review N1)", () => {
  it("never logs a key the child chose", () => {
    for (const list of [
      // a record key beside an invalid field
      [
        {
          kind: "connector",
          id: "connector.open",
          connectorKind: "mcp",
          endpointSchema: { [rawKey]: { type: "string" } },
          inspect: "yes",
        },
      ],
      // a loose object's extra property beside an invalid field
      [{ kind: "tool", id: "tool:0", spec: { name: "", [rawKey]: true } }],
      // an unknown property of a strict descriptor
      [{ kind: "bus", id: "bus:0", topic: "t", [rawKey]: 1 }],
    ]) {
      const lines = refusalLog(list);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Isolated extension registration refused");
      expect(lines[0]).not.toContain("evil");
      expect(lines[0]).not.toContain("k".repeat(65));
    }
  });

  it("names schema-defined keys and indexes, and replaces any other key", () => {
    const known = new Set(["endpointSchema"]);
    expect(schemaPathLabel(["endpointSchema", rawKey, 3], known)).toBe("endpointSchema.<key>.3");
    expect(schemaPathLabel([Symbol("s")], known)).toBe("<key>");
  });

  it("strips control and format characters and truncates a schema-defined key", () => {
    const long = `a\u0007b\u200c${"c".repeat(100)}`;
    expect(schemaPathLabel([long], new Set([long]))).toBe(`ab${"c".repeat(62)}`);
  });
});
