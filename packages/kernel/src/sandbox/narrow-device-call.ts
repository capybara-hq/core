import { isDeepStrictEqual } from "node:util";
import { deviceServiceFilesDigest } from "@capybara-hq/plugin-sdk";
import type { DeviceHostMethod } from "../extensions/isolated/codecs/device-arguments.js";
import type { NarrowOwner } from "./device-call-authority.js";

function specAllows(
  expected: NonNullable<NarrowOwner["spec"]>,
  spec: Record<string, unknown> | undefined,
  named: Record<string, unknown>,
): boolean {
  if (!spec || spec.name !== expected.service) return false;
  // The device codec permits only a name-only probe here (no files, entry, args or env).
  // The subsequent launch must still match the approved digest.
  if (named.ifRunning === true) {
    return (
      named.placement === undefined &&
      isDeepStrictEqual(spec, {
        name: expected.service,
        runtime: "node",
        entry: "",
        args: [],
        files: {},
      })
    );
  }
  try {
    return deviceServiceFilesDigest(spec.files as never) === expected.digest;
  } catch {
    return false;
  }
}

/** What a narrow owner entry binds: its device, provider and, per entry, the service and spec. */
export function narrowAllows(
  narrow: NarrowOwner,
  plugin: string,
  deviceId: string,
  method: DeviceHostMethod,
  named: Record<string, unknown>,
): boolean {
  if (narrow.deviceId !== deviceId || narrow.provider !== plugin) return false;
  // the device's own instance names no service: only its entry's method list and the device's
  // current limits (`assertWithinAuthority`) decide
  if (method === "createFileSystem" || method === "create" || method === "resume") return true;
  const spec = method === "ensureService" ? (named.spec as Record<string, unknown>) : undefined;
  // the loopback refresh only reapplies a running service's baseline, never starts one
  if (narrow.entry === "loopbackRefresh" && named.ifRunning !== true) return false;
  // a rotation or an approved start starts exactly the recorded spec (and never one without it)
  if (narrow.spec && !specAllows(narrow.spec, spec, named)) return false;
  // a reconcile status read names only its operation's own tag
  if (narrow.entry === "operationReconcile" && (!narrow.tag || named.tag !== narrow.tag))
    return false;
  // a conversation target reaches only its own plugin's services
  if (narrow.plugin !== undefined) {
    const service = spec ? spec.name : named.name;
    if (typeof service !== "string" || !service.startsWith(`${narrow.plugin}.`)) return false;
  }
  return true;
}
