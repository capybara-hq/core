import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import type { HostIsolation } from "../execution-realm.js";
import { STALE_RECONCILE_PERIODS } from "../lifecycle-topics.js";
import type {
  IsolationPausedPlugin,
  PermissionShadowExecution,
  ReplicaIsolation,
} from "../permissions.schemas.js";
import type { SandboxProbe } from "./sandbox.js";
import type { ShadowExecution } from "./tier.js";

/**
 * The isolation status projection (extension permission model plan task 1.4j). Each replica
 * probes its own isolation supervisor (`ExtensionHost.probeIsolation`, the named checks of
 * `probeExtensionSandboxChecks`) and places its revisions (1.3b's shadow executions) in memory;
 * the status route and permission reviews read them deployment-wide, so each replica writes its
 * row after its probe and convergence (`extension_replica_isolation`), refreshes it with its
 * heartbeat, removes it on a clean stop, and rows of replicas gone stale are pruned like
 * `extension_replica_status`. Not configured, nothing is probed. The table has no org: its
 * reads and writes are deployment-wide by construction.
 */

/** What a replica records after its probe and convergence. */
export interface ReplicaIsolationRecord {
  /** The last probe, or undefined without `extensionHost.isolation` (nothing probed). */
  probe: { result: SandboxProbe; at: Date } | undefined;
  shadow: readonly ShadowExecution[];
}

/** The deployment-wide state from the live replicas' rows. */
export type DeploymentIsolation = "not_configured" | "available" | "failing" | "unknown";

/** Writes this replica's row (the extension lifecycle, after each convergence). */
@Injectable()
export class ReplicaIsolationStore {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  async write(replicaId: string, record: ReplicaIsolationRecord): Promise<void> {
    const probe = record.probe;
    // configured but not probed yet (the first probe runs at load): nothing true to record
    if (!probe && this.config.get().extensionHost.isolation) return;
    const values = {
      replica_id: replicaId,
      state: !probe
        ? ("not_configured" as const)
        : probe.result.ok
          ? ("available" as const)
          : ("failing" as const),
      failed_check: probe && !probe.result.ok ? probe.result.check : null,
      message: probe && !probe.result.ok ? probe.result.message : null,
      shadow: JSON.stringify(record.shadow.map(shadowRow)),
      http_replica_id: this.httpReplicaId(),
      probed_at: probe?.at ?? null,
      heartbeat_at: sql<Date>`now()` as unknown as Date,
    };
    await this.kdb.db
      .insertInto("extension_replica_isolation")
      .values(values)
      .onConflict((oc) =>
        oc.column("replica_id").doUpdateSet({
          state: values.state,
          failed_check: values.failed_check,
          message: values.message,
          shadow: values.shadow,
          http_replica_id: values.http_replica_id,
          probed_at: values.probed_at,
          heartbeat_at: values.heartbeat_at,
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
    await this.kdb.db
      .deleteFrom("extension_replica_isolation")
      .where("replica_id", "=", replicaId)
      .execute();
  }

  private httpReplicaId(): string | null {
    const id = this.config.get().http.replicaId;
    return id === undefined ? null : String(id);
  }
}

/** What the shadow column keeps of one shadow execution. */
interface ShadowRow extends Omit<PermissionShadowExecution, "replicaId"> {
  plugin: string;
}

function shadowRow(e: ShadowExecution): ShadowRow {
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
    would: e.would,
    diverges: e.diverges,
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
    const staleSeconds =
      STALE_RECONCILE_PERIODS * this.config.get().extensionHost.reconcileIntervalSeconds;
    return this.kdb.db
      .selectFrom("extension_replica_isolation")
      .selectAll()
      .where("heartbeat_at", ">", sql<Date>`now() - make_interval(secs => ${staleSeconds})`)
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
    // the deployment's configuration, not just this replica's: a prepare and a confirm served by
    // two replicas of a mixed configuration bind the same profile
    if (this.configured()) return "available";
    return this.deploymentConfigured(await this.rows()) ? "available" : "not_configured";
  }

  /** The live host state the shadow decisions are computed for: unknown counts as failing. */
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
    const paused = new Map<string, IsolationPausedPlugin>();
    for (const row of rows) {
      for (const e of shadowOf(row.shadow)) {
        if (e.would !== "unavailable") continue;
        const key = `${e.plugin}@${e.version}`;
        const entry = paused.get(key) ?? { plugin: e.plugin, version: e.version, replicas: [] };
        entry.replicas.push(row.replica_id);
        paused.set(key, entry);
      }
    }
    return {
      state: deploymentOf(rows),
      replicas: rows.map((row) => ({
        replicaId: row.replica_id,
        state: row.state,
        failedCheck: row.failed_check,
        message: row.message,
        probedAt: row.probed_at?.toISOString() ?? null,
      })),
      paused: [...paused.values()].sort((a, b) =>
        a.plugin === b.plugin ? (a.version < b.version ? -1 : 1) : a.plugin < b.plugin ? -1 : 1,
      ),
    };
  }

  /**
   * Per plugin, each live replica's shadow placement of its last convergence. Read without
   * `extensionHost.isolation` too: the placements say where a revision would run on a host
   * without isolation.
   */
  async shadowExecutions(): Promise<Map<string, PermissionShadowExecution[]>> {
    const out = new Map<string, PermissionShadowExecution[]>();
    for (const row of await this.rows()) {
      for (const e of shadowOf(row.shadow)) {
        const { plugin, ...placement } = e;
        const list = out.get(plugin) ?? [];
        list.push({ replicaId: row.replica_id, ...placement });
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

function shadowOf(value: unknown): ShadowRow[] {
  return Array.isArray(value) ? (value as ShadowRow[]) : [];
}
