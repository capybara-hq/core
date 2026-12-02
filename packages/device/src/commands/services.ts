import type { Command } from "../args.js";
import { HostConsentStore } from "../services/host-consent.js";

/** Printed before a host service is allowed (by --yes or a confirmed prompt). */
export const HOST_SERVICE_ALLOW_TEXT =
  "A host service runs outside the device sandbox as you, on this machine, with your files, " +
  "credentials and network, whenever the deployment starts it for you. This allows exactly the " +
  "files above: an upgrade that changes them asks again.";

export const HOST_SERVICE_PROMPT = "Allow? [y/N] ";

export const HOST_SERVICE_NEEDS_YES =
  "Nothing changed. To allow the host service, add --yes (or answer y at the prompt).";

export interface ServicesDeps {
  /** The machine directory (`~/.config/capybara-device`): the consent file is shared by all connections. */
  machineDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Asks on the terminal; absent when standard input is not one. */
  ask?: (question: string) => Promise<string>;
}

/**
 * `services list | allow <extension>.<service> | revoke <extension>.<service>`: the owner's
 * consent to host device services on this machine (local agents spec, call 3). `allow` allows
 * the digest a start asked for (shown first, then confirmed); `revoke` removes the consent, and
 * every running program stops the service at its next policy check (a request to it is refused at
 * once).
 */
export async function servicesCommand(
  cmd: Extract<Command, { command: "services" }>,
  deps: ServicesDeps,
): Promise<number> {
  const { out, err } = deps;
  const store = new HostConsentStore(deps.machineDir);
  try {
    if (cmd.action === "list") {
      const { allowed, pending } = store.list();
      if (allowed.length === 0 && pending.length === 0) {
        out("No host services are allowed or waiting for consent on this machine.");
        return 0;
      }
      out(allowed.length > 0 ? "Allowed:" : "Allowed: none");
      for (const a of allowed) out(`  ${a.key}  ${a.digest}  allowed ${a.allowedAt}`);
      out(pending.length > 0 ? "Waiting for consent:" : "Waiting for consent: none");
      for (const p of pending) out(`  ${p.key}  ${p.digest}  asked ${p.seenAt}`);
      if (pending.length > 0) out("Allow one with: capybara-device services allow <key>");
      return 0;
    }
    if (cmd.action === "revoke") {
      const was = store.revoke(cmd.key);
      out(
        was
          ? `Revoked ${cmd.key}. A running ${cmd.key} stops within seconds, and its next start asks for consent again.`
          : `${cmd.key} is not allowed on this machine; nothing changed.`,
      );
      return 0;
    }
    const pending = store.pending(cmd.key);
    if (!pending) {
      err(
        `Nothing waits for consent for ${cmd.key}: start it from Capybara first, then run this again.`,
      );
      return 1;
    }
    const dot = cmd.key.indexOf(".");
    out(`Extension: ${cmd.key.slice(0, dot)}`);
    out(`Service: ${cmd.key.slice(dot + 1)}`);
    out(`Files digest: ${pending.digest}`);
    out(HOST_SERVICE_ALLOW_TEXT);
    if (cmd.yes !== true) {
      if (deps.ask === undefined) {
        err(HOST_SERVICE_NEEDS_YES);
        return 2;
      }
      const answer = (await deps.ask(HOST_SERVICE_PROMPT)).trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        err("Nothing changed.");
        return 1;
      }
    }
    // the digest shown is the one allowed: a start that asked with other files meanwhile is refused
    const allowed = store.allow(cmd.key, pending.digest);
    out(`Allowed ${allowed.key} with files ${allowed.digest}.`);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
