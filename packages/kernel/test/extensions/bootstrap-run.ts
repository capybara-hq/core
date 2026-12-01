import type { BootstrapService } from "../../src/extensions/bootstrap.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";

/** A direct bootstrap call enters the same deployment scope as kernel startup and the CLI. */
export function runBootstrap(
  bootstrap: Pick<BootstrapService, "run">,
  options: Parameters<BootstrapService["run"]>[0],
) {
  return asPlatform("bootstrap fixture applies the deployment manifest", () =>
    bootstrap.run(options),
  );
}
