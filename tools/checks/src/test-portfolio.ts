import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  collectImports,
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
 * Test portfolio check (design `docs/superpowers/specs/2026-11-14-test-portfolio-design.md` §6):
 * the kernel test suite does not regrow its slow habits. Scans `packages/kernel/test/**\/*.test.ts`
 * only; a `changed` set narrows it to those files (the diff mode), and the checked-in grandfather
 * list (`tools/checks/test-portfolio-baseline.json`) skips a whole file until its T1/T2 batch
 * removes it.
 *
 * Rules:
 *
 * - `test-fixed-sleep`: a call to `sleep` with a numeric literal argument.
 * - `test-fixed-settimeout`: a `new Promise(…)` whose executor calls `setTimeout` with a numeric
 *   literal delay.
 * - `test-timeout-override`: a `timeout:` property of the options object of `it` / `test` /
 *   `describe` / `before*` / `after*` (the argument before the test function, or the second
 *   argument of a hook), or a numeric timeout argument to those calls (third argument for the
 *   first three, second for the hooks, as Vitest defines them). A `timeout:` key elsewhere (a
 *   tool input such as Bash `{ timeout: 5000 }`, an expected literal) is not reported.
 * - `test-small-app-file`: a file with at most 5 `it` / `test` calls that boots an app: an import
 *   of `helpers/http-app`, a `buildKernel` / `startKernel` call, or a call to an exported helper
 *   that boots (scanned below).
 * - `test-double-boot`: multiple `buildKernel(` / `startKernel(` calls outside the explicit
 *   container list; container tests may exercise several actual replicas.
 * - `test-portfolio-list-overlap`: a path listed twice (the second occurrence is reported).
 * - `test-portfolio-missing-file`: a listed path with no file (reported on the list file).
 * - `test-portfolio-container-unlisted`: a `packages/testing/test` file that starts a hardened
 *   device container (`startDevice(`) but is missing from that package's `container-tests.json`,
 *   which `vitest.config.ts` reads for the `testing-container` project. The testing list obeys
 *   the overlap and missing-file rules too.
 * - `test-portfolio-os-unlisted`: a `packages/device/test` file that drives the real OS (a marker
 *   in `DEVICE_OS_MARKERS`: the real macOS worker, the OS executor, the native or output helper,
 *   the real environment probe, `pnpm pack`) but is missing from `os-tests.json`, which
 *   `vitest.config.ts` reads for the `device-os` project; that list obeys the overlap and
 *   missing-file rules too. Tests reaching the OS through Docker, a raw spawn or the fs helper
 *   script carry no marker and are a blind spot: they are listed by hand.
 * - `test-portfolio-baseline-unjustified`: a grandfather entry (the baseline's `files` object
 *   maps a repo-relative path to the reason it stays) with an empty reason.
 * - `test-portfolio-baseline-removed-claim`: a grandfather entry whose reason says the file was
 *   removed (`removed`, `deleted`, `gone`) while the file still exists: a batch that only removed
 *   the file's violations must drop the entry, and one that removed the file must not leave a
 *   reason behind.
 * - `test-portfolio-baseline-stale`: a grandfather entry whose file no longer violates (or no
 *   longer exists); it is removed together with its batch, so it must not linger.
 *
 * The wait rules match numeric literals only, so `sleep(TIMEOUT)` or a computed delay is not
 * reported; the app rules judge the import path and identifier calls textually, so an aliased
 * helper is not seen. The README states these blind spots.
 */
export const KERNEL_TEST_DIR = "packages/kernel/test";
export const PORTFOLIO_BASELINE_FILE = "tools/checks/test-portfolio-baseline.json";
export const UNIT_LIST = "unit-tests.json";
export const CONTAINER_LIST = "container-tests.json";
export const TESTING_TEST_DIR = "packages/testing/test";
/** The call that marks a testing-package test as a container test. */
const CONTAINER_MARKER = "startDevice(";
export const DEVICE_TEST_DIR = "packages/device/test";
export const DEVICE_OS_LIST = "os-tests.json";
/**
 * What marks a device test as driving the real OS: the real worker, OS executor, native and output
 * helpers, the real environment probe, and packing the published package. A test that reaches the
 * OS some other way (Docker, a raw spawn, the fs helper script) is not detected: list it by hand.
 */
