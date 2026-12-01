import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sheetPartsTreeFindings } from "../src/design-sheet-parts.js";

const fx = (name: string) =>
  fileURLToPath(new URL(`../fixtures/design-sheet-parts/${name}`, import.meta.url));
const where = (name: string) => sheetPartsTreeFindings(fx(name));

describe("design-sheet-parts", () => {
  it("a raw button, link or li inside a sheet fails; the parts' own files are exempt", () => {
    const f = where("violation");
    expect(f.map((x) => [x.rule, x.file.endsWith("raw.tsx"), x.line])).toEqual([
      ["design-sheet-parts", true, 7],
      ["design-sheet-parts", true, 16],
      ["design-sheet-parts", true, 18],
    ]);
    expect(f[0]?.message).toContain("<button>");
    expect(f[0]?.message).toContain("SheetRow");
  });

  it("parts, controls outside a sheet and a sheet's attributes pass", () => {
    expect(where("ok")).toEqual([]);
  });
});
