/**
 * Decides what the CI workflow runs on a pull request, from the list of changed files.
 *
 * Pushes to main always run everything (`planAll`). On a PR:
 * - docs-only diffs run nothing heavy (the old docs-only fast path);
 * - "run everything" triggers (root config, lockfile, `.github/**` except the files no test reads,
 *   `packages/testing/**`, files that belong to no workspace package) run everything;
 * - otherwise tests run for the changed workspace packages, everything that depends on them
 *   (all dependency kinds, transitively), and every package whose tests load an affected plugin by
 *   path (tools/ci/test-plugins.json, kept honest by `pnpm check`); web / visual / e2e / docker run
 *   when an input package changes (visual also reads reference sources), the device OS jobs when the
 *   device or the SDK's device files changed.
 *
 * Erasable TypeScript only (no enums, no parameter properties): CI runs this file with plain
 * `node`, before any `pnpm install`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface WorkspacePackage {
  /** Directory relative to the repo root, e.g. `packages/kernel`. */
  dir: string;
  name: string;
  /** Names of the workspace packages it depends on (any dependency kind). */
  deps: string[];
  /** Has a `test/` directory, i.e. vitest picks up files under it. */
  hasTests: boolean;
}

export interface Workspace {
  packages: WorkspacePackage[];
  /**
   * Test root (`<package dir>/test` or `apps/web/e2e`) -> plugin directory names (`plugins/<name>`) its
   * tests load by path without declaring them as dependencies. From tools/ci/test-plugins.json.
   */
  testPlugins: Record<string, string[]>;
}

export interface Plan {
  /** Why this plan: shown in the job log. */
  reason: string;
  /** Run the whole suite (no path filter). */
  all: boolean;
  /** Package directories whose vitest tests run (empty when `all` or when no test runs). */
  testDirs: string[];
  test: boolean;
  /** Number of vitest shards. */
  shards: number;
  web: boolean;
  visual: boolean;
  e2e: boolean;
  /**
   * Run both Docker jobs: `docker` (build the amd64 images, smoke-test Compose) and `docker-tests`
   * (the personal launcher and storage, the Docker device transport).
   */
  docker: boolean;
  /**
   * Run the network half of check:bootstrap (`pnpm check:bootstrap --network`: npm entries against
   * the registry, the official marketplace commit, the device-docker plugin's copy of the socket
   * proxy config and the compose build contexts there). It needs GitHub and npm, so on a PR only
   * when one of its inputs changed ({@link BOOTSTRAP_NETWORK_INPUTS}: the pins, the check's own
   * code, its SDK and kernel readers; docker/ files run everything anyway);
   * always on main.
   */
  bootstrapNetwork: boolean;
  /**
   * Run the device's real OS sandbox tests on their own runners (`device-linux`: ubuntu-24.04 with
   * the sandbox's programs installed; `device-macos`: real Seatbelt), where a suite that would skip
   * because the sandbox is unavailable fails instead. By diff on PRs ({@link DEVICE_OS_INPUTS});
   * always on main.
   */
  deviceOs: boolean;
}

/**
 * Shard count for the full suite, or whenever the kernel tests (the bulk of the suite) run: more
 * shards cut wall clock as long as the per-shard setup (install, Testcontainers) stays small.
 */
export const FULL_SHARDS = 10;

/** Root files whose change can affect any test or build. */
const RUN_ALL_ROOT_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "biome.json",
]);
const RUN_ALL_ROOT_PATTERNS = [/^vitest\.config\.[^/]+$/, /^tsconfig[^/]*\.json$/];
/**
 * Directories whose change can affect any test: CI itself (this script with its test-plugins.json,
 * and `.github/` except the files `GITHUB_NO_TESTS` and `EXTRA_INPUTS` name), and the test kit
 * every package uses.
 */
const RUN_ALL_DIRS = [".github/", "tools/ci/", "packages/testing/"];

