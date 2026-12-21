import { randomUUID } from "node:crypto";
import { StaleFenceError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { CloudCredentials } from "../erasure/cloud-credentials.js";
import type { DeviceCredentialStore } from "../extensions/isolated/device-provider-credentials.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { type E2bMarkerSet, E2bMarkers } from "./e2b-markers.js";
import { reserveDeviceAllocation } from "./provider-allocation.js";
import { e2bAllocationMarker } from "./provider-dispatch.js";
import { e2bEndpointDigest } from "./provider-transports/e2b-endpoint.js";
import {
  type E2bProfile,
  e2bProfileDigest,
  e2bRequestDigest,
} from "./provider-transports/e2b-profile.js";

/** How long the send of a create may run, in PG time from the intent (spec §5.1, §7). */
export const CREATE_SEND_BUDGET_MS = 60_000;
/** The assumed bound on E2B committing a create after its send budget (spec §5.2, H2). */
export const CREATE_FENCE_MS = 120_000;
/** Pending creates per device and per org (N3). */
export const E2B_PENDING_PER_DEVICE = 1;
export const E2B_PENDING_PER_ORG = 4;
/** The lost-create reconcile job (`device-create-reconcile-<allocationId>`, spec §6.2). */
export const E2B_CREATE_RECONCILE = "device-create-reconcile";

export type E2bCreateRequest = {
  orgId: string;
  deviceId: string;
  /** The bound create call's allocation id (`BoundDeviceCall.generation`): one use. */
  allocationId: string;
  deploymentId: string;
  cleanupPolicy?: string | null;
  apiOrigin: string;
  domain: string;
  /** The live key from `device-e2b`'s platform config, snapshotted here and never kept. */
  apiKey: string;
  profile: E2bProfile;
};

/** What the isolated `device-e2b` row reaches (the host finds it at the time of use). */
type E2bKey = { orgId: string; deviceId: string };
export interface E2bCreateBackend
  extends Pick<
    E2bCreateIntents,
    | "guardVerification"
    | "checkWriter"
    | "reserveNetwork"
    | "publishNetwork"
    | "stopTags"
    | "admitTag"
    | "admitService"
    | "serviceStopped"
    | "settleTags"
  > {
  begin(request: E2bCreateRequest): Promise<E2bCreateIntent>;
  /** The production read-only credential store the broker opens the allocation's pin from. */
  readonly store: DeviceCredentialStore;
  /** The verified markers, resolved again for every E2B request. */
  markers(): Promise<E2bMarkerSet>;
}

/** What the create call needs after the intent committed: never the key. */
export type E2bCreateIntent = {
  allocationId: string;
  instanceGeneration: string;
  engineId: string;
  version: string;
  profileDigest: string;
  /** The one-use dispatch claim, the definite reply and the definite refusal (spec §5.1). */
  claim: () => Promise<number>;
  record: (sandboxID: string) => Promise<void>;
  refused: () => Promise<void>;
};

export class E2bCreateRefusedError extends Error {
  constructor(readonly reason: "transaction" | "scope" | "cap" | "input") {
    super(`The E2B create was refused before any effect (${reason})`);
    this.name = "E2bCreateRefusedError";
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const meter = () => kernelMeter();

/** The create cap lock of one org (decision R9: one provider per transaction-scoped lock). */
@Injectable()
export class E2bCreateLock {
  constructor(
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async lock(orgId: string): Promise<void> {
    await this.xactLock.lock(`device-e2b-create:${orgId}`);
  }
}

/**
 * The route mint lock of one deployment: two orgs' first creates cannot mint two engines for one
 * E2B endpoint (§3.1: an engine id per endpoint digest). Taken after the org's create lock.
 */
@Injectable()
export class E2bRouteLock {
  constructor(
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async lock(deploymentId: string): Promise<void> {
    await this.xactLock.lock(`device-e2b-route:${deploymentId}`);
  }
}

/**
 * The E2B create intent (spec §5.1): reached only through the fixture-gated `device-e2b` row of
 * the isolated resolver table (revision.ts), so production writes no E2B route yet (§8 rule 1).
 * One transaction counts the caps under the org's create lock, initializes the marker check
 * value, finds or mints the endpoint's route, snapshots the live key, reserves the allocation and
 * writes the pending intent with its reconcile job. Only then may the create be sent.
 */
@Injectable()
export class E2bCreateIntents implements E2bCreateBackend {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CloudCredentials) private readonly credentials: CloudCredentials,
    @Inject(E2bMarkers) private readonly markerSource: E2bMarkers,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(E2bCreateLock) private readonly lock: E2bCreateLock,
    @Inject(E2bRouteLock) private readonly routeLock: E2bRouteLock,
  ) {}

  private async networkRow(key: E2bKey) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== key.orgId) throw new Error("Missing E2B scope");
    await sql`INSERT INTO capybara.device_e2b_network(org_id,device_id)
      SELECT org_id,id FROM capybara.devices WHERE org_id=${key.orgId} AND id=${key.deviceId} AND provider='device-e2b'
      ON CONFLICT DO NOTHING`.execute(this.db.db);
  }

  @Transactional()
  async reserveNetwork(key: E2bKey, token: number | null) {
    if (token !== null && (!Number.isSafeInteger(token) || token < 0))
      throw new Error("Invalid network fence");
    await this.networkRow(key);
    const {
      rows: [current],
    } = await sql<{ fence: string; policy: string | null; writer: string | null; busy: boolean }>`
      SELECT fence,policy,writer,expires_at>clock_timestamp() AS busy FROM capybara.device_e2b_network
      WHERE org_id=${key.orgId} AND device_id=${key.deviceId} FOR UPDATE`.execute(this.db.db);
    if (!current || current.busy) throw new Error("E2B network writer unavailable");
    const high = Number(current.fence);
    if (token !== null && token < high)
      throw new StaleFenceError("Stale E2B network fence", { current: high });
    const writer = randomUUID();
    await sql`UPDATE capybara.device_e2b_network SET writer=${writer},pending=${token ?? high},
      expires_at=clock_timestamp()+interval '90 seconds'
      WHERE org_id=${key.orgId} AND device_id=${key.deviceId}`.execute(this.db.db);
    return {
      writer,
      blocked: current.policy?.startsWith("unusable:")
        ? current.policy.slice("unusable:".length)
        : undefined,
      previous: current.writer ? null : current.policy,
      uncertain: !!current.writer || (current.policy === null && high >= 0),
    };
  }

  /** Arm the refusal before hardening or checking the image. A lost writer cannot
   * accidentally authorize work. Only verified publication or a cold pause clears it. */
  @Transactional()
  async guardVerification(key: E2bKey & { generation: string }, writer: string) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== key.orgId) throw new Error("Missing E2B scope");
    const { rows } =
      await sql`UPDATE capybara.device_e2b_network SET policy=${"unusable:" + key.generation}
      WHERE org_id=${key.orgId} AND device_id=${key.deviceId} AND writer=${writer}
      AND expires_at>clock_timestamp()+interval '15 seconds' RETURNING writer`.execute(this.db.db);
    if (!rows.length) throw new Error("Lost E2B network writer");
  }

  /** Keep a full request budget between the last permitted send and any takeover. */
  async checkWriter(key: E2bKey, writer: string) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== key.orgId) throw new Error("Missing E2B scope");
    const { rows } = await sql`SELECT 1 FROM capybara.device_e2b_network
      WHERE org_id=${key.orgId} AND device_id=${key.deviceId} AND writer=${writer}
      AND expires_at>clock_timestamp()+interval '15 seconds'`.execute(this.db.db);
    if (!rows.length) throw new Error("Lost E2B network writer");
  }

  @Transactional()
  async publishNetwork(key: E2bKey, writer: string, policy: string | null, advance = true) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== key.orgId) throw new Error("Missing E2B scope");
    const { rows } = await sql`UPDATE capybara.device_e2b_network SET writer=NULL,expires_at=NULL,
      fence=CASE WHEN NOT ${advance} OR ${policy}::text IS NULL THEN fence ELSE pending END, pending=NULL,
      policy=CASE WHEN ${policy}::text IS NULL AND policy LIKE 'unusable:%' THEN policy ELSE ${policy} END
      WHERE org_id=${key.orgId} AND device_id=${key.deviceId} AND writer=${writer}
      AND expires_at>clock_timestamp() RETURNING fence`.execute(this.db.db);
    if (!rows.length) throw new Error("Lost E2B network writer");
  }

  @Transactional()
  async stopTags(key: E2bKey, tags: readonly string[]) {
    await this.networkRow(key);
    // A revoke can beat dispatch. Accept either the durable command intent or
    // the local launch record, and roll the whole batch back on an unknown tag.
    const { rows } = await sql`INSERT INTO capybara.device_e2b_tags(org_id,device_id,tag,stopped)
      SELECT ${key.orgId},${key.deviceId},tag,true FROM (
        SELECT tag FROM capybara.device_e2b_tags WHERE org_id=${key.orgId} AND device_id=${key.deviceId} AND tag=ANY(${[...tags]}::text[])
        UNION SELECT tag FROM capybara.sandbox_operation_intents WHERE org_id=${key.orgId} AND device_id=${key.deviceId}
          AND provider='device-e2b' AND NOT legacy AND method IN ('exec','background') AND tag=ANY(${[...tags]}::text[])
      ) known ORDER BY tag
      ON CONFLICT(org_id,device_id,tag) DO UPDATE SET stopped=true RETURNING tag`.execute(
      this.db.db,
    );
    if (rows.length !== tags.length) throw new Error("Unknown E2B command");
  }

  /** P2 returns only swept and incarnation. Mirror its 4096-record horizon at
   * settle, excluding future UUIDv7 timestamps. Keep the retained floor as a
   * durable admission barrier even after removing the individual tombstones. */
  @Transactional()
  async settleTags(key: E2bKey, writer: string, now: number) {
    await this.checkWriter(key, writer);
    const hex = now.toString(16).padStart(12, "0");
    const cutoff = hex.slice(0, 8) + "-" + hex.slice(8);
    await sql`DELETE FROM capybara.device_e2b_tags WHERE org_id=${key.orgId} AND device_id=${key.deviceId}
      AND tag IN (SELECT tag FROM capybara.device_e2b_tags WHERE org_id=${key.orgId} AND device_id=${key.deviceId}
        AND (tree_binding_id IS NULL OR NOT EXISTS(SELECT FROM capybara.device_work_bindings b WHERE b.org_id=${key.orgId} AND b.id=tree_binding_id AND b.status<>'stopped')) AND left(tag,13) COLLATE "C" <= ${cutoff} ORDER BY tag COLLATE "C" DESC OFFSET 4096)`.execute(
      this.db.db,
    );
    return this.stoppedTags(key);
  }

  async stoppedTags(key: E2bKey) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== key.orgId) throw new Error("Missing E2B scope");
    const tags = await this.db
      .selectFrom("device_e2b_tags")
      .select("tag")
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("stopped", "=", true)
      .orderBy("tag")
      .limit(4097)
      .execute();
    if (tags.length > 4096) throw new Error("E2B stop replay limit exceeded");
    return tags.map((row) => row.tag);
  }

  /** One sandbox service tree per live placement on this allocation. Serialize
   * creation with the network writer and lock the binding against stopBinding.
   * A caller cannot choose an existing tree id or move a tag to another owner. */
  @Transactional()
  async admitService(
    key: E2bKey & { generation: string; instanceId: string },
    writer: string,
    accountId: string,
    service: string,
    tag: string,
  ) {
    await this.checkWriter(key, writer);
    await this.db
      .selectFrom("devices as d")
      .innerJoin("device_provider_allocations as a", (j) =>
        j.onRef("a.org_id", "=", "d.org_id").onRef("a.device_id", "=", "d.id"),
      )
      .select("d.id")
      .where("d.org_id", "=", key.orgId)
      .where("d.id", "=", key.deviceId)
      .where("d.owner_account_id", "=", accountId)
      .where("d.provider", "=", "device-e2b")
      .where("a.provider", "=", "device-e2b")
      .where("a.allocation_id", "=", key.generation)
      .where("a.engine_resource_id", "=", key.instanceId)
      .where("a.resource_role", "=", "instance")
      .where("a.state", "=", "bound")
      .forUpdate()
      .executeTakeFirstOrThrow();
    const active = await this.db
      .selectFrom("device_work_bindings")
      .select(["id", "status", "account_id"])
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("e2b_allocation_id", "=", key.generation)
      .where("instance_id", "=", key.instanceId)
      .where("service", "=", service)
      .where("status", "!=", "stopped")
      .limit(2)
      .forUpdate()
      .execute();
    const current = active[0];
    if (
      active.length > 1 ||
      (current && (current.status !== "running" || current.account_id !== accountId))
    )
      throw new Error("E2B service tree unavailable");
    const id = current?.id ?? randomUUID();
    if (!current)
      await this.db
        .insertInto("device_work_bindings")
        .values({
          id,
          org_id: key.orgId,
          device_id: key.deviceId,
          account_id: accountId,
          instance_id: key.instanceId,
          e2b_allocation_id: key.generation,
          service,
          placement_id: randomUUID(),
          tree_id: randomUUID(),
          status: "running",
          required_scope: "{}",
        })
        .execute();
    await this.admitTag(key, tag, id);
    await this.checkWriter(key, writer);
    return id;
  }

  /** A verified service.stop retires only the matching live tree. A competing
   * stopBinding owns its own evidence and must settle through the stop worker. */
  @Transactional()
  async serviceStopped(
    key: E2bKey & { generation: string; instanceId: string },
    writer: string,
    service: string,
  ) {
    await this.checkWriter(key, writer);
    await this.db
      .updateTable("device_work_bindings")
      .set({ status: "stopped", stopped_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("e2b_allocation_id", "=", key.generation)
      .where("instance_id", "=", key.instanceId)
      .where("status", "=", "running")
      .where("service", "=", service)
      .execute();
    await this.checkWriter(key, writer);
  }

  @Transactional()
  async admitTag(key: E2bKey & { generation?: string }, tag: string, treeBindingId?: string) {
    if (treeBindingId !== undefined) {
      // BoundDeviceCall.generation is the allocation UUID, not instance_generation.
      if (!key.generation) throw new Error("Missing E2B tree origin");
      await this.db
        .selectFrom("device_work_bindings")
        .select("id")
        .where("org_id", "=", key.orgId)
        .where("device_id", "=", key.deviceId)
        .where("id", "=", treeBindingId)
        .where("e2b_allocation_id", "=", key.generation)
        .where("tree_id", "is not", null)
        .where("status", "in", ["dispatching", "running"])
        .forShare()
        .executeTakeFirstOrThrow();
    }
    await this.networkRow(key);
    const { rows } =
      await sql`INSERT INTO capybara.device_e2b_tags(org_id,device_id,tag,stopped,tree_binding_id)
      SELECT ${key.orgId},${key.deviceId},${tag},false,${treeBindingId ?? null} WHERE ${tag}::text COLLATE "C" >= COALESCE((
        SELECT tag FROM capybara.device_e2b_tags WHERE org_id=${key.orgId} AND device_id=${key.deviceId}
        ORDER BY tag COLLATE "C" DESC OFFSET 4095 LIMIT 1),'')
      ON CONFLICT(org_id,device_id,tag) DO UPDATE SET stopped=false
      WHERE NOT device_e2b_tags.stopped AND device_e2b_tags.tree_binding_id IS NOT DISTINCT FROM excluded.tree_binding_id RETURNING tag`.execute(
        this.db.db,
      );
    if (!rows.length) throw new Error("Stopped E2B command");
  }

  get store(): DeviceCredentialStore {
    return this.credentials;
  }

  markers(): Promise<E2bMarkerSet> {
    return this.markerSource.markers();
  }

  async begin(request: E2bCreateRequest): Promise<E2bCreateIntent> {
    // The intent must be committed before anything is sent: never inside a caller's transaction.
    if (currentStore()) throw new E2bCreateRefusedError("transaction");
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== request.orgId)
      throw new E2bCreateRefusedError("scope");
    if (
      !uuid.test(request.allocationId) ||
      !uuid.test(request.deploymentId) ||
      !request.apiKey ||
      !request.deviceId
    )
      throw new E2bCreateRefusedError("input");
    const written = await this.write(request);
    const lease = written.lease;
    const key = { orgId: request.orgId, allocationId: request.allocationId };
    return {
      allocationId: request.allocationId,
      instanceGeneration: written.instanceGeneration,
      engineId: written.engineId,
      version: written.version,
      profileDigest: written.profileDigest,
      claim: () => this.claim(key, lease),
      record: (sandboxID) => this.record(key, sandboxID),
      refused: () => this.refuse(key),
    };
  }

  @Transactional()
  private async write(request: E2bCreateRequest) {
    const { orgId, deviceId, allocationId } = request;
    await this.lock.lock(orgId);
    const {
      rows: [counts],
    } = await sql<{ device: number; org: number }>`SELECT
 count(*) FILTER (WHERE a.device_id=${deviceId})::int AS device, count(*)::int AS org
 FROM capybara.device_create_intents i JOIN capybara.device_provider_allocations a USING (org_id,allocation_id)
 WHERE i.org_id=${orgId} AND i.provider='device-e2b' AND i.phase='pending'`.execute(this.db.db);
    if (!counts || counts.device >= E2B_PENDING_PER_DEVICE || counts.org >= E2B_PENDING_PER_ORG) {
      meter().createCounter("capybara.device.e2b_create_refused").add(1, { reason: "cap" });
      throw new E2bCreateRefusedError("cap");
    }
    // Before the snapshot (the PR 2 obligation): the first create stores the check value.
    const markers = await this.markerSource.ensureInitialized();
    const digest = e2bEndpointDigest(request.apiOrigin, request.domain);
    const route = await this.route(request.deploymentId, digest, request.cleanupPolicy ?? null);
    const version = await this.credentials.snapshot(route.route_version, request.apiKey);
    const profileDigest = e2bProfileDigest(request.profile);
    const instanceGeneration = randomUUID();
    const { created, row } = await reserveDeviceAllocation(this.db, {
      org_id: orgId,
      device_id: deviceId,
      provider: "device-e2b",
      deployment_id: request.deploymentId,
      engine_id: route.engine_id,
      profile_digest: profileDigest,
      e2b_template_alias: request.profile.alias,
      e2b_template_id: request.profile.templateID,
      e2b_timeout_seconds: request.profile.timeout,
      resource_role: "instance",
      instance_generation: instanceGeneration,
      fence: 1,
      credential_origin: "platform",
      cleanup_credential_ref: version,
      parent_fs_allocation_id: null,
      allocation_id: allocationId,
    });
    if (!created || row.allocation_id !== allocationId) throw new E2bCreateRefusedError("input");
    const requestDigest = e2bRequestDigest({
      templateID: request.profile.templateID,
      domain: request.domain,
      sandboxMarker: e2bAllocationMarker(markers, allocationId),
      deploymentMarker: markers.deployment(request.deploymentId),
    });
    const lease = randomUUID();
    // The reservation's own columns, copied in SQL: created_at keeps PG's microseconds.
    const {
      rows: [intent],
    } = await sql<{ dispatch_until: Date }>`INSERT INTO capybara.device_create_intents
 (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,
 created_at,fence,route_version,credential_origin,platform_version,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,
 resource_role,created_at,fence,${route.route_version},'platform',cleanup_credential_ref,${requestDigest},
 ${lease},clock_timestamp()+${CREATE_SEND_BUDGET_MS}*interval '1 millisecond'
 FROM capybara.device_provider_allocations
 WHERE org_id=${orgId} AND allocation_id=${allocationId} AND state='reserved'
 RETURNING dispatch_until`.execute(this.db.db);
    if (!intent) throw new E2bCreateRefusedError("input");
    // The reconcile owns any outcome the send leaves unknown; PG decides when it may act (§5.2).
    await this.outbox.add({
      queue: MAINTENANCE_QUEUE_NAME,
      name: E2B_CREATE_RECONCILE,
      jobId: `${E2B_CREATE_RECONCILE}-${allocationId}`,
      data: { orgId, allocationId },
      runAt: new Date(intent.dispatch_until.getTime() + CREATE_FENCE_MS + 1),
    });
    meter().createCounter("capybara.device.e2b_create_intents").add(1);
    return {
      lease,
      instanceGeneration,
      engineId: route.engine_id,
      version,
      profileDigest,
    };
  }

  /** The endpoint's platform route of this deployment, minted once (an engine id per digest). */
  private async route(deploymentId: string, digest: Buffer, policy: string | null) {
    // org-filter: deployment-wide routes carry no org; the intent written next stays org-scoped.
    const find = () =>
      asPlatform("find the E2B route", () =>
        this.db
          .selectFrom("device_cleanup_routes")
          .select(["route_version", "engine_id"])
          .where("provider", "=", "device-e2b")
          .where("credential_origin", "=", "platform")
          .where("deployment_id", "=", deploymentId)
          .where("endpoint_digest", "=", digest)
          .where("e2b_private_policy", policy === null ? "is" : "=", policy)
          .orderBy("route_version")
          .limit(1)
          .executeTakeFirst(),
      );
    const found = await find();
    if (found) return found;
    // Mint under the deployment's route lock; the read after it sees a route another org's
    // first create committed meanwhile.
    await this.routeLock.lock(deploymentId);
    const raced = await find();
    if (raced) return raced;
    const route = { route_version: randomUUID(), engine_id: randomUUID() };
    // org-filter: deployment-wide a new route carries no org.
    await asPlatform("mint the E2B route", () =>
      this.db
        .insertInto("device_cleanup_routes")
        .values({
          ...route,
          provider: "device-e2b",
          deployment_id: deploymentId,
          endpoint_digest: digest,
          e2b_private_policy: policy,
          credential_origin: "platform",
        })
        .execute(),
    );
    return route;
  }

  /**
   * The one-use dispatch claim (0282 trigger): the budget left in PG time, in milliseconds, or 0
   * when the intent is no longer pending, was already dispatched, or its budget ran out.
   */
  @Transactional()
  private async claim(key: { orgId: string; allocationId: string }, lease: string) {
    try {
      const row = await this.db
        .updateTable("device_create_intents")
        .set({ dispatched_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", key.orgId)
        .where("allocation_id", "=", key.allocationId)
        .where("dispatch_lease", "=", lease)
        .where("phase", "=", "pending")
        .where("dispatched_at", "is", null)
        .returning(
          sql<number>`floor(extract(epoch FROM (dispatch_until-dispatched_at))*1000)::float8`.as(
            "remaining",
          ),
        )
        .executeTakeFirst();
      return row && row.remaining > 0 ? row.remaining : 0;
    } catch (error) {
      // The trigger refuses an expired budget or an unreserved allocation: nothing is sent.
      if ((error as { code?: unknown }).code === "23514") return 0;
      throw error;
    }
  }

  /** A definite reply: the intent identified and the allocation bound, in one transaction. */
  @Transactional()
  private async record(key: { orgId: string; allocationId: string }, sandboxID: string) {
    const intent = await this.pendingIntent(key);
    if (!intent?.dispatched_at) throw new Error("The E2B create intent is no longer pending");
    await settleBound(this.db, key, sandboxID);
    meter()
      .createCounter("capybara.device.e2b_create_settled")
      .add(1, { outcome: "bound", by: "reply" });
  }

  /** A definite refusal before any effect: `no_effect`, and the allocation retired. */
  @Transactional()
  private async refuse(key: { orgId: string; allocationId: string }) {
    if (!(await this.pendingIntent(key))) return;
    await settleNoEffect(this.db, key);
    meter()
      .createCounter("capybara.device.e2b_create_settled")
      .add(1, { outcome: "no_effect", by: "reply" });
  }

  private pendingIntent(key: { orgId: string; allocationId: string }) {
    return this.db
      .selectFrom("device_create_intents")
      .select(["phase", "dispatched_at"])
      .where("org_id", "=", key.orgId)
      .where("allocation_id", "=", key.allocationId)
      .where("phase", "=", "pending")
      .forUpdate()
      .executeTakeFirst();
  }
}

/** The intent `identified` and its allocation `bound` to the sandbox (caller holds the intent lock). */
export async function settleBound(
  db: KernelDb,
  key: { orgId: string; allocationId: string },
  sandboxID: string,
): Promise<void> {
  await db
    .updateTable("device_create_intents")
    .set({ phase: "identified", engine_resource_id: sandboxID })
    .where("org_id", "=", key.orgId)
    .where("allocation_id", "=", key.allocationId)
    .where("phase", "=", "pending")
    .execute();
  const bound = await db
    .updateTable("device_provider_allocations")
    .set({ state: "bound", engine_resource_id: sandboxID })
    .where("org_id", "=", key.orgId)
    .where("allocation_id", "=", key.allocationId)
    .where("state", "=", "reserved")
    .where("engine_resource_id", "is", null)
    .executeTakeFirst();
  if (bound.numUpdatedRows !== 1n) throw new Error("The E2B allocation is no longer reserved");
}

/** The intent ends `no_effect` and its allocation `retired` (caller holds the intent lock). */
export async function settleNoEffect(
  db: KernelDb,
  key: { orgId: string; allocationId: string },
): Promise<void> {
  await db
    .updateTable("device_create_intents")
    .set({ phase: "no_effect" })
    .where("org_id", "=", key.orgId)
    .where("allocation_id", "=", key.allocationId)
    .where("phase", "=", "pending")
    .execute();
  await db
    .updateTable("device_provider_allocations")
    .set({ state: "retired" })
    .where("org_id", "=", key.orgId)
    .where("allocation_id", "=", key.allocationId)
    .where("state", "=", "reserved")
    .execute();
}
