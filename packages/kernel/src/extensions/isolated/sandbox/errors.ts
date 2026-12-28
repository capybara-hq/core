import type { ExtensionEngineCapacityKind } from "../engine-policy.js";

export class ExtensionSandboxError extends Error {
  override readonly name: string = "ExtensionSandboxError";
}

/**
 * The guard refused a launch for capacity. `kind` (see `ExtensionEngineCapacityKind`): `launches`
 * is transient (no launch slot freed within the guard's wait); `sandboxes` and `budget` are the
 * node's limits and last until sandboxes end.
 */
export class ExtensionSandboxCapacityError extends ExtensionSandboxError {
  override readonly name = "ExtensionSandboxCapacityError";

  constructor(
    message: string,
    readonly kind: ExtensionEngineCapacityKind,
  ) {
    super(message);
  }
}

/** The daemon may have accepted create or start before its response arrived. */
export class ExtensionSandboxUnconfirmedCleanupError extends ExtensionSandboxError {
  constructor(readonly retryRemove: () => Promise<void>) {
    super("The isolated sandbox could not be confirmed removed");
  }
}