const DEVICE_OS_MARKERS = [
  "startMacOperationWorker",
  "createOsExecutor",
  "runNativeHelper",
  "ManagedOutputSpool",
  "collectEnvironment",
  '"pack", "--pack-destination"',
];

const RULE = {
  sleep: "test-fixed-sleep",
  setTimeout: "test-fixed-settimeout",
  timeout: "test-timeout-override",
  smallApp: "test-small-app-file",
  doubleBoot: "test-double-boot",
  overlap: "test-portfolio-list-overlap",
  missing: "test-portfolio-missing-file",
  unlisted: "test-portfolio-container-unlisted",
  osUnlisted: "test-portfolio-os-unlisted",
  unjustified: "test-portfolio-baseline-unjustified",
  removedClaim: "test-portfolio-baseline-removed-claim",
  stale: "test-portfolio-baseline-stale",
} as const;

/** A grandfather reason that claims its file was removed; its file must therefore be gone. */
const REMOVED_CLAIM = /removed|deleted|gone/i;

const TEST_FILE = /\.test\.ts$/;
const APP_IMPORT = /(?:^|\/)helpers\/http-app(?:\.[cm]?[jt]s)?$/;
const ENV_FILE = /-env\.ts$/;
const TEST_CALL = new Set(["it", "test"]);
const TIMEOUT_CALL = new Set([
  "it",
  "test",
  "describe",
  "beforeAll",
  "beforeEach",
  "afterAll",
  "afterEach",
]);
const BOOT_CALL = new Set(["buildKernel", "startKernel"]);
/** The most `it` / `test` calls an app-booting file may have before it is merged into a bigger one. */
const SMALL_APP_TESTS = 5;

const isNode = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && typeof (v as Node).type === "string";

/** The numeric value of a number literal (`50`, `30_000`), else undefined. */
const numeric = (n: unknown): number | undefined =>
  isNode(n) && n.type === "Literal" && typeof n.value === "number" ? n.value : undefined;

/**
 * The base identifier of a call's callee: `it`, `test`, `startKernel`, also through a modifier
 * (`it.skip(…)`, `describe.each(…)(…)` is a call on a call and stays unrecognized).
 */
const callName = (callee: unknown): string | undefined => {
  if (!isNode(callee)) return undefined;
  if (callee.type === "Identifier") return callee.name as string;
  if (callee.type === "MemberExpression" && !callee.computed) {
    const object = callee.object as Node;
    if (object.type === "Identifier") return object.name as string;
  }
  return undefined;
};

/** The timeout argument position Vitest uses: `it(name, fn, timeout)` vs `beforeAll(fn, timeout)`. */
const timeoutIndex = (name: string): number =>
  name.startsWith("before") || name.startsWith("after") ? 1 : 2;

const isHook = (name: string): boolean => name.startsWith("before") || name.startsWith("after");

/** A node that can be the test function argument: an arrow, a function expression or an identifier. */
const isFunctionArgument = (n: unknown): boolean =>
  isNode(n) &&
  (n.type === "ArrowFunctionExpression" ||
    n.type === "FunctionExpression" ||
    n.type === "Identifier");

/**
 * The options object of a Vitest call: the argument before its test function (`it(name, options,
 * fn)`), or the second argument of a hook (`beforeAll(fn, options)`).
 */
function optionsObject(name: string, args: unknown[]): Node | undefined {
  let candidate: unknown;
  if (isHook(name)) {
    candidate = args[1];
  } else {
    const fn = args.findIndex(isFunctionArgument);
    candidate = fn > 1 ? args[fn - 1] : undefined;
  }
  return isNode(candidate) && candidate.type === "ObjectExpression" ? candidate : undefined;
}

