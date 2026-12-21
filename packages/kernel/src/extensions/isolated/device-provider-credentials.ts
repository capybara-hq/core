import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import {
  type DockerRoute,
  type DockerWork,
  dockerNames,
  type dockerTransport,
} from "../../sandbox/provider-transports/docker.js";
import {
  E2B_ENVD_USER_AUTH,
  type E2bAction,
  type E2bHost,
  e2bEndpointDigest,
} from "../../sandbox/provider-transports/e2b.js";
import type { DeviceCall } from "./codecs/device-provider.js";
import type { takeKubernetesRow } from "./device-kubernetes-host.js";
import { validateKubernetesAllocation } from "./kubernetes-allocation.js";
import { IsolatedRpcError } from "./rpc-frame.js";

export type CloudEngine =
  | ReturnType<typeof takeKubernetesRow>
  | {
      kind: "device-docker";
      route: Omit<DockerRoute, "secret">;
      profile: Parameters<typeof dockerTransport>[1];
      work: DockerWork;
      /** Issued only by kernel skills preparation, outside the work payload. */
      skillsSync?: true;
      call?: DeviceCall;
    }
  | {
      kind: "device-e2b";
      host: Omit<E2bHost, "route" | "db"> & {
        route: Omit<E2bHost["route"], "apiKey" | "userAuth">;
      };
      generation: string;
      work: E2bAction;
    };

/** Read capability: `CloudCredentials` in production. The host retains route metadata separately
 * from the retained version. Neither the plugin's secret namespace nor a latest key is eligible.
 * This adapter has no write, rotate, list, recovery or deletion operation. */
export interface DeviceCredentialStore {
  readonly db: Pick<KernelDb, "selectFrom">;
  describe(orgId: string, allocationId: string): Promise<unknown>;
  open(
    orgId: string,
    allocationId: string,
    namespace: "kernel",
    name: "device-docker" | "device-e2b",
    version: string,
  ): Promise<unknown>;
}

function requireMatch(value: unknown): asserts value {
  if (!value) throw new IsolatedRpcError("refused");
}
const value = z.string().min(1);
const e2b = z.strictObject({ apiKey: value });
const docker = z.strictObject({ registryAuth: value });

/** Resolve a version only after the admitted route matches both the immutable
 * allocation and the independently retained destination. No caller-selected key. */
