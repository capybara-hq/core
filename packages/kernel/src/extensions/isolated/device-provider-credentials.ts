import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import type {
  DockerRoute,
  DockerWork,
  dockerTransport,
} from "../../sandbox/provider-transports/docker.js";
import {
  E2B_ENVD_USER_AUTH,
  type E2bAction,
  type E2bHost,
  e2bEndpointDigest,
} from "../../sandbox/provider-transports/e2b.js";
import { IsolatedRpcError } from "./rpc-frame.js";

export type CloudEngine =
  | {
      kind: "device-docker";
      route: Omit<DockerRoute, "secret">;
      profile: Parameters<typeof dockerTransport>[1];
      work: DockerWork;
      /** Issued only by kernel skills preparation, outside the work payload. */
      skillsSync?: true;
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
  engine: CloudEngine,
  store: DeviceCredentialStore,
) {
  const scope = currentScope();
  requireMatch(
    scope?.kind === "org" && scope.orgId === bound.orgId && bound.provider === engine.kind,
  );
  const orgId = scope.orgId;
  const row = await store.db
    .selectFrom("device_provider_allocations")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("allocation_id", "=", bound.generation)
    .executeTakeFirst();
  await bound.check();
  const creation = bound.method === "create" || bound.method === "createFileSystem";
  const route = engine.kind === "device-e2b" ? engine.host.route : engine.route;
  requireMatch(
    row &&
      row.org_id === orgId &&
      row.allocation_id === bound.generation &&
      row.device_id === bound.deviceId &&
      row.provider === engine.kind &&
      row.resource_role ===
        (engine.kind === "device-docker" && bound.method === "createFileSystem"
          ? "workspace"
          : "instance") &&
      row.engine_id === route.engineId &&
      row.deployment_id === route.deploymentId &&
      (creation
        ? row.state === "reserved" && row.engine_resource_id === null
        : row.state === "bound" && row.engine_resource_id === bound.instanceId),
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
        (bound.method === "createFileSystem"
          ? engine.profile.fileSystem.allocationId
          : identity.allocationId) === row.allocation_id &&
        (creation || identity.resourceId === row.engine_resource_id) &&
        identity.deviceId === row.device_id &&
        identity.fence === String(row.fence),
    );
  }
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
