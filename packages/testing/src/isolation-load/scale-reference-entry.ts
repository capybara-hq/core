import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runScaleReference } from "./scale-reference.js";

// Controller entry for the 4.3b reference round: CAPYBARA_SCALE_AGENTS names the two replica
// aliases, host 1 first. Usage: scale-reference-entry.ts --out DIR
const { values } = parseArgs({ options: { out: { type: "string" } }, strict: true });
if (!values.out) {
  console.error("Usage: scale-reference-entry.ts --out DIR");
  process.exit(2);
}
// A wait that nothing can end (an agent session gone without an answer) empties the event loop:
// fail with that cause instead of Node's bare "unsettled top-level await" warning.
let settled = false;
process.once("beforeExit", () => {
  if (settled) return;
  console.error(
    "Scale reference round failed: the controller was left waiting on an agent with nothing left to run; check the agent journals and failed-steps on the hosts",
  );
  process.exit(1);
});
process.exit(
  await runScaleReference(resolve(values.out)).then(
    () => {
      settled = true;
      return 0;
    },
    (error: unknown) => {
      settled = true;
      // Never relay remote error text, credentials or aliases.
      console.error(
        "Scale reference round failed:",
        error instanceof Error &&
          /^(Scale|The reference|Missing scale|Invalid scale)/.test(error.message)
          ? error.message
          : "check the agents, local SSH setup and disposable services",
      );
      return 1;
    },
  ),
);