export async function resolveCloudCredentials(
  bound: BoundDeviceCall,
  engine:
    | CloudEngine
    | Pick<Extract<CloudEngine, { kind: "device-docker" }>, "kind" | "route" | "profile">,
  store?: DeviceCredentialStore,
) {
  const scope = currentScope();
  requireMatch(
    scope?.kind === "org" && scope.orgId === bound.orgId && bound.provider === engine.kind,
  );
  const orgId = scope.orgId;
  const db = engine.kind === "device-kubernetes" ? engine.host.db : store?.db;
  requireMatch(db);
  const row = await db
    .selectFrom("device_provider_allocations")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("allocation_id", "=", bound.generation)
    .executeTakeFirst();
  await bound.check();
  const creation = bound.method === "create" || bound.method === "createFileSystem";
  const workspace =
    (engine.kind === "device-docker" || engine.kind === "device-kubernetes") &&
    (bound.method === "createFileSystem" ||
      bound.method === "destroyFileSystem" ||
      bound.method === "destroyFileSystemByName");
  if (engine.kind === "device-kubernetes") {
    requireMatch(row);
    validateKubernetesAllocation(row, bound, engine.call);
    const { identity: i, fileSystem, incarnation } = engine.profile;
    const names = dockerNames(bound.deviceId, row.instance_generation);
    requireMatch(
      row.engine_id === i.engineId &&
        row.deployment_id === i.deploymentId &&
        row.allocation_id === bound.generation &&
        row.deployment_id === engine.host.deploymentId &&
        i.orgId === orgId &&
        i.deviceId === row.device_id &&
        i.provider === row.provider &&
        i.generation === row.instance_generation &&
        i.allocationId === row.allocation_id &&
        i.role === row.resource_role &&
        i.fence === String(row.fence) &&
        fileSystem.allocationId === (workspace ? row.allocation_id : row.parent_fs_allocation_id) &&
        (workspace
          ? row.engine_resource_id === null || row.engine_resource_id === names.fileSystem
          : i.resourceId === (row.engine_resource_id ?? "") &&
            incarnation === (row.kubernetes_incarnation ?? undefined)) &&
        bound.instanceId ===
          (workspace
            ? names.fileSystem
            : creation || bound.method === "destroyByName"
              ? names.container
              : i.resourceId),
    );
    return { kind: engine.kind };
  }
  const route = engine.kind === "device-e2b" ? engine.host.route : engine.route;
  requireMatch(
    row &&
      row.org_id === orgId &&
      row.allocation_id === bound.generation &&
      row.device_id === bound.deviceId &&
      row.provider === engine.kind &&
      row.resource_role === (workspace ? "workspace" : "instance") &&
      row.engine_id === route.engineId &&
      row.deployment_id === route.deploymentId &&
      (creation
        ? row.state === "reserved" && row.engine_resource_id === null
        : row.state === "bound" &&
          (engine.kind === "device-docker" && bound.method === "destroyByName"
            ? bound.instanceId === dockerNames(bound.deviceId, row.instance_generation).container
            : row.engine_resource_id === bound.instanceId)),
  );
  const version = row.cleanup_credential_ref;
  if (engine.kind === "device-e2b") {
    requireMatch(
      version &&
        engine.host.route.cleanupCredentialRef === version &&
        engine.host.profile.digest === row.profile_digest &&
        engine.generation === row.instance_generation,
    );
  } else {
    const identity = engine.profile.identity;
    requireMatch(
      identity.generation === row.instance_generation &&
        identity.orgId === orgId &&
        identity.provider === row.provider &&
        identity.engineId === row.engine_id &&
        identity.deploymentId === row.deployment_id &&
        (workspace ? engine.profile.fileSystem.allocationId : identity.allocationId) ===
          row.allocation_id &&
        (creation ||
          (workspace ? `cap-device-${bound.deviceId}` : identity.resourceId) ===
            row.engine_resource_id) &&
        identity.deviceId === row.device_id &&
        identity.fence === String(row.fence),
    );
  }
  requireMatch(store);
  const retained = await store.describe(orgId, row.allocation_id);
  await bound.check();
  const source = {
    orgId,
    deviceId: row.device_id,
    allocationId: row.allocation_id,
    provider: row.provider,
    engineId: row.engine_id,
    deploymentId: row.deployment_id,
    version,
    namespace: "kernel" as const,
    name: engine.kind,
    ...(engine.kind === "device-e2b"
      ? {
          endpointDigest: e2bEndpointDigest(
            engine.host.route.apiOrigin,
            engine.host.route.domain,
          ).toString("hex"),
        }
      : { origin: engine.route.origin }),
  };
  requireMatch(isDeepStrictEqual(retained, source));
  // Docker accepts the base64 encoding of an empty auth object for public registries.
  if (engine.kind === "device-docker" && row.credential_origin === "keyless" && version === null)
    return { kind: engine.kind, secret: () => "e30=" };
  if (engine.kind === "device-docker" && bound.method !== "create")
    return {
      kind: engine.kind,
      secret: (): never => {
        throw new IsolatedRpcError("refused");
      },
    };
  requireMatch(version);
  const secret = await store.open(
    source.orgId,
    source.allocationId,
    source.namespace,
    source.name,
    version,
  );
  await bound.check();
  if (engine.kind === "device-docker") {
    const { registryAuth } = docker.parse(secret);
    return { kind: engine.kind, secret: () => registryAuth };
  }
  return { kind: engine.kind, ...e2b.parse(secret), userAuth: E2B_ENVD_USER_AUTH };
}
