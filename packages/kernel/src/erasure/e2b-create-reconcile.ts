import { timingSafeEqual } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { linkSignals } from "../linked-signal.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import {
  CREATE_FENCE_MS,
  E2B_CREATE_RECONCILE,
  settleBound,
  settleNoEffect,
} from "../sandbox/e2b-create.js";
import { E2bMarkers } from "../sandbox/e2b-markers.js";
import { e2bAllocationMarker } from "../sandbox/provider-dispatch.js";
import { isE2bError } from "../sandbox/provider-transports/e2b-endpoint.js";
import { e2bRequestDigest, e2bResponseDomain } from "../sandbox/provider-transports/e2b-profile.js";
import { CloudKeys } from "./cloud-keys.js";
import { type Orphan, recordOrphan } from "./cloud-outcomes.js";
import { CloudSchedule } from "./cloud-schedule.js";
import { E2B_ENDPOINT_SOURCE, type E2bEndpointSource, E2bInventoryHost } from "./e2b-inventory.js";

const NAME = "capybara-sandbox-name";
const DEPLOYMENT = "capybara-deployment";
const SANDBOX = z.string().regex(/^[a-z0-9]{1,56}$/);
const PAGE = 100;
const PAGES = 10;
/** The claim covers the whole lookup: the lookup's own deadline stays inside it. */
const CLAIM_MS = 60_000;
const LOOKUP_MS = 40_000;
const FAILURES = 20;
const listed = z.object({ sandboxID: SANDBOX, metadata: z.record(z.string(), z.unknown()) });
const inspected = listed.extend({ templateID: z.string(), domain: z.string() });

export type ReconcileOutcome =
  | "bound"
  | "no_effect"
  | "multiple"
  | "unresolved"
  | "retry"
  | "early"
  | "settled"
  | "lost";
type Key = { orgId: string; allocationId: string };
type Claimed = Key & {
  generation: string;
  failures: number;
  expired: boolean;
  routeVersion: string;
  version: string;
  fence: string;
  engineId: string;
  deploymentId: string;
  instanceGeneration: string;
  createdAt: Date;
  requestDigest: Buffer;
};
type Identity = Key &
  Pick<Claimed, "version" | "routeVersion" | "requestDigest" | "engineId" | "deploymentId">;
type Frozen = Identity & { recorded: string | null };
type Lookup = { kind: "none" } | { kind: "one"; id: string } | { kind: "many"; ids: string[] };

const meter = () => kernelMeter();
const settled = (outcome: string) =>
  meter().createCounter("capybara.device.e2b_create_settled").add(1, { outcome, by: "reconcile" });

/**
 * The lost-create reconcile (spec §5.2): `device-create-reconcile-<allocationId>`, as the worker.
 * It acts only once PG time is past the send budget and the fence, under its own claim (no lock
 * held during E2B calls). It looks the allocation's sandbox marker up through the kernel-owned
 * endpoint with the allocation's pinned key and settles in one transaction that re-checks the
 * pending phase and its claim generation: one sandbox made by this request binds; none means no
 * effect; several (or one not made by this request) bind none, are handed to cloud erasure
 * recovery and leave a `create_multiple` record. Failed lookups back off as `CloudRecovery` does;
 * at 20 failures or 168 h the intent ends `abandoned_unresolved` with a `create_unresolved` record.
 */
