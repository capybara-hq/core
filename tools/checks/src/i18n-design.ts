import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { type Finding, isParseError, type Node, type ParsedFile, parseFile } from "./source.js";

export type CheckZhEntry = (file: string, line: number, key: string, message: string) => Finding[];

const WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
  "TSTypeAssertion",
]);

const JS_TO_TS_EXTS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const JS_EXT_RE = /\.(?:[cm]?js|jsx)$/;
const TS_EXTS = [".ts", ".tsx", ".mts", ".cts"];

interface CheckState {
  entryDir: string;
  checkEntry: CheckZhEntry;
  parsedCache: Map<string, ParsedFile | Finding>;
  visiting: Set<string>;
  visited: Set<string>;
  findings: Finding[];
}

type ResolvedTarget =
  | { kind: "object"; parsed: ParsedFile; obj: Node; key: string }
  | { kind: "unreadable"; file: string; line: number; reason: string }
  | { kind: "parse-error"; finding: Finding };

function isAstNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

function unwrapExpression(node: unknown): Node | undefined {
  let cur: unknown = node;
  while (isAstNode(cur) && WRAPPER_TYPES.has(cur.type)) {
    cur = cur.expression;
  }
  return isAstNode(cur) ? cur : undefined;
}

function staticName(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function isExistingFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function isWithinDir(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

function resolveRelativeTsModule(
  fromFile: string,
  spec: string,
  entryDir: string,
): string | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const raw = resolve(dirname(fromFile), spec);
  const candidates: string[] = [];
  const jsMatch = JS_EXT_RE.exec(raw);
  if (jsMatch !== null) {
    const stem = raw.slice(0, jsMatch.index);
    const mapped = JS_TO_TS_EXTS[jsMatch[0]] ?? [];
    for (const ext of mapped) candidates.push(`${stem}${ext}`);
  } else {
    candidates.push(raw);
    for (const ext of TS_EXTS) candidates.push(`${raw}${ext}`);
    candidates.push(resolve(raw, "index.ts"), resolve(raw, "index.tsx"));
  }
  const hit = candidates.find(isExistingFile);
  if (hit === undefined || !isWithinDir(entryDir, hit)) return undefined;
  return hit;
}

function loadParsed(file: string, state: CheckState): ParsedFile | Finding {
  const cached = state.parsedCache.get(file);
  if (cached !== undefined) return cached;
  const parsed = parseFile(file);
  state.parsedCache.set(file, parsed);
  return parsed;
}

function statementsOf(program: Node): Node[] {
  return Array.isArray(program.body) ? (program.body as Node[]) : [];
}

function varDeclOf(stmt: Node): Node | undefined {
  if (stmt.type === "VariableDeclaration") return stmt;
  if (
    stmt.type === "ExportNamedDeclaration" &&
    isAstNode(stmt.declaration) &&
    stmt.declaration.type === "VariableDeclaration"
  ) {
    return stmt.declaration;
  }
  return undefined;
}

function findVarDecl(program: Node, name: string): { kind: string; declarator: Node } | undefined {
  for (const stmt of statementsOf(program)) {
    const decl = varDeclOf(stmt);
    if (!decl || !Array.isArray(decl.declarations)) continue;
    for (const d of decl.declarations as Node[]) {
      if (isAstNode(d.id) && d.id.type === "Identifier" && d.id.name === name) {
        return { kind: String(decl.kind), declarator: d };
      }
    }
  }
  return undefined;
}

type ImportBinding = { kind: "binding"; source: string; imported: string } | { kind: "namespace" };

function matchImportSpecifier(spec: Node, name: string, source: string): ImportBinding | undefined {
  if (spec.importKind === "type" || staticName(spec.local) !== name) return undefined;
  if (spec.type === "ImportNamespaceSpecifier") return { kind: "namespace" };
  if (spec.type === "ImportDefaultSpecifier") {
    return { kind: "binding", source, imported: "default" };
  }
  if (spec.type !== "ImportSpecifier") return undefined;
  const imported = staticName(spec.imported);
  return imported === undefined ? undefined : { kind: "binding", source, imported };
}

function findImportBinding(program: Node, name: string): ImportBinding | undefined {
  for (const stmt of statementsOf(program)) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const source = staticName(stmt.source);
    if (source === undefined || !Array.isArray(stmt.specifiers)) continue;
    for (const spec of stmt.specifiers as Node[]) {
      const hit = matchImportSpecifier(spec, name, source);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function unreadable(file: string, line: number, reason: string): ResolvedTarget {
  return { kind: "unreadable", file, line, reason };
}

function resolveLocalName(
  parsed: ParsedFile,
  name: string,
  siteFile: string,
  siteLine: number,
  state: CheckState,
  resolving: Set<string>,
): ResolvedTarget {
  const local = findVarDecl(parsed.program, name);
  if (local !== undefined) {
    const declLine = parsed.lineOf(local.declarator.start);
    if (local.kind !== "const") {
      return unreadable(parsed.file, declLine, `\`${name}\` must be a const object literal`);
    }
    const init = unwrapExpression(local.declarator.init);
    if (init?.type === "ObjectExpression") {
      return { kind: "object", parsed, obj: init, key: `${parsed.file}#${name}` };
    }
    return unreadable(parsed.file, declLine, `\`${name}\` is not a static object literal`);
  }

  const imp = findImportBinding(parsed.program, name);
  if (imp === undefined) {
    return unreadable(
      siteFile,
      siteLine,
      `\`${name}\` cannot be resolved to a local static object`,
    );
  }
  if (imp.kind === "namespace") {
    return unreadable(siteFile, siteLine, `namespace spread \`...${name}\` is not supported`);
  }
  return resolveImportedExport(
    parsed.file,
    imp.source,
    imp.imported,
    siteFile,
    siteLine,
    state,
    resolving,
  );
}

function resolveImportedExport(
  fromFile: string,
  source: string,
  exportName: string,
  siteFile: string,
  siteLine: number,
  state: CheckState,
  resolving: Set<string>,
): ResolvedTarget {
  const targetFile = resolveRelativeTsModule(fromFile, source, state.entryDir);
  if (targetFile === undefined) {
    return unreadable(
      siteFile,
      siteLine,
      `import \`${source}\` could not be resolved to a local TypeScript file`,
    );
  }
  const resolveKey = `${targetFile}#${exportName}`;
  if (resolving.has(resolveKey)) {
    return unreadable(siteFile, siteLine, `circular re-export of \`${exportName}\``);
  }
  const targetParsed = loadParsed(targetFile, state);
  if (isParseError(targetParsed)) return { kind: "parse-error", finding: targetParsed };

  resolving.add(resolveKey);
  try {
    return resolveExportInFile(targetParsed, exportName, siteFile, siteLine, state, resolving);
  } finally {
    resolving.delete(resolveKey);
  }
}

function resolveDefaultExport(
  parsed: ParsedFile,
  stmt: Node,
  state: CheckState,
  resolving: Set<string>,
): ResolvedTarget {
  const decl = unwrapExpression(stmt.declaration);
  const line = parsed.lineOf(stmt.start);
  if (decl?.type === "ObjectExpression") {
    return { kind: "object", parsed, obj: decl, key: `${parsed.file}#default` };
  }
  if (decl?.type === "Identifier" && typeof decl.name === "string") {
    return resolveLocalName(parsed, decl.name, parsed.file, line, state, resolving);
  }
  return unreadable(parsed.file, line, "default export is not a static object literal");
}

function resolveExportedDeclarator(
  parsed: ParsedFile,
  decl: Node,
  exportName: string,
): ResolvedTarget | undefined {
  const declarations = (decl.declarations as Node[] | undefined) ?? [];
  const hit = declarations.find(
    (d) => isAstNode(d.id) && d.id.type === "Identifier" && d.id.name === exportName,
  );
  if (hit === undefined) return undefined;
  const line = parsed.lineOf(hit.start);
  if (decl.kind !== "const") {
    return unreadable(parsed.file, line, `\`${exportName}\` must be a const object literal`);
  }
  const init = unwrapExpression(hit.init);
  if (init?.type === "ObjectExpression") {
    return { kind: "object", parsed, obj: init, key: `${parsed.file}#${exportName}` };
  }
  return unreadable(parsed.file, line, `\`${exportName}\` is not a static object literal`);
}

function resolveExportSpecifier(
  parsed: ParsedFile,
  stmt: Node,
  spec: Node,
  exportName: string,
  state: CheckState,
  resolving: Set<string>,
): ResolvedTarget | undefined {
  if (spec.exportKind === "type" || staticName(spec.exported) !== exportName) return undefined;
  const localName = staticName(spec.local);
  if (localName === undefined) return undefined;
  const line = parsed.lineOf(spec.start);
  const reExportSource = staticName(stmt.source);
  if (reExportSource !== undefined) {
    return resolveImportedExport(
      parsed.file,
      reExportSource,
      localName,
      parsed.file,
      line,
      state,
      resolving,
    );
  }
  return resolveLocalName(parsed, localName, parsed.file, line, state, resolving);
}

function resolveNamedExportStmt(
  parsed: ParsedFile,
  stmt: Node,
  exportName: string,
  state: CheckState,
  resolving: Set<string>,
): ResolvedTarget | undefined {
  if (stmt.exportKind === "type") return undefined;
  if (isAstNode(stmt.declaration) && stmt.declaration.type === "VariableDeclaration") {
    return resolveExportedDeclarator(parsed, stmt.declaration, exportName);
  }
  const specifiers = (stmt.specifiers as Node[] | undefined) ?? [];
  for (const spec of specifiers) {
    const hit = resolveExportSpecifier(parsed, stmt, spec, exportName, state, resolving);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function resolveExportInFile(
  parsed: ParsedFile,
  exportName: string,
  siteFile: string,
  siteLine: number,
  state: CheckState,
  resolving: Set<string>,
): ResolvedTarget {
  for (const stmt of statementsOf(parsed.program)) {
    if (exportName === "default" && stmt.type === "ExportDefaultDeclaration") {
      return resolveDefaultExport(parsed, stmt, state, resolving);
    }
    if (stmt.type === "ExportNamedDeclaration") {
      const hit = resolveNamedExportStmt(parsed, stmt, exportName, state, resolving);
      if (hit !== undefined) return hit;
    }
  }
  return unreadable(siteFile, siteLine, `export \`${exportName}\` was not found in ${parsed.file}`);
}

function pushUnreadable(state: CheckState, file: string, line: number, detail: string): void {
  state.findings.push({
    file,
    line,
    rule: "i18n-design-unreadable",
    message: `${detail} cannot be confirmed statically; write the entry as a plain "key": "text" literal or spread a local static zh object`,
  });
}

function checkPropertyEntry(parsed: ParsedFile, prop: Node, state: CheckState): void {
  const line = parsed.lineOf(prop.start);
  if (prop.computed === true || prop.method === true || prop.kind !== "init") {
    pushUnreadable(state, parsed.file, line, parsed.lineText(line).trim());
    return;
  }
  const key = staticName(prop.key);
  const value = prop.value;
  if (
    key === undefined ||
    !isAstNode(value) ||
    value.type !== "Literal" ||
    typeof value.value !== "string"
  ) {
    pushUnreadable(state, parsed.file, line, parsed.lineText(line).trim());
    return;
  }
  state.findings.push(...state.checkEntry(parsed.file, line, key, value.value));
}

function checkSpreadEntry(parsed: ParsedFile, prop: Node, state: CheckState): void {
  const line = parsed.lineOf(prop.start);
  const arg = prop.argument;
  if (!isAstNode(arg) || arg.type !== "Identifier" || typeof arg.name !== "string") {
    pushUnreadable(state, parsed.file, line, parsed.lineText(line).trim());
    return;
  }
  const resolved = resolveLocalName(parsed, arg.name, parsed.file, line, state, new Set());
  if (resolved.kind === "parse-error") {
    state.findings.push(resolved.finding);
    return;
  }
  if (resolved.kind === "unreadable") {
    pushUnreadable(state, resolved.file, resolved.line, resolved.reason);
    return;
  }
  if (state.visiting.has(resolved.key)) {
    pushUnreadable(state, parsed.file, line, `circular spread of \`${arg.name}\``);
    return;
  }
  if (state.visited.has(resolved.key)) return;
  checkDesignObject(resolved.parsed, resolved.obj, resolved.key, state);
}

function checkDesignObject(
  parsed: ParsedFile,
  obj: Node,
  visitKey: string,
  state: CheckState,
): void {
  state.visiting.add(visitKey);
  const properties = (obj.properties as Node[] | undefined) ?? [];
  for (const prop of properties) {
    if (prop.type === "Property") {
      checkPropertyEntry(parsed, prop, state);
    } else if (prop.type === "SpreadElement") {
      checkSpreadEntry(parsed, prop, state);
    } else {
      const line = parsed.lineOf(prop.start);
      pushUnreadable(state, parsed.file, line, parsed.lineText(line).trim());
    }
  }
  state.visiting.delete(visitKey);
  state.visited.add(visitKey);
}

/**
 * Checks the design system's `const zh = { ... }` object, transitively following local relative
 * spreads of static `const` object literals and failing closed (`i18n-design-unreadable`) on any
 * entry or spread that cannot be confirmed statically.
 */
export function checkDesignZhFile(file: string, checkEntry: CheckZhEntry): Finding[] {
  if (!existsSync(file)) {
    return [{ file, line: 1, rule: "i18n-missing-file", message: `${file} does not exist` }];
  }
  const entryPath = resolve(file);
  const state: CheckState = {
    entryDir: dirname(entryPath),
    checkEntry,
    parsedCache: new Map(),
    visiting: new Set(),
    visited: new Set(),
    findings: [],
  };
  const parsed = loadParsed(entryPath, state);
  if (isParseError(parsed)) return [parsed];

  const zhDecl = findVarDecl(parsed.program, "zh");
  const zhObj = zhDecl?.kind === "const" ? unwrapExpression(zhDecl.declarator.init) : undefined;
  if (zhObj?.type !== "ObjectExpression") {
    return [
      {
        file,
        line: zhDecl ? parsed.lineOf(zhDecl.declarator.start) : 1,
        rule: "i18n-design-unreadable",
        message: "no `const zh = {` object found; the zh word rules cannot be confirmed statically",
      },
    ];
  }

  checkDesignObject(parsed, zhObj, `${entryPath}#zh`, state);
  return state.findings;
}
