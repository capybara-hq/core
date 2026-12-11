import type { Command } from "../args.js";
import { ConsentStore } from "../consent/consent-store.js";

export interface ServicesDeps {
  /** The connection's directory: consent is per device registration. */
  stateDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

const SWITCH_LINE: Record<string, string> = {
  on: "Host services: on (trusted platform plugins may run approved programs on this computer as you)",
  off: "Host services: off (the first request asks in a dialog on this computer)",
  never:
    "Host services: never (requests are refused without asking; turn on with capybara-device services enable)",
};

/**
 * `services list | enable | revoke <extension>.<service> | revoke --all`: the owner's consent to
 * host device services for one connection (device model spec §6.1). `enable` turns host services
 * on; `revoke` removes one approval, `revoke --all` turns host services off and removes every
 * approval. The connection's running program stops what no longer holds at once (its consent
 * watch).
 */
export async function servicesCommand(
  cmd: Extract<Command, { command: "services" }>,
  deps: ServicesDeps,
): Promise<number> {
  const { out, err } = deps;
  const store = new ConsentStore(deps.stateDir);
  try {
    if (cmd.action === "list") {
      const f = store.readFile();
      out(SWITCH_LINE[f.hostServices] as string);
      if (f.services.length === 0) out("Approved services: none");
      else {
        out("Approved services:");
        for (const s of f.services) out(`  ${s.id}  ${s.digest}  allowed ${s.allowedAt}`);
      }
      return 0;
    }
    if (cmd.action === "enable") {
      store.set("hostServices", "on");
      out(
        "Host services are on: each service still asks in a dialog on this computer the first time it starts.",
      );
      return 0;
    }
    if (cmd.action !== "revoke") return 1;
    if (cmd.all === true) {
      store.revokeAllServices();
      out(
        "Host services are off and every approval is removed: running host services stop now, and the next request asks again.",
      );
      return 0;
    }
    const key = cmd.key;
    const was = store.revokeService(key);
    out(
      was
        ? `Revoked ${key}. A running ${key} stops now, and its next start asks again.`
        : `${key} is not approved for this connection; nothing changed.`,
    );
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
