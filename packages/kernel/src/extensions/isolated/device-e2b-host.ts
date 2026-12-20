import type { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../../infra/database/org-scope.js";
import { kernelMeter } from "../../infra/metrics/kernel-metrics.js";
import type { E2bCreateBackend } from "../../sandbox/e2b-create.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import type { E2bHost } from "../../sandbox/provider-transports/e2b.js";
import {
  type E2bEndpoint,
  e2bEndpointDigest,
} from "../../sandbox/provider-transports/e2b-endpoint.js";
import { e2bProfile } from "../../sandbox/provider-transports/e2b-profile.js";
import type { CloudEngine } from "./device-provider-credentials.js";
import type { ReviewedE2bConfig } from "./e2b-config.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/** What the `device-e2b` row of the resolver table needs from the kernel (host.ts, lazily). */
export type E2bRowDeps = {
  db: Pick<KernelDb, "selectFrom">;
  endpoint: E2bEndpoint;
  idleMinutes?: () => number;
  waitForOutput?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** `deployment.id`: unset refuses (spec §3.1). */
  deploymentId: () => string | undefined;
  /** The create intent, the credential store and the markers; unset refuses every create. */
  create?: E2bCreateBackend | undefined;
};

/** Allow two scheduler ticks beyond the idle cutoff and cover the command itself. */
export function e2bTimeoutSeconds(deps: E2bRowDeps, config: ReviewedE2bConfig, commandMs = 0) {
  const idle = deps.idleMinutes?.() ?? refuse();
  const timeout = Math.max(config.timeoutSeconds, 60 * idle + 120 + Math.ceil(commandMs / 1000));
  if (!Number.isSafeInteger(timeout) || timeout > 86400 || idle <= 0) refuse();
  return timeout;
}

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

/**
 * The engine of a bound `device-e2b` create (spec §5.1), behind the fixture only. The profile is
 * read from the configured template alias with the live key before anything is written; then one
 * transaction writes the intent (caps, markers, route, snapshot, reservation, reconcile job) under
 * the call's own allocation id, and only then does the broker send, through the route of the
 * allocation that transaction reserved. The lifecycle dispatcher owns subsequent work.
 */
export async function e2bCreateEngine(
  deps: E2bRowDeps,
  bound: BoundDeviceCall,
  config: ReviewedE2bConfig,
): Promise<Extract<CloudEngine, { kind: "device-e2b" }>> {
  const scope = currentScope();
  const deploymentId = deps.deploymentId();
  const create = deps.create;
  if (
    bound.method !== "create" ||
    !create ||
    scope?.kind !== "org" ||
    scope.orgId !== bound.orgId ||
    !deploymentId
  )
    refuse();
  const digest = e2bEndpointDigest(config.apiOrigin, config.domain);
  let reply: unknown;
  try {
    const answer = await deps.endpoint.requestFor(
      digest,
      ({ apiOrigin }) =>
        JSON.stringify({
          origin: apiOrigin,
          method: "GET",
          path: `/templates/aliases/${config.template}`,
          headers: { "X-API-Key": config.apiKey },
          query: {},
        }),
      bound.signal,
    );
    reply = answer.status === 200 ? answer.body : undefined;
  } catch {
    refuse();
  }
  const profile =
    e2bProfile({ ...config, timeoutSeconds: e2bTimeoutSeconds(deps, config) }, reply) ?? refuse();
  await bound.check();
  const intent = await create
    .begin({
      orgId: scope.orgId,
      deviceId: bound.deviceId,
      allocationId: bound.generation,
      deploymentId,
      cleanupPolicy: await deps.endpoint.cleanupPolicy(digest),
      apiOrigin: config.apiOrigin,
      domain: config.domain,
      apiKey: config.apiKey,
      profile,
    })
    .catch(() => refuse());
  const route = await e2bHostRoute(deps, bound);
  return {
    kind: "device-e2b",
    generation: intent.instanceGeneration,
    host: {
      recordFailure: (stage) =>
        kernelMeter().createCounter("capybara.device.e2b_transport_failures").add(1, { stage }),
      markers: () => create.markers(),
      route,
      profile: { ...profile, digest: intent.profileDigest },
      // Create does not authorize agent work or stops.
      verifyNetwork: async () => false,
      verifyProcess: async () => false,
      supervisor: async () => null,
      verifyStop: async () => null,
    },
    work: {
      method: "create",
      claim: intent.claim,
      record: intent.record,
      refused: intent.refused,
    },
  };
}
