import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { changedFiles } from "./changed-files.ts";

/**
 * Chooses the tests `pnpm verify --fast` runs for a diff: the tests that load a changed file, found
 * by following imports backwards, plus the tests no import can tell about, because they or their
 * helpers read files or start processes ({@link READS_FILES}; every `tools/*` test reads across the
 * repository). Anything it cannot place runs everything. It errs towards running too much, and CI
 * runs every affected package's tests anyway.
 *
 * vitest's own `--changed` is not used: it skipped a test that loads the changed file through a
 * Next route folder (`[itemId]/page.tsx` -> `./view`).
 *
 * Erasable TypeScript only, like verify-cli.ts: plain `node` runs it.
 */

/** The vitest projects of the fast check: no container and no database. */
export const FAST_TEST_PROJECTS = ["kernel-unit", "tools", "design", "plugin-client", "web"];

/** The project whose tests always run. */
const ALWAYS_PROJECT = "tools";

export interface TestProject {
  name: string;
  include: string[];
  exclude: string[];
  setupFiles: string[];
}

export interface TestSelection {
  /** The test files to run, sorted; null runs every fast test. */
  files: string[] | null;
  /** How many fast tests there are (0 when they were not counted). */
  total: number;
  reason: string;
}

const CODE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const WORKSPACE_FILE = /^(?:packages|apps|plugins|tools)\/[^/]+\//;
const TEST_TREE = /\/(?:test|e2e|visual|reference|compare|fixtures)\//;

/** Files that can change any test: shared configuration, dependencies and the test kit. */
const RUN_ALL = [
  /^(?:pnpm-lock|pnpm-workspace)\.yaml$/,
  /^vitest\.config\.[^/]+$/,
  /(?:^|\/)package\.json$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /^patches\//,
  /^packages\/testing\//,
];

/** Files no module loads: only tests that read files (which always run) can depend on them. */
const ONLY_READ = [
  /\.md$/,
  /^(?:docs|docker|\.changeset|\.agents|\.claude|\.github|\.githooks)\//,
  /^(?:\.gitignore|biome\.json|LICENSE|NOTICE)$/,
  // the lists that place tests in projects: a test added to one is itself a changed file
  /^packages\/[^/]+\/test\/[a-z]+-tests\.json$/,
];

/**
 * Test helpers that import modules by a computed path, and the files they can load: the web tests
 * open a route, and the helper imports its page.
 */
export const COMPUTED_IMPORTS: Readonly<Record<string, RegExp>> = {
  "apps/web/test/support/query.tsx": /^apps\/web\/src\/app\/.*\/page\.tsx$/,
};

