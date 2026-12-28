import { type Finding, isParseError, type Node, type ParsedFile, parseFile } from "./source.js";
import { resolveWebModule } from "./web-ui-responsive.js";

function isUseClientModule(p: ParsedFile): boolean {
  const body = p.program.body as Node[] | undefined;
  for (const st of body ?? []) {
    if (st.type !== "ExpressionStatement") return false;
    if (st.directive === "use client") return true;
    const e = st.expression as Node;
    if (e.type === "Literal" && e.value === "use client") return true;
    if (typeof st.directive !== "string" && e.type !== "Literal") return false;
  }
  return false;
}

function runtimeModuleSpecifier(st: Node): string | undefined {
  if (st.type === "ImportDeclaration") {
    if (st.importKind === "type") return undefined;
    const specifiers = (st.specifiers as Node[] | undefined) ?? [];
    if (specifiers.length > 0 && specifiers.every((sp) => sp.importKind === "type")) {
      return undefined;
    }
    return String((st.source as Node).value);
  }
  if (st.type === "ExportNamedDeclaration") {
    if (!st.source || st.exportKind === "type") return undefined;
    const specifiers = (st.specifiers as Node[] | undefined) ?? [];
    if (specifiers.length > 0 && specifiers.every((sp) => sp.exportKind === "type")) {
      return undefined;
    }
    return String((st.source as Node).value);
  }
  if (st.type === "ExportAllDeclaration") {
    if (!st.source || st.exportKind === "type") return undefined;
    return String((st.source as Node).value);
  }
  return undefined;
}

/**
 * Walks local runtime imports and re-exports transitively from `entry` (`lib/query/routes.ts`).
 * Value imports or re-exports of a `"use client"` module become client references when the server
 * prefetches a route.
 */
export function routeTableClientImportFindings(
  entry: ParsedFile,
  webSrcDir: string,
  rule: string,
): Finding[] {
  const out: Finding[] = [];
  const visited = new Set<string>([entry.file]);
  const parsedCache = new Map<string, ParsedFile | null>();
  const queue: ParsedFile[] = [entry];

  const load = (target: string): ParsedFile | null => {
    if (parsedCache.has(target)) return parsedCache.get(target) ?? null;
    const parsed = parseFile(target);
    const value = isParseError(parsed) ? null : parsed;
    parsedCache.set(target, value);
    return value;
  };

  while (queue.length > 0) {
    const current = queue.shift() as ParsedFile;
    for (const st of (current.program.body as Node[] | undefined) ?? []) {
      const spec = runtimeModuleSpecifier(st);
      if (spec === undefined) continue;
      const target = resolveWebModule(spec, current.file, webSrcDir);
      if (target === undefined) continue;
      const imported = load(target);
      if (imported === null) continue;
      if (isUseClientModule(imported)) {
        out.push({
          file: current.file,
          line: current.lineOf(st.start),
          rule,
          message: `${spec} starts with "use client": the route table runs on the server. Move query definitions into a shared module and keep hooks in a client module.`,
        });
        continue;
      }
      if (!visited.has(target)) {
        visited.add(target);
        queue.push(imported);
      }
    }
  }
  return out;
}
