import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type Finding, isParseError, type Node, parseFile } from "./source.js";

/** Maximum lines allowed for any new non-test, non-generated source file. */
export const MAX_FILE_LINES = 800;

/** Maximum cognitive complexity allowed for any function in a new source file. */
export const MAX_COGNITIVE_COMPLEXITY = 25;

/** Shrinkage step (lines) that requires tightening a legacy file's line baseline. */
export const LINE_RATCHET_STEP = 50;

export const CODE_QUALITY_BASELINE = "tools/checks/code-quality-baseline.json";

/**
 * Declarative single-file schemas bound to one path by other static checks.
 * Exempt from `MAX_FILE_LINES` only; cognitive complexity and nested-ternary
 * ceilings still apply.
 */
export const LINE_LIMIT_EXEMPT_FILES: Readonly<Record<string, string>> = {
  "packages/kernel/src/config/schema.ts":
    "Bound as a single file by check:terms (CONFIG_SCHEMA_FILE)",
  "packages/kernel/src/db/kernel-schema.ts":
    "Bound as a single file by check:org-filter and kernel-schema-drift.test.ts",
};

function isLineLimitExempt(rel: string): boolean {
  return Object.hasOwn(LINE_LIMIT_EXEMPT_FILES, rel);
}

const SCAN_ROOTS = ["packages", "apps", "plugins", "tools"] as const;
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  "out",
  "coverage",
  "fixtures",
  "test",
  "tests",
  "e2e",
  "visual",
  "reference",
]);
const SKIP_REL_PREFIXES = ["apps/web/src/dev/", "apps/web/src/app/dev/"];
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const NESTING_BRANCH_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "SwitchStatement",
  "CatchClause",
]);
const WRAPPER_EXPR_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

export interface FileQualityMetrics {
  lines: number;
  complexFunctions: { name: string; line: number; complexity: number }[];
  nestedTernaries: number[];
  parseError?: Finding;
}

export interface BaselineEntry {
  lines?: number;
  complexFunctions?: number;
  nestedTernaries?: number;
}

export type CodeQualityBaseline = Record<string, BaselineEntry>;

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function isProductionSource(name: string): boolean {
  if (!SOURCE_EXT_RE.test(name)) return false;
  if (name.endsWith(".d.ts")) return false;
  if (name.includes(".test.") || name.includes(".spec.") || name.includes(".generated.")) {
    return false;
  }
  return true;
}

function listQualityFiles(root: string): { file: string; rel: string }[] {
  const out: { file: string; rel: string }[] = [];
  const walkDir = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const relDir = `${toPosix(relative(root, full))}/`;
        if (SKIP_REL_PREFIXES.some((p) => relDir.startsWith(p))) continue;
        walkDir(full);
      } else if (entry.isFile() && isProductionSource(entry.name)) {
        out.push({ file: full, rel: toPosix(relative(root, full)) });
      }
    }
  };
  for (const sub of SCAN_ROOTS) walkDir(join(root, sub));
  out.sort((a, b) => {
    if (a.rel < b.rel) return -1;
    if (a.rel > b.rel) return 1;
    return 0;
  });
  return out;
}

function isAstNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && typeof (v as Node).type === "string";
}

function unwrapExpression(v: unknown): Node | null {
  let cur: unknown = v;
  while (isAstNode(cur) && WRAPPER_EXPR_TYPES.has(cur.type)) {
    cur = cur.expression;
  }
  return isAstNode(cur) ? cur : null;
}

function forEachChildNode(node: Node, visit: (child: Node) => void): void {
  for (const k in node) {
    if (k === "type" || k === "start" || k === "end") continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const item of v) {
        if (isAstNode(item)) visit(item);
      }
    } else if (isAstNode(v)) {
      visit(v);
    }
  }
}

function functionNameOf(fn: Node, parent: Node | null): string {
  const id = fn.id;
  if (isAstNode(id) && typeof id.name === "string") return id.name;
  if (parent) {
    if (
      parent.type === "MethodDefinition" ||
      parent.type === "Property" ||
      parent.type === "PropertyDefinition"
    ) {
      const key = parent.key;
      if (isAstNode(key) && typeof key.name === "string") return key.name;
    }
    if (parent.type === "VariableDeclarator") {
      const pid = parent.id;
      if (isAstNode(pid) && typeof pid.name === "string") return pid.name;
    }
  }
  return "<anonymous>";
}