/** The `timeout:` property of an options object, when it has one. */
function timeoutProperty(options: Node): Node | undefined {
  for (const prop of options.properties as Node[]) {
    if (prop.type !== "Property" || prop.computed) continue;
    const key = prop.key as Node;
    const name = key.type === "Identifier" ? (key.name as string) : stringValue(key);
    if (name === "timeout") return prop;
  }
  return undefined;
}

/** Whether a `new Promise(…)` executor calls `setTimeout` with a numeric literal delay. */
function fixedSetTimeout(executor: unknown): number | undefined {
  let delay: number | undefined;
  walk(executor, (n) => {
    if (delay !== undefined || n.type !== "CallExpression") return;
    if (callName(n.callee) !== "setTimeout") return;
    delay = numeric((n.arguments as unknown[])[1]);
  });
  return delay;
}

/** The exported functions of a module and their bodies (declarations and const arrows). */
function exportedFunctions(parsed: ParsedFile): { name: string; body: unknown }[] {
  const out: { name: string; body: unknown }[] = [];
  for (const statement of parsed.program.body as Node[]) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration as Node | null | undefined;
    if (!isNode(declaration)) continue;
    if (declaration.type === "FunctionDeclaration") {
      const id = declaration.id as Node | null;
      if (id?.type === "Identifier" && typeof id.name === "string") {
        out.push({ name: id.name, body: declaration.body });
      }
    } else if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as Node[]) {
        const id = declarator.id as Node;
        const init = declarator.init as unknown;
        if (id.type !== "Identifier" || typeof id.name !== "string" || !isNode(init)) continue;
        if (init.type !== "ArrowFunctionExpression" && init.type !== "FunctionExpression") continue;
        out.push({ name: id.name, body: init.body });
      }
    }
  }
  return out;
}

/** Whether a function body calls one of `symbols` (by name). */
const callsAny = (body: unknown, symbols: Set<string>): boolean => {
  let found = false;
  walk(body, (n) => {
    if (found || n.type !== "CallExpression") return;
    const name = callName(n.callee);
    if (name !== undefined && symbols.has(name)) found = true;
  });
  return found;
};

/**
 * The exported helpers that boot the kernel app: `buildKernel` / `startKernel` themselves, plus
 * every exported function in `helpers/*.ts` or `*-env.ts` whose body calls one of them or another
 * such helper (transitively). A test file calling one of these names boots an app.
 */
export function bootingSymbols(root: string): Set<string> {
  const testDir = join(root, KERNEL_TEST_DIR);
  const files = [...listSourceFiles(join(testDir, "helpers")), ...listSourceFiles(testDir)]
    .map((s) => s.file)
    .filter((f) => f.startsWith(join(testDir, "helpers") + sep) || ENV_FILE.test(f))
    .filter((f, i, all) => all.indexOf(f) === i)
    .sort();
  const defined: { name: string; body: unknown }[] = [];
  for (const file of files) {
    const parsed = parseFile(file);
    if (isParseError(parsed)) continue;
    defined.push(...exportedFunctions(parsed));
  }
  const boots = new Set<string>(BOOT_CALL);
  let grew = true;
  while (grew) {
    grew = false;
    for (const { name, body } of defined) {
      if (boots.has(name) || !callsAny(body, boots)) continue;
      boots.add(name);
      grew = true;
    }
  }
  return boots;
}

interface AnalyzeState {
  tests: number;
  boots: number;
  secondBootLine?: number;
  appEvidence?: number;
}

function recordAppEvidence(state: AnalyzeState, line: number): void {
  state.appEvidence = state.appEvidence === undefined ? line : Math.min(state.appEvidence, line);
}

