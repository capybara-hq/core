import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  type Finding,
  isParseError,
  listSourceFiles,
  type Node,
  type ParsedFile,
  parseFile,
  stringValue,
  walk,
} from "./source.js";

/**
 * `AbortSignal.any` in the kernel (plan task 2.7a-4; incident #1737). In Node, a composite keeps a
 * WeakRef in the dependant set of each of its root signals and two FinalizationRegistry cells
 * until a major collection. Over a root that outlives the call (an instance, a lane, a grant, the
 * scheduler) every call adds to them: the collection then spends its pause clearing weak references
 * and the cleanup callbacks block the event loop after it. A composite with an
 * `AbortSignal.timeout` is also kept alive until the timeout fires. Hot paths use `linkSignals()`
 * (`packages/kernel/src/linked-signal.ts`), which detaches when the call ends.
 *
 * Every reference to `AbortSignal.any` in a non-test file of `packages/kernel/src` (a call, the
 * bracket form, through an alias of `AbortSignal`, a destructured or stored `any`) is one of:
 *
 * - marked: a `// abort-any(<class>): <reason>` comment block ends on the line just above the
 *   statement that holds the reference, or just above the reference's own line (a property in an
 *   object literal). `<class>` is `short` (every root is created for the call, a hold or a run and
 *   ends with it), `cached` (built once and reused) or `rare` (name what triggers it), and the
 *   reason has at least {@link MIN_REASON} characters. A marker covers the references of one
 *   statement;
 * - baselined: the file's entry in {@link BASELINE} allows that many unmarked references (the
 *   sites still to convert). A file without an entry allows none, so a new file gets no grace.
 *
 * Rules: `abort-any` (unmarked references beyond the file's baseline: each unmarked reference of
 * the file is reported), `abort-any-reason` (a marker with an unknown class or a short reason),
 * `abort-any-stale` (a marker with no reference under it) and `abort-any-baseline` (an entry above
 * the file's unmarked count, or for a file that has none: the baseline only goes down).
 */
export const ABORT_SIGNAL_ANY_RULES = [
  "abort-any",
  "abort-any-reason",
  "abort-any-stale",
  "abort-any-baseline",
] as const;

export const MIN_REASON = 12;
export const BASELINE = "tools/checks/abort-signal-any-baseline.json";
const KERNEL_SRC = "packages/kernel/src";
const CLASSES = new Set(["short", "cached", "rare"]);
const MARKER = /^\s*abort-any(?:\(([^)]*)\))?:\s*(.*)$/;

interface Marker {
  line: number;
  endLine: number;
  cls: string | undefined;
  reason: string;
  used: boolean;
}

/** Groups consecutive own-line `//` comments into blocks and keeps the ones that hold the marker. */
function markersOf(p: ParsedFile): Marker[] {
  const out: Marker[] = [];
  let block: { line: number; endLine: number; texts: string[] } | null = null;
  const flush = () => {
    if (!block) return;
    const i = block.texts.findIndex((t) => MARKER.test(t));
    if (i >= 0) {
      const m = MARKER.exec(block.texts[i] as string);
      const reason = [m?.[2] ?? "", ...block.texts.slice(i + 1)]
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      out.push({ line: block.line, endLine: block.endLine, cls: m?.[1], reason, used: false });
    }
    block = null;
  };
  for (const c of p.comments) {
    const line = p.lineOf(c.start);
    if (c.type !== "Line" || !p.lineText(line).trimStart().startsWith("//")) {
      flush();
      continue;
    }
    if (block && line === block.endLine + 1) {
      block.endLine = line;
      block.texts.push(c.value);
    } else {
      flush();
      block = { line, endLine: line, texts: [c.value] };
    }
  }
  flush();
  return out;
}

const isAny = (prop: Node, computed: boolean) =>
  computed ? stringValue(prop) === "any" : prop.type === "Identifier" && prop.name === "any";

/** The offsets of every reference to `AbortSignal.any` in a file. */
function referencesOf(p: ParsedFile): Node[] {
  // `const A = AbortSignal` (also through another alias) makes `A` an alias
  const aliases = new Set(["AbortSignal"]);
  for (let grew = true; grew; ) {
    grew = false;
    walk(p.program, (n) => {
      if (n.type !== "VariableDeclarator") return;
      const id = n.id as Node;
      const init = n.init as Node | null;
      if (
        id.type === "Identifier" &&
        init?.type === "Identifier" &&
        aliases.has(init.name as string) &&
        !aliases.has(id.name as string)
      ) {
        aliases.add(id.name as string);
        grew = true;
      }
    });
  }
  const refs: Node[] = [];
  walk(p.program, (n) => {
    if (n.type === "MemberExpression") {
      const object = n.object as Node;
      if (
        object.type === "Identifier" &&
        aliases.has(object.name as string) &&
        isAny(n.property as Node, n.computed === true)
      ) {
        refs.push(n);
      }
    } else if (n.type === "VariableDeclarator") {
      const id = n.id as Node;
      const init = n.init as Node | null;
      if (id.type !== "ObjectPattern" || init?.type !== "Identifier") return;
      if (!aliases.has(init.name as string)) return;
      for (const prop of id.properties as Node[]) {
        if (prop.type === "Property" && isAny(prop.key as Node, prop.computed === true)) {
          refs.push(prop);
        }
      }
    }
  });
  return refs;
}

