import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkPageStandards, spec, v2Rules } from "../page-standards.js";
import { report, root } from "./report.js";

const {
  values: { base },
} = parseArgs({ options: { base: { type: "string" } } });
if (!base) throw new Error("usage: pnpm check:page-standards --base <base commit>");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
const mergeBase = git("merge-base", base, "HEAD").trim();
// Include both paths of a rename and local edits, even before staging.
const files = [
  ...git("diff", "--name-only", "--no-renames", "-z", mergeBase, "--").split("\0"),
  ...git("ls-files", "--others", "--exclude-standard", "-z").split("\0"),
];
const current = join(root, spec);
const rulesChanged =
  files.includes(spec) &&
  v2Rules(git("show", `${mergeBase}:${spec}`)) !==
    v2Rules(existsSync(current) ? readFileSync(current, "utf8") : "");
report(
  "Page standards",
  checkPageStandards(files, rulesChanged).map((f) => ({ ...f, file: join(root, f.file) })),
);
