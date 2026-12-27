import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { root } from "../src/cli/report.js";
import {
  checkWorkspaceDeps,
  EDGES_DOC,
  PATH_EXCEPTIONS,
  type PackageEdges,
  renderEdges,
  WORKSPACE_EDGES,
  type WorkspaceDepsOptions,
} from "../src/workspace-deps.js";

const EDGES: Record<string, PackageEdges> = {
  "apps/web": { prod: ["packages/design"], dev: [] },
  "packages/design": { prod: [], dev: [] },
  "packages/kernel": { prod: [], dev: ["packages/testing"] },
  "packages/testing": { prod: ["packages/kernel"], dev: [] },
};
const manifest = (name: string, fields: object = {}) =>
  JSON.stringify({ name: `@capybara-hq/${name}`, ...fields }, null, 2);
const doc = (edges: Record<string, PackageEdges>) =>
  `# Doc\n\n<!-- generated:workspace-edges -->\n${renderEdges(edges)}\n<!-- /generated -->\n`;

/** A workspace that follows {@link EDGES} and uses every edge. */
const CLEAN: Record<string, string> = {
  "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - apps/*\n",
  [EDGES_DOC]: doc(EDGES),
  "apps/web/package.json": manifest("web", {
    dependencies: { "@capybara-hq/design": "workspace:*" },
  }),
  "packages/design/package.json": manifest("design"),
  "packages/kernel/package.json": manifest("kernel", {
    devDependencies: { "@capybara-hq/testing": "workspace:*" },
  }),
  "packages/kernel/test/a.test.ts": 'import { t } from "@capybara-hq/testing";\n',
  "packages/testing/package.json": manifest("testing", {
    dependencies: { "@capybara-hq/kernel": "workspace:*" },
  }),
};

const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(files: Record<string, string> = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), "workspace-deps-"));
  temp.push(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  for (const [path, text] of Object.entries({ ...CLEAN, ...files })) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  return cwd;
}

function scan(files: Record<string, string> = {}, options: WorkspaceDepsOptions = {}) {
  const cwd = workspace(files);
  return checkWorkspaceDeps(cwd, { edges: EDGES, exceptions: [], ...options }).map(
    (f) => `${relative(cwd, f.file)}:${f.line} ${f.rule}`,
  );
}

