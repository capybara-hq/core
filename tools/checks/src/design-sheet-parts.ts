import { relative, sep } from "node:path";
import { type Finding, isParseError, listSourceFiles, type Node, parseFile } from "./source.js";

/**
 * `design-sheet-parts` (mobile interaction model spec §9): a bottom sheet's rows are drawn by the
 * sheet parts (`SheetGroup`, `SheetRow`, `SheetOptionList`, `SheetFootnote`), so every sheet gets
 * the same row height, separators and press state. The scan covers the non-test files of
 * `packages/design/src`: a raw `<button>`, `<a>` or `<li>` anywhere inside the children of a
 * `<BottomSheet>` or `<BottomSheetContent>` fails, except in `overlays/sheet-parts.tsx` and
 * `overlays/bottom-sheet.tsx`, which draw the parts themselves. A control inside a design
 * component (a `Button`, a `Select`) is that component's business and is not seen.
 */
export const SHEET_PARTS_RULE = "design-sheet-parts";

/** The files that draw the parts. */
export const SHEET_PARTS_FILES = ["overlays/sheet-parts.tsx", "overlays/bottom-sheet.tsx"];

const SHEETS = new Set(["BottomSheet", "BottomSheetContent"]);
const RAW_ROWS = new Set(["button", "a", "li"]);

function openingName(el: Node): string | undefined {
  const name = (el.openingElement as Node).name as Node;
  return name.type === "JSXIdentifier" ? (name.name as string) : undefined;
}

/** Every raw row inside the children of a sheet element of one parsed file. */
export function sheetPartsFindings(file: string, program: Node, lineOf: (o: number) => number) {
  const out: Finding[] = [];
  const seen = new Set<number>();
  const scan = (n: unknown, inSheet: boolean): void => {
    if (typeof n !== "object" || n === null) return;
    if (Array.isArray(n)) {
      for (const x of n) scan(x, inSheet);
      return;
    }
    const node = n as Node;
    const inside = inSheet;
    if (node.type === "JSXElement") {
      const name = openingName(node);
      if (inSheet && name && RAW_ROWS.has(name) && !seen.has(node.start)) {
        seen.add(node.start);
        out.push({
          file,
          line: lineOf(node.start),
          rule: SHEET_PARTS_RULE,
          message: `raw <${name}> row in a bottom sheet: a sheet's rows are SheetRow / SheetOptionList inside a SheetGroup (overlays/sheet-parts.tsx), so rows share one height, separator and press state`,
        });
      }
      if (name && SHEETS.has(name)) {
        // the sheet's own attributes are not its body; only its children are
        scan(node.children, true);
        scan(node.openingElement, inSheet);
        return;
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end") continue;
      scan(v, inside);
    }
  };
  scan(program, false);
  return out;
}

/** Every raw sheet row in the design source tree. */
export function sheetPartsTreeFindings(designSrcDir: string): Finding[] {
  const rel = (f: string) => relative(designSrcDir, f).split(sep).join("/");
  const out: Finding[] = [];
  for (const { file, isTest } of listSourceFiles(designSrcDir)) {
    if (isTest || SHEET_PARTS_FILES.includes(rel(file))) continue;
    const p = parseFile(file);
    if (isParseError(p)) out.push(p);
    else out.push(...sheetPartsFindings(file, p.program, p.lineOf));
  }
  return out;
}
