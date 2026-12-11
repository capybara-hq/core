import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ignoresCase, reportablePaths } from "../src/exec/linux-overlay.js";
import { runtimeConfig, writeRuleParts } from "../src/exec/runtime-config.js";
import {
  linkReachesUnvetted,
  type WriteKind,
  type WriteOp,
  WritePolicy,
} from "../src/exec/write-vetting.js";
import { fixedRules } from "../src/rules/fixed.js";

// The Linux overlay merge decides each write by the macOS rules, evaluated as data from the same
// function runtimeConfig hands to Seatbelt (device model simplification design, §6.1). Real
// Seatbelt runs: runtime-backend-mac.test.ts; real overlays: runtime-backend-linux.test.ts.

const home = "/h";
const fixed = fixedRules({
  home,
  stateDir: "/h/.capybara",
  connectionDir: "/h/.capybara/connections/d",
  otherConnectionDirs: [],
});
const root = "/w/proj";
const tmp = "/t/capybara-op-d";
const writable = [tmp, root];
const policy = new WritePolicy(writable, fixed, true);
const caseKept = new WritePolicy(writable, fixed, false);
const at = (rel: string) => `${root}/${rel}`;
const allows = (rel: string, op: WriteOp, kind: WriteKind = "file", p = policy) =>
  p.allows(at(rel), op, kind);

describe("the write rules the Linux merge applies", () => {
  it("come from the same function as the macOS sandbox configuration", () => {
    const config = runtimeConfig(
      { writeRoots: [root], privateHosts: [], publicNetwork: "open" },
      fixed,
      { tempDir: tmp },
      "linux",
    );
    const parts = writeRuleParts(writable, fixed);
    expect(config.filesystem.denyWrite).toEqual(parts.denyWrite);
    // Seatbelt gets the same rules with the protected-name globs once for every root
    const mac = runtimeConfig(
      { writeRoots: [root], privateHosts: [], publicNetwork: "open" },
      fixed,
      { tempDir: tmp },
      "darwin",
    );
    expect(mac.filesystem.denyWrite).toEqual(writeRuleParts(writable, fixed, true, true).denyWrite);
    expect((config.filesystem as { writeRegexRules?: unknown }).writeRegexRules).toEqual(
      parts.writeRegexRules,
    );
  });

  it("let ordinary files and git's own work through", () => {
    for (const rel of [
      "src/a.ts",
      "node_modules/x/index.js",
      "repo/.git/objects/ab/cdef",
      "repo/.git/refs/heads/main",
      "repo/.git/refs/stash",
      "repo/.git/logs/HEAD",
      "repo/.git/logs/refs/stash",
      "repo/.git/index",
      "repo/.git/ORIG_HEAD",
      "repo/.git/FETCH_HEAD",
      "repo/.git/packed-refs",
      "repo/.git/rebase-merge/done",
      "repo/.git/sequencer/todo",
      "repo/.git/refs/remotes/origin/HEAD",
      "repo/.git/modules/lib/objects/ab/cd",
      "repo/.git/modules/lib/refs/heads/main",
    ]) {
      expect(allows(rel, "create"), rel).toBe(true);
      expect(allows(rel, "write"), rel).toBe(true);
    }
    expect(allows("repo/.git/HEAD", "write")).toBe(true);
    expect(allows("repo/.git/modules/lib/HEAD", "write")).toBe(true);
    expect(allows("repo/.git/objects/ab", "create", "directory")).toBe(true);
    expect(allows("repo/.git/modules/lib/objects/ab", "create", "directory")).toBe(true);
    expect(allows("dist", "create", "directory")).toBe(true);
    expect(allows("node_modules/.bin/tsc", "create", "symlink")).toBe(true);
  });

  it("drop new git metadata, gitdir internals and HEADs outside git's places", () => {
    for (const [rel, op, kind] of [
      [".git", "create", "directory"],
      ["sub/.git", "create", "directory"],
      ["sub/.git", "create", "file"],
      ["wt/.git", "write", "file"],
      ["wt/.git", "unlink", "file"],
      ["repo/.git", "unlink", "directory"],
      ["bare.git", "create", "directory"],
      ["repo/.git/config", "write", "file"],
      ["repo/.git/config.worktree", "create", "file"],
      ["repo/.git/commondir", "create", "file"],
      ["repo/.git/gitdir", "create", "file"],
      ["repo/.git/hooks/pre-commit", "create", "file"],
      ["repo/.git/info/attributes", "create", "file"],
      ["repo/.git/modules/lib/config", "write", "file"],
      ["repo/.git/modules/lib/hooks/post-checkout", "create", "file"],
      ["repo/.git/worktrees/w/commondir", "create", "file"],
      ["bare.git/config", "create", "file"],
      ["bare.git/hooks/pre-receive", "create", "file"],
      ["lookalike/HEAD", "create", "file"],
      ["repo/.git/foo/HEAD", "create", "file"],
      ["repo/.git/modules/new", "create", "directory"],
      ["repo/.git/worktrees/new", "create", "directory"],
      ["repo/.git/modules", "create", "directory"],
      ["repo/.git/x", "create", "symlink"],
    ] as const)
      expect(allows(rel, op, kind), `${op} ${kind} ${rel}`).toBe(false);
  });

  it("drop protected names at any depth, and the protected paths and deny list", () => {
    for (const rel of [
      ".envrc",
      "pkg/.envrc",
      "deep/er/.npmrc",
      ".vscode/tasks.json",
      "pkg/.vscode/settings.json",
      "lefthook.yml",
      "a/b/.husky/pre-commit",
      ".bashrc",
      "x/.zshrc",
      ".claude/commands/x.md",
      ".gitmodules",
      "x/.ENVRC",
    ])
      expect(allows(rel, "create"), rel).toBe(false);
    expect(policy.allows("/h/.bashrc", "create", "file")).toBe(false);
    expect(policy.allows("/h/.capybara/x", "create", "file")).toBe(false);
  });

  it("fold git names only where the root ignores case", () => {
    expect(allows("sub/.GIT", "create", "directory")).toBe(false);
    expect(allows("sub/.GIT", "create", "directory", caseKept)).toBe(true);
    expect(allows("bare/Head", "create", "file")).toBe(false);
    expect(allows("bare/Head", "create", "file", caseKept)).toBe(true);
    expect(allows("src/head", "create", "file", caseKept)).toBe(true);
    // protected names are matched in any case everywhere, as on macOS
    expect(allows("x/.ENVRC", "create", "file", caseKept)).toBe(false);
    expect(allows("sub/.git", "create", "directory", caseKept)).toBe(false);
  });

  it("let a removal through where macOS lets rm through", () => {
    expect(allows("src/a.ts", "unlink")).toBe(true);
    expect(allows("repo/.git/sequencer/todo", "unlink")).toBe(true);
    expect(allows("repo/.git/rebase-merge", "unlink", "directory")).toBe(true);
    // a directory holding git's HEAD files is kept (git's rmdir fails silently on macOS too)
    expect(allows("repo/.git/sequencer", "unlink", "directory")).toBe(false);
    expect(allows("pkg/.envrc", "unlink")).toBe(false);
  });
});