@Injectable()
export class E2bCreateReconcile {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
    @Inject(CloudSchedule) private readonly schedule: CloudSchedule,
    @Inject(E2bMarkers) private readonly markers: Pick<E2bMarkers, "markers">,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(E2bInventoryHost) private readonly host: E2bInventoryHost,
    @Optional() @Inject(E2B_ENDPOINT_SOURCE) private readonly source?: E2bEndpointSource,
  ) {}

  async run(key: Key, signal: AbortSignal = AbortSignal.timeout(CLAIM_MS)) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== key.orgId)
      throw new Error("The create reconcile needs its org scope");
    const claimed = await this.claim(key);
    if (claimed === "settled") await this.recoverFrozen(key, signal);
    if (typeof claimed === "string") return claimed;
    if (claimed.failures >= FAILURES || claimed.expired) return this.fail(claimed, true);
    let found: Lookup | undefined;
    try {
      found = await this.lookup(claimed, signal);
    } catch {
      found = undefined;
    }
    if (!found) return this.fail(claimed, false);
    return this.settle(claimed, found);
  }

  /** The PG gate and the claim: an early or leased intent re-delays to the PG remainder. */
  @Transactional()
  private async claim(key: Key): Promise<Claimed | "settled" | "early"> {
    const {
      rows: [row],
    } = await sql<{
      phase: string;
      open: boolean;
      wake: Date;
    }>`SELECT phase,
 clock_timestamp() >= dispatch_until+${CREATE_FENCE_MS}*interval '1 millisecond'
   AND retry_at <= clock_timestamp() AND (claim_until IS NULL OR claim_until <= clock_timestamp()) AS open,
 greatest(dispatch_until+${CREATE_FENCE_MS}*interval '1 millisecond', retry_at, coalesce(claim_until,'-infinity')) AS wake
 FROM capybara.device_create_intents
 WHERE org_id=${key.orgId} AND allocation_id=${key.allocationId}
 AND provider='device-e2b' AND credential_origin='platform' FOR UPDATE`.execute(this.db.db);
    if (row?.phase !== "pending") return "settled";
    if (!row.open) {
      // BullMQ's delay is never trusted under clock skew: PG decides, and the job waits again.
      await this.redelay(key, row.wake);
      return "early";
    }
    const {
      rows: [claim],
    } = await sql<{
      claim_generation: string;
      reconcile_failures: number;
      expired: boolean;
      route_version: string;
      platform_version: string;
      fence: string;
      engine_id: string;
      deployment_id: string;
      instance_generation: string;
      created_at: Date;
      request_digest: Buffer;
    }>`UPDATE capybara.device_create_intents
 SET claim_generation=claim_generation+1, claim_until=clock_timestamp()+${CLAIM_MS}*interval '1 millisecond'
 WHERE org_id=${key.orgId} AND allocation_id=${key.allocationId} AND phase='pending'
 RETURNING claim_generation, reconcile_failures, created_at <= clock_timestamp()-interval '168 hours' AS expired,
 route_version, platform_version, fence, engine_id::text, deployment_id::text, instance_generation::text,
 created_at, request_digest`.execute(this.db.db);
    if (!claim?.platform_version) return "settled";
    // The owed re-run if this claim is lost with its replica (the claim expires first).
    await this.redelay(key, new Date(Date.now() + CLAIM_MS));
    return {
      ...key,
      generation: claim.claim_generation,
      failures: claim.reconcile_failures,
      expired: claim.expired,
      routeVersion: claim.route_version,
      version: claim.platform_version,
      fence: claim.fence,
      engineId: claim.engine_id,
      deploymentId: claim.deployment_id,
      instanceGeneration: claim.instance_generation,
      createdAt: claim.created_at,
      requestDigest: claim.request_digest,
    };
  }

  private async redelay(key: Key, at: Date) {
    const runAt = at.getTime() + 1;
    if (!Number.isSafeInteger(runAt)) throw new Error("Invalid create reconcile deadline");
    await this.outbox.add({
      queue: MAINTENANCE_QUEUE_NAME,
      name: E2B_CREATE_RECONCILE,
      jobId: `${E2B_CREATE_RECONCILE}-${key.allocationId}-${runAt}`,
      data: { orgId: key.orgId, allocationId: key.allocationId },
      runAt: new Date(runAt),
    });
  }

  /** A frozen create is never adopted. Reuse the original route and key, then
   * let the database recheck the immutable identity and terminal phase on receipt. */
  private async frozen(key: Key) {
    const {
      rows: [row],
    } = await sql<Frozen>`
    SELECT i.org_id AS "orgId",i.allocation_id AS "allocationId",i.route_version AS "routeVersion",
      i.platform_version AS version,i.engine_id AS "engineId",i.deployment_id AS "deploymentId",
      i.request_digest AS "requestDigest",i.engine_resource_id AS recorded
    FROM capybara.device_create_intents i
    JOIN capybara.device_provider_allocations a ON a.org_id=i.org_id AND a.allocation_id=i.source_id
    WHERE i.org_id=${key.orgId} AND i.allocation_id=${key.allocationId}
      AND i.phase IN ('abandoned_unresolved','transferred') AND a.state='retired'
      AND i.provider='device-e2b' AND i.credential_origin='platform' AND i.resource_role='instance'
      AND i.dispatch_until+${CREATE_FENCE_MS}*interval '1 millisecond'<=clock_timestamp()
      AND a.engine_resource_id IS NOT DISTINCT FROM i.engine_resource_id
      AND a.cleanup_credential_ref=i.platform_version
      AND a.engine_id=i.engine_id::text AND a.deployment_id=i.deployment_id::text
      AND a.instance_generation=i.instance_generation AND a.provider=i.provider
      AND a.fence=i.fence AND a.resource_role=i.resource_role
    `.execute(this.db.db);
    return row;
  }

  private async recoverFrozen(key: Key, signal: AbortSignal) {
    const claim = await this.frozen(key);
    if (!claim) return;
    const found = await this.lookup(claim, signal).catch(() => undefined);
    if (!found || found.kind === "many" || signal.aborted) return;
    const resource = found.kind === "one" ? found.id : claim.recorded;
    if (found.kind === "one") {
      const pinned = await this.pinned(claim);
      if (!pinned || !(await this.frozen(key))) return;
      const outcome = await this.host.deleteSandbox(
        {
          engineId: claim.engineId,
          deploymentId: claim.deploymentId,
          routeVersion: claim.routeVersion,
          endpointDigest: pinned.endpointDigest,
          cleanupPolicy: pinned.policy,
        },
        pinned.apiKey,
        found.id,
        signal,
      );
      if (outcome !== "deleted") return;
    }
    let proof: "removed" | "missing" | "empty";
    if (found.kind === "one") {
      proof = "removed";
    } else if (claim.recorded) {
      proof = "missing";
    } else {
      proof = "empty";
    }
    // org-filter: deployment-wide submit only the scoped intent's evidence under its platform pin.
    await asPlatform("record a pinned E2B recovery receipt", async () => {
      await sql`INSERT INTO capybara.device_e2b_create_receipts
        (allocation_id,platform_version,request_digest,proof,sandbox_id)
        VALUES (${key.allocationId},${claim.version},${claim.requestDigest},${proof},${resource})`.execute(
        this.db.db,
      );
    });
  }

  /** The allocation's sandboxes by its marker, with its own pinned key; undefined on failure. */
  private async lookup(claim: Identity | Frozen, outer: AbortSignal): Promise<Lookup | undefined> {
    const source = this.source?.e2bEndpoint();
    if (!source) return;
    const markers = await this.markers.markers();
    const pinned = await this.pinned(claim);
    if (!pinned) return;
    const { apiKey, endpointDigest } = pinned;
    const endpoint = source.cleanup(endpointDigest, pinned.policy);
    const own = e2bAllocationMarker(markers, claim.allocationId);
    const frozen = "recorded" in claim;
    const recorded = frozen ? claim.recorded : null;
    if (recorded !== null && !SANDBOX.safeParse(recorded).success) return;
    const linked = linkSignals([outer]);
    linked.deadline(LOOKUP_MS);
    try {
      const deploymentMarker = frozen ? markers.deployment(claim.deploymentId) : undefined;
      const list = await this.listAllocationSandboxes(
        endpoint,
        endpointDigest,
        apiKey,
        own,
        deploymentMarker,
        linked.signal,
      );
      if (!list) return;
      if (list.length === 0 && !recorded) return { kind: "none" };
      if (list.length > 1) return { kind: "many", ids: list };
      const id = list[0] ?? recorded;
      if (!id || (recorded && recorded !== id)) return;
      return await this.inspectAllocationSandbox(
        endpoint,
        endpointDigest,
        apiKey,
        claim,
        id,
        list.length > 0,
        linked.signal,
      );
    } finally {
      linked.dispose();
    }
  }

  private async listAllocationSandboxes(
    endpoint: ReturnType<NonNullable<ReturnType<E2bEndpointSource["e2bEndpoint"]>>["cleanup"]>,
    endpointDigest: Buffer,
    apiKey: string,
    own: string,
    deploymentMarker: string | undefined,
    signal: AbortSignal,
  ): Promise<string[] | undefined> {
    const ids = new Set<string>();
    const seen = new Set<string>();
    let nextToken: string | undefined;
    let pages = 0;
    do {
      const reply = await endpoint.requestFor(
        endpointDigest,
        ({ apiOrigin }) =>
          JSON.stringify({
            origin: apiOrigin,
            method: "GET",
            path: "/v2/sandboxes",
            headers: { "X-API-Key": apiKey },
            query: {
              metadata: `${NAME}=${own}`,
              state: "running,paused",
              limit: String(PAGE),
              ...(nextToken !== undefined && { nextToken }),
            },
          }),
        signal,
      );
      if (reply.status !== 200) return;
      const items = z.array(listed).max(PAGE).safeParse(reply.body);
      if (!items.success) return;
      // The listing is filtered by the marker: anything else is not a listing to trust.
      for (const item of items.data) {
        if (item.metadata[NAME] !== own) return;
        if (deploymentMarker !== undefined && item.metadata[DEPLOYMENT] !== deploymentMarker)
          return;
        ids.add(item.sandboxID);
      }
      nextToken = reply.nextToken;
      pages++;
      if (nextToken !== undefined) {
        if (!nextToken.trim() || !items.data.length || seen.has(nextToken)) return;
        seen.add(nextToken);
      }
    } while (nextToken !== undefined && pages < PAGES);
    // Never stage a partial set or infer absence from an incomplete listing.
    if (nextToken !== undefined) return;
    return [...ids];
  }

  private async inspectAllocationSandbox(
    endpoint: ReturnType<NonNullable<ReturnType<E2bEndpointSource["e2bEndpoint"]>>["cleanup"]>,
    endpointDigest: Buffer,
    apiKey: string,
    claim: Identity | Frozen,
    id: string,
    hasListed: boolean,
    signal: AbortSignal,
  ): Promise<Lookup | undefined> {
    const reply = await endpoint.requestFor(
      endpointDigest,
      ({ apiOrigin }) =>
        JSON.stringify({
          origin: apiOrigin,
          method: "GET",
          path: `/sandboxes/${id}`,
          headers: { "X-API-Key": apiKey },
          query: {},
        }),
      signal,
    );
    // A transferred ID survives erasure handoff. Both an empty complete
    // listing and the exact ID's authenticated absence are required.
    if (!hasListed) return reply.status === 404 && isE2bError(reply) ? { kind: "none" } : undefined;
    if (reply.status !== 200) return;
    const { domain } = await endpoint.resolve(endpointDigest);
    const sandbox = inspected.extend({ domain: e2bResponseDomain(domain) }).safeParse(reply.body);
    if (!sandbox.success || sandbox.data.sandboxID !== id) return;
    return this.madeByThisRequest(claim, sandbox.data)
      ? { kind: "one", id }
      : { kind: "many", ids: [id] };
  }

  /** Only the exact request's echo adopts: its template, pinned domain and both markers (N6). */
  private madeByThisRequest(claim: Identity, sandbox: z.infer<typeof inspected>): boolean {
    const name = sandbox.metadata[NAME];
    const deployment = sandbox.metadata[DEPLOYMENT];
    if (typeof name !== "string" || typeof deployment !== "string") return false;
    // The digest covers both markers: another deployment's echo never matches.
    const digest = e2bRequestDigest({
      templateID: sandbox.templateID,
      domain: sandbox.domain,
      sandboxMarker: name,
      deploymentMarker: deployment,
    });
    return (
      digest.length === claim.requestDigest.length && timingSafeEqual(digest, claim.requestDigest)
    );
  }

  /** The allocation's own pinned key and its route's endpoint: never the head or a caller's. */
  private pinned(claim: Identity) {
    // org-filter: deployment-wide one retained version and its route; the intent named both.
    return asPlatform("open the E2B create intent's pinned key", async () => {
      const route = await this.db
        .selectFrom("device_cleanup_routes")
        .select(["endpoint_digest", "e2b_private_policy"])
        .where("route_version", "=", claim.routeVersion)
        .where("provider", "=", "device-e2b")
        .where("credential_origin", "=", "platform")
        .executeTakeFirst();
      if (!route) return;
      let plain: Buffer;
      try {
        plain = await this.keys.openPlatform(claim.version);
      } catch {
        return;
      }
      try {
        const { apiKey } = JSON.parse(plain.toString("utf8")) as { apiKey?: unknown };
        return typeof apiKey === "string" && apiKey
          ? { apiKey, endpointDigest: route.endpoint_digest, policy: route.e2b_private_policy }
          : undefined;
      } catch {
        return;
      } finally {
        plain.fill(0);
      }
    });
  }

  /** The intent under its live claim, locked, or nothing when another claim or a reply won. */
  private async live(claim: Claimed) {
    return (
      await sql<{ allocation_id: string }>`SELECT allocation_id FROM capybara.device_create_intents
 WHERE org_id=${claim.orgId} AND allocation_id=${claim.allocationId} AND phase='pending'
 AND claim_generation=${claim.generation} AND claim_until > clock_timestamp() FOR UPDATE`.execute(
        this.db.db,
      )
    ).rows[0];
  }

  @Transactional()
  private async settle(claim: Claimed, found: Lookup): Promise<ReconcileOutcome> {
    if (!(await this.live(claim))) return "lost";
    if (found.kind === "one") {
      await settleBound(this.db, claim, found.id);
      settled("bound");
      return "bound";
    }
    if (found.kind === "none") {
      await settleNoEffect(this.db, claim);
      settled("no_effect");
      return "no_effect";
    }
    // org-filter: deployment-wide the recovery registry and the orphan record of this allocation.
    await asPlatform("hand several E2B create matches to cloud erasure recovery", async () => {
      for (const id of found.ids) await this.stage(claim, id);
      await recordOrphan(this.db.db, "create_multiple", this.orphan(claim));
      // The intent trigger must still see the platform-only orphan and its expiry.
      await this.abandon(claim);
    });
    settled("multiple");
    return "multiple";
  }

  /** One match to delete, on the allocation's own pin (as the inventory's path a). */
  private async stage(claim: Claimed, sandboxId: string) {
    const target = {
      provider: "device-e2b" as const,
      engine_id: claim.engineId,
      deployment_id: claim.deploymentId,
      engine_resource_id: sandboxId,
    };
    const key = await this.keys.register(target);
    const inserted = await this.db
      .insertInto("device_cleanup_resources")
      .values({ ...target, ...key })
      .onConflict((oc) => oc.doNothing())
      .returning("key_version")
      .executeTakeFirst();
    if (!inserted) return;
    const dates = await this.db
      .insertInto("device_cleanup_recovery")
      .values({
        e2b_allocation_id: claim.allocationId,
        e2b_dispatch_until: sql<Date>`(SELECT dispatch_until FROM capybara.device_create_intents WHERE org_id=${claim.orgId} AND allocation_id=${claim.allocationId})`,
        ...key,
        route_version: claim.routeVersion,
        credential_origin: "platform",
        platform_version: claim.version,
        fence: claim.fence,
      })
      .returning(["retry_at", sql<Date>`staged_at+interval '168 hours'`.as("expiry")])
      .executeTakeFirstOrThrow();
    await this.schedule.due(key, dates.retry_at);
    await this.schedule.due(key, dates.expiry);
  }

  private orphan(claim: Claimed): Orphan {
    return {
      provider: "device-e2b",
      deployment_id: claim.deploymentId,
      engine_id: claim.engineId,
      allocation_id: claim.allocationId,
      instance_generation: claim.instanceGeneration,
      resource_role: "instance",
      created_at: claim.createdAt,
    };
  }

  /** `abandoned_unresolved` under the live claim (0296), the allocation retired. */
  private async abandon(claim: Claimed, failures?: number) {
    await this.db
      .updateTable("device_create_intents")
      .set({
        phase: "abandoned_unresolved",
        claim_until: null,
        ...(failures !== undefined && { reconcile_failures: failures }),
      })
      .where("org_id", "=", claim.orgId)
      .where("allocation_id", "=", claim.allocationId)
      .where("phase", "=", "pending")
      .execute();
    await this.db
      .updateTable("device_provider_allocations")
      .set({ state: "retired" })
      .where("org_id", "=", claim.orgId)
      .where("allocation_id", "=", claim.allocationId)
      .where("state", "=", "reserved")
      .execute();
  }

  /** A failed lookup: back off, or at the failure or time cap end `create_unresolved`. */
  @Transactional()
  private async fail(claim: Claimed, exhausted: boolean): Promise<ReconcileOutcome> {
    if (!(await this.live(claim))) return "lost";
    const failures = exhausted ? claim.failures : claim.failures + 1;
    meter()
      .createCounter("capybara.device.e2b_create_reconcile_failures")
      .add(exhausted ? 0 : 1);
    if (exhausted || failures >= FAILURES) {
      // org-filter: deployment-wide the orphan record of this allocation.
      await asPlatform("record an unresolved E2B create", () =>
        recordOrphan(this.db.db, "create_unresolved", this.orphan(claim)),
      );
      await this.abandon(claim, failures);
      settled("unresolved");
      return "unresolved";
    }
    const seconds = Math.min(21_600, 60 * 2 ** claim.failures);
    // The durable backoff never passes the time cap: the job then ends the intent.
    const {
      rows: [row],
    } = await sql<{ retry_at: Date }>`UPDATE capybara.device_create_intents
 SET reconcile_failures=${failures}, claim_until=NULL,
 retry_at=least(created_at+interval '168 hours', clock_timestamp()+${seconds}*interval '1 second')
 WHERE org_id=${claim.orgId} AND allocation_id=${claim.allocationId} RETURNING retry_at`.execute(
      this.db.db,
    );
    if (row) await this.redelay(claim, row.retry_at);
    return "retry";
  }
}
