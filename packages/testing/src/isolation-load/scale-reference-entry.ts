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
process.exit(
  await runScaleReference(resolve(values.out)).then(
    () => 0,
    (error: unknown) => {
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