/**
 * Files under `.github/` that no test, build or check of a PR reads: they configure other
 * workflows (CLA, the issue gate, the pr-event recorder both listen to, the gate's merge-queue
 * report, the manual baseline and reference renders, the weekly Node bump) or review routing.
 * Other `.github/` files run everything unless mapped by `EXTRA_INPUTS` below.
 */
const GITHUB_NO_TESTS = new Set([
  ".github/CODEOWNERS",
  ".github/workflows/cla.yml",
  ".github/workflows/community.yml",
  ".github/workflows/pr-event.yml",
  ".github/workflows/node-bump.yml",
  ".github/workflows/merge-queue.yml",
  ".github/workflows/visual-update.yml",
  ".github/workflows/reference-update.yml",
]);

/**
 * Files outside any workspace package that tests or checks read, and the package whose tests read them.
 * When adding a test or check that reads such a file, add it here (otherwise it is either a doc and
 * ignored, or unknown and runs everything).
 */
const EXTRA_INPUTS: { match: (f: string) => boolean; dirs: string[] }[] = [
  // tools/release's workflow tests pin the release workflow's layout.
  { match: (f) => f === ".github/workflows/release.yml", dirs: ["tools/release"] },
  // tools/ci's workflow tests check the nightly and Engine guard triggers.
  { match: (f) => f === ".github/workflows/isolation-load.yml", dirs: ["tools/ci"] },
  // tools/worktree's tests execute the hooks directly.
  {
    match: (f) =>
      f.startsWith(".githooks/") || f.startsWith(".claude/hooks/") || f === ".claude/settings.json",
    dirs: ["tools/worktree"],
  },
  // check:config-docs compares it with the kernel config schema.
  { match: (f) => f === "docs/config.md", dirs: ["tools/checks"] },
  // gen:tokens renders packages/design's tokens.css / tokens.ts from it; check:tokens (tools/checks)
  // and packages/design's token tests read it.
  {
    match: (f) => f === "docs/design/tokens.json",
    dirs: ["tools/checks", "packages/design", "apps/web"],
  },
  // The design spec's size tables and state lists: packages/design's spec-tables test checks them
  // against tokens.json, and the visual job's fidelity spec (apps/web) measures /dev/ui with them.
  { match: (f) => f === "docs/design/spec.md", dirs: ["packages/design", "apps/web"] },
];

/**
 * Source files of one package that another package's tests read directly (not through an import),
 * so a change to them runs that package's tests as well; they add no build, visual, e2e or docker
 * input. apps/web's audit-action test (`apps/web/test/audit-actions.test.ts`) scans the kernel's
 * sources for the audit actions it writes and requires a web label for each, so a kernel change
 * that writes a new action fails there on the PR instead of on main.
 */
const CROSS_TEST_INPUTS: { match: (f: string) => boolean; dirs: string[] }[] = [
  { match: (f) => f.startsWith("packages/kernel/src/"), dirs: ["apps/web"] },
];

/**
 * tools/checks' tests read across the repo (every plugin, kernel migrations, web messages) in ways a
 * static scan can't follow, and they take seconds, so they join every PR that runs tests.
 */
const ALWAYS_WITH_TESTS = "tools/checks";

/**
 * The docker job builds the images from the CLI (kernel, plugin SDK) and the web app (design, see
 * {@link DOCKER_WEB_ROOT} for when a web change runs it); the
 * compose init downloads the bootstrap plugins pinned in packages/kernel/bootstrap.json at its first
 * start, and docker/test/compose-smoke.sh packs model-fake with packages/plugin-tools
 * (`pnpm pack-plugin`) and installs it into the running stack. Everything under docker/ (Dockerfiles, compose files, the
 * smoke script) and the root .dockerignore belong to no package, so they already run everything.
 */
const DOCKER_ROOTS = ["apps/capybara", "plugins/model-fake", "packages/plugin-tools"];

// The offline launcher fixture imports the manifest generator, which binds the workflow.
const PERSONAL_SMOKE_INPUTS = new Set([
  "tools/release/src/personal-manifest.ts",
  ".github/workflows/release.yml",
]);

