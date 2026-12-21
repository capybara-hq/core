import { z } from "zod";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";

type Origin = Readonly<{ engineId: string; deploymentId: string }>;
type Provider = "device-e2b" | "device-docker" | "device-kubernetes";
type Target = Origin & { provider: Provider; resourceId: string; orgId: string };

function refuse(): never {
  throw new Error("Device inspection binding unavailable");
}
function requireOrg(orgId: string) {
  const scope = currentScope();
  if (!orgId || scope?.kind !== "org" || scope.orgId !== orgId) refuse();
}

/** Resolve on every dispatch check, including takeover. Never pick the newest of two live rows. */
export function currentAllocation(
  db: Pick<KernelDb, "selectFrom">,
  { engineId, deploymentId }: Origin,
) {
  return async (orgId: string, deviceId: string) => {
    requireOrg(orgId);
    const rows = await db
      .selectFrom("device_provider_allocations")
      .select([
        "org_id",
        "device_id",
        "provider",
        "allocation_id",
        "instance_generation",
        "engine_resource_id",
        "deployment_id",
        "engine_id",
      ])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("resource_role", "=", "instance")
      .where("state", "=", "bound")
      .limit(2)
      .execute();
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row?.engine_resource_id ||
      row.engine_id !== engineId ||
      row.deployment_id !== deploymentId ||
      (row.provider !== "device-e2b" &&
        row.provider !== "device-docker" &&
        row.provider !== "device-kubernetes")
    )
      refuse();
    return Object.freeze({
      orgId: row.org_id,
      deviceId: row.device_id,
      provider: row.provider,
      instanceId: row.engine_resource_id,
      allocationId: row.allocation_id,
      instanceGeneration: row.instance_generation,
    });
  };
}

const metadata = z.record(z.string(), z.unknown());
const e2b = z.object({ sandboxID: z.string(), metadata });
const docker = z.object({ Id: z.string(), Config: z.object({ Labels: metadata }) });

/** The host binds this function to a single authenticated endpoint. Responses
 * describe the resource only. Neither the target nor the reply chooses the route. */
interface AuthenticatedTransport extends Origin {
  readonly provider: Provider;
  readonly inspect: (this: void, resourceId: string, signal: AbortSignal) => Promise<unknown>;
}

export function hostInspectionRoute({
  engineId,
  deploymentId,
  provider,
  inspect,
}: AuthenticatedTransport) {
  if (
    !engineId ||
    !deploymentId ||
    (provider !== "device-e2b" && provider !== "device-docker" && provider !== "device-kubernetes")
  )
    refuse();
  return async (target: Target, signal: AbortSignal) => {
    const { orgId, resourceId } = target;
    requireOrg(orgId);
    if (
      target.provider !== provider ||
      target.engineId !== engineId ||
      target.deploymentId !== deploymentId ||
      !resourceId
    )
      refuse();
    signal.throwIfAborted();
    const raw = await inspect(resourceId, signal);
    signal.throwIfAborted();
    requireOrg(orgId);
    if (provider === "device-e2b") {
      const result = e2b.safeParse(raw);
      if (!result.success || result.data.sandboxID !== resourceId) refuse();
      return Object.freeze({
        engineId,
        deploymentId,
        sandboxID: result.data.sandboxID,
        metadata: Object.freeze(result.data.metadata),
      });
    }
    if (provider === "device-kubernetes") {
      const pod = z
        .object({ metadata: z.object({ uid: z.uuid(), labels: metadata }) })
        .safeParse(raw);
      if (!pod.success || pod.data.metadata.uid !== resourceId) refuse();
      return Object.freeze({
        engineId,
        deploymentId,
        uid: resourceId,
        labels: Object.freeze(pod.data.metadata.labels),
      });
    }
    const result = docker.safeParse(raw);
    if (!result.success || result.data.Id !== resourceId) refuse();
    return Object.freeze({
      engineId,
      deploymentId,
      Id: result.data.Id,
      Config: Object.freeze({ Labels: Object.freeze(result.data.Config.Labels) }),
    });
  };
}
