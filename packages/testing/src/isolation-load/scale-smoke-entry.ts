import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runScaleSmoke, scaleSmokeMembers } from "./scale-smoke.js";

// Controller entry for the 4.3b wiring smoke: CAPYBARA_SCALE_AGENTS names the replica aliases,
// host 1 first. Usage: scale-smoke-entry.ts --out DIR [--members N]
const { values } = parseArgs({
  options: { out: { type: "string" }, members: { type: "string" } },
  strict: true,
});
if (!values.out) {
  console.error("Usage: scale-smoke-entry.ts --out DIR [--members N]");
  process.exit(2);
}
const members = values.members === undefined ? scaleSmokeMembers : Number(values.members);
process.exit(
  await runScaleSmoke(resolve(values.out), members).then(
    (pass) => (pass ? 0 : 1),
    (error: unknown) => {
      // Never relay remote error text, credentials or aliases.
      console.error(
        "Scale smoke failed:",
        error instanceof Error && /^(Scale|A scale|Use )/.test(error.message)
          ? error.message
          : "check the agents, local SSH setup and disposable services",
      );
      return 1;
    },
  ),
);
