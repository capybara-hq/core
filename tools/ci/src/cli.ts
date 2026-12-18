/**
 * Prints the CI plan for a diff and, under GitHub Actions, writes it to $GITHUB_OUTPUT.
 *
 *   git diff --name-only BASE...HEAD | node tools/ci/src/cli.ts
 *   node tools/ci/src/cli.ts --all "push to main"
 *   git diff --name-only BASE...HEAD | node tools/ci/src/cli.ts --isolation-load-tier EVENT LABELS [TIER]
 *
 * The last form prints the isolation-load plan (`run=true|false`, `tier=smoke|full`, `reason=…`); LABELS is the
 * PR's label names joined by commas; TIER is a manual dispatch's `tier` input.
 *
 * Fails safe: if the plan can't be computed (bad workspace file, script bug), it runs everything.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  isolationLoadPlan,
  loadWorkspace,
  type Plan,
  planAll,
  planFromFiles,
  toOutputs,
} from "./affected.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

function plan(): Plan {
  const args = process.argv.slice(2);
  if (args[0] === "--all") return planAll(args[1] ?? "run everything requested");
  try {
    const files = readFileSync(0, "utf8").split("\n");
    return planFromFiles(files, loadWorkspace(root));
  } catch (e) {
    return planAll(`could not compute the plan: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function outputs(): Record<string, string> {
  const args = process.argv.slice(2);
  if (args[0] !== "--isolation-load-tier") return toOutputs(plan());
  const event = args[1] ?? "";
  const labels = (args[2] ?? "").split(",").map((l) => l.trim());
  let files: string[] = [];
  try {
    files = readFileSync(0, "utf8").split("\n");
  } catch {
    // No diff: isolationLoadPlan fails safe to the full profile.
  }
  const requested = args[3] ?? "";
  const { run, tier, reason } = isolationLoadPlan({ event, files, labels, requested });
  return { run: String(run), tier, reason };
}

const lines = Object.entries(outputs()).map(([k, v]) => `${k}=${v.replaceAll("\n", " ")}`);
console.log(lines.join("\n"));
const out = process.env.GITHUB_OUTPUT;
if (out !== undefined && out !== "") appendFileSync(out, `${lines.join("\n")}\n`);
