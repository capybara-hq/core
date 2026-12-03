import type { DevicePersonHandle } from "@capybara-hq/plugin-sdk";

/**
 * Kernel-issued person handles (`DevicePersonHandle`, local agents spec, call 6): the kernel puts
 * one on the args of each org `ctx.ui.action` / `ctx.ui.query` handler call, for the person the
 * call runs for, and revokes it when the handler settles. A host service call with a person scope
 * is admitted only for a live handle, and the org and account come from it, never from the
 * extension. Per call and per process like a tool call's scope (`tools/call-scope.ts`): the handle
 * never leaves the process that issued it, and nothing is shared across replicas.
 */
const persons = new WeakMap<object, { orgId: string; accountId: string }>();

/** A new handle for `accountId` in `orgId`, live until {@link revokePersonHandle}. */
export function issuePersonHandle(orgId: string, accountId: string): DevicePersonHandle {
  const handle: DevicePersonHandle = Object.freeze({ kind: "device-person" as const });
  persons.set(handle, { orgId, accountId });
  return handle;
}

/** Ends the handle: later host service calls with it are refused. */
export function revokePersonHandle(handle: DevicePersonHandle): void {
  persons.delete(handle);
}

/** The org and account of a live handle the kernel issued; null for anything else. */
export function personOf(handle: unknown): { orgId: string; accountId: string } | null {
  if (typeof handle !== "object" || handle === null) return null;
  return persons.get(handle) ?? null;
}
