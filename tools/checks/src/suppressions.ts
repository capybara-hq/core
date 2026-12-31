import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  type Finding,
  isParseError,
  type Node,
  type ParsedFile,
  parseFile,
  stringValue,
  walk,
} from "./source.js";

const SCAN_ROOTS = ["packages", "apps", "plugins", "tools"] as const;
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  "out",
  "coverage",
  "fixtures",
  "reference",
]);
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/;
const TEST_DIR_RE = /(?:^|\/)(?:test|tests|__tests__|e2e|visual)\//;
const SUPPRESSION_HINT_RE = /@ts-ignore|@ts-nocheck|@ts-expect-error|biome-ignore/;
const TEST_ONLY_HINT_RE =
  /(?:\?\.|\.)\s*only\b|\[\s*["'`]only["'`]\s*\]|(?:["']only["']|\bonly)\s*:\s*true\b|\b(?:fit|fdescribe)\s*(?:\?\.)?\s*\(/;

const BASE_SUITE_OBJECTS = ["describe", "it", "test", "suite"] as const;
const FOCUSED_CALLEES = new Set(["fit", "fdescribe"]);
const MIN_REASON_LENGTH = 3;

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function isTestFile(rel: string): boolean {
  return TEST_FILE_RE.test(rel) || TEST_DIR_RE.test(rel);
}

function walkDir(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkDir(join(dir, entry.name), root, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SOURCE_EXT_RE.test(entry.name)) continue;
    if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".generated.ts")) continue;
    out.push(toPosix(relative(root, join(dir, entry.name))));
  }
}

function listCandidateFiles(root: string): string[] {
  const files: string[] = [];
  for (const top of SCAN_ROOTS) {
    const dir = join(root, top);
    if (existsSync(dir)) walkDir(dir, root, files);
  }
  return files.sort();
}

function checkCommentLine(file: string, line: number, rawLine: string, out: Finding[]): void {
  // Strip leading comment markers (`*` in block comments, `/` in triple-slash directives).
  const trimmed = rawLine.replace(/^\s*(?:\*|\/+)?\s*/, "").trim();
  const tsIgnore = /^@ts-(ignore|nocheck)\b/.exec(trimmed);
  if (tsIgnore) {
    out.push({
      file,
      line,
      rule: "suppression-ts-ignore",
      message: `@ts-${tsIgnore[1]} is forbidden; fix the type error or use @ts-expect-error with a reason`,
    });
    return;
  }

  const tsExpect = /^@ts-expect-error\b(.*)$/.exec(trimmed);
  if (tsExpect) {
    const reason = (tsExpect[1] ?? "").replace(/^[:\-\s]+/, "").trim();
    if (reason.length < MIN_REASON_LENGTH) {
      out.push({
        file,
        line,
        rule: "suppression-ts-expect-error-reason",
        message: "@ts-expect-error must include an explanation of why the error is expected",
      });
    }
    return;
  }

  // Match biome-ignore, biome-ignore-all, and biome-ignore-start with optional `(option)` suffix.
  const biome = /^biome-ignore(?:-(?:all|start))?\s+([a-zA-Z0-9/_-]+)(?:\([^)]*\))?(.*)$/.exec(
    trimmed,
  );
  if (biome) {
    const rest = (biome[2] ?? "").trim();
    const reason = rest.startsWith(":") ? rest.slice(1).trim() : "";
    if (reason.length < MIN_REASON_LENGTH) {
      out.push({
        file,
        line,
        rule: "suppression-biome-reason",
        message: `biome-ignore (${biome[1]}) must include a ': <reason>' explanation`,
      });
    }
  }
}

function checkCommentSuppressions(file: string, parsed: ParsedFile, out: Finding[]): void {
  for (const comment of parsed.comments) {
    const startLine = parsed.lineOf(comment.start);
    const lines = comment.value.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      checkCommentLine(file, startLine + idx, lines[idx] ?? "", out);
    }
  }
}

function unwrapChain(node: Node): Node {
  if (node.type === "ChainExpression" && node.expression) {
    return unwrapChain(node.expression as Node);
  }
  return node;
}

function memberPropertyName(member: Node): string | null {
  const prop = member.property as Node | undefined;
  if (!prop) return null;
  if (member.computed) return stringValue(prop) ?? null;
  return prop.type === "Identifier" ? (prop.name as string) : null;
}

function inspectCalleeChain(calleeNode: Node): { rootName: string | null; hasOnly: boolean } {
  let cur = unwrapChain(calleeNode);
  let hasOnly = false;
  while (true) {
    cur = unwrapChain(cur);
    if (cur.type === "MemberExpression") {
      if (memberPropertyName(cur) === "only") hasOnly = true;
      const obj = cur.object as Node | undefined;
      if (!obj) return { rootName: null, hasOnly };
      cur = obj;
      continue;
    }
    if (cur.type === "CallExpression") {
      const inner = cur.callee as Node | undefined;
      if (!inner) return { rootName: null, hasOnly };
      cur = inner;
      continue;
    }
    if (cur.type === "TaggedTemplateExpression") {
      const tag = cur.tag as Node | undefined;
      if (!tag) return { rootName: null, hasOnly };
      cur = tag;
      continue;
    }
    break;
  }
  return { rootName: cur.type === "Identifier" ? (cur.name as string) : null, hasOnly };
}

