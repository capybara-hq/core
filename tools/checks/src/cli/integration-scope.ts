import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  addedScopeExceptions,
  type ScopeBaseline,
  unusedScopeExceptions,
} from "../integration-scope.js";
import { report, root } from "./report.js";

const path = "packages/testing/test/integration-scope-exceptions.json";
// The reviewed seed for the PR that introduces the list. Once main has it, only the PR base counts.
const initialBaseline = "2bdde8c431599e510b5ce57b79f29bcfeacf95fc";
const { values } = parseArgs({
  options: {
    base: { type: "string" },
    "observed-dir": { type: "string" },
    shards: { type: "string" },
  },
});
const observed = values["observed-dir"];
if (Boolean(values.base) === Boolean(observed) || (values.shards !== undefined && !observed)) {
  console.error(
    "usage: pnpm check:integration-scope --base <commit> | --observed-dir <directory> [--shards <count>]",
  );
  process.exit(2);
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const parse = (json: string) => JSON.parse(json) as ScopeBaseline;
const file = join(root, path);
const current = existsSync(file) ? parse(readFileSync(file, "utf8")) : {};
if (values.base) {
  const base = git("rev-parse", "--verify", "--end-of-options", `${values.base}^{commit}`).trim();
  const baseHasList = git("ls-tree", "--name-only", base, "--", path).trim();
  const baseRemovedList =
    !baseHasList && git("log", "-1", "--full-history", "--format=%H", base, "--", path).trim();
  const before = baseRemovedList
    ? {}
    : parse(git("show", `${baseHasList ? base : initialBaseline}:${path}`));
  report(
    "Integration scope exceptions",
    addedScopeExceptions(before, current).map((key) => ({
      file,
      line: 1,
      rule: "integration-scope-added",
      message: `remove the added exception and scope the query: ${key}`,
    })),
  );
} else if (observed) {
  const reports = readdirSync(observed).filter((name) => /^scope-hits-\d+\.txt$/.test(name));
  if (reports.length === 0) throw new Error(`No scope hit reports found in ${observed}`);
  if (values.shards !== undefined) {
    const total = Number(values.shards);
    if (
      !Number.isSafeInteger(total) ||
      total < 1 ||
      reports.length !== total ||
      reports.some((name) => {
        const shard = Number(name.slice("scope-hits-".length, -".txt".length));
        return shard < 1 || shard > total || name !== `scope-hits-${shard}.txt`;
      })
    ) {
      throw new Error(`Expected complete scope hit reports for ${values.shards} shards`);
    }
  }
  const hits = new Set(
    reports.flatMap((name) => readFileSync(join(observed, name), "utf8").split(/\r?\n/)),
  );
  const stale = unusedScopeExceptions(current, hits);
  for (const key of stale) console.warn(`integration-scope-unused: ${key}`);
  console.log(
    `${stale.length} deferred scope exceptions were unused across ${reports.length} shards`,
  );
}