const STATEMENT = /(Statement|Declaration|Definition)$/;

/** Checks one parsed kernel file; returns its findings and its unmarked references. */
export function checkAbortSignalAnyFile(p: ParsedFile): { findings: Finding[]; unmarked: Node[] } {
  const parents = new Map<Node, Node>();
  walk(p.program, (n, parent) => {
    if (parent) parents.set(n, parent);
  });
  const markers = markersOf(p);
  const markerEndingAt = (line: number) => markers.find((m) => m.endLine === line);
  const unmarked: Node[] = [];
  for (const ref of referencesOf(p)) {
    let statement: Node | undefined = ref;
    while (statement && !STATEMENT.test(statement.type)) statement = parents.get(statement);
    const lines = new Set([p.lineOf(ref.start) - 1]);
    if (statement) lines.add(p.lineOf(statement.start) - 1);
    const marker = [...lines].map(markerEndingAt).find((m) => m !== undefined);
    if (marker) marker.used = true;
    else unmarked.push(ref);
  }
  const findings: Finding[] = [];
  for (const m of markers) {
    if (!m.cls || !CLASSES.has(m.cls) || m.reason.length < MIN_REASON) {
      findings.push({
        file: p.file,
        line: m.line,
        rule: "abort-any-reason",
        message: `"// abort-any(<class>): <reason>" needs a class (short, cached or rare) and a reason of at least ${MIN_REASON} characters saying why this composite is cheap`,
      });
    } else if (!m.used) {
      findings.push({
        file: p.file,
        line: m.line,
        rule: "abort-any-stale",
        message:
          '"// abort-any:" covers no AbortSignal.any reference: remove it or move it to the line just above the statement that holds the reference',
      });
    }
  }
  return { findings, unmarked };
}

function readBaseline(root: string): Map<string, number> | Finding {
  const file = join(root, BASELINE);
  if (!existsSync(file)) return new Map();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      !Object.values(parsed).every((n) => Number.isInteger(n) && (n as number) >= 0)
    ) {
      throw new Error("not an object of file paths to counts");
    }
    return new Map(Object.entries(parsed as Record<string, number>));
  } catch (error) {
    return {
      file,
      line: 1,
      rule: "abort-any-baseline",
      message: `the baseline cannot be read (${error instanceof Error ? error.message : String(error)}): it maps kernel file paths to their allowed number of unmarked references`,
    };
  }
}

/** Runs the check over every non-test file of `packages/kernel/src` under `root`. */
export function checkAbortSignalAny(root: string): Finding[] {
  const baseline = readBaseline(root);
  if (!(baseline instanceof Map)) return [baseline];
  const baselineFile = join(root, BASELINE);
  const findings: Finding[] = [];
  const counted = new Set<string>();
  for (const { file, isTest } of listSourceFiles(join(root, KERNEL_SRC))) {
    if (isTest) continue;
    const source = readFileSync(file, "utf8");
    if (!/\bany\b/.test(source) || !source.includes("AbortSignal")) continue;
    const parsed = parseFile(file, source);
    if (isParseError(parsed)) {
      findings.push(parsed);
      continue;
    }
    const key = relative(root, file).split(sep).join("/");
    const { findings: own, unmarked } = checkAbortSignalAnyFile(parsed);
    findings.push(...own);
    const allowed = baseline.get(key) ?? 0;
    counted.add(key);
    if (unmarked.length > allowed) {
      for (const ref of unmarked) {
        findings.push({
          file,
          line: parsed.lineOf(ref.start),
          rule: "abort-any",
          message: `AbortSignal.any without a marker (${unmarked.length} unmarked in this file, the baseline allows ${allowed}): over a signal that outlives the call use linkSignals() (packages/kernel/src/linked-signal.ts) and dispose it when the call ends, or put "// abort-any(short|cached|rare): <reason>" just above the statement`,
        });
      }
    } else if (unmarked.length < allowed) {
      findings.push({
        file: baselineFile,
        line: 1,
        rule: "abort-any-baseline",
        message: `${key} has ${unmarked.length} unmarked AbortSignal.any references, the baseline allows ${allowed}: lower its entry to ${unmarked.length}${unmarked.length === 0 ? " (remove it)" : ""}; the baseline only goes down`,
      });
    }
  }
  for (const [key, allowed] of baseline) {
    if (counted.has(key) || allowed === 0) continue;
    findings.push({
      file: baselineFile,
      line: 1,
      rule: "abort-any-baseline",
      message: `${key} has no unmarked AbortSignal.any references (or no longer exists), the baseline allows ${allowed}: remove its entry`,
    });
  }
  return findings;
}