describe("links the merge drops", () => {
  const unvetted = [tmp, "/h/.capybara/connections/d/home"];
  it("drops a link into a .git, a bare repository or the command's own places", () => {
    expect(linkReachesUnvetted(at("l"), ".git/hooks", unvetted, false)).toBe(true);
    expect(linkReachesUnvetted(at("a/l"), "../repo/.git", unvetted, false)).toBe(true);
    expect(linkReachesUnvetted(at("l"), "/srv/x.git", unvetted, false)).toBe(true);
    expect(linkReachesUnvetted(at("l"), `${tmp}/x`, unvetted, false)).toBe(true);
    expect(linkReachesUnvetted(at("l"), ".GIT", unvetted, false)).toBe(false);
    expect(linkReachesUnvetted(at("l"), ".GIT", unvetted, true)).toBe(true);
  });
  it("keeps ordinary links", () => {
    expect(
      linkReachesUnvetted(at("node_modules/.bin/tsc"), "../typescript/bin/tsc", unvetted, false),
    ).toBe(false);
    expect(linkReachesUnvetted(at("l"), "/usr/lib/x", unvetted, false)).toBe(false);
    expect(linkReachesUnvetted(at("l"), ".gitignore", unvetted, false)).toBe(false);
  });
});

describe("the paths a merge report lists", () => {
  it("leaves out a directory name with a backslash and a new .git below it, keeping the rest", () => {
    expect(reportablePaths(["/w/a\\b/.git", "/w/c/.git", "relative"])).toEqual(["/w/c/.git"]);
    expect(reportablePaths(Array.from({ length: 30 }, (_, i) => `/w/${i}`))).toHaveLength(20);
  });
});

describe("whether a root ignores case", () => {
  it("probes with a name of its own, also where the root's name has no letters", () => {
    const base = mkdtempSync(join(tmpdir(), "cap-case-"));
    try {
      const root = join(base, "1234-5678");
      mkdirSync(root);
      // what this file system does, found independently
      writeFileSync(join(base, "probe-abc"), "");
      const folds = existsSync(join(base, "PROBE-ABC"));
      expect(ignoresCase(root)).toBe(folds);
      // the probe is removed
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
