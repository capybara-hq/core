import { execFileSync } from "node:child_process";
import {
  type BaseMigrationNames,
  checkAppliedMigrations as checkApplied,
  checkMigrationNumbers,
  migrationFileMatcher,
} from "@capybara-hq/plugin-tools";
import type { Finding } from "./source.js";

/**
 * Core's applied migrations: the kernel's (`packages/kernel/src/migrations/*.sql`) and the plugins'
 * (`plugins/<name>/migrations/*.sql`). The checks themselves are plugin-tools'
 * `checkAppliedMigrations` and `checkMigrationNumbers`.
 */
export const isMigrationFile = migrationFileMatcher([
  "packages/kernel/src/migrations",
  "plugins/*/migrations",
]);

const PLUGIN_MANIFEST = /^plugins\/([^/]+)\/\.capybara-plugin\/plugin\.json$/;
const PLUGIN_MIGRATION = /^plugins\/([^/]+)\/migrations\/[^/]+$/;

/**
 * Drops the deletions of migrations whose whole plugin the diff deletes (its
 * `.capybara-plugin/plugin.json` deleted or renamed away in the same diff): the plugin moved to
 * another repository (as the official plugins moved to capybara-hq/plugins) and its migrations with
 * it, so no database of this repository's kernel loses a schema it still loads. A migration
 * deleted while its plugin stays, or edited, renamed or retyped, is still reported.
 */
export function withoutRemovedPlugins(nameStatus: string): string {
  const lines = nameStatus.split("\n");
  const removed = new Set<string>();
  for (const line of lines) {
    const [status = "", from = ""] = line.split("\t");
    if (status[0] !== "D" && status[0] !== "R") continue;
    const m = PLUGIN_MANIFEST.exec(from);
    if (m?.[1] !== undefined) removed.add(m[1]);
  }
  if (removed.size === 0) return nameStatus;
  return lines
    .filter((line) => {
      const [status = "", from = ""] = line.split("\t");
      if (status[0] !== "D") return true;
      const plugin = PLUGIN_MIGRATION.exec(from)?.[1];
      return plugin === undefined || !removed.has(plugin);
    })
    .join("\n");
}

/** A migration moved to another number with its content unchanged, and why. */
export interface Renumbered {
  from: string;
  to: string;
  reason: string;
}

/**
 * Renumbers that may rename a migration of the base. Only for a collision that already reached
 * `main` (two PRs taking the same numbers while neither had the other in its base): the file merged
 * last and not released moves above the other, content unchanged (git reports `R100`), so databases
 * that ran the other file are not refused as out of order. An entry is only read by the diff of the
 * PR that makes the rename; a later PR may remove it.
 */
export const RENUMBERED_MIGRATIONS: readonly Renumbered[] = [
  {
    from: "packages/kernel/src/migrations/0109_agent_skill_sharing.sql",
    to: "packages/kernel/src/migrations/0111_agent_skill_sharing.sql",
    reason: "#169 and #171 both took 0109; #169's was merged last and not released",
  },
  {
    from: "packages/kernel/src/migrations/0110_skill_share_requests.sql",
    to: "packages/kernel/src/migrations/0112_skill_share_requests.sql",
    reason: "#169 and #171 both took 0110; #169's was merged last and not released",
  },
  {
    from: "packages/kernel/src/migrations/0239_extension_db_logins.sql",
    to: "packages/kernel/src/migrations/0240_extension_db_logins.sql",
    reason:
      "main's #1474 took 0239; the integration branch feat/extension-login-provisioning was never released",
  },
  {
    from: "packages/kernel/src/migrations/0240_extension_db_logins.sql",
    to: "packages/kernel/src/migrations/0241_extension_db_logins.sql",
    reason:
      "main took 0240 (directory_sync_state); the integration branch feat/extension-login-provisioning was never released",
  },
  {
    from: "packages/kernel/src/migrations/0241_extension_db_login_reconcile.sql",
    to: "packages/kernel/src/migrations/0242_extension_db_login_reconcile.sql",
    reason:
      "main took 0240 (directory_sync_state); the integration branch feat/extension-login-provisioning was never released",
  },
];

/** Drops the `R100` lines of `nameStatus` that match an entry of `renumbered` exactly. */
export function withoutListedRenumbers(
  nameStatus: string,
  renumbered: readonly Renumbered[],
): string {
  return nameStatus
    .split("\n")
    .filter((line) => {
      const [status = "", from = "", to = ""] = line.split("\t");
      return !(status === "R100" && renumbered.some((r) => r.from === from && r.to === to));
    })
    .join("\n");
}

