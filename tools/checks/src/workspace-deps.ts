import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { collectImports, type Finding, isParseError, parseFile } from "./source.js";

/**
 * The workspace dependency directions. {@link WORKSPACE_EDGES} is the authority: every workspace
 * package has an entry, and a reference to another workspace package that its entry does not allow
 * fails. docs/architecture.md carries a generated copy (`pnpm check:workspace-deps --write`).
 *
 * `check:deps` (packages/plugin-tools) keeps the stricter boundary of plugins, the SDK and the
 * device; this check covers the whole workspace and stays private to core.
 *
 * Read: package.json dependency fields (names and `npm:` aliases) and every literal module
 * reference `collectImports` finds, type-only ones included. Files under {@link DEV_DIRS} and
 * `*.test.*` / `*.spec.*` files may use the `dev` edges too; everything else is production code.
 *
 * Known gaps: non-literal specifiers, paths built at run time (`new URL`, `join`), `#` subpath
 * imports, and `fixtures` directories (test data; the fake extensions are covered by `check:deps`).
 */
export interface PackageEdges {
  /** Allowed everywhere. */
  prod: readonly string[];
  /** Also allowed in devDependencies, tests and other development-only directories. */
  dev: readonly string[];
}

export const WORKSPACE_EDGES: Readonly<Record<string, PackageEdges>> = {
  "packages/plugin-sdk": { prod: [], dev: [] },
  "packages/plugin-client": { prod: [], dev: [] },
  "packages/design": { prod: [], dev: [] },
  "packages/device": { prod: ["packages/plugin-sdk"], dev: [] },
  "packages/kernel": { prod: ["packages/plugin-sdk"], dev: ["packages/testing"] },
  "packages/testing": {
    prod: ["packages/kernel", "packages/plugin-sdk", "packages/plugin-tools"],
    dev: ["packages/plugin-client"],
  },
  "packages/plugin-tools": {
    prod: ["packages/kernel", "packages/plugin-sdk"],
    dev: ["packages/testing"],
  },
  "plugins/model-fake": { prod: ["packages/plugin-sdk"], dev: ["packages/testing"] },
  "apps/capybara": { prod: ["packages/kernel"], dev: ["packages/testing"] },
  "apps/web": { prod: ["packages/design"], dev: [] },
  "tools/checks": {
    prod: [
      "packages/kernel",
      "packages/plugin-client",
      "packages/plugin-sdk",
      "packages/plugin-tools",
    ],
    dev: ["packages/design", "packages/testing"],
  },
  "tools/ci": { prod: [], dev: [] },
  "tools/dev": { prod: ["tools/ci"], dev: [] },
  "tools/release": {
    prod: ["packages/kernel", "packages/plugin-sdk", "packages/plugin-tools"],
    dev: [],
  },
  "tools/worktree": { prod: ["tools/dev"], dev: [] },
};

export interface PathException {
  /** The workspace package whose files the relative paths reach. */
  to: string;
  reason: string;
  files: readonly string[];
}

/**
 * Files that reach another package by relative path, past its `exports` and package.json. The list
 * only shrinks: a listed file that no longer does so fails as `workspace-deps-stale-exception`.
 */