/**
 * The web image's side of the docker job. A change to the web app's or the design system's sources
 * (and the tests and catalogs beside them) reaches the image only through `next build`, which the
 * web job already runs on the PR, so it skips the image build there (main still builds it after the
 * merge). Every other file of those packages (package.json, next.config.mjs, server.mjs, public/,
 * scripts/, …) can change how the image is assembled or started, and runs it.
 */
const DOCKER_WEB_ROOT = "apps/web";
const WEB_BUILD_ONLY =
  /^(src|test|e2e|visual|reference|compare|messages)\/|^playwright[^/]*\.config\.ts$/;

/** The CLI package: its tests run `capybara bootstrap` (on packed fakes). */
const CLI_DIR = "apps/capybara";

/**
 * The plugin packer (@capybara-hq/plugin-tools; the CLI tests pack fakes with it): the CLI does not
 * depend on it, so it is an explicit input of the CLI tests.
 */
const PACK_PLUGIN_DIR = "packages/plugin-tools";

/**
 * The bootstrap manifest. Its pins are downloaded by a kernel's bootstrap step: only the CLI tests,
 * e2e and docker install them (the kernel tests run on fakes), so a change to it runs those
 * explicitly (it also runs everything that depends on the kernel, whose package holds it).
 */
const BOOTSTRAP_MANIFEST = "packages/kernel/bootstrap.json";

/**
 * Inputs of the network half of check:bootstrap: the pins (packages/kernel/bootstrap.json), the
 * check's own code (tools/checks' bootstrap*.ts and its CLI), the npm fetcher it downloads with
 * (packages/plugin-tools/src/pack/npm.ts), the SDK's manifest parser, and the permission lint
 * each npm pin passes (bootstrap-permissions: plugin-tools' permission-review.ts and pin reading in
 * bootstrap/check.ts, the SDK permission catalog and parser, the kernel's permission set,
 * execution decision and isolated config rule, and the kernel readers it unpacks and reads a pin
 * with: packages/tgz.ts, catalog/plugin-package.ts, extensions/package.ts and
 * extensions/bootstrap-packages.ts), and the Compose quickstart's review preseed it recomputes
 * (bootstrap-preseed: the kernel's permission view, bootstrap review, review hash and revision
 * approvals). Its other inputs are
 * core's socket proxy config (docker/sandbox-proxy/**, compared with the device-docker plugin's
 * copy, bootstrap-haproxy) and the compose files (their git build contexts, bootstrap-compose-ref):
 * docker/ belongs to no package, so those already run everything (planAll), the network check
 * included, and need no entry here.
 */
const BOOTSTRAP_NETWORK_INPUTS: ((f: string) => boolean)[] = [
  (f) => f === BOOTSTRAP_MANIFEST,
  (f) => /^tools\/checks\/src\/bootstrap[^/]*\.ts$/.test(f),
  (f) => f === "tools/checks/src/cli/bootstrap.ts",
  (f) => f === "packages/plugin-tools/src/pack/npm.ts",
  (f) =>
    /^packages\/kernel\/src\/packages\/(official-publisher\.ts|provenance\.ts|sigstore-trusted-root\.json|npm-publish-keys\.json)$/.test(
      f,
    ),
  (f) => f === "packages/plugin-sdk/src/bootstrap.ts",
  (f) =>
    f === "packages/plugin-tools/src/check/permission-review.ts" ||
    f === "packages/plugin-tools/src/bootstrap/check.ts",
  (f) => /^packages\/plugin-sdk\/src\/(permission-catalog|permissions)\.ts$/.test(f),
  (f) =>
    /^packages\/kernel\/src\/extensions\/(execution-realm|permission-set|permission-view|isolated\/admission|package|bootstrap-packages|bootstrap-review|review-hash|revision-approvals)\.ts$/.test(
      f,
    ) || f.startsWith("packages/kernel/src/extensions/bootstrap-review/"),
  (f) =>
    f === "packages/kernel/src/packages/tgz.ts" ||
    f === "packages/kernel/src/catalog/plugin-package.ts",
];
const isBootstrapNetworkInput = (f: string) => BOOTSTRAP_NETWORK_INPUTS.some((m) => m(f.trim()));

