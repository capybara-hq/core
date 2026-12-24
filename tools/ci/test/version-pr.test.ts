// test-plugins-check: ignore-file -- plugin paths here are synthetic diffs, not plugin loads.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type FileChange, readChanges, versionOnlyProblem } from "../src/version-pr.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const change = (path: string, before?: string, after?: string): FileChange => ({
  path,
  before,
  after,
});
const pkg = (version: string, rest: object = {}) => JSON.stringify({ version, ...rest });

/** What `pnpm version-packages` writes, one file of each kind. */
const release = (): FileChange[] => [
  change(".changeset/a-fix.md", "note", undefined),
  change(".changeset/pre/a-fix.md", undefined, "note"),
  change("packages/kernel/CHANGELOG.md", "# old", "# new\n# old"),
  change("packages/kernel/package.json", pkg("0.1.0-rc.9"), pkg("0.1.0-rc.10")),
  change("apps/capybara/package.json", pkg("0.1.0-rc.250"), pkg("0.1.0-rc.251")),
  change(
    "docker/compose.yaml",
    "image: postgres:17.2.0\nimage: api:0.1.0-rc.250}",
    "image: postgres:17.2.0\nimage: api:0.1.0-rc.251}",
  ),
];

describe("versionOnlyProblem", () => {
  it("accepts a release-candidate bump with its release notes", () => {
    expect(versionOnlyProblem(release())).toBeUndefined();
  });

  it.each<[string, FileChange, RegExp]>([
    ["source code", change("packages/kernel/src/a.ts", "a()", "b()"), /more than a version/],
    ["code beside a bump", change("x.ts", 'f("0.1.0-rc.9")', 'g("0.1.0-rc.10")'), /more than/],
    ["a new file", change("packages/kernel/src/a.ts", undefined, "a()"), /added or deleted/],
    ["a deleted file", change("packages/kernel/src/a.ts", "a()", undefined), /added or deleted/],
    ["another image", change("docker/x.yaml", "pg:17.2.0", "pg:17.3.0"), /no package's bump/],
    ["a downgrade", change("docker/x.yaml", "api:0.1.0-rc.10", "api:0.1.0-rc.9"), /no package's/],
    ["a removed version", change("x.md", "0.1.0-rc.9 0.1.0-rc.9", "0.1.0-rc.10"), /more than/],
    [
      "changeset config",
      change(".changeset/pre.json", '{"mode":"pre"}', '{"mode":"exit"}'),
      /more/,
    ],
    ["a promotion", change("packages/device/package.json", pkg("0.1.0-rc.3"), pkg("0.1.0")), /->/],
    [
      "a dependency",
      change(
        "packages/testing/package.json",
        pkg("0.1.0-rc.9", { dependencies: { x: "1.0.0" } }),
        pkg("0.1.0-rc.10", { dependencies: { x: "1.0.1" } }),
      ),
      /no package's bump/,
    ],
  ])("refuses %s", (_name, extra, problem) => {
    expect(versionOnlyProblem([...release(), extra])).toMatch(problem);
  });

  it("refuses a diff that bumps no package", () => {
    expect(versionOnlyProblem([])).toBe("no package version changed");
    expect(versionOnlyProblem([change(".changeset/a.md", undefined, "note")])).toBeDefined();
  });
});

describe("the CLI on a real repository", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Commits `before`, then what `edit` does; returns the repository and both commits. */
  function repo(edit: (write: (path: string, text: string) => void, root: string) => void) {
    const root = mkdtempSync(join(tmpdir(), "version-pr-"));
    dir = root;
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: root, encoding: "utf8" },
      ).trim();
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const commit = () => {
      git("add", "-A");
      git("commit", "-q", "--no-verify", "-m", "x");
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    write("packages/kernel/package.json", pkg("0.1.0-rc.9"));
    write("packages/kernel/src/a.ts", "export const a = 1;\n");
    write(".changeset/a-fix.md", "note\n");
    const base = commit();
    write("packages/kernel/package.json", pkg("0.1.0-rc.10"));
    edit(write, root);
    return { root, base, head: commit() };
  }

  it("reads a moved changeset as release notes", () => {
    const { root, base, head } = repo((_write, r) => {
      mkdirSync(join(r, ".changeset/pre"));
      renameSync(join(r, ".changeset/a-fix.md"), join(r, ".changeset/pre/a-fix.md"));
    });
    expect(versionOnlyProblem(readChanges(base, head, root))).toBeUndefined();
  });

  it("sees source code that was moved into a release note", () => {
    const { root, base, head } = repo((_write, r) => {
      mkdirSync(join(r, ".changeset/pre"));
      renameSync(join(r, "packages/kernel/src/a.ts"), join(r, ".changeset/pre/a.md"));
    });
    expect(versionOnlyProblem(readChanges(base, head, root))).toBe(
      "packages/kernel/src/a.ts: added or deleted",
    );
  });

  it("falls back to the ordinary plan when the commits cannot be compared", () => {
    const out = execFileSync(
      process.execPath,
      ["tools/ci/src/cli.ts", "--version-pr", "0".repeat(40), "0".repeat(40)],
      {
        cwd: repoRoot,
        input: "docker/compose.yaml\n",
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: "" },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    expect(out).toContain("reason=file outside any workspace package: docker/compose.yaml");
    expect(out).toContain("e2e=true");
  });
});
