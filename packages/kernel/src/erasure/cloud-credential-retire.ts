import { Inject, Injectable, Optional } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { DeviceProviderAllocationsTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { e2bEndpointDigest } from "../sandbox/provider-transports/e2b.js";
import { CloudKeys } from "./cloud-keys.js";
import { recordOrphan, retireCloud } from "./cloud-outcomes.js";
import { E2B_ENDPOINT_SOURCE, type E2bEndpointSource } from "./e2b-inventory.js";

export type KeyProbeResult = "unauthorized" | "inconclusive";
export type KeyEndpoint = { apiOrigin: string; domain: string };
type Reply = { status: number; body: unknown };

/** An E2B-format refusal of the key itself: HTTP 401 with E2B's `{ code: 401, message }` body.
 * A bare 401 (a proxy, a captive portal) proves nothing about the key. */
export function isE2bUnauthorized(reply: Reply | undefined): boolean {
  if (!reply || reply.status !== 401) return false;
  const body = reply.body as { code?: unknown; message?: unknown } | null;
  return (
    typeof body === "object" &&
    body !== null &&
    body.code === 401 &&
    typeof body.message === "string" &&
    Object.keys(body).every((key) => key === "code" || key === "message")
  );
}

/**
 * Proves a retained E2B key dead with one authenticated `GET /v2/sandboxes?limit=1` (§3.4),
 * through the kernel-owned E2B endpoint (N7) and only while the configured endpoint is the
 * version's route. Without an endpoint source the probe is closed: it never proves a key dead,
 * so a pinned version cannot be retired.
 */
@Injectable()
export class CloudKeyProbe {
  constructor(
    @Optional() @Inject(E2B_ENDPOINT_SOURCE) private readonly source?: E2bEndpointSource,
  ) {}
  async probe(endpoint: KeyEndpoint, apiKey: string, signal: AbortSignal): Promise<KeyProbeResult> {
    let reply: Reply | undefined;
    try {
      reply = await this.send(endpoint, apiKey, signal);
    } catch {
      return "inconclusive";
    }
    return isE2bUnauthorized(reply) ? "unauthorized" : "inconclusive";
  }
  protected async send(
    endpoint: KeyEndpoint,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<Reply | undefined> {
    if (!this.source) return;
    const wire = JSON.stringify({
      origin: endpoint.apiOrigin,
      method: "GET",
      path: "/v2/sandboxes",
      headers: { "X-API-Key": apiKey },
      query: { limit: "1" },
    });
    const digest = e2bEndpointDigest(endpoint.apiOrigin, endpoint.domain);
    return this.source.e2bEndpoint().request(digest, wire, signal);
  }
}

export type CloudCredentialVersion = {
  id: string;
  route: string;
  provider: string;
  seq: number;
  head: boolean;
  createdAt: string;
  retiredAt: string | null;
  pins: {
    liveAllocations: number;
    retiredAllocations: number;
    pendingIntents: number;
    identifiedIntents: number;
    settledIntents: number;
    recovery: number;
    lookups: number;
  };
};

type Allocation = Selectable<DeviceProviderAllocationsTable>;
const PROBE_MS = 10_000;
const LIST_LIMIT = 200;

/** The version list and the human-only retire (§3.4). Retire never deletes: release does. */
@Injectable()
export class CloudCredentialAdmin {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly admins: SuperAdminLock,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
    @Inject(CloudKeyProbe) private readonly prober: CloudKeyProbe,
  ) {}

  /** Every retained version with its pin counts by kind; never a fingerprint or a secret. */
  async list(): Promise<{ items: CloudCredentialVersion[]; more: boolean }> {
    // org-filter: deployment-wide retained versions and pin counts, no org identities.
    const { rows } = await asPlatform("list retained cloud credential versions", () =>
      sql<{
        id: string;
        route: string;
        provider: string;
        seq: string;
        head: boolean;
        created_at: Date;
        retired_at: Date | null;
        live: number;
        retired: number;
        pending: number;
        identified: number;
        settled: number;
        recovery: number;
        lookups: number;
      }>`
   SELECT c.version_id AS id, c.route_version AS route, r.provider, c.seq, c.created_at, c.retired_at,
    c.seq = max(c.seq) OVER (PARTITION BY c.route_version) AS head,
    (SELECT count(*)::int FROM capybara.device_provider_allocations a WHERE a.platform_credential_ref=c.version_id AND a.state<>'retired') AS live,
    (SELECT count(*)::int FROM capybara.device_provider_allocations a WHERE a.platform_credential_ref=c.version_id AND a.state='retired') AS retired,
    (SELECT count(*)::int FROM capybara.device_create_intents i WHERE i.platform_version=c.version_id AND i.phase='pending') AS pending,
    (SELECT count(*)::int FROM capybara.device_create_intents i WHERE i.platform_version=c.version_id AND i.phase='identified') AS identified,
    (SELECT count(*)::int FROM capybara.device_create_intents i WHERE i.platform_version=c.version_id AND i.phase NOT IN ('pending','identified')) AS settled,
    (SELECT count(*)::int FROM capybara.device_cleanup_recovery x WHERE x.platform_version=c.version_id) AS recovery,
    (SELECT count(*)::int FROM capybara.device_cleanup_lookups l WHERE l.platform_version=c.version_id) AS lookups
   FROM capybara.device_cleanup_credentials c JOIN capybara.device_cleanup_routes r USING (route_version)
   ORDER BY r.provider, c.route_version, c.seq DESC LIMIT ${LIST_LIMIT + 1}`.execute(this.db.db),
    );
    return {
      items: rows.slice(0, LIST_LIMIT).map((row) => ({
        id: row.id,
        route: row.route,
        provider: row.provider,
        seq: Number(row.seq),
        head: row.head,
        createdAt: row.created_at.toISOString(),
        retiredAt: row.retired_at?.toISOString() ?? null,
        pins: {
          liveAllocations: row.live,
          retiredAllocations: row.retired,
          pendingIntents: row.pending,
          identifiedIntents: row.identified,
          settledIntents: row.settled,
          recovery: row.recovery,
          lookups: row.lookups,
        },
      })),
      more: rows.length > LIST_LIMIT,
    };
  }

  /**
   * Marks a version retired. Allowed when nothing un-retired pins it, or when this request just got
   * an E2B-format 401 for the key at the endpoint whose digest the route retains. The probe runs
   * before the transaction; no lock is held across the network.
   */
  async retire(accountId: string, versionId: string, endpoint?: KeyEndpoint) {
    const dead = await runOutsideTransaction(() => this.proveDead(versionId, endpoint));
    return this.mark(accountId, versionId, dead);
  }

  private async proveDead(versionId: string, endpoint?: KeyEndpoint): Promise<boolean> {
    if (!endpoint) return false;
    // org-filter: deployment-wide one retained version and its route.
    return asPlatform("probe a retained cloud credential", async () => {
      const route = await this.db
        .selectFrom("device_cleanup_credentials as c")
        .innerJoin("device_cleanup_routes as r", "r.route_version", "c.route_version")
        .select(["r.provider", "r.endpoint_digest", "c.retired_at"])
        .where("c.version_id", "=", versionId)
        .executeTakeFirst();
      if (
        !route ||
        route.retired_at ||
        route.provider !== "device-e2b" ||
        !endpoint.apiOrigin.startsWith("https://") ||
        !e2bEndpointDigest(endpoint.apiOrigin, endpoint.domain).equals(route.endpoint_digest)
      )
        return false;
      const plain = await this.keys.openPlatform(versionId);
      let apiKey: unknown;
      try {
        apiKey = (JSON.parse(plain.toString("utf8")) as { apiKey?: unknown }).apiKey;
      } catch {
        return false;
      } finally {
        plain.fill(0);
      }
      if (typeof apiKey !== "string" || !apiKey) return false;
      return (
        (await this.prober.probe(endpoint, apiKey, AbortSignal.timeout(PROBE_MS))) ===
        "unauthorized"
      );
    });
  }

  @Transactional()
  private async mark(accountId: string, versionId: string, dead: boolean) {
    await this.admins.lockAndAuthorize(accountId);
    // org-filter: deployment-wide one retained version, everything that names it, and its devices.
    return asPlatform("retire a retained cloud credential", async () => {
      const version = await this.db
        .selectFrom("device_cleanup_credentials")
        .select(["route_version", "retired_at"])
        .where("version_id", "=", versionId)
        .executeTakeFirst();
      if (!version)
        throw new ApiError("device.credential_not_found", "No retained credential has this id.");
      // The route row lock serializes this with snapshots; the version lock with reservations.
      await this.db
        .selectFrom("device_cleanup_routes")
        .select("route_version")
        .where("route_version", "=", version.route_version)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const locked = await this.db
        .selectFrom("device_cleanup_credentials")
        .select("retired_at")
        .where("version_id", "=", versionId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (locked.retired_at) return { retired: true, proven: false };
      const pins = await this.pins(versionId);
      const pinned = Object.values(pins).some((n) => n > 0);
      if (pinned && !dead)
        throw new ApiError(
          "device.credential_in_use",
          "Devices, create requests or erasure work still use this credential and its key was not proven dead. Delete those devices first, or revoke the key at E2B and retire again with its endpoint.",
        );
      await this.db
        .updateTable("device_cleanup_credentials")
        .set({ retired_at: sql`clock_timestamp()` })
        .where("version_id", "=", versionId)
        .execute();
      const counts = pinned ? await this.strand(versionId) : undefined;
      await audit(this.db.db, {
        actorAccountId: accountId,
        action: "device.credential_retired",
        target: versionId,
        detail: { proven: dead, ...(counts && { counts }) },
      });
      return { retired: true, proven: dead };
    });
  }

  private pins(versionId: string) {
    // org-filter: deployment-wide pin counts of one retained version.
    return asPlatform("count the pins of a retained cloud credential", async () => {
      const { rows } = await sql<{
        allocations: number;
        intents: number;
        recovery: number;
        lookups: number;
      }>`SELECT
    (SELECT count(*)::int FROM capybara.device_provider_allocations WHERE platform_credential_ref=${versionId} AND state<>'retired') AS allocations,
    (SELECT count(*)::int FROM capybara.device_create_intents WHERE platform_version=${versionId} AND phase IN ('pending','identified')) AS intents,
    (SELECT count(*)::int FROM capybara.device_cleanup_recovery WHERE platform_version=${versionId}) AS recovery,
    (SELECT count(*)::int FROM capybara.device_cleanup_lookups WHERE platform_version=${versionId}) AS lookups`.execute(
        this.db.db,
      );
      return rows[0] ?? { allocations: 0, intents: 0, recovery: 0, lookups: 0 };
    });
  }

  /** The proven-dead path: everything that names the version ends with an orphan record listing
   * what the operator deletes in the vendor console. Identified intents stay identified: their
   * allocation is retired here, and the inventory sweep deletes the resource (§5.3). */
  private strand(versionId: string) {
    // org-filter: deployment-wide everything that names one retained version, across orgs.
    return asPlatform("strand a dead cloud credential", async () => {
      const db = this.db.db;
      // Lock order: the devices first, as a device delete takes them before their allocations;
      // then intents (whose guard locks their allocation) and allocations. The version row lock
      // held by the caller keeps new pins out meanwhile.
      await sql`SELECT d.id FROM capybara.devices d WHERE EXISTS (
       SELECT FROM capybara.device_provider_allocations a WHERE a.org_id=d.org_id AND a.device_id=d.id
       AND a.platform_credential_ref=${versionId} AND a.state<>'retired')
       ORDER BY d.org_id, d.id FOR UPDATE OF d`.execute(db);
      // org-filter: deployment-wide every pending intent of one retained version.
      const pending = await this.db
        .selectFrom("device_create_intents")
        .selectAll()
        .where("platform_version", "=", versionId)
        .where("phase", "=", "pending")
        .forUpdate()
        .execute();
      for (const intent of pending) {
        await this.db
          .updateTable("device_create_intents")
          .set({ phase: "abandoned_unresolved", claim_until: null })
          .where("org_id", "=", intent.org_id)
          .where("allocation_id", "=", intent.allocation_id)
          .where("phase", "=", "pending")
          .executeTakeFirstOrThrow();
        await recordOrphan(db, "key_revoked", intent);
      }
      // org-filter: deployment-wide every live allocation pinned to one retained version.
      const allocations = await this.db
        .selectFrom("device_provider_allocations")
        .selectAll()
        .where("platform_credential_ref", "=", versionId)
        .where("state", "<>", "retired")
        .forUpdate()
        .execute();
      for (const allocation of allocations) await this.retireAllocation(allocation);
      const recovery = await this.db
        .selectFrom("device_cleanup_recovery")
        .select(["key_version", "digest"])
        .where("platform_version", "=", versionId)
        .forUpdate()
        .execute();
      for (const key of recovery) await retireCloud(db, key, "abandoned", "key_revoked");
      const lookups = await this.db
        .selectFrom("device_cleanup_lookups")
        .select(["key_version", "digest"])
        .where("platform_version", "=", versionId)
        .forUpdate()
        .execute();
      for (const key of lookups) await retireCloud(db, key, "abandoned_unresolved", "key_revoked");
      return {
        pendingIntents: pending.length,
        allocations: allocations.length,
        recovery: recovery.length,
        lookups: lookups.length,
      };
    });
  }

  private async retireAllocation(allocation: Allocation) {
    const db = this.db.db;
    await this.db
      .updateTable("device_provider_allocations")
      .set({ state: "retired" })
      .where("org_id", "=", allocation.org_id)
      .where("allocation_id", "=", allocation.allocation_id)
      .execute();
    await this.db
      .updateTable("device_provider_stop_evidence")
      .set({ retired_at: sql`clock_timestamp()` })
      .where("org_id", "=", allocation.org_id)
      .where("allocation_id", "=", allocation.allocation_id)
      .where("settled_at", "is", null)
      .where("retired_at", "is", null)
      .execute();
    await this.db
      .updateTable("devices")
      .set({ engine_unauthorized_at: sql`coalesce(engine_unauthorized_at, clock_timestamp())` })
      .where("org_id", "=", allocation.org_id)
      .where("id", "=", allocation.device_id)
      .execute();
    const engine = {
      provider: allocation.provider as "device-docker" | "device-e2b",
      deployment_id: allocation.deployment_id,
      engine_id: allocation.engine_id,
    };
    await recordOrphan(db, "key_revoked", {
      ...engine,
      allocation_id: allocation.allocation_id,
      instance_generation: allocation.instance_generation,
      resource_role: allocation.resource_role as "instance",
      created_at: allocation.created_at,
    });
    if (allocation.engine_resource_id)
      await recordOrphan(db, "key_revoked", {
        ...engine,
        cleanup_resource_id: allocation.engine_resource_id,
      });
  }
}
