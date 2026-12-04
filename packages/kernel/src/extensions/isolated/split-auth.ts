import type { KernelConfig } from "../../config/schema.js";

/**
 * Split database mode refuses the isolated tier until the isolated gate authenticates for the
 * child: today the child would hold its extension's password (automatic extension login
 * provisioning spec, "Isolated tier").
 */
export class IsolatedAuthError extends Error {
  readonly code = "isolated_auth";

  constructor() {
    super(
      "isolated_auth: Isolated extensions cannot run in split database mode until the isolated gate authenticates for them",
    );
    this.name = "IsolatedAuthError";
  }
}

/** The one place that refuses activating an isolated extension in split database mode. */
export function assertIsolatedDatabaseAuth(mode: KernelConfig["db"]["mode"]): void {
  if (mode === "split") throw new IsolatedAuthError();
}