/**
 * Inputs of the device's real OS sandbox jobs: the device package itself (but its Markdown), and the plugin SDK's
 * device files it builds its rules and protocol from (`device-*.ts`, `dial-in.ts`,
 * `network-classes.ts`, `canonical-host.ts`, `service-network.ts`, `service-network-access.ts`,
 * `sandbox-*.ts`). The sandbox runtime's patch
 * (`patches/@anthropic-ai__sandbox-runtime*`) and the CI files belong to no package, so they
 * already run everything (planAll), these jobs included, and need no entry here.
 */
const DEVICE_OS_INPUTS: ((f: string) => boolean)[] = [
  (f) => f.startsWith("packages/device/") && !f.endsWith(".md"),
  (f) =>
    /^packages\/plugin-sdk\/src\/(device-[^/]*|dial-in|network-classes|canonical-host|service-network(-access)?|sandbox-[^/]*)\.ts$/.test(
      f,
    ),
];
const isDeviceOsInput = (f: string) => DEVICE_OS_INPUTS.some((m) => m(f.trim()));

/** Docs: no test, build or check reads them. Same rules as the former code-changed.sh. */
function isDoc(f: string): boolean {
  if (GITHUB_NO_TESTS.has(f)) return true;
  if (f.startsWith("docs/")) return true;
  if (f === ".gitignore") return true;
  if (f.startsWith(".claude/") || f.startsWith(".agents/")) return true;
  return f.endsWith(".md");
}

function isRunAll(f: string): boolean {
  if (GITHUB_NO_TESTS.has(f) || EXTRA_INPUTS.some((e) => e.match(f))) return false;
  if (RUN_ALL_ROOT_FILES.has(f)) return true;
  if (RUN_ALL_ROOT_PATTERNS.some((re) => re.test(f))) return true;
  return RUN_ALL_DIRS.some((d) => f.startsWith(d));
}

export function planAll(reason: string): Plan {
  return {
    reason,
    all: true,
    testDirs: [],
    test: true,
    shards: FULL_SHARDS,
    web: true,
    visual: true,
    e2e: true,
    docker: true,
    bootstrapNetwork: true,
    deviceOs: true,
  };
}

function planNone(reason: string): Plan {
  return {
    reason,
    all: false,
    testDirs: [],
    test: false,
    shards: 1,
    web: false,
    visual: false,
    e2e: false,
    docker: false,
    bootstrapNetwork: false,
    deviceOs: false,
  };
}

/** Tests that read the released version numbers: the custom checks', the release tools', the SDK's. */
const VERSION_TEST_DIRS = ["packages/plugin-sdk", "tools/checks", "tools/release"];

/**
 * The plan of a Version Packages PR that changes only version numbers (`versionOnlyProblem` in
 * version-pr.ts) on a base whose own CI run on main succeeded: the `ci` job, the images and Compose
 * with the new versions, the bootstrap pins against npm, and the tests that read versions. The rest
 * just ran on the same code on main and runs there again after the merge.
 */
export function planVersionPr(files: string[]): Plan {
  return {
    ...planNone("version-only release PR on a green main"),
    testDirs: VERSION_TEST_DIRS,
    test: true,
    docker: true,
    bootstrapNetwork: true,
    deviceOs: files.some(isDeviceOsInput),
  };
}

/** The workspace package a file belongs to (longest matching directory), if any. */
function owningPackage(f: string, ws: Workspace): WorkspacePackage | undefined {
  let best: WorkspacePackage | undefined;
  for (const p of ws.packages) {
    if (f.startsWith(`${p.dir}/`) && (best === undefined || p.dir.length > best.dir.length))
      best = p;
  }
  return best;
}