/** plugin-tools' `checkAppliedMigrations` on core's migrations ({@link isMigrationFile}). */
export const checkAppliedMigrations = (
  nameStatus: string,
  renumbered: readonly Renumbered[] = RENUMBERED_MIGRATIONS,
): Finding[] =>
  checkApplied(
    withoutListedRenumbers(withoutRemovedPlugins(nameStatus), renumbered),
    isMigrationFile,
  );

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

/**
 * `git diff --name-status -M` from the merge base of `base` and HEAD to the working tree: the
 * branch's commits plus staged, unstaged and untracked files (an untracked file is an `A` line).
 * In CI the tree is clean, so this equals the committed diff `<base>...HEAD`; locally
 * (`pnpm verify --fast`) a migration not committed yet is checked too.
 */
export function workingTreeNameStatus(cwd: string, base: string): string {
  const mergeBase = git(cwd, ["merge-base", base, "HEAD"]).trim();
  const tracked = git(cwd, [
    "diff",
    "--name-status",
    "--no-ext-diff",
    "--relative",
    "-M",
    mergeBase,
  ]).trimEnd();
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"])
    .split("\n")
    .filter((f) => f !== "")
    .map((f) => `A\t${f}`);
  return [tracked, ...untracked].filter((l) => l !== "").join("\n");
}

/**
 * The applied-migrations check on the merge base of `<base>` and HEAD against the working tree
 * ({@link workingTreeNameStatus}) in `cwd` (the repository root).
 */
export function diffAppliedMigrations(cwd: string, base: string): Finding[] {
  return checkAppliedMigrations(workingTreeNameStatus(cwd, base));
}

/**
 * Drops the added files (an `A` entry, or the destination of a `C` / `R` entry) that already exist
 * at `mainRef` under the same path: they were numbered and checked when they landed on `main`, and
 * reach a PR's diff only because the branch merged `main` while the PR targets a long-lived
 * integration branch that has not. With no `onMain` predicate the diff is returned as is.
 */
export function withoutFilesOnMain(
  nameStatus: string,
  onMain: ((path: string) => boolean) | undefined,
): string {
  if (onMain === undefined) return nameStatus;
  return nameStatus
    .split("\n")
    .filter((line) => {
      const parts = line.split("\t");
      const kind = parts[0]?.[0];
      let added: string | undefined;
      if (kind === "A") added = parts[1];
      else if (kind === "C" || kind === "R") added = parts[2];
      return added === undefined || !onMain(added);
    })
    .join("\n");
}

/**
 * plugin-tools' `migration-number-behind-base` on the same diff as {@link diffAppliedMigrations}:
 * every migration the branch adds to {@link isMigrationFile}'s directories (committed or not) is
 * numbered above the highest number of its directory at `<base>` itself (`git ls-tree <base>`, so
 * a number the base released after the branch started counts). With a local `origin/main` as the
 * base this catches a number that main took meanwhile before CI's merge commit does.
 *
 * A file that already exists at `mainRef` (default `origin/main`, never fetched; when the ref does
 * not resolve nothing is exempt) is not new: a PR into an integration branch that merged `main`
 * would otherwise be held to numbers above the integration branch's own highest for main's files.
 */
export function diffNewMigrationNumbers(
  cwd: string,
  base: string,
  mainRef = "origin/main",
): Finding[] {
  const listed = new Map<string, string[]>();
  const baseNames: BaseMigrationNames = (dir) => {
    let names = listed.get(dir);
    if (names === undefined) {
      names = git(cwd, ["ls-tree", "--name-only", base, "--", `${dir || "."}/`])
        .split("\n")
        .filter((p) => p !== "")
        .map((p) => p.slice(p.lastIndexOf("/") + 1));
      listed.set(dir, names);
    }
    return names;
  };
  const mainResolves = (() => {
    try {
      git(cwd, ["rev-parse", "--verify", "--quiet", `${mainRef}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  })();
  const onMain = mainResolves
    ? (path: string) => {
        try {
          execFileSync("git", ["cat-file", "-e", `${mainRef}:${path}`], {
            cwd,
            stdio: "ignore",
          });
          return true;
        } catch {
          return false;
        }
      }
    : undefined;
  return checkMigrationNumbers(
    withoutFilesOnMain(workingTreeNameStatus(cwd, base), onMain),
    isMigrationFile,
    baseNames,
  );
}
