import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// the patched runtime's own profile builder: platform independent (it only renders text)
import { wrapCommandWithSandboxMacOS } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js";
import { removeTrailingGlobSuffix } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeRuleParts } from "../src/exec/runtime-config.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";

// Seatbelt gets the protected-name globs once, unanchored, plus each root's literal nested names
// (`seatbeltMandatoryDenyPatterns`). This renders the real profile through the patched runtime in
// both forms, the reference being the per-root patterns (`writeRuleParts(…, seatbelt = false)`,
// which the Linux vetting still uses), and compares the write denies and the move-blocking
// filters path by path: the same inside every root and on every root and ancestor, and never
// narrower anywhere.

let base = "";
let f: FixedRules;
let writable: string[] = [];

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "cap-seatbelt-denies-")));
  const home = join(base, "home");
  writable = [
    join(base, "tmp", "capybara-op-d"),
    join(base, "home", "sandbox"),
    join(base, "work", "project"),
    join(base, "work", "we[ir]d(1)"),
  ];
  for (const d of writable) await mkdir(d, { recursive: true });
  f = fixedRules({
    home,
    stateDir: join(home, "state"),
    connectionDir: join(home, "state", "c"),
    otherConnectionDirs: [],
  });
});
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

interface Filter {
  kind: "subpath" | "literal" | "regex";
  value: string;
}

/** The filters of every top-level rule of `profile` whose head is `head`, after `from`. */
function filtersOf(profile: string, head: string, from: number): Filter[] {
  const out: Filter[] = [];
  const lines = profile.split("\n");
  for (let i = from; i < lines.length; i++) {
    if (lines[i] !== head) continue;
    for (let j = i + 1; j < lines.length && !(lines[j] as string).startsWith("("); j++) {
      const m = /^ {2}\((subpath|literal|regex) "((?:[^"\\]|\\.)*)"\)\)?$/.exec(lines[j] as string);
      if (m)
        out.push({
          kind: m[1] as Filter["kind"],
          value: (m[2] as string).replace(/\\(.)/g, "$1"),
        });
    }
  }
  return out;
}

const matches = (filters: Filter[], path: string) =>
  filters.some((x) =>
    x.kind === "subpath"
      ? path === x.value || path.startsWith(`${x.value}/`)
      : x.kind === "literal"
        ? path === x.value
        : new RegExp(x.value).test(path),
  );

/** The write section's deny and move-blocking filters of the profile for `seatbelt`. */
function writeFilters(seatbelt: boolean) {
  const parts = writeRuleParts(writable, f, true, seatbelt);
  const command = wrapCommandWithSandboxMacOS({
    command: "true",
    needsNetworkRestriction: false,
    writeConfig: {
      allowOnly: writable,
      denyWithinAllow: parts.denyWrite.map((p) => removeTrailingGlobSuffix(p)),
      regexRules: parts.writeRegexRules,
    },
  } as never) as string;
  const profile = command.replaceAll("'\\''", "'");
  const write = profile.indexOf("\n(allow file-write*\n");
  expect(write).toBeGreaterThan(0);
  const from = profile.slice(0, write).split("\n").length;
  return {
    deny: filtersOf(profile, "(deny file-write*", from),
    move: filtersOf(profile, "(deny file-write-unlink file-write-create", from),
    size: profile.length,
  };
}

/** Paths inside a root, in mixed case and at depth, plus ordinary ones. */
const INSIDE = [
  "",
  ".git",
  ".git/hooks",
  ".git/hooks/pre-commit",
  ".GIT/Hooks/pre-commit",
  ".git/config",
  ".git/modules/m/config",
  ".git/worktrees/w/config",
  ".git/info/attributes",
  ".git/objects/ab/cd",
  ".claude",
  ".claude/agents",
  ".claude/agents/a.md",
  ".Claude/Commands/c.md",
  ".config",
  ".config/git/config",
  ".config/fish/config.fish",
  "Library/LaunchAgents",
  "library/launchagents/x.plist",
  ".zshrc",
  ".ZshRC",
  "sub/.bashrc",
  "sub/.git/hooks/x",
  "a/b/.vscode/settings.json",
  "x.git/config",
  ".husky/pre-commit",
  "src/a.ts",
  "notes.md",
  ".gitignore",
];

describe("Seatbelt write denies, once for every root versus per root", () => {
  it("deny and move-block the same paths in every root, on the roots and their ancestors", () => {
    const old = writeFilters(false);
    const now = writeFilters(true);
    // the point of the change
    expect(now.size).toBeLessThan(old.size / 2);
    const inside = writable.flatMap((root) => INSIDE.map((rel) => (rel ? `${root}/${rel}` : root)));
    const ancestors = [
      ...new Set(
        writable.flatMap((root) => {
          const out: string[] = [];
          for (let p = dirname(root); p !== "/"; p = dirname(p)) out.push(p);
          return out;
        }),
      ),
    ];
    const differences: string[] = [];
    for (const path of [...inside, ...ancestors])
      for (const [rule, a, b] of [
        ["deny", old.deny, now.deny],
        ["move", old.move, now.move],
      ] as const)
        if (matches(a, path) !== matches(b, path))
          differences.push(`${rule} ${path}: ${matches(a, path)} -> ${matches(b, path)}`);
    expect(differences).toEqual([]);
    // the corpus exercises both outcomes
    expect(inside.some((p) => matches(now.deny, p))).toBe(true);
    expect(inside.some((p) => !matches(now.deny, p))).toBe(true);
    expect(ancestors.some((p) => matches(now.move, p))).toBe(true);
  });

  it("outside the roots, only ever denies more", () => {
    const old = writeFilters(false);
    const now = writeFilters(true);
    for (const path of ["/elsewhere/.zshrc", "/elsewhere/.git/hooks/x", "/elsewhere/src/a.ts"])
      for (const [a, b] of [
        [old.deny, now.deny],
        [old.move, now.move],
      ] as const)
        if (matches(a, path)) expect(matches(b, path), path).toBe(true);
  });
});