/**
 * Whether a file of the web image's packages (apps/web and what it depends on) changed outside what
 * only `next build` reads ({@link WEB_BUILD_ONLY}). Files mapped through EXTRA_INPUTS (the design
 * spec and tokens) are build inputs too and own no package here, so they never count.
 */
function webImageChanged(files: string[], ws: Workspace, depsOf: (dir: string) => string[]) {
  const webDirs = closure([DOCKER_WEB_ROOT], depsOf);
  return files.some((f) => {
    const p = owningPackage(f.trim(), ws);
    return (
      p !== undefined &&
      webDirs.has(p.dir) &&
      !WEB_BUILD_ONLY.test(f.trim().slice(p.dir.length + 1))
    );
  });
}

/** `start` plus everything reachable through `next`. */
function closure(start: Iterable<string>, next: (dir: string) => string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  for (let d = queue.pop(); d !== undefined; d = queue.pop()) {
    if (seen.has(d)) continue;
    seen.add(d);
    queue.push(...next(d));
  }
  return seen;
}

function collectChangedPackages(files: string[], ws: Workspace): Set<string> | Plan {
  const changed = new Set<string>();
  for (const f of files.map((x) => x.trim()).filter((x) => x !== "")) {
    if (isRunAll(f)) return planAll(`run-everything trigger changed: ${f}`);
    const extra = EXTRA_INPUTS.find((e) => e.match(f));
    if (extra !== undefined) {
      for (const d of extra.dirs) changed.add(d);
      continue;
    }
    const pkg = owningPackage(f, ws);
    if (pkg !== undefined) {
      changed.add(pkg.dir);
      continue;
    }
    if (isDoc(f)) continue;
    return planAll(`file outside any workspace package: ${f}`);
  }
  return changed;
}

function buildWorkspaceGraph(ws: Workspace) {
  const byName = new Map(ws.packages.map((p) => [p.name, p]));
  const byDir = new Map(ws.packages.map((p) => [p.dir, p]));
  const dependents = new Map<string, string[]>();
  for (const p of ws.packages) {
    for (const dep of p.deps) {
      const d = byName.get(dep);
      if (d !== undefined) dependents.set(d.dir, [...(dependents.get(d.dir) ?? []), p.dir]);
    }
  }
  const depsOf = (dir: string): string[] =>
    (byDir.get(dir)?.deps ?? []).flatMap((n) => {
      const d = byName.get(n);
      return d === undefined ? [] : [d.dir];
    });
  return { byDir, dependents, depsOf };
}

function collectTestDirs(
  files: string[],
  ws: Workspace,
  affected: Set<string>,
  byDir: Map<string, WorkspacePackage>,
  manifestChanged: boolean,
): string[] {
  const tested = new Set(affected);
  for (const [root, plugins] of Object.entries(ws.testPlugins)) {
    if (!root.endsWith("/test")) continue;
    if (plugins.some((name) => affected.has(`plugins/${name}`))) tested.add(root.slice(0, -5));
  }
  for (const f of files) {
    for (const cross of CROSS_TEST_INPUTS) {
      if (cross.match(f.trim())) for (const d of cross.dirs) tested.add(d);
    }
  }
  if (manifestChanged || affected.has(PACK_PLUGIN_DIR)) tested.add(CLI_DIR);
  tested.add(ALWAYS_WITH_TESTS);
  return [...tested].filter((d) => byDir.get(d)?.hasTests === true).sort();
}