function collectExtendedTestObjects(program: Node): Set<string> {
  const known = new Set<string>(BASE_SUITE_OBJECTS);
  const decls: Array<{ name: string; init: Node }> = [];
  walk(program, (node) => {
    if (node.type !== "VariableDeclarator") return;
    const id = node.id as Node | undefined;
    const init = node.init as Node | undefined;
    if (id?.type === "Identifier" && typeof id.name === "string" && init) {
      decls.push({ name: id.name, init });
    }
  });

  let changed = true;
  while (changed) {
    changed = false;
    for (const decl of decls) {
      if (known.has(decl.name)) continue;
      const init = unwrapChain(decl.init);
      if (init.type !== "CallExpression") continue;
      const callee = init.callee as Node | undefined;
      if (!callee) continue;
      const unwrapped = unwrapChain(callee);
      if (unwrapped.type !== "MemberExpression" || memberPropertyName(unwrapped) !== "extend") {
        continue;
      }
      const { rootName } = inspectCalleeChain(unwrapped);
      if (rootName && known.has(rootName)) {
        known.add(decl.name);
        changed = true;
      }
    }
  }
  return known;
}

function propertyKeyName(prop: Node): string | undefined {
  const key = prop.key as Node | undefined;
  if (!key) return undefined;
  if (prop.computed) return stringValue(key);
  if (key.type === "Identifier") return key.name as string;
  return stringValue(key);
}

function hasOnlyTrueOption(args: unknown): boolean {
  if (!Array.isArray(args)) return false;
  for (const arg of args) {
    if (!arg || typeof arg !== "object" || (arg as Node).type !== "ObjectExpression") continue;
    const props = (arg as Node).properties;
    if (!Array.isArray(props)) continue;
    for (const prop of props) {
      if (!prop || typeof prop !== "object" || (prop as Node).type !== "Property") continue;
      const value = (prop as Node).value as Node | undefined;
      if (
        propertyKeyName(prop as Node) === "only" &&
        value?.type === "Literal" &&
        value.value === true
      ) {
        return true;
      }
    }
  }
  return false;
}

function focusedCallLabel(node: Node, suiteObjects: ReadonlySet<string>): string | null {
  const callee = node.callee as Node | undefined;
  if (!callee) return null;
  const unwrapped = unwrapChain(callee);
  if (unwrapped.type === "Identifier" && FOCUSED_CALLEES.has(unwrapped.name as string)) {
    return `${unwrapped.name as string}()`;
  }
  const { rootName, hasOnly } = inspectCalleeChain(unwrapped);
  if (!rootName || !suiteObjects.has(rootName)) return null;
  if (hasOnly) {
    return unwrapped.type === "CallExpression" ? null : `${rootName}.only()`;
  }
  if (unwrapped.type === "MemberExpression" && memberPropertyName(unwrapped) === "extend") {
    return null;
  }
  if (hasOnlyTrueOption(node.arguments)) {
    return `${rootName}(..., { only: true })`;
  }
  return null;
}

function checkTestOnlyCalls(file: string, parsed: ParsedFile, out: Finding[]): void {
  const suiteObjects = collectExtendedTestObjects(parsed.program);
  walk(parsed.program, (node) => {
    if (node.type !== "CallExpression") return;
    const label = focusedCallLabel(node, suiteObjects);
    if (!label) return;
    out.push({
      file,
      line: parsed.lineOf(node.start),
      rule: "test-only-forbidden",
      message: `Focused test call \`${label}\` skips sibling tests and must not be committed`,
    });
  });
}

/**
 * Checks TS/TSX files for forbidden TS suppression directives (ts-ignore, ts-nocheck),
 * unexplained ts-expect-error / biome-ignore directives, and focused test calls (`.only`).
 */
export function checkSuppressions(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const rel of listCandidateFiles(root)) {
    const abs = join(root, rel);
    const src = readFileSync(abs, "utf8");
    const checkComments = SUPPRESSION_HINT_RE.test(src);
    const checkTests = isTestFile(rel) && TEST_ONLY_HINT_RE.test(src);
    if (!checkComments && !checkTests) continue;
    const parsed = parseFile(abs, src);
    if (isParseError(parsed)) continue;
    if (checkComments) checkCommentSuppressions(rel, parsed, findings);
    if (checkTests) checkTestOnlyCalls(rel, parsed, findings);
  }
  return findings;
}