function checkTimeoutCall(
  name: string,
  args: unknown[],
  n: Node,
  add: (at: Node, rule: string, message: string) => void,
): void {
  const timeout = numeric(args[timeoutIndex(name)]);
  if (timeout !== undefined) {
    add(
      n,
      RULE.timeout,
      `${name}(…) raises its timeout to ${timeout} ms; the project's timeout is the upper bound`,
    );
  }
  const options = optionsObject(name, args);
  const property = options === undefined ? undefined : timeoutProperty(options);
  if (property !== undefined) {
    add(
      property,
      RULE.timeout,
      "a `timeout:` option overrides the project's timeout for this test",
    );
  }
}

function analyzeCall(
  n: Node,
  parsed: ParsedFile,
  bootSymbols: Set<string>,
  state: AnalyzeState,
  add: (at: Node, rule: string, message: string) => void,
): void {
  const name = callName(n.callee);
  const args = n.arguments as unknown[];
  if (name === undefined) return;
  if (name === "sleep" && numeric(args[0]) !== undefined) {
    add(
      n,
      RULE.sleep,
      `fixed sleep of ${numeric(args[0])} ms; wait for the condition (waitFor) instead`,
    );
  }
  if (BOOT_CALL.has(name)) {
    state.boots += 1;
    const line = parsed.lineOf(n.start);
    recordAppEvidence(state, line);
    if (state.boots === 2) state.secondBootLine = line;
  } else if (bootSymbols.has(name)) {
    recordAppEvidence(state, parsed.lineOf(n.start));
  }
  if (TEST_CALL.has(name)) state.tests += 1;
  if (TIMEOUT_CALL.has(name)) checkTimeoutCall(name, args, n, add);
}

/** Reports the problems of one parsed test file, per-file rules last. */
function analyze(parsed: ParsedFile, file: string, bootSymbols: Set<string>): Finding[] {
  const out: Finding[] = [];
  const add = (at: Node, rule: string, message: string) =>
    out.push({ file, line: parsed.lineOf(at.start), rule, message });
  const state: AnalyzeState = { tests: 0, boots: 0 };

  for (const ref of collectImports(parsed.program)) {
    if (!APP_IMPORT.test(ref.spec)) continue;
    recordAppEvidence(state, parsed.lineOf(ref.start));
  }

  walk(parsed.program, (n) => {
    if (n.type === "CallExpression") {
      analyzeCall(n, parsed, bootSymbols, state, add);
      return;
    }
    if (n.type === "NewExpression" && callName(n.callee) === "Promise") {
      const delay = fixedSetTimeout((n.arguments as unknown[])[0]);
      if (delay !== undefined) {
        add(
          n,
          RULE.setTimeout,
          `new Promise(…) waiting on a fixed setTimeout of ${delay} ms; wait for the condition instead`,
        );
      }
    }
  });

  if (state.appEvidence !== undefined && state.tests <= SMALL_APP_TESTS) {
    out.push({
      file,
      line: state.appEvidence,
      rule: RULE.smallApp,
      message: `boots the kernel app with only ${state.tests} it/test call(s) (at most ${SMALL_APP_TESTS}); merge it into a larger test file`,
    });
  }
  if (state.secondBootLine !== undefined) {
    out.push({
      file,
      line: state.secondBootLine,
      rule: RULE.doubleBoot,
      message: `boots the kernel ${state.boots} times (buildKernel/startKernel); boot it once and share it`,
    });
  }
  return out;
}

/** The repo-relative path of a file, always with forward slashes. */
const repoPath = (root: string, file: string): string => relative(root, file).split(sep).join("/");

/** Every kernel test file in the tree, repo-relative and sorted. */
function allTestFiles(root: string): string[] {
  return listSourceFiles(join(root, KERNEL_TEST_DIR))
    .map((s) => repoPath(root, s.file))
    .filter((p) => TEST_FILE.test(p))
    .sort();
}

/** One grandfather entry: the repo-relative test path and why it still violates. */
export interface BaselineEntry {
  path: string;
  reason: string;
}