export function planFromFiles(files: string[], ws: Workspace): Plan {
  const changedOrPlan = collectChangedPackages(files, ws);
  if (!(changedOrPlan instanceof Set)) return changedOrPlan;
  const changed = changedOrPlan;
  // The visual job reads the live reference sources directly. Editing them alone needs
  // neither a second web build nor the full-stack e2e job.
  const referenceChanged = files.some((file) =>
    file.trim().startsWith("docs/design/reference/src/"),
  );
  if (changed.size === 0) {
    if (referenceChanged) return { ...planNone("design reference change"), visual: true };
    return planNone("docs-only change");
  }

  const { byDir, dependents, depsOf } = buildWorkspaceGraph(ws);
  // Tests: changed packages, their dependents, and packages whose tests load an affected plugin.
  const affected = closure(changed, (d) => dependents.get(d) ?? []);
  const manifestChanged = files.some((f) => f.trim() === BOOTSTRAP_MANIFEST);
  const testDirs = collectTestDirs(files, ws, affected, byDir, manifestChanged);

  // web / visual / e2e / docker: run when any package they are built from or load changed.
  const hits = (roots: string[]) => [...closure(roots, depsOf)].some((d) => changed.has(d));
  const e2ePlugins = (ws.testPlugins["apps/web/e2e"] ?? []).map((n) => `plugins/${n}`);
  const web = hits(["apps/web"]);

  return {
    reason: `changed packages: ${[...changed].sort().join(", ")}`,
    all: false,
    testDirs,
    test: testDirs.length > 0,
    shards: testDirs.includes("packages/kernel") ? FULL_SHARDS : 1,
    web,
    visual: web || referenceChanged,
    e2e: manifestChanged || hits(["apps/web", "apps/capybara", ...e2ePlugins]),
    docker:
      manifestChanged ||
      files.some((f) => PERSONAL_SMOKE_INPUTS.has(f.trim())) ||
      hits(DOCKER_ROOTS) ||
      webImageChanged(files, ws, depsOf),
    bootstrapNetwork: files.some(isBootstrapNetworkInput),
    deviceOs: files.some(isDeviceOsInput),
  };
}

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

function readPackageDeps(pkg: Record<string, unknown>): string[] {
  const deps = new Set<string>();
  for (const kind of DEP_FIELDS) {
    for (const n of Object.keys((pkg[kind] as Record<string, string> | undefined) ?? {})) {
      deps.add(n);
    }
  }
  return [...deps].sort();
}

