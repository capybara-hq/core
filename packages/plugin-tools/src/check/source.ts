import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Comment, parseSync } from "oxc-parser";

/**
 * One finding of a check. `severity: "warning"` is printed but does not fail the check (only a
 * few rules warn, e.g. `release-description-zh`); without it the finding is an error.
 */
export type Finding = {
  file: string;
  line: number;
  rule: string;
  message: string;
  severity?: "warning";
};

/** The findings that fail a check (every finding that is not a warning). */
export const errorsOf = (findings: Finding[]): Finding[] =>
  findings.filter((f) => f.severity !== "warning");

/** ESTree 节点（oxc-parser 的输出）。只声明本检查用到的公共字段。 */
export interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** 只在插件根目录下才有特殊含义的目录名（更深处同名目录是普通源码目录，必须扫描）。 */
const ROOT_TEST_DIRS = new Set(["test", "tests", "__tests__"]);

export interface SourceFile {
  file: string;
  /** 测试文件：插件根的 test/ 目录下的文件，或 *.test.* / *.spec.* 文件。 */
  isTest: boolean;
}

export interface ListSourceFilesOptions {
  /** Only include files matching this pattern (default: JS/TS source extensions). */
  extensions?: RegExp;
  /** Additional top-level directory names to skip alongside `dist`. */
  skipTopDirs?: readonly string[];
}

/**
 * Recursively lists source files under `dir`. Skips `node_modules` and temporary `.capybara-pack-*`
 * directories at any depth, and skips `dist` (plus any `options.skipTopDirs`) at depth 0.
 * `test` / `tests` / `__tests__` mark `isTest` only at depth 0 so deeper source directories with
 * the same names are still checked. Results are sorted.
 */
export function listSourceFiles(dir: string, options?: ListSourceFilesOptions): SourceFile[] {
  if (!existsSync(dir)) return [];
  const ext = options?.extensions ?? SOURCE_EXT;
  const skipTop = options?.skipTopDirs ? new Set(options.skipTopDirs) : undefined;
  const out: SourceFile[] = [];
  const visit = (d: string, depth: number, inTestRoot: boolean) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules") continue;
        // Temporary packer directories left behind by older versions hold packed output, not source.
        if (e.name.startsWith(".capybara-pack-")) continue;
        if (depth === 0 && (e.name === "dist" || skipTop?.has(e.name))) continue;
        visit(p, depth + 1, inTestRoot || (depth === 0 && ROOT_TEST_DIRS.has(e.name)));
      } else if (e.isFile() && ext.test(e.name)) {
        out.push({ file: p, isTest: inTestRoot || TEST_FILE.test(e.name) });
      }
    }
  };
  visit(dir, 0, false);
  return out;
}

export interface ParsedFile {
  file: string;
  source: string;
  program: Node;
  comments: Comment[];
  /** Byte/character offset to 1-based line number. */
  lineOf(offset: number): number;
  /** Original text of a 1-based line number. */
  lineText(line: number): string;
}

/** Parses one file (using `givenSource` when already read); returns a `parse-error` finding on syntax errors. */
export function parseFile(file: string, givenSource?: string): ParsedFile | Finding {
  const source = givenSource ?? readFileSync(file, "utf8");
  const result = parseSync(file, source);
  const first = result.errors[0];
  let starts: number[] | undefined;
  const lineOf = (offset: number): number => {
    if (starts === undefined) {
      starts = [0];
      for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  let lines: string[] | undefined;
  if (first) {
    const label = first.labels?.[0];
    return {
      file,
      line: label ? lineOf(label.start) : 1,
      rule: "parse-error",
      message: `无法解析，检查无法进行：${first.message}`,
    };
  }
  return {
    file,
    source,
    program: result.program as unknown as Node,
    comments: result.comments,
    lineOf,
    lineText: (n) => {
      lines ??= source.split("\n");
      return lines[n - 1] ?? "";
    },
  };
}

/** Reports whether `parseFile` failed to parse the file. */
export function isParseError(x: ParsedFile | Finding): x is Finding {
  return "rule" in x;
}

const isNode = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && typeof (v as Node).type === "string";

/** Depth-first AST walk; `visit` receives the node, its parent, and the property name on its parent. */
export function walk(
  node: unknown,
  visit: (n: Node, parent: Node | null, key: string) => void,
  parent: Node | null = null,
  key = "",
): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i], visit, parent, key);
    return;
  }
  if (!isNode(node)) return;
  visit(node, parent, key);
  for (const k in node) {
    if (k === "type" || k === "start" || k === "end") continue;
    const v = node[k];
    if (typeof v === "object" && v !== null) walk(v, visit, node, k);
  }
}

/** 取字符串字面量、无插值模板字符串、或它们的 `+` 拼接的值；其他表达式返回 undefined。 */
export function stringValue(n: unknown): string | undefined {
  if (!isNode(n)) return undefined;
  if (n.type === "BinaryExpression" && n.operator === "+") {
    const l = stringValue(n.left);
    const r = stringValue(n.right);
    return l !== undefined && r !== undefined ? l + r : undefined;
  }
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral") {
    const quasis = n.quasis as { value: { cooked: string | null } }[];
    const exprs = n.expressions as unknown[];
    if (exprs.length === 0 && quasis.length === 1) return quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/** The static name in a member expression such as `x.name` or `x["name"]`. */
export function memberName(m: Node): string | undefined {
  const p = m.property as Node;
  if (!m.computed) return p.type === "Identifier" ? (p.name as string) : undefined;
  return stringValue(p);
}

export interface ImportRef {
  spec: string;
  start: number;
}

/**
 * 收集文件里所有模块引用：import / export … from / export * / import type / 动态 import() /
 * require() / import x = require() / import("x") 类型。非字面量的动态 import 无法静态判定，被忽略。
 */
export function collectImports(program: Node): ImportRef[] {
  const out: ImportRef[] = [];
  const add = (n: unknown, at: Node) => {
    const spec = stringValue(n);
    if (spec !== undefined) out.push({ spec, start: at.start });
  };
  walk(program, (n) => {
    switch (n.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
      case "ImportExpression":
      case "TSImportType":
        add(n.source, n);
        break;
      case "TSExternalModuleReference":
        add(n.expression, n);
        break;
      case "CallExpression": {
        const callee = n.callee as Node;
        const args = n.arguments as unknown[];
        if (callee.type === "Identifier" && callee.name === "require") add(args[0], n);
        break;
      }
    }
  });
  return out;
}