export const PATH_EXCEPTIONS: readonly PathException[] = [
  {
    to: "packages/kernel",
    reason:
      "The CLI entry loads the test-only query reporter, in source checkouts under NODE_ENV=test.",
    files: ["apps/capybara/bin/capybara.mjs"],
  },
  {
    to: "packages/testing",
    reason:
      "The CLI entry loads the test-only query reporter, in source checkouts under NODE_ENV=test.",
    files: ["apps/capybara/bin/capybara.mjs"],
  },
  {
    to: "packages/kernel",
    reason: "Tests use kernel internals and test helpers the kernel does not export.",
    files: [
      "apps/capybara/test/bootstrap-review.test.ts",
      "apps/capybara/test/bootstrap.test.ts",
      "apps/capybara/test/extensions.test.ts",
      "apps/capybara/test/plugins.test.ts",
      "packages/testing/test/device-provider-conformance.test.ts",
      "packages/testing/test/engine-pairing-topology.test.ts",
      "packages/testing/test/extension-engine-proxy.container.test.ts",
      "packages/testing/test/integration-setup.ts",
      "packages/testing/test/isolation-load.container.test.ts",
      "packages/testing/test/isolation-points.container.test.ts",
      "packages/testing/test/isolation-replica-ops.test.ts",
      "packages/testing/test/isolation-replicas.container.test.ts",
      "packages/testing/test/isolation-sandbox-entry.container.test.ts",
      "packages/testing/test/isolation-storage.container.test.ts",
      "packages/testing/test/personal-storage/evidence.test.ts",
      "packages/testing/test/personal-storage/fixture.test.ts",
      "packages/testing/test/personal-storage/fixture.ts",
      "packages/testing/test/storage-gateway.ts",
      "tools/checks/test/bootstrap-preseed.test.ts",
      "tools/release/test/bootstrap-preseed.test.ts",
    ],
  },
  {
    to: "packages/kernel",
    reason:
      "The e2e fixture starts a kernel from source; the web app itself only calls it over HTTP.",
    files: ["apps/web/e2e/fixture-kernel.mjs"],
  },
  {
    to: "packages/design",
    reason:
      "Visual and reference specs read the design system's reference data, which it does not export.",
    files: [
      "apps/web/reference/render.spec.ts",
      "apps/web/visual/fidelity.spec.ts",
      "apps/web/visual/head-rhythm.spec.ts",
    ],
  },
  {
    to: "packages/testing",
    reason:
      "Kernel tests use fake extensions and isolation helpers the testing package does not export.",
    files: [
      "packages/kernel/test/conversations/external-conversations.test.ts",
      "packages/kernel/test/conversations/external-lists.test.ts",
      "packages/kernel/test/ctx/durable-relay.dual.test.ts",
      "packages/kernel/test/extensions/isolated-channel.test.ts",
      "packages/kernel/test/extensions/isolated-device-access-host.dual.test.ts",
      "packages/kernel/test/extensions/isolated-device-capacity.container.test.ts",
      "packages/kernel/test/sandbox/device-docker-tier.container.test.ts",
      "packages/kernel/test/sandbox/docker-tier-live.ts",
    ],
  },
  {
    to: "plugins/model-fake",
    reason:
      "Core tests load model-fake by path, never as a devDependency (tools/ci/test-plugins.json).",
    files: [
      "packages/kernel/test/extensions/isolated-model-peer.ts",
      "packages/kernel/test/extensions/isolated-model-placement.test.ts",
    ],
  },
  {
    to: "packages/design",
    reason: "Tests compare a check with unexported lists of the package it guards.",
    files: ["tools/checks/test/image-ratios.test.ts", "tools/checks/test/web-ui.test.ts"],
  },
  {
    to: "packages/plugin-client",
    reason: "Tests compare a check with unexported lists of the package it guards.",
    files: ["tools/checks/test/plugin-client-design-props.test.ts"],
  },
  {
    to: "packages/kernel",
    reason: "The phase 5 benchmark drives kernel internals from a checkout.",
    files: ["tools/dev/phase5-benchmark/fixture.ts"],
  },
];

/** Top-level directories of a package that hold development-only code. */
const DEV_DIRS = new Set(["test", "tests", "__tests__", "e2e", "visual", "reference"]);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SCOPED = /@capybara-hq\/[A-Za-z0-9._-]+/;
const SCOPE = "@capybara-hq/";
const NAMES = /@capybara-hq\/[A-Za-z0-9._-]*/g;
const UP = /(?:\.\.\/)+/g;
const DEP_FIELDS = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
  "devDependencies",
] as const;

export const EDGES_DOC = "docs/architecture.md";
const DOC_START = "<!-- generated:workspace-edges -->";
const DOC_END = "<!-- /generated -->";
const TABLE = "WORKSPACE_EDGES in tools/checks/src/workspace-deps.ts";

export interface WorkspaceDepsOptions {
  edges?: Readonly<Record<string, PackageEdges>>;
  exceptions?: readonly PathException[];
  /** Rewrite the generated table in {@link EDGES_DOC} instead of reporting it stale. */
  write?: boolean;
}

interface Manifest {
  file: string;
  text: string;
  json: Record<string, unknown> & { name: string };
}