function computeCognitiveComplexity(fn: Node): number {
  const body = fn.body;
  if (!isAstNode(body)) return 0;
  let score = 0;

  const visit = (node: Node, logicalParentOp: unknown, nesting: number, isElseIf = false): void => {
    if (FUNCTION_TYPES.has(node.type)) return;

    if (node.type === "ParenthesizedExpression") {
      if (isAstNode(node.expression)) visit(node.expression, logicalParentOp, nesting);
      return;
    }

    if (node.type === "IfStatement") {
      score += isElseIf ? 1 : 1 + nesting;
      if (isAstNode(node.test)) visit(node.test, null, nesting);
      if (isAstNode(node.consequent)) visit(node.consequent, null, nesting + 1);
      if (isAstNode(node.alternate)) {
        if (node.alternate.type === "IfStatement") {
          visit(node.alternate, null, nesting, true);
        } else {
          score += 1;
          visit(node.alternate, null, nesting + 1);
        }
      }
      return;
    }

    if (NESTING_BRANCH_TYPES.has(node.type) || node.type === "ConditionalExpression") {
      score += 1 + nesting;
      forEachChildNode(node, (child) => visit(child, null, nesting + 1));
      return;
    }

    if (node.type === "LogicalExpression") {
      if (logicalParentOp !== node.operator) score += 1;
      forEachChildNode(node, (child) => visit(child, node.operator, nesting));
      return;
    }

    forEachChildNode(node, (child) => visit(child, null, nesting));
  };

  visit(body, null, 0);
  return score;
}

/** Measures file lines, high-complexity functions (> 25), and nested ternaries for one file. */
export function analyzeSourceFile(file: string, text: string): FileQualityMetrics {
  const lines = text === "" ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
  const parsed = parseFile(file, text);
  if (isParseError(parsed)) {
    return { lines, complexFunctions: [], nestedTernaries: [], parseError: parsed };
  }

  const complexFunctions: FileQualityMetrics["complexFunctions"] = [];
  const nestedTernaries: number[] = [];

  const walkAst = (node: Node, parent: Node | null): void => {
    if (FUNCTION_TYPES.has(node.type)) {
      const complexity = computeCognitiveComplexity(node);
      if (complexity > MAX_COGNITIVE_COMPLEXITY) {
        const start = typeof node.start === "number" ? node.start : 0;
        complexFunctions.push({
          name: functionNameOf(node, parent),
          line: parsed.lineOf(start),
          complexity,
        });
      }
    }
    if (node.type === "ConditionalExpression") {
      for (const branch of [node.test, node.consequent, node.alternate]) {
        const inner = unwrapExpression(branch);
        if (inner?.type === "ConditionalExpression") {
          const start = typeof inner.start === "number" ? inner.start : 0;
          nestedTernaries.push(parsed.lineOf(start));
        }
      }
    }
    forEachChildNode(node, (child) => walkAst(child, node));
  };

  walkAst(parsed.program, null);
  return { lines, complexFunctions, nestedTernaries };
}

/** Builds a sorted baseline object from the repository's current non-conforming files. */
export function buildCodeQualityBaseline(root: string): CodeQualityBaseline {
  const baseline: CodeQualityBaseline = {};
  for (const { file, rel } of listQualityFiles(root)) {
    const m = analyzeSourceFile(file, readFileSync(file, "utf8"));
    if (m.parseError) {
      throw new Error(`Cannot build baseline: parse error in ${rel}: ${m.parseError.message}`);
    }
    const entry: BaselineEntry = {};
    if (!isLineLimitExempt(rel) && m.lines > MAX_FILE_LINES) entry.lines = m.lines;
    if (m.complexFunctions.length > 0) entry.complexFunctions = m.complexFunctions.length;
    if (m.nestedTernaries.length > 0) entry.nestedTernaries = m.nestedTernaries.length;
    if (Object.keys(entry).length > 0) baseline[rel] = entry;
  }
  return baseline;
}

/** Writes the baseline file for `root` and returns the number of baselined files. */
export function writeCodeQualityBaseline(root: string): number {
  const baseline = buildCodeQualityBaseline(root);
  writeFileSync(join(root, CODE_QUALITY_BASELINE), `${JSON.stringify(baseline, null, 2)}\n`);
  return Object.keys(baseline).length;
}

