/**
 * Plans the image release (see images.ts, images-release.ts) and, under GitHub Actions, writes the plan
 * to $GITHUB_OUTPUT.
 *
 *   pnpm release:images --mode auto|manual|dry-run
 *
 * Reads the tag from apps/capybara/package.json (this tree's own version, the only one it builds).
 * `auto` and `manual` ask npm whether the first release has happened and ghcr.io which tags exist
 * (GITHUB_TOKEN from the environment, when set, for packages that are not public). Outputs: version,
 * push, build (any image to build) and matrix (JSON list of the targets, each with its `latest`).
 */
import { appendFileSync } from "node:fs";
import { type ImageMode, listTags, tagRevision, tagState } from "./images.js";
import { imageOutputs, planImageRelease } from "./images-release.js";

const MODES: readonly ImageMode[] = ["auto", "manual", "dry-run"];

function usage(msg: string): never {
  console.error(`${msg}\nusage: pnpm release:images --mode auto|manual|dry-run`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--mode") usage("expected --mode <mode>");
const mode = args[1] as ImageMode;
if (!MODES.includes(mode)) usage(`unknown mode ${args[1]}`);

const githubToken = process.env.GITHUB_TOKEN;
const sourceRevision = process.env.GITHUB_SHA?.trim() || undefined;
if (process.env.GITHUB_ACTIONS === "true" && mode !== "dry-run" && !sourceRevision) {
  console.error("image release plan failed: GITHUB_SHA is required under GitHub Actions");
  process.exit(1);
}

try {
  const plan = await planImageRelease({
    mode,
    sourceRevision,
    tagState: (image, tag) => tagState(image, tag, { githubToken }),
    tagRevision: (image, tag) => tagRevision(image, tag, { githubToken }),
    listTags: (image) => listTags(image, { githubToken }),
  });
  console.log(plan.reason);
  // In the run summary too, e.g. the bootstrap gate's "nothing planned" on the first npm release.
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::notice::images: ${plan.reason}`);
  const lines = imageOutputs(plan);
  process.stdout.write(lines);
  const out = process.env.GITHUB_OUTPUT;
  if (out !== undefined && out !== "") appendFileSync(out, lines);
} catch (e) {
  console.error(`image release plan failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