/** The grandfather list: a checked-in `{ "files": { "<path>": "<reason>" } }` object. */
export function readBaseline(root: string): BaselineEntry[] {
  const file = join(root, PORTFOLIO_BASELINE_FILE);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { files?: unknown };
  const files = parsed.files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) return [];
  return Object.entries(files).map(([path, reason]) => ({
    path,
    reason: typeof reason === "string" ? reason.trim() : "",
  }));
}

/**
 * The kernel test files `base...HEAD` changes, repo-relative; undefined when `base` does not
 * resolve (a non-merge checkout, e.g. a push to `main`), the caller then skips the check.
 */
export function changedTestFiles(cwd: string, base: string): Set<string> | undefined {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], {
      cwd,
      stdio: "pipe",
    });
  } catch {
    return undefined;
  }
  const out = execFileSync(
    "git",
    ["diff", "--name-only", "--no-ext-diff", "--relative", `${base}...HEAD`],
    { cwd, encoding: "utf8" },
  );
  return new Set(
    out
      .split("\n")
      .map((line) => line.trim())
      .filter((p) => p.startsWith(`${KERNEL_TEST_DIR}/`) && TEST_FILE.test(p)),
  );
}

/** One finding per problem in the test files, in path order. */
function checkFiles(root: string, paths: string[], bootSymbols: Set<string>): Finding[] {
  const out: Finding[] = [];
  const containers = new Set(
    (readList(root, CONTAINER_LIST)?.entries ?? []).map((entry) => `${KERNEL_TEST_DIR}/${entry}`),
  );
  for (const path of paths) {
    const file = join(root, path);
    const parsed = parseFile(file);
    if (isParseError(parsed)) {
      out.push(parsed);
      continue;
    }
    out.push(
      ...analyze(parsed, file, bootSymbols).filter(
        (finding) => finding.rule !== RULE.doubleBoot || !containers.has(path),
      ),
    );
  }
  return out;
}

/** The `NNNN` line of one JSON string entry, searching from `fromLine` (1-based). */
function entryLine(lines: string[], entry: string, fromLine: number): number {
  const needle = JSON.stringify(entry);
  for (let i = Math.max(0, fromLine - 1); i < lines.length; i += 1) {
    if (lines[i]?.includes(needle)) return i + 1;
  }
  return fromLine;
}

/** A list file's entries, or empty when the list does not exist. */
function readList(
  root: string,
  name: string,
  dir = KERNEL_TEST_DIR,
): { file: string; lines: string[]; entries: string[] } | undefined {
  const file = join(root, dir, name);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  const parsed = JSON.parse(text) as unknown;
  const entries = Array.isArray(parsed)
    ? parsed.filter((e): e is string => typeof e === "string")
    : [];
  return { file, lines: text.split("\n"), entries };
}

/** The list rules: no path listed twice, and every listed path exists. */
function checkLists(root: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Map<string, { file: string; line: number }>();
  const missing = new Set<string>();
  for (const name of [UNIT_LIST, CONTAINER_LIST]) {
    const list = readList(root, name);
    if (list === undefined) continue;
    let line = 1;
    for (const entry of list.entries) {
      line = entryLine(list.lines, entry, line);
      const previous = seen.get(entry);
      if (previous !== undefined) {
        out.push({
          file: list.file,
          line,
          rule: RULE.overlap,
          message: `"${entry}" is listed twice (first at ${repoPath(root, previous.file)}:${previous.line})`,
        });
      } else {
        seen.set(entry, { file: list.file, line });
      }
      if (!existsSync(join(root, KERNEL_TEST_DIR, entry)) && !missing.has(entry)) {
        missing.add(entry);
        out.push({
          file: list.file,
          line,
          rule: RULE.missing,
          message: `"${entry}" is listed but ${KERNEL_TEST_DIR}/${entry} does not exist`,
        });
      }
    }
  }
  return [...out, ...CATEGORY_LISTS.flatMap((c) => checkCategoryList(root, c))];
}