function checkFileLines(
  file: string,
  rel: string,
  lines: number,
  baseLines: number | undefined,
  baselineFile: string,
): Finding[] {
  if (isLineLimitExempt(rel)) {
    if (baseLines !== undefined) {
      return [
        {
          rule: "code-quality-baseline-stale",
          file: baselineFile,
          line: 1,
          message: `${rel} is exempt from MAX_FILE_LINES: remove its lines baseline from ${CODE_QUALITY_BASELINE}`,
        },
      ];
    }
    return [];
  }

  const lineCap = baseLines ?? MAX_FILE_LINES;
  if (lines > lineCap) {
    return [
      {
        rule: "code-quality-file-lines",
        file,
        line: lineCap + 1,
        message:
          baseLines !== undefined
            ? `File grew to ${lines} lines, over its baseline of ${baseLines} (limit ${MAX_FILE_LINES}): split new logic into a dedicated module`
            : `File has ${lines} lines, over the ${MAX_FILE_LINES}-line limit: split responsibilities into smaller modules`,
      },
    ];
  }
  if (
    baseLines !== undefined &&
    (lines <= MAX_FILE_LINES || lines <= baseLines - LINE_RATCHET_STEP)
  ) {
    return [
      {
        rule: "code-quality-baseline-stale",
        file: baselineFile,
        line: 1,
        message: `${rel} shrank to ${lines} lines (baseline ${baseLines}): tighten ${CODE_QUALITY_BASELINE} with \`pnpm check:code-quality --write-baseline\``,
      },
    ];
  }
  return [];
}

function checkFileAgainstBaseline(
  file: string,
  rel: string,
  m: FileQualityMetrics,
  base: BaselineEntry | undefined,
  baselineFile: string,
): Finding[] {
  if (m.parseError) return [m.parseError];

  const findings: Finding[] = [];
  if (
    base !== undefined &&
    base.lines === undefined &&
    base.complexFunctions === undefined &&
    base.nestedTernaries === undefined
  ) {
    findings.push({
      rule: "code-quality-baseline-stale",
      file: baselineFile,
      line: 1,
      message: `${rel} has an empty entry in ${CODE_QUALITY_BASELINE}: remove it`,
    });
  }

  findings.push(...checkFileLines(file, rel, m.lines, base?.lines, baselineFile));

  const complexCap = base?.complexFunctions ?? 0;
  if (m.complexFunctions.length > complexCap) {
    const worst = m.complexFunctions[0];
    findings.push({
      rule: "code-quality-complexity",
      file,
      line: worst?.line ?? 1,
      message: `${m.complexFunctions.length} function(s) exceed cognitive complexity ${MAX_COGNITIVE_COMPLEXITY} (allowed ${complexCap}; e.g. ${worst?.name} has complexity ${worst?.complexity}): extract focused helpers`,
    });
  } else if (
    base?.complexFunctions !== undefined &&
    m.complexFunctions.length < base.complexFunctions
  ) {
    findings.push({
      rule: "code-quality-baseline-stale",
      file: baselineFile,
      line: 1,
      message: `${rel} improved to ${m.complexFunctions.length} complex function(s) (baseline ${base.complexFunctions}): tighten ${CODE_QUALITY_BASELINE}`,
    });
  }

  const ternaryCap = base?.nestedTernaries ?? 0;
  if (m.nestedTernaries.length > ternaryCap) {
    findings.push({
      rule: "code-quality-nested-ternary",
      file,
      line: m.nestedTernaries[0] ?? 1,
      message: `${m.nestedTernaries.length} nested ternary expression(s) (allowed ${ternaryCap}): rewrite with if/else or a small helper`,
    });
  } else if (
    base?.nestedTernaries !== undefined &&
    m.nestedTernaries.length < base.nestedTernaries
  ) {
    findings.push({
      rule: "code-quality-baseline-stale",
      file: baselineFile,
      line: 1,
      message: `${rel} improved to ${m.nestedTernaries.length} nested ternary expression(s) (baseline ${base.nestedTernaries}): tighten ${CODE_QUALITY_BASELINE}`,
    });
  }

  return findings;
}

/**
 * `code-quality`: enforces readability ceilings (`MAX_FILE_LINES`, `MAX_COGNITIVE_COMPLEXITY`,
 * no nested ternaries) on every new production source file, with a shrinking baseline for legacy
 * files recorded in `tools/checks/code-quality-baseline.json`.
 */
export function checkCodeQuality(root: string): Finding[] {
  const baselineFile = join(root, CODE_QUALITY_BASELINE);
  const baseline: CodeQualityBaseline = existsSync(baselineFile)
    ? (JSON.parse(readFileSync(baselineFile, "utf8")) as CodeQualityBaseline)
    : {};
  const findings: Finding[] = [];
  const seen = new Set<string>();

  for (const { file, rel } of listQualityFiles(root)) {
    seen.add(rel);
    const m = analyzeSourceFile(file, readFileSync(file, "utf8"));
    findings.push(...checkFileAgainstBaseline(file, rel, m, baseline[rel], baselineFile));
  }

  for (const rel of Object.keys(baseline)) {
    if (!seen.has(rel)) {
      findings.push({
        rule: "code-quality-baseline-stale",
        file: baselineFile,
        line: 1,
        message: `${rel} is in ${CODE_QUALITY_BASELINE} but no longer exists: remove the stale entry`,
      });
    }
  }

  return findings;
}
