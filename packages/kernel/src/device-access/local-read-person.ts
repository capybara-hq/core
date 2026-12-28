import type { DevicePersonHandle } from "@capybara-hq/plugin-sdk";

export type LocalReadMethod = "readLocalCommands" | "readLocalGoal";

export interface LocalReadScope {
  readonly method: LocalReadMethod;
  readonly extension: string;
  readonly orgId: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly check: () => void;
}

// Per invocation, in the issuing process only. Never register these with personOf:
// a read binds an observation to its caller and grants no device or host access.
const reads = new WeakMap<object, LocalReadScope>();

export function issueLocalReadPerson(scope: LocalReadScope): DevicePersonHandle {
  const binding = Object.freeze({ ...scope });
  const { method, extension, orgId, accountId, deviceId, conversationId } = binding;
  if (
    (method !== "readLocalCommands" && method !== "readLocalGoal") ||
    ![extension, orgId, accountId, deviceId, conversationId].every(
      (id) => typeof id === "string" && id.trim() !== "",
    )
  )
    throw new TypeError("Invalid local read binding");
  const handle = Object.freeze({ kind: "device-person" } as const);
  reads.set(handle, binding);
  return handle;
}

export function revokeLocalReadPerson(handle: DevicePersonHandle): void {
  reads.delete(handle);
}

export function localReadOf(handle: unknown): LocalReadScope | null {
  if (typeof handle !== "object" || handle === null) return null;
  const scope = reads.get(handle);
  if (!scope || scope.signal.aborted) return null;
  try {
    scope.check();
  } catch {
    reads.delete(handle);
    return null;
  }
  return scope.signal.aborted || !reads.has(handle) ? null : scope;
}