/** Signs that a file depends on more than its imports (the last one: an `import()` of a variable). */
const READS_FILES =
  /\b(?:readFile|readFileSync|readdir|readdirSync|globSync|opendir|execFile|execFileSync|execSync|spawn|spawnSync|fork)\s*\(|import\.meta\.(?:url|glob|dirname|filename)|process\.cwd\(|\bimport\(\s*(?:\/\*[^*]*\*\/\s*)?[^"'`)\s/]/;

const TYPE_ONLY =
  /^\s*(?:import|export)\s+type\s+(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+)\s+from\s*["'][^"']+["']/gm;
/**
 * Any string that looks like a path to a module: imports, `import()`, `vi.mock()`, `new URL()`. A
 * string that only looks like one adds a test, never drops one.
 */
const SPECIFIER = /["'`](\.{1,2}(?:\/[^"'`\s]*)?|@\/[^"'`\s]+|@capybara-hq\/[^"'`\s]+)["'`]/g;

type Exports = string | null | { [key: string]: Exports };
interface WorkspaceExports {
  name: string;
  dir: string;
  exports: Exports | undefined;
}

/** The file an `exports` entry points to in the source tree. */
function sourceTarget(entry: Exports | undefined): string | null {
  if (typeof entry === "string") return entry;
  if (entry === null || entry === undefined) return null;
  return (
    sourceTarget(entry["@capybara-hq/source"]) ??
    sourceTarget(entry.import) ??
    sourceTarget(entry.default)
  );
}

function exportTarget(exports: Exports | undefined, subpath: string): string | null {
  if (exports === null || exports === undefined) return null;
  if (typeof exports === "string") return subpath === "." ? exports : null;
  if (!Object.keys(exports).some((k) => k.startsWith("."))) {
    return subpath === "." ? sourceTarget(exports) : null;
  }
  const exact = sourceTarget(exports[subpath]);
  if (exact !== null) return exact;
  for (const [key, entry] of Object.entries(exports)) {
    const [head, tail] = key.split("*");
    if (head === undefined || tail === undefined) continue;
    if (!subpath.startsWith(head) || !subpath.endsWith(tail)) continue;
    const star = subpath.slice(head.length, subpath.length - tail.length);
    return sourceTarget(entry)?.replaceAll("*", star) ?? null;
  }
  return null;
}

/** Resolves module specifiers to repository files, as vitest does with the source condition. */
class Resolver {
  private readonly files: ReadonlySet<string>;
  private readonly packages: WorkspaceExports[];

  constructor(root: string, files: ReadonlySet<string>) {
    this.files = files;
    this.packages = [...files]
      .filter((f) => /^(?:packages|apps|plugins|tools)\/[^/]+\/package\.json$/.test(f))
      .map((f) => {
        const pkg = JSON.parse(readFileSync(join(root, f), "utf8")) as WorkspaceExports;
        return { name: pkg.name, dir: posix.dirname(f), exports: pkg.exports };
      });
  }

  resolve(from: string, spec: string): string | null {
    if (spec.startsWith(".")) return this.file(posix.join(posix.dirname(from), spec));
    if (spec.startsWith("@/")) {
      const dir = from.split("/").slice(0, 2).join("/");
      return this.file(`${dir}/src/${spec.slice(2)}`);
    }
    const pkg = this.packages.find((p) => spec === p.name || spec.startsWith(`${p.name}/`));
    if (pkg === undefined) return null;
    const target = exportTarget(pkg.exports, `.${spec.slice(pkg.name.length)}`);
    return target === null ? null : this.file(posix.join(pkg.dir, target));
  }

  private file(path: string): string | null {
    const base = path.replace(/\/$/, "");
    const stem = base.replace(/\.([cm]?)jsx?$/, "");
    const candidates = [
      base,
      ...[".ts", ".tsx", ".mts", ".cts"].map((ext) => stem + ext),
      ...[".ts", ".tsx", ".js", ".mjs", ".json"].map((ext) => base + ext),
      `${base}/index.ts`,
      `${base}/index.tsx`,
    ];
    return candidates.find((c) => this.files.has(c)) ?? null;
  }
}

interface Graph {
  imports: Map<string, string[]>;
  importers: Map<string, string[]>;
  /** Files that read other files or start processes ({@link READS_FILES}). */
  readers: Set<string>;
}

function buildGraph(root: string, files: readonly string[]): Graph {
  const resolver = new Resolver(root, new Set(files));
  const graph: Graph = { imports: new Map(), importers: new Map(), readers: new Set() };
  for (const file of files) {
    if (!CODE.test(file) || !WORKSPACE_FILE.test(file)) continue;
    const text = readFileSync(join(root, file), "utf8");
    const computed = COMPUTED_IMPORTS[file];
    if (computed === undefined && READS_FILES.test(text)) graph.readers.add(file);
    const targets = new Set(computed && files.filter((f) => computed.test(f)));
    for (const [, spec] of text.replace(TYPE_ONLY, "").matchAll(SPECIFIER)) {
      const target = spec === undefined ? null : resolver.resolve(file, spec);
      if (target !== null && target !== file) targets.add(target);
    }
    graph.imports.set(file, [...targets]);
    for (const target of targets) {
      const importers = graph.importers.get(target);
      if (importers === undefined) graph.importers.set(target, [file]);
      else importers.push(file);
    }
  }
  return graph;
}

/** `start` and everything reachable from it. */
function reach(start: Iterable<string>, next: (file: string) => readonly string[]): Set<string> {
  const seen = new Set(start);
  // a Set iterates over what is added during the loop
  for (const file of seen) for (const n of next(file)) seen.add(n);
  return seen;
}

/** Whether a test, or a helper it loads from a test folder, reads files or starts processes. */
function testReadsFiles(test: string, graph: Graph): boolean {
  const helpers = reach([test], (f) =>
    (graph.imports.get(f) ?? []).filter((i) => TEST_TREE.test(i)),
  );
  return [...helpers].some((f) => graph.readers.has(f));
}

/** The files a change counts as in the import graph, or null when it can affect any test. */
function changeSeeds(file: string, graph: Graph): string[] | null {
  if (RUN_ALL.some((re) => re.test(file))) return null;
  if (ONLY_READ.some((re) => re.test(file))) return [];
  const pkg = WORKSPACE_FILE.exec(file)?.[0];
  if (pkg === undefined) return null;
  if (CODE.test(file) || graph.importers.has(file)) return [file];
  // Test data is read by tests themselves, and those always run.
  if (TEST_TREE.test(file)) return [];
  // Any other data file (a migration, an asset): the package's code that reads files may read it.
  return [...graph.readers].filter((f) => f.startsWith(pkg) && !TEST_TREE.test(f));
}

/** A matcher for globs and plain paths (kernel-unit lists hundreds, and compiling a glob is slow). */
function matcher(patterns: readonly string[]): (file: string) => boolean {
  const isGlob = (p: string) => /[*?{[]/.test(p);
  const paths = new Set(patterns.filter((p) => !isGlob(p)));
  const globs = patterns.filter(isGlob);
  return (file) => paths.has(file) || globs.some((g) => matchesGlob(file, g));
}

/** The project of every test file among `files`. */
function testProjects(files: readonly string[], projects: readonly TestProject[]) {
  const matchers = projects.map((project) => ({
    project,
    included: matcher(project.include),
    excluded: matcher(project.exclude),
  }));
  const projectOf = new Map<string, TestProject>();
  for (const file of files) {
    if (!/\.test\.tsx?$/.test(file)) continue;
    const found = matchers.find((m) => m.included(file) && !m.excluded(file));
    if (found !== undefined) projectOf.set(file, found.project);
  }
  return projectOf;
}

/** Chooses the tests for `changed` among `files`, the files of the working tree. */
export function selectRelatedTests(opts: {
  root: string;
  files: readonly string[];
  changed: readonly string[];
  projects: readonly TestProject[];
}): TestSelection {
  const { root, files, changed, projects } = opts;
  const projectOf = testProjects(files, projects);
  const total = projectOf.size;
  const graph = buildGraph(root, files);
  const seeds: string[] = [];
  for (const file of changed) {
    const found = changeSeeds(file, graph);
    if (found === null) return { files: null, total, reason: `${file} can affect any test` };
    seeds.push(...found);
  }
  const affected = reach(seeds, (f) => graph.importers.get(f) ?? []);
  const selected = [...projectOf].filter(
    ([file, project]) =>
      affected.has(file) ||
      project.name === ALWAYS_PROJECT ||
      project.setupFiles.some((s) => affected.has(s)) ||
      testReadsFiles(file, graph),
  );
  const related = selected.filter(([file]) => affected.has(file)).length;
  return {
    files: selected.map(([file]) => file).sort(),
    total,
    reason: `${related} load a changed file; the others always run or share a changed setup file`,
  };
}

/**
 * The fast projects as the repository's vitest config defines them. A plain `node` child loads the
 * config: inside tsx, which runs `pnpm verify`, a synchronous `require` of it fails.
 */
export function fastTestProjects(root: string): TestProject[] {
  const url = pathToFileURL(join(root, "vitest.config.ts")).href;
  const script = `const { default: c } = await import(${JSON.stringify(url)});
    console.log(JSON.stringify(c.test.projects.map(({ test: t }) =>
      ({ name: t.name, include: t.include, exclude: t.exclude, setupFiles: t.setupFiles }))));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`cannot read vitest.config.ts: ${r.stderr.trim()}`);
  const configured = JSON.parse(r.stdout) as (Partial<TestProject> & { name: string })[];
  return FAST_TEST_PROJECTS.map((name) => {
    const found = configured.find((p) => p.name === name);
    if (found?.include === undefined) throw new Error(`vitest.config.ts has no project ${name}`);
    return {
      name,
      include: found.include,
      exclude: found.exclude ?? [],
      setupFiles: found.setupFiles ?? [],
    };
  });
}

/** The files of the working tree: tracked and new ones, without deleted and ignored ones. */
function workingTreeFiles(root: string): string[] {
  const args = ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return [...new Set(r.stdout.split("\0"))].filter((f) => f !== "" && existsSync(join(root, f)));
}

/**
 * The tests for the diff since `mergeBase` (committed, staged, unstaged and new files). Without a
 * base, or when anything goes wrong, every fast test runs.
 */
export function selectFastTests(root: string, mergeBase: string | null): TestSelection {
  if (mergeBase === null) return { files: null, total: 0, reason: "no base to compare with" };
  try {
    return selectRelatedTests({
      root,
      files: workingTreeFiles(root),
      changed: changedFiles(root, mergeBase),
      projects: fastTestProjects(root),
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { files: null, total: 0, reason: `could not select tests: ${detail}` };
  }
}
