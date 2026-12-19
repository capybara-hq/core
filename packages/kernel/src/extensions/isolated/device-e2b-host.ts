import type { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../../infra/database/org-scope.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import type { E2bHost } from "../../sandbox/provider-transports/e2b.js";
import type { E2bEndpoint } from "../../sandbox/provider-transports/e2b-endpoint.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/** What the `device-e2b` row of the resolver table needs from the kernel (host.ts, lazily). */
export type E2bRowDeps = {
  db: Pick<KernelDb, "selectFrom">;
  endpoint: E2bEndpoint;
  /** `deployment.id`: unset refuses (spec §3.1). */
  deploymentId: () => string | undefined;
};

export type E2bHostRoute = Omit<E2bHost["route"], "apiKey" | "userAuth">;

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * The host route of a bound `device-e2b` call (spec §3.1): the allocation's pinned version, its
 * route, and that route's endpoint while the configured one still matches its digest. Nothing
 * comes from the child or the plugin's config beyond the reviewed endpoint fields.
 */
export async function e2bHostRoute(
  deps: E2bRowDeps,
  bound: BoundDeviceCall,
): Promise<E2bHostRoute> {
  const scope = currentScope();
  const deploymentId = deps.deploymentId();
  if (scope?.kind !== "org" || scope.orgId !== bound.orgId || !deploymentId) refuse();
  const row = await deps.db
    .selectFrom("device_provider_allocations")
    .select([
      "device_id",
      "provider",
      "engine_id",
      "deployment_id",
      "cleanup_credential_ref",
      "credential_origin",
    ])
    .where("org_id", "=", scope.orgId)
    .where("allocation_id", "=", bound.generation)
    .executeTakeFirst();
  const version = row?.cleanup_credential_ref;
  if (
    !version ||
    row.device_id !== bound.deviceId ||
    row.provider !== "device-e2b" ||
    row.credential_origin !== "platform" ||
    row.deployment_id !== deploymentId
  )
    refuse();
  // org-filter: deployment-wide routes and versions carry no org; the pin above is the org's.
  const route = await asPlatform("read a pinned E2B route", () =>
    deps.db
      .selectFrom("device_cleanup_credentials as c")
      .innerJoin("device_cleanup_routes as r", "r.route_version", "c.route_version")
      .select(["r.provider", "r.engine_id", "r.deployment_id", "r.endpoint_digest"])
      .where("c.version_id", "=", version)
      .executeTakeFirst(),
  );
  if (
    route?.provider !== "device-e2b" ||
    route.engine_id !== row.engine_id ||
    route.deployment_id !== row.deployment_id
  )
    refuse();
  await bound.check();
  // A changed apiUrl or domain makes this route unreachable here (reason "endpoint").
  const { apiOrigin, domain } = await deps.endpoint.resolve(route.endpoint_digest);
  return {
    engineId: row.engine_id,
    deploymentId: row.deployment_id,
    cleanupCredentialRef: version,
    apiOrigin,
    domain,
    send: deps.endpoint.sender(route.endpoint_digest),
  };
}