/** A package's test files (fixtures excluded), repo-relative. */
function packageTestFiles(root: string, dir: string): string[] {
  const base = join(root, dir);
  if (!existsSync(base)) return [];
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== "fixtures" && entry.name !== "node_modules") walk(join(at, entry.name));
      } else if (TEST_FILE.test(entry.name)) {
        out.push(repoPath(root, join(at, entry.name)));
      }
    }
  };
  walk(base);
  return out.sort();
}

/**
 * A package's checked-in category list that `vitest.config.ts` reads for its own project: no
 * overlap, no missing file, and no unlisted test file that carries one of the category's markers.
 */
interface CategoryList {
  dir: string;
  list: string;
  markers: readonly string[];
  rule: string;
  what: string;
  project: string;
}
const CATEGORY_LISTS: readonly CategoryList[] = [
  {
    dir: TESTING_TEST_DIR,
    list: CONTAINER_LIST,
    markers: [CONTAINER_MARKER],
    rule: RULE.unlisted,
    what: "starts a device container",
    project: "testing-container",
  },
  {
    dir: DEVICE_TEST_DIR,
    list: DEVICE_OS_LIST,
    markers: DEVICE_OS_MARKERS,
    rule: RULE.osUnlisted,
    what: "drives the real OS (a real worker, executor, helper, environment probe or pack)",
    project: "device-os",
  },
];

function checkCategoryList(root: string, category: CategoryList): Finding[] {
  const out: Finding[] = [];
  const list = readList(root, category.list, category.dir);
  const listed = new Set<string>();
  if (list !== undefined) {
    const seen = new Map<string, number>();
    let line = 0;
    for (const entry of list.entries) {
      line = entryLine(list.lines, entry, line + 1);
      const previous = seen.get(entry);
      if (previous !== undefined) {
        out.push({
          file: list.file,
          line,
          rule: RULE.overlap,
          message: `"${entry}" is listed twice (first at ${repoPath(root, list.file)}:${previous})`,
        });
        continue;
      }
      seen.set(entry, line);
      listed.add(`${category.dir}/${entry}`);
      if (!existsSync(join(root, category.dir, entry))) {
        out.push({
          file: list.file,
          line,
          rule: RULE.missing,
          message: `"${entry}" is listed but ${category.dir}/${entry} does not exist`,
        });
      }
    }
  }
  for (const path of packageTestFiles(root, category.dir)) {
    if (listed.has(path)) continue;
    const lines = readFileSync(join(root, path), "utf8").split("\n");
    const index = lines.findIndex((text) => category.markers.some((m) => text.includes(m)));
    if (index < 0) continue;
    out.push({
      file: join(root, path),
      line: index + 1,
      rule: category.rule,
      message: `${category.what} but is not listed in ${category.dir}/${category.list}; add it so the ${category.project} project runs it`,
    });
  }
  return out;
}

export interface TestPortfolioOptions {
  root: string;
  /** The grandfather list; defaults to {@link PORTFOLIO_BASELINE_FILE} under `root`. */
  baseline?: BaselineEntry[];
  /** Repo-relative files to scan (diff mode); absent scans the whole tree. */
  changed?: Set<string>;
}

/**
 * One scan of the tree: `raw` is every file-level violation before the grandfather list skips a
 * file (the list-is-not-vacuous measure), `findings` is what {@link checkTestPortfolio} returns
 * (those that survive the list, plus the baseline and list-file rules).
 */
export interface TestPortfolioScan {
  raw: Finding[];
  findings: Finding[];
}