/** Workspace packages by directory, from pnpm-workspace.yaml (`<dir>/*` entries only). */
function workspacePackages(root: string): Map<string, Manifest> {
  const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const out = new Map<string, Manifest>();
  for (const m of yaml.matchAll(/^\s+-\s+["']?([\w.-]+)\/\*["']?\s*$/gm)) {
    const base = m[1] as string;
    if (!existsSync(join(root, base))) continue;
    for (const e of readdirSync(join(root, base), { withFileTypes: true })) {
      const file = join(root, base, e.name, "package.json");
      if (!e.isDirectory() || !existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      out.set(`${base}/${e.name}`, { file, text, json: JSON.parse(text) });
    }
  }
  return out;
}

/** Tracked files and untracked ones that are not ignored, relative to the root. */
function sourceFiles(root: string, dirs: string[]): string[] {
  if (dirs.length === 0) return [];
  const out = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--deduplicate",
      "--",
      ...dirs,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  return out
    .split("\0")
    .filter(
      (f) => SOURCE.test(f) && !f.split("/").includes("fixtures") && existsSync(join(root, f)),
    )
    .sort();
}

const packageOf = (path: string) => path.split("/").slice(0, 2).join("/");

/** Whether a relative path in the file can leave its package. */
function mayLeave(path: string, text: string): boolean {
  // Leaving `<base>/<name>/` from a file at depth n takes at least n - 2 steps up.
  const needed = path.split("/").length - 2;
  return [...text.matchAll(UP)].some((m) => m[0].length / 3 >= needed);
}

export function renderEdges(edges: Readonly<Record<string, PackageEdges>>): string {
  const cell = (dirs: readonly string[]) => dirs.map((d) => `\`${d}\``).join(", ") || "none";
  return [
    "| Package | May depend on | Also in tests and development code |",
    "|---|---|---|",
    ...Object.entries(edges).map(([dir, e]) => `| \`${dir}\` | ${cell(e.prod)} | ${cell(e.dev)} |`),
  ].join("\n");
}

function docFindings(
  root: string,
  edges: Readonly<Record<string, PackageEdges>>,
  write: boolean,
): Finding[] {
  const file = join(root, EDGES_DOC);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const start = text.indexOf(DOC_START);
  const end = text.indexOf(DOC_END, start);
  const rule = "workspace-deps-doc";
  if (start === -1 || end === -1)
    return [{ file, line: 1, rule, message: `no ${DOC_START} … ${DOC_END} section` }];
  const next = `${text.slice(0, start)}${DOC_START}\n${renderEdges(edges)}\n${text.slice(end)}`;
  if (next === text) return [];
  if (write) {
    writeFileSync(file, next);
    return [];
  }
  return [
    {
      file,
      line: text.slice(0, start).split("\n").length,
      rule,
      message: `the dependency table differs from ${TABLE}: run pnpm check:workspace-deps --write`,
    },
  ];
}

type RefuseEdge = (from: string, to: string, dev: boolean) => string | undefined;

function checkPackageJsonEdges(
  packages: Map<string, Manifest>,
  targetOf: (spec: string) => string | undefined,
  refuse: RefuseEdge,
  usedEdges: Set<string>,
  findings: Finding[],
): void {
  for (const [dir, m] of packages) {
    for (const field of DEP_FIELDS) {
      for (const [name, value] of Object.entries((m.json[field] ?? {}) as Record<string, string>)) {
        // The value too: `"x": "npm:@capybara-hq/kernel@*"` has no scope in its name.
        const to = targetOf(name) ?? targetOf(value);
        if (to) usedEdges.add(`${dir} ${to}`);
        const message = to && refuse(dir, to, field === "devDependencies");
        if (!message) continue;
        const line = m.text.split("\n").findIndex((l) => l.includes(`"${name}"`)) + 1;
        findings.push({
          file: m.file,
          line: Math.max(line, 1),
          rule: "workspace-deps-edge",
          message: `${name} in ${field}: ${message}`,
        });
      }
    }
  }
}

function checkSourceFileImports(
  root: string,
  path: string,
  packages: Map<string, Manifest>,
  dirOfName: Map<string, string>,
  targetOf: (spec: string) => string | undefined,
  refuse: RefuseEdge,
  exceptions: readonly PathException[],
  usedExceptions: Set<string>,
  findings: Finding[],
): void {
  const file = join(root, path);
  const text = readFileSync(file, "utf8");
  const from = packageOf(path);
  const dev = DEV_DIRS.has(path.split("/")[2] ?? "") || TEST_FILE.test(path);
  // Parse only files whose text could hold a finding: most name allowed packages only. A bare
  // scope is a concatenated specifier, which only the parser can read.
  const suspect = [...text.matchAll(NAMES)].some(([name]) => {
    const to = dirOfName.get(name);
    return name === SCOPE || (to !== undefined && refuse(from, to, dev) !== undefined);
  });
  if (!suspect && !mayLeave(path, text)) return;
  const parsed = parseFile(file, text);
  if (isParseError(parsed)) {
    findings.push(parsed);
    return;
  }
  for (const { spec, start } of collectImports(parsed.program)) {
    const line = parsed.lineOf(start);
    if (spec.startsWith(SCOPE)) {
      const to = targetOf(spec);
      const message = to && refuse(from, to, dev);
      if (message) {
        findings.push({
          file,
          line,
          rule: "workspace-deps-edge",
          message: `${spec}: ${message}`,
        });
      }
      continue;
    }
    if (!spec.startsWith(".")) continue;
    const target = relative(root, resolve(dirname(file), spec))
      .split(sep)
      .join("/");
    const to = packageOf(target);
    if (to === from || !packages.has(to)) continue;
    if (exceptions.some((e) => e.to === to && e.files.includes(path))) {
      usedExceptions.add(`${path} ${to}`);
    } else {
      findings.push({
        file,
        line,
        rule: "workspace-deps-path",
        message: `${spec} reaches into ${to} by path, past its exports: import the package by name`,
      });
    }
  }
}

function checkStaleWorkspaceConfig(
  self: string,
  edges: Readonly<Record<string, PackageEdges>>,
  exceptions: readonly PathException[],
  packages: Map<string, Manifest>,
  usedEdges: Set<string>,
  usedExceptions: Set<string>,
  findings: Finding[],
): void {
  for (const { to, files } of exceptions) {
    for (const f of files) {
      if (!usedExceptions.has(`${f} ${to}`)) {
        findings.push({
          file: self,
          line: 1,
          rule: "workspace-deps-stale-exception",
          message: `${f} no longer reaches into ${to} by path: remove it from PATH_EXCEPTIONS`,
        });
      }
    }
  }
  for (const [dir, e] of Object.entries(edges)) {
    const stale = packages.has(dir)
      ? [...e.prod, ...e.dev].filter((to) => !usedEdges.has(`${dir} ${to}`))
      : ["(the package does not exist)"];
    for (const to of stale) {
      findings.push({
        file: self,
        line: 1,
        rule: "workspace-deps-stale-edge",
        message: `${dir} -> ${to} is in no package.json entry: remove it from WORKSPACE_EDGES`,
      });
    }
  }
}

export function checkWorkspaceDeps(root: string, options: WorkspaceDepsOptions = {}): Finding[] {
  const edges = options.edges ?? WORKSPACE_EDGES;
  const exceptions = options.exceptions ?? PATH_EXCEPTIONS;
  const self = join(root, "tools/checks/src/workspace-deps.ts");
  const findings: Finding[] = [];
  const packages = workspacePackages(root);
  const dirOfName = new Map([...packages].map(([dir, m]) => [m.json.name, dir]));
  const usedEdges = new Set<string>();
  const usedExceptions = new Set<string>();

  for (const [dir, m] of packages) {
    if (edges[dir] === undefined) {
      findings.push({
        file: m.file,
        line: 1,
        rule: "workspace-deps-unlisted",
        message: `${dir} has no entry in ${TABLE}: add one with the packages it may depend on`,
      });
    }
  }

  /** Why `from` may not reference `to` there, or undefined when the edge is allowed. */
  const refuse: RefuseEdge = (from, to, dev) => {
    const entry = edges[from];
    if (from === to || entry === undefined) return undefined;
    if (entry.prod.includes(to) || (dev && entry.dev.includes(to))) return undefined;
    return entry.dev.includes(to)
      ? `${from} may use ${to} only in tests and development code`
      : `${from} may not depend on ${to}; the allowed directions are ${TABLE}`;
  };
  const targetOf = (spec: string): string | undefined => {
    const name = SCOPED.exec(spec)?.[0];
    return name === undefined ? undefined : dirOfName.get(name);
  };

  checkPackageJsonEdges(packages, targetOf, refuse, usedEdges, findings);

  for (const path of sourceFiles(root, [...packages.keys()])) {
    checkSourceFileImports(
      root,
      path,
      packages,
      dirOfName,
      targetOf,
      refuse,
      exceptions,
      usedExceptions,
      findings,
    );
  }

  checkStaleWorkspaceConfig(self, edges, exceptions, packages, usedEdges, usedExceptions, findings);
  findings.push(...docFindings(root, edges, options.write ?? false));
  return findings;
}