function readWorkspaceBasePackages(root: string, base: string): WorkspacePackage[] {
  if (!existsSync(join(root, base))) return [];
  const found: WorkspacePackage[] = [];
  for (const e of readdirSync(join(root, base), { withFileTypes: true })) {
    const dir = `${base}/${e.name}`;
    const manifest = join(root, dir, "package.json");
    if (!e.isDirectory() || !existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
    found.push({
      dir,
      name: String(pkg.name),
      deps: readPackageDeps(pkg),
      hasTests: existsSync(join(root, dir, "test")),
    });
  }
  return found;
}

function loadTestPlugins(root: string): Record<string, string[]> {
  const raw = JSON.parse(readFileSync(join(root, "tools/ci/test-plugins.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const testPlugins: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("$")) continue;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
      throw new Error(`test-plugins.json: "${k}" must be an array of plugin names`);
    }
    testPlugins[k] = v;
  }
  return testPlugins;
}

/** Reads the workspace packages (pnpm-workspace.yaml `dir/*` globs) and test-plugins.json. */
export function loadWorkspace(root: string): Workspace {
  const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const block = /^packages:\n((?:[ \t]+-.*\n?)+)/m.exec(yaml);
  if (block?.[1] === undefined) throw new Error("pnpm-workspace.yaml: no packages list");
  const packages: WorkspacePackage[] = [];
  for (const line of block[1].split("\n").filter((l) => l.trim() !== "")) {
    const glob = /^\s+-\s+["']?([^"'\s]+)["']?\s*$/.exec(line)?.[1];
    const base = glob === undefined ? undefined : /^([\w.-]+)\/\*$/.exec(glob)?.[1];
    if (base === undefined) {
      throw new Error(`pnpm-workspace.yaml: unsupported entry ${line.trim()}`);
    }
    packages.push(...readWorkspaceBasePackages(root, base));
  }
  packages.sort((a, b) => a.dir.localeCompare(b.dir));
  return { packages, testPlugins: loadTestPlugins(root) };
}

/** GitHub Actions step outputs for a plan. */
export function toOutputs(plan: Plan): Record<string, string> {
  return {
    reason: plan.reason,
    test: String(plan.test),
    // Trailing slash: vitest filters are substring matches, and `plugins/foo` would also match
    // `plugins/foo-bar`. Empty = no filter = the whole suite.
    "test-dirs": plan.testDirs.map((d) => `${d}/`).join(" "),
    "test-shards": JSON.stringify(Array.from({ length: plan.shards }, (_, i) => i + 1)),
    "test-shard-total": String(plan.shards),
    web: String(plan.web),
    visual: String(plan.visual),
    e2e: String(plan.e2e),
    docker: String(plan.docker),
    "bootstrap-network": String(plan.bootstrapNetwork),
    "device-os": String(plan.deviceOs),
  };
}

/**
 * Whether and with which profile `.github/workflows/isolation-load.yml` runs (tools/ci/README.md,
 * "The isolation-load job"). Pushes to main, the nightly schedule and manual dispatches run the
 * full `ci` profile. A PR runs when it touches {@link ISOLATION_LOAD_INPUTS} or carries the
 * {@link FULL_LOAD_LABEL} label; it runs the short `smoke` profile, which checks correctness only,
 * unless it touches a performance path ({@link FULL_LOAD_INPUTS}) or carries the label. Budgets
 * measured on a shared CI runner are advisory, so a PR that cannot move them does not pay for the
 * full load. The workflow has no paths filter (GitHub would apply it to the label too): its `plan`
 * job asks this function.
 */
export type IsolationLoadTier = "smoke" | "full";

/** The PR label that asks for the full ci profile, on any PR. */
export const FULL_LOAD_LABEL = "full-load";

const ISOLATED = "packages/kernel/src/extensions/isolated";

/**
 * Files whose change can move the isolated host's latency, fairness or capacity (globs: `*` within
 * a path segment, `**` across segments): lane scheduling, limits and preparation, admission
 * (preflight slots, the Engine guard's node budget, demand hints, capacity overrides), cold
 * starts, the callback and PostgreSQL multiplexing, the fair queue, the principal cap, unary
 * pacing, loop saturation, the model lane, the RPC wire (frames, streams, request buses,
 * framing), the capacity presets, the kernel network stack, the load harness and its fixtures,
 * and the Engine guard's HAProxy front.
 */
export const FULL_LOAD_INPUTS: readonly string[] = [
  ...[
    "lanes",
    "lane-groups",
    "lane-limits",
    "lane-config",
    "callback-scheduler",
    "pg-multiplexer",
    "pg-upstream",
    "fair-queue",
    "principal-cap",
    "unary-pacing",
    "loop-saturation",
    "preflight-slots",
    "cold-start",
    "engine-admission",
    "node-budget",
    "demand",
    "model-lane",
    "rpc",
    "rpc-frame",
    "rpc-stream",
    "request-bus",
    "child-request-bus",
    "child-streams",
  ].map((name) => `${ISOLATED}/${name}.ts`),
  `${ISOLATED}/pg-multiplexer/**`,
  `${ISOLATED}/pg-upstream/**`,
  `${ISOLATED}/rpc/**`,
  `${ISOLATED}/capacity-overrides*.ts`,
  `${ISOLATED}/codecs/framing.ts`,
  "packages/kernel/src/config/capacity-presets.ts",
  "packages/kernel/src/net/**",
  "packages/kernel/src/ctx/net.ts",
  "packages/kernel/src/ctx/net/**",
  "packages/testing/src/isolation-load/**",
  "packages/testing/fixtures/extensions/isolation-load-*/**",
  "docker/extension-engine-proxy/**",
];

/**
 * Everything else a PR can touch that the workflow exercises: the isolated host, the kernel files
 * the isolation test seam's push delivery and sign-in go through, the isolation test kit and its
 * fixtures, the self-tests, the permission catalog (it marks points isolatable), the runtime image,
 * the workflow itself and the action that sets up its dedicated Engine (shared with ci.yml's docker
 * job). With {@link FULL_LOAD_INPUTS} these start the workflow on a PR.
 */
export const ISOLATION_LOAD_INPUTS: readonly string[] = [
  ".github/workflows/isolation-load.yml",
  ".github/actions/isolated-engine/**",
  `${ISOLATED}/**`,
  "packages/kernel/src/lifecycle/tokens.ts",
  "packages/kernel/src/push/**",
  "packages/kernel/src/identity/sso.ts",
  "packages/plugin-sdk/src/permission-catalog.ts",
  "packages/testing/src/kernel-helpers.ts",
  "packages/testing/src/replica-runner.ts",
  "packages/testing/src/dual-replica.ts",
  "packages/testing/src/isolation/**",
  "packages/testing/isolation/**",
  ...[
    "isolation-trigger-source",
    "isolation-push",
    "isolation-context",
    "isolation-directory",
    "isolation-web-search",
    "isolation-file-preview",
    "isolation-object-store",
    "isolation-counter",
    "isolation-identity",
    "isolation-http",
    "isolation-web-fetch",
    "isolation-embed",
    "isolation-undeclared",
    "fake-object-store",
  ].map((name) => `packages/testing/fixtures/extensions/${name}/**`),
  "packages/testing/test/isolation.container.test.ts",
  "packages/testing/test/isolation-replicas.container.test.ts",
  "packages/testing/test/isolation-points.container.test.ts",
  "packages/testing/test/isolation-storage.container.test.ts",
  "packages/testing/test/isolation-storage-replicas.container.test.ts",
  "packages/testing/test/storage-gateway.ts",
  "packages/testing/test/personal-storage/gates.ts",
  "packages/testing/test/isolation-load*.ts",
  "packages/testing/test/isolation-sandbox-entry.container.test.ts",
  "packages/testing/test/extension-engine-proxy.container.test.ts",
  "docker/compose.extension-isolation.yaml",
  "docker/extension-sandbox-entry.mjs",
  "docker/kernel.Dockerfile",
];

function globRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escaped.replaceAll("**", "\u0000").replaceAll("*", "[^/]*").replaceAll("\u0000", ".*")}$`,
  );
}
const FULL_LOAD = FULL_LOAD_INPUTS.map(globRegExp);
const WORKFLOW_INPUTS = [...ISOLATION_LOAD_INPUTS, ...FULL_LOAD_INPUTS].map(globRegExp);

export function isolationLoadPlan(input: {
  event: string;
  files: string[];
  labels: string[];
  /** A manual dispatch's `tier` input: `smoke` rehearses the PR tier on any branch. */
  requested?: string;
}): { run: boolean; tier: IsolationLoadTier; reason: string } {
  if (input.event === "workflow_dispatch" && input.requested === "smoke")
    return { run: true, tier: "smoke", reason: "requested by the dispatch" };
  if (input.event !== "pull_request")
    return { run: true, tier: "full", reason: `${input.event} event` };
  if (input.labels.includes(FULL_LOAD_LABEL))
    return { run: true, tier: "full", reason: `the PR is labelled ${FULL_LOAD_LABEL}` };
  const files = input.files.map((f) => f.trim()).filter((f) => f !== "");
  // When in doubt, run the full load: a missed run is worse than a slow one.
  if (files.length === 0) return { run: true, tier: "full", reason: "the PR diff is unknown" };
  const hit = files.find((f) => FULL_LOAD.some((re) => re.test(f)));
  if (hit !== undefined)
    return { run: true, tier: "full", reason: `performance path changed: ${hit}` };
  const touched = files.find((f) => WORKFLOW_INPUTS.some((re) => re.test(f)));
  if (touched === undefined)
    return { run: false, tier: "smoke", reason: "no isolation-load input changed" };
  return { run: true, tier: "smoke", reason: `no performance path changed (${touched})` };
}