/** Scans the tree once and reports both the raw violations and the surviving findings. */
export function inspectTestPortfolio({
  root,
  baseline,
  changed,
}: TestPortfolioOptions): TestPortfolioScan {
  const entries = baseline ?? readBaseline(root);
  // Only a justified entry grants the file-level skip; an unjustified one is itself a finding.
  const skipped = new Set(entries.filter((e) => e.reason !== "").map((e) => e.path));
  const paths =
    changed === undefined
      ? allTestFiles(root)
      : [...changed]
          .filter((p) => p.startsWith(`${KERNEL_TEST_DIR}/`) && TEST_FILE.test(p))
          .filter((p) => existsSync(join(root, p)))
          .sort();
  const scanned = new Set(paths);
  const findings = checkFiles(root, paths, bootingSymbols(root));

  // Count findings per file so the baseline rules can tell a justified entry from a stale one.
  const perFile = new Map<string, number>();
  const out: Finding[] = [];
  for (const finding of findings) {
    const path = repoPath(root, finding.file);
    perFile.set(path, (perFile.get(path) ?? 0) + 1);
    if (!skipped.has(path)) out.push(finding);
  }

  const baselineFile = join(root, PORTFOLIO_BASELINE_FILE);
  const lines = existsSync(baselineFile) ? readFileSync(baselineFile, "utf8").split("\n") : [];
  let line = 1;
  for (const entry of entries) {
    line = entryLine(lines, entry.path, line);
    if (entry.reason === "") {
      out.push({
        file: baselineFile,
        line,
        rule: RULE.unjustified,
        message: `"${entry.path}" is grandfathered without a reason; say why it stays or run its T1/T2 batch`,
      });
    }
    const fileExists = existsSync(join(root, entry.path));
    if (entry.reason !== "" && REMOVED_CLAIM.test(entry.reason) && fileExists) {
      out.push({
        file: baselineFile,
        line,
        rule: RULE.removedClaim,
        message: `"${entry.path}" says it was removed, but the file still exists; drop the entry or rewrite the reason`,
      });
    }
    // In diff mode only a changed file can be judged stale; a full run judges every entry.
    const judgeable = changed === undefined || scanned.has(entry.path);
    if (judgeable && (perFile.get(entry.path) ?? 0) === 0) {
      out.push({
        file: baselineFile,
        line,
        rule: RULE.stale,
        message: `"${entry.path}" is grandfathered but no longer violates; remove it`,
      });
    }
  }

  return { raw: findings, findings: [...out, ...checkLists(root)] };
}

/** The problems that survive the grandfather list, plus the baseline and list-file rules. */
export function checkTestPortfolio(options: TestPortfolioOptions): Finding[] {
  return inspectTestPortfolio(options).findings;
}

/**
 * The T1 candidate list: every problem in the kernel test files under `area` (a path under
 * `packages/kernel/test`, a repo-relative path, or an absolute one), ignoring the grandfather
 * list. The small app-booting files come first. One `<repo-relative path>\t<rule>` line per
 * problem; for humans, so it never fails.
 */
function resolveCandidateDir(root: string, area: string): string {
  if (isAbsolute(area)) return area;
  if (area === KERNEL_TEST_DIR || area.startsWith(`${KERNEL_TEST_DIR}/`)) return join(root, area);
  return join(root, KERNEL_TEST_DIR, area);
}

export function listCandidates(root: string, area: string): string[] {
  const dir = resolveCandidateDir(root, area);
  const files = listSourceFiles(dir)
    .map((s) => repoPath(root, s.file))
    .filter((p) => TEST_FILE.test(p))
    .sort();
  const findings: Finding[] = [];
  const bootSymbols = bootingSymbols(root);
  for (const path of files) {
    const file = join(root, path);
    const parsed = parseFile(file);
    if (isParseError(parsed)) {
      findings.push(parsed);
      continue;
    }
    findings.push(...analyze(parsed, file, bootSymbols));
  }
  const small = findings.filter((f) => f.rule === RULE.smallApp);
  const rest = findings.filter((f) => f.rule !== RULE.smallApp);
  return [...small, ...rest].map((f) => `${repoPath(root, f.file)}\t${f.rule}`);
}
