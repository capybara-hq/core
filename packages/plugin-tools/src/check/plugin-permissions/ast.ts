import { dirname, resolve as resolvePath } from "node:path";
import { type Node, type ParsedFile, stringValue, walk } from "../source.js";

export const DYNAMIC_PERMISSION_MARKER = "capybara:allow-dynamic-permission";

const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

/** The expression under parentheses and TypeScript-only wrappers (`as`, `satisfies`, `!`). */
export function unwrap(n: Node): Node {
  let cur = n;
  while (WRAPPERS.has(cur.type)) cur = cur.expression as Node;
  return cur;
}

/** The static key of an object property (`a: …`, `"a": …`); undefined when computed. */
export const propName = (p: Node): string | undefined => {
  if (p.type !== "Property" || p.computed) return undefined;
  const k = p.key as Node;
  if (k.type === "Identifier") return k.name as string;
  if (k.type === "Literal" && typeof k.value === "string") return k.value;
  return undefined;
};

export function prop(obj: Node, name: string): Node | undefined {
  for (const p of obj.properties as Node[]) if (propName(p) === name) return p;
  return undefined;
}

export const isFn = (n: Node): boolean =>
  n.type === "ArrowFunctionExpression" ||
  n.type === "FunctionExpression" ||
  n.type === "FunctionDeclaration";

/** File-level environment: same-file consts and functions, used to trace identifiers to their definitions. */
export function buildDecls(f: ParsedFile): Map<string, Node> {
  const decls = new Map<string, Node>();
  walk(f.program, (n) => {
    if (n.type === "VariableDeclarator") {
      const id = n.id as Node;
      if (id.type === "Identifier" && n.init) decls.set(id.name as string, n.init as Node);
    } else if (n.type === "FunctionDeclaration") {
      const id = n.id as Node | null;
      if (id) decls.set(id.name as string, n);
    }
  });
  return decls;
}

/** Trace to a literal node: written inline, or referenced through a same-file const. */
export function resolve(n: Node, decls: Map<string, Node>): Node {
  let e = unwrap(n);
  for (let i = 0; i < 5 && e.type === "Identifier"; i++) {
    const init = decls.get(e.name as string);
    if (!init) break;
    e = unwrap(init);
  }
  return e;
}

/** Read a marker on the same line or alone on the preceding line. */
export function findMarker(f: ParsedFile, at: Node): { reason: string } | undefined {
  const first = f.lineOf(at.start);
  const last = f.lineOf(at.end);
  for (const c of f.comments) {
    if (c.type !== "Line") continue;
    const m = new RegExp(`^\\s*${DYNAMIC_PERMISSION_MARKER}(?:\\s+(.*\\S))?\\s*$`).exec(c.value);
    if (!m) continue;
    const line = f.lineOf(c.start);
    const ownLine = f.lineText(line).trimStart().startsWith("//");
    if (line === first || line === last || (line === first - 1 && ownLine)) {
      return { reason: m[1] ?? "" };
    }
  }
  return undefined;
}

export type SourceLookup = (path: string) => ParsedFile | undefined;

function findExportedFunction(target: ParsedFile, imported: unknown): Node | undefined {
  for (const exported of target.program.body as Node[]) {
    if (exported.type !== "ExportNamedDeclaration") continue;
    const declaration = exported.declaration as Node | null;
    if (
      declaration?.type === "FunctionDeclaration" &&
      (declaration.id as Node)?.name === imported
    ) {
      return declaration;
    }
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const binding of declaration.declarations as Node[]) {
      if ((binding.id as Node).name !== imported || !binding.init) continue;
      const fn = unwrap(binding.init as Node);
      if (isFn(fn)) return fn;
    }
  }
  return undefined;
}

/** Resolve a directly exported function brought in by a relative named import. */
export function importedHelper(
  file: ParsedFile,
  name: string,
  lookup: SourceLookup,
): { file: ParsedFile; fn: Node } | undefined {
  for (const statement of file.program.body as Node[]) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const specifier = stringValue(statement.source);
    if (!specifier?.startsWith("./") && !specifier?.startsWith("../")) continue;
    for (const spec of statement.specifiers as Node[]) {
      if (
        spec.type !== "ImportSpecifier" ||
        spec.importKind === "type" ||
        (spec.local as Node).name !== name
      ) {
        continue;
      }
      const path = resolvePath(dirname(file.file), specifier);
      const target = lookup(path) ?? lookup(path.replace(/\.js$/, ".ts")) ?? lookup(`${path}.ts`);
      if (!target) return undefined;
      const fn = findExportedFunction(target, (spec.imported as Node).name);
      if (fn) return { file: target, fn };
    }
  }
  return undefined;
}
