/**
 * Recognizes a Version Packages PR that changes nothing but version numbers, so that CI does not
 * repeat on it what the run on `main` just proved (tools/ci/README.md, "Version Packages PRs").
 *
 * Strict on purpose: anything it does not recognize gets the ordinary plan, which runs everything.
 *
 * Erasable TypeScript only, like affected.ts.
 */
import { execFileSync } from "node:child_process";

/** One changed file; `undefined` means it does not exist on that side. */
export interface FileChange {
  path: string;
  before: string | undefined;
  after: string | undefined;
}

const RELEASE_NOTES =
  /^(\.changeset\/(pre\/)?[^/]+|(apps|packages|plugins)\/[^/]+\/CHANGELOG)\.md$/;
const PACKAGE_JSON = /^(apps|packages|plugins)\/[^/]+\/package\.json$/;
/** Only release candidates: a promotion to a stable version always gets the full run. */
const CANDIDATE = /^\d+\.\d+\.\d+-rc\.\d+$/;
const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g;

function packageVersion(text: string): string {
  return String((JSON.parse(text) as { version?: unknown }).version);
}

/** Why the change is more than a version bump, or `undefined` when that is all it is. */
export function versionOnlyProblem(changes: readonly FileChange[]): string | undefined {
  const bumps = new Set<string>();
  for (const { path, before, after } of changes) {
    if (!PACKAGE_JSON.test(path) || before === undefined || after === undefined) continue;
    const from = packageVersion(before);
    const to = packageVersion(after);
    if (!CANDIDATE.test(from) || !CANDIDATE.test(to)) return `${path}: ${from} -> ${to}`;
    if (from !== to) bumps.add(`${from} ${to}`);
  }
  if (bumps.size === 0) return "no package version changed";

  for (const { path, before, after } of changes) {
    if (RELEASE_NOTES.test(path)) continue;
    if (before === undefined || after === undefined) return `${path}: added or deleted`;
    if (before.replace(VERSION, "\0") !== after.replace(VERSION, "\0"))
      return `${path}: more than a version changed`;
    const old = before.match(VERSION) ?? [];
    const now = after.match(VERSION) ?? [];
    const odd = old.findIndex((v, i) => v !== now[i] && !bumps.has(`${v} ${now[i]}`));
    if (odd !== -1) return `${path}: ${old[odd]} -> ${now[odd]} is no package's bump`;
  }
  return undefined;
}

/** The files that differ between two commits, renames listed as a deletion and an addition. */
export function readChanges(base: string, head: string, cwd: string): FileChange[] {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const range = [base, head, "--"];
  const status = git("diff", "--no-renames", "--name-status", "-z", ...range).split("\0");
  const changes: FileChange[] = [];
  for (let i = 0; i + 1 < status.length; i += 2) {
    const kind = status[i];
    const path = status[i + 1] ?? "";
    changes.push({
      path,
      before: kind === "A" ? undefined : git("show", `${base}:${path}`),
      after: kind === "D" ? undefined : git("show", `${head}:${path}`),
    });
  }
  // A mode change (or a file turned into a symlink) is no version bump and shows in no content.
  if (
    /^ (mode change|create mode (120000|160000))/m.test(
      git("diff", "--no-renames", "--summary", ...range),
    )
  )
    throw new Error("a file mode changed");
  return changes;
}