describe("checkWorkspaceDeps", () => {
  it("passes a workspace that follows the table", () => {
    expect(scan()).toEqual([]);
  });

  it.each([
    ["a static import", 'import { k } from "@capybara-hq/kernel";'],
    ["a type-only import", 'import type { K } from "@capybara-hq/kernel";'],
    ["a subpath", 'export * from "@capybara-hq/kernel/testing/channel";'],
    ["a dynamic import", 'await import("@capybara-hq/kernel");'],
    ["a concatenated specifier", 'await import("@capybara-hq/" + "kernel");'],
  ])("the web using the kernel through %s fails", (_, source) => {
    expect(scan({ "apps/web/src/a.ts": `\n${source}\n` })).toEqual([
      "apps/web/src/a.ts:2 workspace-deps-edge",
    ]);
  });

  it("a package.json dependency outside the table fails, behind an npm alias too", () => {
    const dependencies = {
      "@capybara-hq/design": "workspace:*",
      "@capybara-hq/kernel": "workspace:*",
      k: "npm:@capybara-hq/kernel@*",
    };
    expect(scan({ "apps/web/package.json": manifest("web", { dependencies }) })).toEqual([
      "apps/web/package.json:5 workspace-deps-edge",
      "apps/web/package.json:6 workspace-deps-edge",
    ]);
  });

  it("a development edge fails in production code and in dependencies", () => {
    expect(
      scan({
        "packages/kernel/src/a.ts": 'import { t } from "@capybara-hq/testing";\n',
        "packages/kernel/src/a.test.ts": 'import { t } from "@capybara-hq/testing";\n',
        "packages/kernel/package.json": manifest("kernel", {
          dependencies: { "@capybara-hq/testing": "workspace:*" },
        }),
      }),
    ).toEqual([
      "packages/kernel/package.json:4 workspace-deps-edge",
      "packages/kernel/src/a.ts:1 workspace-deps-edge",
    ]);
  });

  it("a relative path into another package fails even along an allowed edge", () => {
    expect(
      scan({
        "packages/testing/src/deep/a.ts": 'import { k } from "../../../kernel/src/index.js";\n',
        "packages/testing/src/deep/b.ts": 'import { k } from "../../test/helper.js";\n',
      }),
    ).toEqual(["packages/testing/src/deep/a.ts:1 workspace-deps-path"]);
  });

  it("an exception covers only its file and target", () => {
    const source =
      'import "../../../packages/kernel/a.js";\nimport "../../../packages/design/a.js";\n';
    const files = { "apps/web/e2e/a.ts": source, "apps/web/e2e/b.ts": source };
    const exceptions = [{ to: "packages/kernel", reason: "r", files: ["apps/web/e2e/a.ts"] }];
    expect(scan(files, { exceptions })).toEqual([
      "apps/web/e2e/a.ts:2 workspace-deps-path",
      "apps/web/e2e/b.ts:1 workspace-deps-path",
      "apps/web/e2e/b.ts:2 workspace-deps-path",
    ]);
  });

  it("an exception that matches nothing fails", () => {
    const exceptions = [{ to: "packages/kernel", reason: "r", files: ["apps/web/e2e/gone.ts"] }];
    expect(scan({}, { exceptions })).toEqual([
      "tools/checks/src/workspace-deps.ts:1 workspace-deps-stale-exception",
    ]);
  });

  it("a workspace package without an entry fails", () => {
    expect(scan({ "packages/extra/package.json": manifest("extra") })).toEqual([
      "packages/extra/package.json:1 workspace-deps-unlisted",
    ]);
  });

  it("an edge nothing uses and an entry without a package fail", () => {
    const edges = {
      ...EDGES,
      "packages/design": { prod: ["packages/kernel"], dev: [] },
      "packages/gone": { prod: [], dev: [] },
    };
    expect(scan({ [EDGES_DOC]: doc(edges) }, { edges })).toEqual([
      "tools/checks/src/workspace-deps.ts:1 workspace-deps-stale-edge",
      "tools/checks/src/workspace-deps.ts:1 workspace-deps-stale-edge",
    ]);
  });

  it("a stale or missing table in the docs fails, and write repairs a stale one", () => {
    expect(scan({ [EDGES_DOC]: "# Doc\n" })).toEqual([`${EDGES_DOC}:1 workspace-deps-doc`]);
    const cwd = workspace({ [EDGES_DOC]: doc({}) });
    const options = { edges: EDGES, exceptions: [] };
    expect(checkWorkspaceDeps(cwd, options)).toMatchObject([
      { line: 3, rule: "workspace-deps-doc" },
    ]);
    expect(checkWorkspaceDeps(cwd, { ...options, write: true })).toEqual([]);
    expect(readFileSync(join(cwd, EDGES_DOC), "utf8")).toBe(doc(EDGES));
  });

  it("ignores fixtures, ignored files and names in plain strings", () => {
    const source = 'import { k } from "@capybara-hq/kernel";\n';
    expect(
      scan({
        ".gitignore": "generated/\n",
        "apps/web/test/fixtures/a.ts": source,
        "apps/web/generated/a.ts": source,
        "apps/web/src/a.ts": 'export const name = "@capybara-hq/kernel";\n',
      }),
    ).toEqual([]);
  });

  it("checks real manifests, documented edges and path exceptions against the default table", () => {
    // pnpm check scans every source. Exercise the same defaults here with a bounded source set.
    const files = new Set([
      "pnpm-workspace.yaml",
      EDGES_DOC,
      ...Object.keys(WORKSPACE_EDGES).map((dir) => `${dir}/package.json`),
      ...PATH_EXCEPTIONS.flatMap(({ files }) => files),
    ]);
    const cwd = workspace(
      Object.fromEntries([...files].map((file) => [file, readFileSync(join(root, file), "utf8")])),
    );
    expect(checkWorkspaceDeps(cwd)).toEqual([]);
    const illegal = join(cwd, "apps/web/src/illegal.ts");
    mkdirSync(dirname(illegal), { recursive: true });
    writeFileSync(illegal, 'import "@capybara-hq/kernel";');
    expect(checkWorkspaceDeps(cwd)).toMatchObject([
      { file: illegal, line: 1, rule: "workspace-deps-edge" },
    ]);
  });
});
