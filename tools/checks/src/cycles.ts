import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { type Finding, isParseError, type Node, parseFile } from "./source.js";

export const CYCLES_BASELINE = "tools/checks/cycles-baseline.json";

const SCAN_ROOTS = ["packages", "apps", "plugins", "tools"] as const;
const ALWAYS_SKIP_DIRS = new Set(["node_modules", "dist", ".next", "out", "coverage"]);
const PACKAGE_SKIP_DIRS = new Set(["fixtures", "test", "tests", "e2e", "visual", "reference"]);
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/;
const STRIP_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/;
const WEB_PREFIX = "apps/web/";

export interface CyclesBaseline {
  cycles: string[];
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function isProductionSource(name: string): boolean {
  if (!SOURCE_EXT_RE.test(name)) return false;
  if (name.endsWith(".d.ts") || name.endsWith(".generated.ts")) return false;
  if (name.includes(".test.") || name.includes(".spec.")) return false;
  return true;
}

function walkDir(dir: string, root: string, inSrc: boolean, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
      if (!inSrc && PACKAGE_SKIP_DIRS.has(entry.name)) continue;
      walkDir(join(dir, entry.name), root, inSrc || entry.name === "src", out);
      continue;
    }
    if (entry.isFile() && isProductionSource(entry.name)) {
      out.push(toPosix(relative(root, join(dir, entry.name))));
    }
  }
}

function listProductionFiles(root: string): string[] {
  const files: string[] = [];
  for (const top of SCAN_ROOTS) {
    const dir = join(root, top);
    if (existsSync(dir)) walkDir(dir, root, false, files);
  }
  return files.sort();
}

function isTrackableSpecifier(fromRel: string, spec: string): boolean {
  if (spec.startsWith(".")) return true;
  return fromRel.startsWith(WEB_PREFIX) && spec.startsWith("@/");
}

function runtimeSourceFromStmt(fromRel: string, stmt: Node): string | null {
  // Under verbatimModuleSyntax, only statement-level `import type` / `export type` declarations
  // are erased; `import { type X } from "./b"` still emits a runtime side-effect import.
  if (stmt.type === "ImportDeclaration") {
    if (stmt.importKind === "type") return null;
  } else if (stmt.type === "ExportNamedDeclaration") {
    if (stmt.exportKind === "type" || !stmt.source) return null;
  } else if (stmt.type === "ExportAllDeclaration") {
    if (stmt.exportKind === "type") return null;
  } else {
    return null;
  }
  const source = stmt.source as { value?: unknown } | undefined;
  return typeof source?.value === "string" && isTrackableSpecifier(fromRel, source.value)
    ? source.value
    : null;
}

function runtimeSpecifiers(fromRel: string, absPath: string, src: string): string[] {
  const parsed = parseFile(absPath, src);
  if (isParseError(parsed)) return [];
  const body = parsed.program.body as Node[] | undefined;
  if (!Array.isArray(body)) return [];

  const specs: string[] = [];
  for (const stmt of body) {
    const spec = runtimeSourceFromStmt(fromRel, stmt);
    if (spec !== null) specs.push(spec);
  }
  return specs;
}

function resolveImportTarget(
  fromRel: string,
  spec: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const normalized =
    fromRel.startsWith(WEB_PREFIX) && spec.startsWith("@/")
      ? posix.normalize(posix.join(`${WEB_PREFIX}src`, spec.slice(2)))
      : posix.normalize(posix.join(posix.dirname(fromRel), spec));
  const stem = normalized.replace(STRIP_EXT_RE, "").replace(/\/+$/, "");
  const candidates = [
    normalized,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.cts`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
  ];
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

/** Finds all strongly connected components of size >= 2 using Tarjan's algorithm. */
function findStronglyConnectedCycles(
  nodes: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (v: string): void => {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, index.get(w) ?? 0));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) cycles.push(comp.sort());
    }
  };

  for (const node of nodes) {
    if (!index.has(node)) strongConnect(node);
  }
  return cycles.sort((a, b) => {
    const ka = a[0] ?? "";
    const kb = b[0] ?? "";
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return 0;
  });
}

/** Scans production source files and returns canonical sorted runtime cycle keys. */
export function scanRuntimeCycles(root: string): string[] {
  const files = listProductionFiles(root);
  const fileSet = new Set(files);
  const adj = new Map<string, string[]>();

  for (const rel of files) {
    const abs = join(root, rel);
    const src = readFileSync(abs, "utf8");
    const deps = new Set<string>();
    for (const spec of runtimeSpecifiers(rel, abs, src)) {
      const target = resolveImportTarget(rel, spec, fileSet);
      if (target && target !== rel) deps.add(target);
    }
    adj.set(rel, [...deps].sort());
  }

  return findStronglyConnectedCycles(files, adj).map((comp) => comp.join(" <-> "));
}

function readBaseline(root: string): { cycles: Set<string>; error?: string } {
  const path = join(root, CYCLES_BASELINE);
  if (!existsSync(path)) return { cycles: new Set() };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CyclesBaseline> | null;
    if (
      !parsed ||
      !Array.isArray(parsed.cycles) ||
      !parsed.cycles.every((c) => typeof c === "string")
    ) {
      return { cycles: new Set(), error: `${CYCLES_BASELINE} must have a string[] "cycles" field` };
    }
    return { cycles: new Set(parsed.cycles) };
  } catch (err) {
    return {
      cycles: new Set(),
      error: `Failed to parse ${CYCLES_BASELINE}: ${(err as Error).message}`,
    };
  }
}

/** Writes the current runtime cycles to `tools/checks/cycles-baseline.json`. */
export function writeCyclesBaseline(root: string): number {
  const cycles = scanRuntimeCycles(root);
  const payload: CyclesBaseline = { cycles };
  writeFileSync(join(root, CYCLES_BASELINE), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return cycles.length;
}

/**
 * Checks production source files for static runtime circular imports (excluding statement-level
 * `import type` / `export type` and dynamic `import()`). Existing cycles are grandfathered in
 * `tools/checks/cycles-baseline.json` as a shrinking ratchet.
 */
export function checkCycles(root: string): Finding[] {
  const findings: Finding[] = [];
  const { cycles: baseline, error } = readBaseline(root);
  if (error) {
    return [{ file: CYCLES_BASELINE, line: 1, rule: "circular-import-baseline", message: error }];
  }

  const current = scanRuntimeCycles(root);
  const currentSet = new Set(current);

  for (const cycle of current) {
    if (baseline.has(cycle)) continue;
    const firstFile = cycle.split(" <-> ")[0] ?? CYCLES_BASELINE;
    findings.push({
      file: firstFile,
      line: 1,
      rule: "circular-import",
      message: `New runtime circular dependency detected: ${cycle}`,
    });
  }

  for (const entry of baseline) {
    if (currentSet.has(entry)) continue;
    findings.push({
      file: CYCLES_BASELINE,
      line: 1,
      rule: "circular-import-baseline-stale",
      message: `Stale cycle baseline entry (resolved or changed): ${entry}. Remove it from ${CYCLES_BASELINE}`,
    });
  }

  return findings;
}
