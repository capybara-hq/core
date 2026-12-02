import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "./source.js";

export const THREAD_CLASSES_RULE = "web-thread-classes";

/** Where the producers and the web's class tables live, relative to the repository root. */
export const THREAD_CLASS_FILES = {
  kernelEvents: "packages/kernel/src/conversations/events.ts",
  sdkTool: "packages/plugin-sdk/src/tool.ts",
  webProcess: "apps/web/src/lib/process.ts",
} as const;

type Located = { name: string; line: number };

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** The text of the first bracketed block (`[ … ]` or `{ … }`) that opens at or after `from`. */
function block(text: string, from: number, open: "[" | "{"): { body: string; start: number } {
  const close = open === "[" ? "]" : "}";
  const start = text.indexOf(open, from);
  if (start < 0) return { body: "", start: from };
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0)
      return { body: text.slice(start + 1, i), start: start + 1 };
  }
  return { body: text.slice(start + 1), start: start + 1 };
}

/** The `kind: z.literal("…")` members of the kernel's `ToolViewSchema`. */
function viewKinds(text: string): Located[] | null {
  const at = text.indexOf("export const ToolViewSchema");
  if (at < 0) return null;
  const { body, start } = block(text, at, "[");
  return [...body.matchAll(/kind:\s*z\.literal\("([^"]+)"\)/g)].map((m) => ({
    name: m[1] as string,
    line: lineAt(text, start + (m.index ?? 0)),
  }));
}

/** The string literals of the SDK's `ToolResult.card.placement`. */
function placements(text: string): Located[] | null {
  const m = /placement\?:\s*([^;]+);/.exec(text);
  if (m === null) return null;
  return [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((x) => ({
    name: x[1] as string,
    line: lineAt(text, m.index),
  }));
}

/** The keys of the object literal `export const NAME …= { … }` in the web's process module. */
function tableKeys(text: string, name: string): Located[] | null {
  const at = text.indexOf(`export const ${name}`);
  if (at < 0) return null;
  const eq = text.indexOf("=", at);
  const { body, start } = block(text, eq, "{");
  return [...body.matchAll(/^\s*"?([A-Za-z_][\w-]*)"?\s*:/gm)].map((m) => ({
    name: m[1] as string,
    line: lineAt(text, start + (m.index ?? 0) + (m[0].length - m[0].trimStart().length)),
  }));
}

/**
 * `web-thread-classes` (issue #1231): every producer of a thread entry the run may not wait for has
 * a placement class in the web, so a new one cannot reach the thread unclassified. The kernel's
 * `ToolViewSchema` kinds must be exactly the keys of `TOOL_VIEW_CLASS`, and the SDK's
 * `ToolResult.card.placement` values exactly the keys of `CARD_CLASS`, both in
 * `apps/web/src/lib/process.ts` (the web types make those tables complete for the web's own
 * kinds; this holds them to the producers). A missing file, schema or table fails too.
 */
export function threadClassFindings(root: string): Finding[] {
  const out: Finding[] = [];
  const read = (rel: string): string | null => {
    const file = join(root, rel);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  };
  const webFile = join(root, THREAD_CLASS_FILES.webProcess);
  const web = read(THREAD_CLASS_FILES.webProcess);
  const kernel = read(THREAD_CLASS_FILES.kernelEvents);
  const sdk = read(THREAD_CLASS_FILES.sdkTool);
  const missing = (rel: string, what: string) =>
    out.push({
      file: join(root, rel),
      line: 1,
      rule: THREAD_CLASSES_RULE,
      message: `${what} not found: update tools/checks/src/web-thread-classes.ts if it moved`,
    });

  const compare = (
    producers: Located[] | null,
    producerFile: string,
    producerName: string,
    schema: string,
    table: string,
  ) => {
    const keys = web === null ? null : tableKeys(web, table);
    if (producers === null) return missing(producerFile, schema);
    if (keys === null) return missing(THREAD_CLASS_FILES.webProcess, `the table ${table}`);
    const have = new Set(keys.map((k) => k.name));
    const want = new Set(producers.map((p) => p.name));
    for (const p of producers)
      if (!have.has(p.name))
        out.push({
          file: join(root, producerFile),
          line: p.line,
          rule: THREAD_CLASSES_RULE,
          message: `${producerName} "${p.name}" has no class in ${table} (apps/web/src/lib/process.ts): decide whether the run waits for it (process blocks spec §4)`,
        });
    for (const k of keys)
      if (!want.has(k.name))
        out.push({
          file: webFile,
          line: k.line,
          rule: THREAD_CLASSES_RULE,
          message: `${table} has "${k.name}", which ${producerName} no longer has: remove it`,
        });
  };

  compare(
    kernel === null ? null : viewKinds(kernel),
    THREAD_CLASS_FILES.kernelEvents,
    "the tool view kind",
    "ToolViewSchema",
    "TOOL_VIEW_CLASS",
  );
  compare(
    sdk === null ? null : placements(sdk),
    THREAD_CLASS_FILES.sdkTool,
    "the card placement",
    "ToolResult.card.placement",
    "CARD_CLASS",
  );
  return out;
}
