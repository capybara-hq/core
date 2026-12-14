import type { Command } from "../args.js";
import { ConsentStore } from "../consent/consent-store.js";
export function servicesCommand(
  cmd: Extract<Command, { command: "services" }>,
  deps: { stateDir: string; out: (line: string) => void; err: (line: string) => void },
) {
  try {
    const store = new ConsentStore(deps.stateDir);
    const result =
      cmd.action === "list" ? store.readFile() : store.set("hostServices", cmd.action === "enable");
    deps.out(`Host services: ${result.hostServices ? "on" : "off"}`);
    return 0;
  } catch (error) {
    deps.err((error as Error).message);
    return 1;
  }
}
