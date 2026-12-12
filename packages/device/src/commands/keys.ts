import type { Command } from "../args.js";
import { CommandLog } from "../command-log.js";
import { KeyStore } from "../keys/key-store.js";
import { Revocations } from "../keys/revocations.js";
import { type LoginDeps, login } from "./login.js";

export interface KeysDeps {
  /** The connection: its directory, deployment and device. */
  conn: { stateDir: string; url: string; deviceId: string };
  out: (line: string) => void;
  err: (line: string) => void;
  /** What `keys add` runs the link flow with (`login`'s dependencies). */
  login: Omit<LoginDeps, "keysAdd">;
  /** The clock of a removal's revocation time (default: `Date.now`). */
  now?: () => number;
}

/**
 * `keys list | add | remove <fingerprint>` (device model spec §5.4, §6.1): the signing keys
 * pinned for one connection. `add` runs the link flow again without the sandbox probe and the
 * consent question and replaces the pinned keys (the recovery path when every key is lost);
 * `remove` unpins a key, records its revocation time (a replayed `key-add` of it is refused) and
 * stops what its delegations admitted (the running program follows the file).
 */
export async function keysCommand(
  cmd: Extract<Command, { command: "keys" }>,
  deps: KeysDeps,
): Promise<number> {
  const { out, err, conn } = deps;
  const store = new KeyStore(conn.stateDir);
  try {
    if (cmd.action === "list") {
      const keys = await store.views();
      if (keys.length === 0) {
        out(
          "No signing key is pinned for this connection: approvals that widen what this device may do are refused. Run capybara-device keys add.",
        );
        return 0;
      }
      out("Signing keys pinned for this connection:");
      for (const k of keys) out(`  ${k.clientName}  ${k.fingerprint}  (${k.kind}, ${k.keyId})`);
      return 0;
    }
    if (cmd.action === "add")
      return await login(
        { command: "login", url: conn.url, browser: cmd.browser },
        { ...deps.login, keysAdd: { deviceId: conn.deviceId } },
      );
    const key = (await store.views()).find((k) => k.fingerprint === cmd.fingerprint);
    if (!key) {
      err(`No pinned key has the fingerprint ${cmd.fingerprint} (see capybara-device keys list).`);
      return 1;
    }
    const at = (deps.now ?? Date.now)();
    // the revocation first: a key-add of it signed before now is refused from here on
    const revocations = new Revocations(conn.stateDir);
    revocations.revokeKey(key.keyId, at);
    revocations.revokeSubject(`key:${key.keyId}`, at);
    store.remove(key.keyId, at);
    new CommandLog(conn.stateDir).append({
      time: new Date(at).toISOString(),
      op: "keys",
      tag: null,
      actor: null,
      exitCode: null,
      detail: `removed ${key.keyId} ${key.fingerprint} (${key.clientName})`,
      signedBy: "machine",
    });
    out(
      `Removed ${key.clientName} (${key.fingerprint}). The delegations it signed stop working now; a running command they admitted is stopped. The private hosts and directories it approved earlier stay until you revoke them.`,
    );
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
