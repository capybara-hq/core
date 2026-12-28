import { randomUUID } from "node:crypto";
import { PERMISSION_CATALOG_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { freshReplica, replicaStaleSeconds } from "../approved-permissions.js";
import type { HostIsolation } from "../execution-realm.js";
import type { ExtensionInstance } from "../instance.js";
import { CUTOVER_PROTOCOL } from "../lifecycle-topics.js";
import type {
  IsolationPausedPlugin,
  PermissionReplicaPlacement,
  PersonalStorageStatus,
  ReplicaIsolation,
} from "../permissions.schemas.js";
import type { PersonalStorageIdentity } from "../personal-storage.js";
import { replicaReportId, replicaServing } from "../sources.js";
import type { SandboxProbe } from "./backend.js";
import type { RevisionPlacement } from "./tier.js";

/**
 * The isolation status projection (extension permission model plan task 1.4j). Each replica
 * probes its own isolation supervisor (`ExtensionHost.probeIsolation`, the named checks of its
 * `SandboxBackend.probe`) and records its revision placements in memory. The status route
 * and permission reviews read them deployment-wide, so each replica writes its
 * row after its probe and convergence (`extension_replica_isolation`), refreshes it with its
 * heartbeat, removes it on a clean stop, and rows of replicas gone stale are pruned like
 * `extension_replica_status`. Not configured, nothing is probed. The table has no org: its
 * reads and writes are deployment-wide by construction.
 */

/** Local only. A sibling's placement report is never evidence for this process. */
export function personalStorageStatus(
  instance:
    | Pick<
        ExtensionInstance,
        "personalStorage" | "isolated" | "version" | "sha256" | "storageReady"
      >
    | undefined,
  expected?: PersonalStorageIdentity,
): PersonalStorageStatus {
  const pin = instance?.personalStorage;
  const plugin = "object-store-s3";
  if (
    !pin ||
    !instance?.isolated ||
    instance.version !== pin.version ||
    instance.sha256 !== pin.sha256 ||
    (expected &&
      (pin.npm !== expected.npm ||
        pin.version !== expected.version ||
        pin.integrity !== expected.integrity ||
        pin.sha256 !== expected.sha256 ||
        pin.entry !== expected.entry ||
        pin.treeDigest !== expected.treeDigest)) ||
    !instance.storageReady?.()
  )
    return { state: "unavailable", plugin };
  return { state: "verified", plugin, version: pin.version };
}

/** What a replica records after its probe and convergence. */
export interface ReplicaIsolationRecord {
  /** The last probe, or undefined without `extensionHost.isolation` (nothing probed). */
  probe: { result: SandboxProbe; at: Date } | undefined;
  placement: readonly RevisionPlacement[];
}

/** The deployment-wide state from the live replicas' rows. */
export type DeploymentIsolation = "not_configured" | "available" | "failing" | "unknown";

/** Writes this replica's row (the extension lifecycle, after each convergence). */
@Injectable()
export class ReplicaIsolationStore {
  readonly incarnation = randomUUID();
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  async write(replicaId: string, record: ReplicaIsolationRecord): Promise<void> {
    const probe = record.probe;
    // configured but not probed yet (the first probe runs at load): nothing true to record
    if (!probe && this.config.get().extensionHost.isolation) return;
    let state: "not_configured" | "available" | "failing";
    if (!probe) {
      state = "not_configured";
    } else {
      state = probe.result.ok ? "available" : "failing";
    }
    const values = {
      replica_id: replicaId,
      cutover_protocol: CUTOVER_PROTOCOL,
      cutover_incarnation: this.incarnation,
      cutover_reported_at: sql<Date>`now()` as unknown as Date,
      state,
      failed_check: probe && !probe.result.ok ? probe.result.check : null,
      message: null,
      placement: JSON.stringify(record.placement.map(placementRow)),
      http_replica_id: this.httpReplicaId(),
      probed_at: probe?.at ?? null,
      heartbeat_at: sql<Date>`now()` as unknown as Date,
      // the provider forcing key retirement waits for every live replica's catalog (2.5b)
      catalog_version: PERMISSION_CATALOG_VERSION,
      catalog_reported_at: sql<Date>`now()` as unknown as Date,
    };
    await this.kdb.db
      .insertInto("extension_replica_isolation")
      .values(values)
      .onConflict((oc) =>
        oc.column("replica_id").doUpdateSet({
          cutover_protocol: values.cutover_protocol,
          cutover_incarnation: values.cutover_incarnation,
          cutover_reported_at: values.cutover_reported_at,
          state: values.state,
          failed_check: values.failed_check,
          message: values.message,
          placement: values.placement,
          http_replica_id: values.http_replica_id,
          probed_at: values.probed_at,
          heartbeat_at: values.heartbeat_at,
          catalog_version: values.catalog_version,
          catalog_reported_at: values.catalog_reported_at,
        }),
      )
      .execute();
  }

  /** Deletes rows of replicas whose heartbeat is older than `staleSeconds`. */
  async prune(staleSeconds: number): Promise<number> {
    const r = await this.kdb.db
      .deleteFrom("extension_replica_isolation")
      .where("heartbeat_at", "<", sql<Date>`now() - make_interval(secs => ${staleSeconds})`)
      .executeTakeFirst();
    return Number(r.numDeletedRows);
  }

  /** A clean stop: this replica no longer counts. */
  async remove(replicaId: string): Promise<void> {
    // Called after intake, the host and serving status have stopped. A stale process
    // cannot withdraw a replacement's receipt, even with a reused replica id.
    await sql`with departed as (
      delete from capybara.extension_replica_isolation
      where replica_id=${replicaId} and cutover_incarnation=${this.incarnation}::uuid
      returning replica_id,cutover_incarnation
    ) delete from capybara.extension_install_participants p using departed d
      where p.replica_id=d.replica_id and p.incarnation=d.cutover_incarnation`.execute(this.kdb.db);
  }

  private httpReplicaId(): string | null {
    const id = this.config.get().http.replicaId;
    return id === undefined ? null : String(id);
  }
}

/** One revision placement in the stored array. */
interface PlacementRow extends Omit<PermissionReplicaPlacement, "replicaId"> {
  plugin: string;
}

function placementRow(e: RevisionPlacement): PlacementRow {
  return {
    plugin: e.plugin,
    version: e.version,
    host: e.host,
    decision: {
      kind: e.decision.kind,
      fullAccess: e.decision.fullAccess,
      unknownKeys: e.decision.unknownKeys,
      confirmable: e.decision.confirmable,
    },
    uncovered: e.uncovered,
    placement: e.placement,
    hostReasonRetired: e.hostReasonRetired,
  };
}

/** The deployment-wide reads of the live replicas' rows. */
@Injectable()
export class IsolationStatusReader {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  private configured(): boolean {
    return this.config.get().extensionHost.isolation !== undefined;
  }

  private async rows() {
    const staleSeconds = replicaStaleSeconds(this.config.get());
    return this.kdb.db
      .selectFrom("extension_replica_isolation")
      .select(["replica_id", "state", "failed_check", "probed_at", "placement"])
      .where((eb) => freshReplica(eb, "extension_replica_isolation", staleSeconds))
      .orderBy("replica_id")
      .execute();
  }

  /**
   * Failing when any live replica's supervisor fails, available only when every live replica's
   * passed, unknown before any probed; not configured without reading anything.
   */
  async deployment(): Promise<DeploymentIsolation> {
    const rows = await this.rows();
    if (!this.deploymentConfigured(rows)) return "not_configured";
    return deploymentOf(rows);
  }

  /**
   * Whether the deployment runs the supervisor: this replica's config, or any live replica that
   * probed (a mixed configuration answers the same on every replica).
   */
  private deploymentConfigured(rows: readonly { state: string }[]): boolean {
    if (this.config.get().extensionHost.personalStorage) return false;
    return this.configured() || rows.some((row) => row.state !== "not_configured");
  }

  /**
   * The host profile a permission review binds: `available` when the supervisor is configured,
   * `not_configured` otherwise. A grant's realms depend on the profile, not on the supervisor's
   * readiness at the moment (available and failing need the same grants), so a probe flapping
   * between prepare and confirm never makes a review stale; the live state is shown beside the
   * review ({@link deployment}).
   */
  async reviewProfile(): Promise<HostIsolation> {
    if (this.config.get().extensionHost.personalStorage) return "not_configured";
    // the deployment's configuration, not just this replica's: a prepare and a confirm served by
    // two replicas of a mixed configuration bind the same profile
    if (this.configured()) return "available";
    return this.deploymentConfigured(await this.rows()) ? "available" : "not_configured";
  }

  /** The live host state the admission decisions are computed for: unknown counts as failing. */
  async hostIsolation(): Promise<HostIsolation> {
    const state = await this.deployment();
    return state === "unknown" ? "failing" : state;
  }

  /** Each live replica's readiness and the plugins a failing supervisor pauses. */
  async replicas(): Promise<{
    state: DeploymentIsolation;
    replicas: ReplicaIsolation[];
    paused: IsolationPausedPlugin[];
  }> {
    const rows = await this.rows();
    if (!this.deploymentConfigured(rows)) {
      return { state: "not_configured", replicas: [], paused: [] };
    }
    const paused = new Map<string, Omit<IsolationPausedPlugin, "serving" | "servingVersions">>();
    const masterKey = this.config.get().masterKey;
    for (const row of rows) {
      for (const e of placementsOf(row.placement)) {
        if (e.placement !== "unavailable") continue;
        const key = `${e.plugin}@${e.version}`;
        const entry = paused.get(key) ?? { plugin: e.plugin, version: e.version, replicas: [] };
        entry.replicas.push(replicaReportId(row.replica_id, masterKey));
        paused.set(key, entry);
      }
    }
    const plugins = [...new Set([...paused.values()].map((p) => p.plugin))];
    const reports =
      plugins.length === 0
        ? []
        : await this.kdb.db
            .selectFrom("extension_replica_status as r")
            .select(["r.plugin", "r.state", "r.serving_sha512", "r.version", "r.serving_version"])
            .where("r.plugin", "in", plugins)
            .where((eb) => freshReplica(eb, "r", replicaStaleSeconds(this.config.get())))
            .execute();
    return {
      state: deploymentOf(rows),
      replicas: rows.map((row) => ({
        replicaId: replicaReportId(row.replica_id, masterKey),
        state: row.state,
        failedCheck: row.failed_check,
        probedAt: row.probed_at?.toISOString() ?? null,
      })),
      paused: [...paused.values()]
        .map((p) => {
          const rows = reports.filter((r) => r.plugin === p.plugin);
          const servingVersions = new Set(
            rows.flatMap((r) =>
              r.state !== "unloaded" && r.serving_sha512 !== null
                ? [r.serving_version ?? r.version]
                : [],
            ),
          );
          return {
            ...p,
            serving: replicaServing(rows),
            servingVersions: [...servingVersions].sort(),
          };
        })
        .sort((a, b) => {
          if (a.plugin !== b.plugin) return a.plugin < b.plugin ? -1 : 1;
          return a.version < b.version ? -1 : 1;
        }),
    };
  }

  /**
   * Per plugin, each live replica's placement from its last convergence, including hosts without isolation.
   */
  async replicaPlacements(): Promise<Map<string, PermissionReplicaPlacement[]>> {
    const out = new Map<string, PermissionReplicaPlacement[]>();
    const masterKey = this.config.get().masterKey;
    for (const row of await this.rows()) {
      for (const e of placementsOf(row.placement)) {
        const { plugin, ...placement } = e;
        const list = out.get(plugin) ?? [];
        list.push({ replicaId: replicaReportId(row.replica_id, masterKey), ...placement });
        out.set(plugin, list);
      }
    }
    return out;
  }
}

/** A replica without the supervisor (a mixed configuration) counts as failing. */
function deploymentOf(rows: readonly { state: string }[]): DeploymentIsolation {
  if (rows.length === 0) return "unknown";
  return rows.every((row) => row.state === "available") ? "available" : "failing";
}

function placementsOf(value: unknown): PlacementRow[] {
  return Array.isArray(value) ? (value as PlacementRow[]) : [];
}
