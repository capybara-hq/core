import type { Selectable } from "kysely";
import type { DeviceProviderAllocationsTable } from "../../db/kernel-schema.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import type { DeviceCall } from "./codecs/device-provider.js";

type Base = Omit<BoundDeviceCall, "instanceId" | "generation">;
type Row = Selectable<DeviceProviderAllocationsTable>;

export const podUid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function requireRow(ok: unknown): asserts ok {
  if (!ok) throw new Error("Kubernetes device allocation unavailable");
}
export function kubernetesWorkspace(call: DeviceCall) {
  return (
    call.method === "createFileSystem" ||
    call.method === "destroyFileSystem" ||
    call.method === "destroyFileSystemByName"
  );
}

export function validateKubernetesAllocation(row: Row, base: Base, call: DeviceCall) {
  requireRow(base.method === call.method);
  const fs = kubernetesWorkspace(call);
  const a = call.args;
  const byName = call.method === "destroyByName" || call.method === "destroyFileSystemByName";
  const create = call.method === "create" || call.method === "createFileSystem";
  const name = `cap-device-${base.deviceId}`;
  requireRow(
    row.org_id === base.orgId &&
      row.device_id === base.deviceId &&
      row.provider === "device-kubernetes" &&
      row.provider === base.provider &&
      row.credential_origin === "keyless" &&
      row.cleanup_credential_ref === null &&
      row.resource_role === (fs ? "workspace" : "instance") &&
      (fs ? row.parent_fs_allocation_id === null : !!row.parent_fs_allocation_id) &&
      (!("h" in a) || a.h.id === row.engine_resource_id) &&
      (!("name" in a) || a.name === name) &&
      (!("fileSystem" in a) || a.fileSystem.id === name) &&
      (row.state === "reserved"
        ? (byName || create) && row.engine_resource_id === null
        : row.state === "bound" &&
          call.method !== "create" &&
          (fs
            ? row.engine_resource_id === name
            : row.engine_resource_id &&
              podUid.test(row.engine_resource_id) &&
              (row.kubernetes_incarnation || byName || call.method === "destroy"))),
  );
}
