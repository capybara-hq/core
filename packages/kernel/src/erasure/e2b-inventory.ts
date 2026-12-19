import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { type E2bMarkerSet, E2bMarkers } from "../sandbox/e2b-markers.js";
import { CloudKeys } from "./cloud-keys.js";
import { CloudSchedule } from "./cloud-schedule.js";

/** One immutable E2B route (§3.1): where its sandboxes live. Never a key. */
export type InventoryRoute = {
  routeVersion: string;
  engineId: string;
  deploymentId: string;
  endpointDigest: Buffer;
};
export type InventoryItem = { sandboxID: string; metadata: Record<string, unknown> };
export type InventoryPage = { items: InventoryItem[]; nextToken?: string };
/** A DELETE either proved the sandbox gone (204, or E2B's own 404) or proved nothing. */
export type DeleteOutcome = "deleted" | "unknown";

/**
 * The E2B calls of the inventory sweep, made with the route's head key at the route's endpoint.
 * Closed until the reviewed host route (PR 3: endpoint from the reviewed config, the guarded
 * sender) is wired: a closed host lists nothing, so the sweep deletes nothing.
 */
@Injectable()
export class E2bInventoryHost {
  /** Whether isolated E2B placement is configured here: only then does a closed run page anyone. */
  placementConfigured(): boolean {
    return false;
  }
  /** One page of this deployment's sandboxes, running and paused; undefined when unavailable. */
  async list(
    _route: InventoryRoute,
    _apiKey: string,
    _deploymentMarker: string,
    _nextToken: string | undefined,
    _signal: AbortSignal,
  ): Promise<InventoryPage | undefined> {
    return;
  }
  /** The single confined `DELETE /sandboxes/{id}`: no other request, no envd use. */
  async deleteSandbox(
    _route: InventoryRoute,
    _apiKey: string,
    _sandboxId: string,
    _signal: AbortSignal,
  ): Promise<DeleteOutcome> {
    return "unknown";
  }
}

const NAME = "capybara-sandbox-name";
const DEPLOYMENT = "capybara-deployment";
const SANDBOX = /^[a-z0-9]{1,56}$/;
const PAGES = 50;
const PER_ORG = 20;
const RUN_MS = 300_000;
const CALL_MS = 15_000;

type Allocation = {
  org_id: string;
  allocation_id: string;
  state: string;
  fence: string;
  provider: "device-e2b";
  engine_id: string;
  deployment_id: string;
  pin: string | null;
  intent_phase: string | null;
  intent_resource: string | null;
  dispatch_until: Date | null;
};
type Sighting = {
  org_id: string;
  allocation_id: string;
  sandbox_id: string;
  phase: "seen" | "staged" | "deleting" | "outcome_unknown";
  due: boolean;
};
type Action = Sighting & { allocation: Allocation; route: InventoryRoute };
export type InventoryReport = {
  unavailable?: "markers" | "closed";
  truncated: number;
  unknown: number;
  staged: number;
  deletedWithHead: number;
  outcomeUnknown: number;
};

const meter = () => kernelMeter();
/** One E2B call under the run's signal and its own deadline. */
async function bounded<T>(signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>) {
  const linked = linkSignals([signal]);
  linked.deadline(CALL_MS);
  try {
    return await fn(linked.signal);
  } finally {
    linked.dispose();
  }
}
/** Rechecked under the sighting lock: an allocation that is bound or retiring again is alive. */
const alive = (state: string) => state === "bound" || state === "retiring";
function dead(a: Allocation) {
  if (a.state === "bound" || a.state === "retiring") return false;
  if (a.state === "reserved")
    return a.intent_phase === "no_effect" || a.intent_phase === "abandoned_unresolved";
  return a.state === "retired";
}

/**
 * The inventory sweep (E2B transport spec §5.3): every 10 minutes it lists each route's sandboxes
 * by this deployment's marker and deletes only on positive evidence: a listed sandbox whose keyed
 * marker maps to a dead allocation of that same route, seen twice at least 10 minutes apart (PG
 * time). Alive allocations are never touched; unknown markers are only counted. At most 20
 * deletions per org per run, through cloud erasure recovery on the allocation's pin, or, when the
 * pin no longer opens, one confined DELETE with the route's head key, written before it is sent.
 */
@Injectable()
export class E2bInventory {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(E2bMarkers) private readonly markers: Pick<E2bMarkers, "maybeMarkers">,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
    @Inject(CloudSchedule) private readonly schedule: CloudSchedule,
    @Inject(E2bInventoryHost) private readonly host: E2bInventoryHost,
    @Inject(LockService) private readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  @LockedCron("*/10 * * * *", { name: "device-e2b-inventory" })
  async sweep() {
    await this.run();
  }

  async run(signal: AbortSignal = AbortSignal.timeout(RUN_MS)): Promise<InventoryReport> {
    const report: InventoryReport = {
      truncated: 0,
      unknown: 0,
      staged: 0,
      deletedWithHead: 0,
      outcomeUnknown: 0,
    };
    const routes = await this.routes();
    if (!routes.length) return report;
    const markers = await this.markers.maybeMarkers();
    if (!markers) return this.unavailable(report, "markers");
    const actions: Action[] = [];
    for (const route of routes) {
      signal.throwIfAborted();
      const key = await this.headKey(route.routeVersion);
      if (key === undefined) continue;
      const listed = await this.list(route, key, markers, signal);
      if (!listed) return this.unavailable(report, "closed");
      if (listed.truncated) {
        report.truncated++;
        meter().createCounter("capybara.device.e2b_inventory_truncated").add(1);
      }
      actions.push(...(await this.classify(route, markers, listed, report)));
    }
    const byOrg = new Map<string, Action[]>();
    for (const action of actions)
      byOrg.set(action.org_id, [...(byOrg.get(action.org_id) ?? []), action]);
    for (const [org, list] of byOrg) {
      signal.throwIfAborted();
      // Two replicas never act for one org at once (the cron lock aside: a manual run).
      const lock = await this.lockService.acquire(`device-e2b-inventory-${org}`, {
        ttlMs: 60_000,
        waitMs: 0,
      });
      if (!lock) continue;
      try {
        let budget = PER_ORG;
        for (const action of list) {
          if (budget <= 0 || lock.lost.aborted) break;
          const done = await this.act(action, signal, report);
          if (done) budget--;
        }
      } finally {
        await lock.release();
      }
    }
    return report;
  }

  private unavailable(report: InventoryReport, reason: "markers" | "closed") {
    report.unavailable = reason;
    meter()
      .createCounter("capybara.device.e2b_inventory_unavailable")
      .add(1, { reason, placement: this.host.placementConfigured() ? "configured" : "none" });
    this.log.debug("device-e2b inventory unavailable", { reason });
    return report;
  }

  /** The E2B platform routes that retain a version. */
  private routes(): Promise<InventoryRoute[]> {
    // org-filter: deployment-wide routes carry no org.
    return asPlatform("list E2B inventory routes", async () =>
      (
        await this.db
          .selectFrom("device_cleanup_routes as r")
          .select(["r.route_version", "r.engine_id", "r.deployment_id", "r.endpoint_digest"])
          .where("r.provider", "=", "device-e2b")
          .where("r.credential_origin", "=", "platform")
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("device_cleanup_credentials as c")
                .select("c.version_id")
                .whereRef("c.route_version", "=", "r.route_version"),
            ),
          )
          .orderBy("r.route_version")
          .execute()
      ).map((r) => ({
        routeVersion: r.route_version,
        engineId: r.engine_id,
        deploymentId: r.deployment_id,
        endpointDigest: r.endpoint_digest,
      })),
    );
  }

  /** The route's live head key (the newest unretired version), or none. */
  private headKey(routeVersion: string): Promise<{ version: string; apiKey: string } | undefined> {
    // org-filter: deployment-wide one route's retained versions.
    return asPlatform("open the E2B route head key", async () => {
      const head = await this.db
        .selectFrom("device_cleanup_credentials")
        .select("version_id")
        .where("route_version", "=", routeVersion)
        .where("retired_at", "is", null)
        .orderBy("seq", "desc")
        .limit(1)
        .executeTakeFirst();
      if (!head) return;
      const plain = await this.keys.openPlatform(head.version_id);
      try {
        const { apiKey } = JSON.parse(plain.toString("utf8")) as { apiKey?: unknown };
        return typeof apiKey === "string" && apiKey
          ? { version: head.version_id, apiKey }
          : undefined;
      } catch {
        return;
      } finally {
        plain.fill(0);
      }
    });
  }

  private async list(
    route: InventoryRoute,
    key: { apiKey: string },
    markers: E2bMarkerSet,
    signal: AbortSignal,
  ) {
    const deployment = markers.deployment(route.deploymentId);
    const items = new Map<string, string>();
    let nextToken: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      let reply: InventoryPage | undefined;
      try {
        reply = await bounded(signal, (call) =>
          this.host.list(route, key.apiKey, deployment, nextToken, call),
        );
      } catch {
        reply = undefined;
      }
      if (!reply) return;
      for (const item of reply.items) {
        const name = item.metadata[NAME];
        // Only this deployment's marker counts; anything else listed is ignored.
        if (
          typeof item.sandboxID === "string" &&
          SANDBOX.test(item.sandboxID) &&
          item.metadata[DEPLOYMENT] === deployment &&
          typeof name === "string"
        )
          items.set(item.sandboxID, name);
      }
      nextToken = reply.nextToken;
      if (nextToken === undefined) return { items, truncated: false };
    }
    return { items, truncated: true };
  }

  /** Records the sightings of dead allocations and returns what is due. */
  @Transactional()
  private async classify(
    route: InventoryRoute,
    markers: E2bMarkerSet,
    listed: { items: Map<string, string>; truncated: boolean },
    report: InventoryReport,
  ): Promise<Action[]> {
    // org-filter: deployment-wide every allocation of one route, to recompute its marker.
    return asPlatform("classify E2B inventory", async () => {
      const { rows } = await sql<Allocation>`
   SELECT a.org_id,a.allocation_id,a.state,a.fence::text AS fence,a.provider,a.engine_id,a.deployment_id,
    coalesce(i.platform_version,a.platform_credential_ref) AS pin,i.phase AS intent_phase,
    i.engine_resource_id AS intent_resource,i.dispatch_until
   FROM capybara.device_provider_allocations a
   LEFT JOIN capybara.device_create_intents i ON i.org_id=a.org_id AND i.allocation_id=a.allocation_id
   WHERE a.provider='device-e2b' AND a.engine_id=${route.engineId} AND a.deployment_id=${route.deploymentId}`.execute(
        this.db.db,
      );
      const byMarker = new Map(rows.map((a) => [markers.sandbox(a.allocation_id), a]));
      const seen = new Set<string>();
      for (const [sandbox, marker] of listed.items) {
        const allocation = byMarker.get(marker);
        if (!allocation) {
          report.unknown++;
          meter().createCounter("capybara.device.e2b_orphans").add(1, { reason: "unknown" });
          continue;
        }
        if (!dead(allocation)) continue;
        seen.add(sandbox);
        await sql`INSERT INTO capybara.device_e2b_inventory_sightings
     (org_id,allocation_id,route_version,sandbox_id) VALUES
     (${allocation.org_id},${allocation.allocation_id},${route.routeVersion},${sandbox})
     ON CONFLICT (org_id,allocation_id,sandbox_id) DO UPDATE SET last_seen_at=now()`.execute(
          this.db.db,
        );
      }
      const { rows: sightings } = await sql<Sighting>`
   SELECT org_id,allocation_id,sandbox_id,phase,first_seen_at<=now()-interval '10 minutes' AS due
   FROM capybara.device_e2b_inventory_sightings WHERE route_version=${route.routeVersion}
   ORDER BY first_seen_at,sandbox_id`.execute(this.db.db);
      const actions: Action[] = [];
      for (const s of sightings) {
        const allocation = rows.find(
          (a) => a.org_id === s.org_id && a.allocation_id === s.allocation_id,
        );
        if (!allocation) continue;
        const unresolved = s.phase === "deleting" || s.phase === "outcome_unknown";
        if (!seen.has(s.sandbox_id) && !unresolved) {
          // A complete listing without it: nothing is left to delete for this sighting.
          if (!listed.truncated)
            await this.db
              .deleteFrom("device_e2b_inventory_sightings")
              .where("org_id", "=", s.org_id)
              .where("allocation_id", "=", s.allocation_id)
              .where("sandbox_id", "=", s.sandbox_id)
              .execute();
          continue;
        }
        // An unresolved DELETE is retried only after this re-listing: listed again (still there),
        // or absent from a complete listing (its DELETE answers E2B's 404 then).
        if (unresolved ? seen.has(s.sandbox_id) || !listed.truncated : s.phase === "seen" && s.due)
          actions.push({ ...s, allocation, route });
      }
      return actions;
    });
  }

  /** One deletion; true when it spent the org's budget. */
  private async act(action: Action, signal: AbortSignal, report: InventoryReport) {
    const pin = await this.pinOpens(action.allocation.pin);
    if (pin && action.phase === "seen") {
      if (await this.stage(action, pin)) report.staged++;
      return true;
    }
    if (!(await this.claimDelete(action))) return false;
    const key = await this.headKey(action.route.routeVersion);
    let outcome: DeleteOutcome = "unknown";
    if (key)
      try {
        outcome = await bounded(signal, (call) =>
          this.host.deleteSandbox(action.route, key.apiKey, action.sandbox_id, call),
        );
      } catch {
        outcome = "unknown";
      }
    await this.settleDelete(action, outcome, key?.version);
    if (outcome === "deleted") report.deletedWithHead++;
    else report.outcomeUnknown++;
    return true;
  }

  private pinOpens(pin: string | null) {
    if (!pin) return Promise.resolve(undefined);
    // org-filter: deployment-wide one retained version.
    return asPlatform("check an E2B allocation pin", async () => {
      const row = await this.db
        .selectFrom("device_cleanup_credentials")
        .select("version_id")
        .where("version_id", "=", pin)
        .where("retired_at", "is", null)
        .executeTakeFirst();
      return row?.version_id;
    });
  }

  private async locked(action: Action) {
    return (
      await sql<{ phase: Sighting["phase"]; state: string }>`
   SELECT s.phase,a.state FROM capybara.device_e2b_inventory_sightings s
   JOIN capybara.device_provider_allocations a USING (org_id,allocation_id)
   WHERE s.org_id=${action.org_id} AND s.allocation_id=${action.allocation_id}
   AND s.sandbox_id=${action.sandbox_id} FOR UPDATE OF s`.execute(this.db.db)
    ).rows[0];
  }

  private found(action: Action, path: "recovery" | "head") {
    const { allocation } = action;
    meter().createCounter("capybara.device.e2b_orphans").add(1, { reason: "late_create" });
    return audit(this.db.db, {
      orgId: action.org_id,
      action: "device.cloud_orphan_found",
      target: action.allocation_id,
      detail: {
        sandboxId: action.sandbox_id,
        path,
        ...(allocation.dispatch_until && {
          ageSeconds: Math.max(
            0,
            Math.round((Date.now() - allocation.dispatch_until.getTime()) / 1000),
          ),
        }),
      },
    });
  }

  /** Path (a): hands the sandbox to cloud erasure recovery on the allocation's own pin. */
  @Transactional()
  private async stage(action: Action, pin: string) {
    // org-filter: deployment-wide one sighting, its route and the recovery registry.
    return asPlatform("stage a late E2B orphan", async () => {
      const row = await this.locked(action);
      if (row?.phase !== "seen" || alive(row.state)) return false;
      const { allocation } = action;
      const target = {
        provider: "device-e2b" as const,
        engine_id: allocation.engine_id,
        deployment_id: allocation.deployment_id,
        engine_resource_id: action.sandbox_id,
      };
      const key = await this.keys.register(target);
      const inserted = await this.db
        .insertInto("device_cleanup_resources")
        .values({ ...target, ...key })
        .onConflict((oc) => oc.doNothing())
        .returning("key_version")
        .executeTakeFirst();
      if (inserted) {
        const dates = await this.db
          .insertInto("device_cleanup_recovery")
          .values({
            ...key,
            route_version: action.route.routeVersion,
            credential_origin: "platform",
            platform_version: pin,
            fence: allocation.fence,
          })
          .returning(["retry_at", sql<Date>`staged_at+interval '168 hours'`.as("expiry")])
          .executeTakeFirstOrThrow();
        await this.schedule.due(key, dates.retry_at);
        await this.schedule.due(key, dates.expiry);
      }
      await this.db
        .updateTable("device_e2b_inventory_sightings")
        .set({ phase: "staged" })
        .where("org_id", "=", action.org_id)
        .where("allocation_id", "=", action.allocation_id)
        .where("sandbox_id", "=", action.sandbox_id)
        .execute();
      await this.found(action, "recovery");
      return true;
    });
  }

  /** Path (b), first: the attempt is written and committed before the DELETE is sent. */
  @Transactional()
  private async claimDelete(action: Action) {
    // org-filter: deployment-wide one sighting.
    return asPlatform("claim a head-key E2B delete", async () => {
      const row = await this.locked(action);
      if (!row || row.phase === "staged" || alive(row.state)) return false;
      await this.db
        .updateTable("device_e2b_inventory_sightings")
        .set({ phase: "deleting", attempted_at: sql`now()` })
        .where("org_id", "=", action.org_id)
        .where("allocation_id", "=", action.allocation_id)
        .where("sandbox_id", "=", action.sandbox_id)
        .execute();
      return true;
    });
  }

  /** Path (b), after: a proven deletion ends the sighting (and an identified intent of it);
   * anything else stays `outcome_unknown` until the next listing. */
  @Transactional()
  private async settleDelete(action: Action, outcome: DeleteOutcome, headVersion?: string) {
    // org-filter: deployment-wide one sighting and its intent.
    await asPlatform("settle a head-key E2B delete", async () => {
      const row = await this.locked(action);
      if (row?.phase !== "deleting") return;
      if (outcome !== "deleted") {
        await this.db
          .updateTable("device_e2b_inventory_sightings")
          .set({ phase: "outcome_unknown" })
          .where("org_id", "=", action.org_id)
          .where("allocation_id", "=", action.allocation_id)
          .where("sandbox_id", "=", action.sandbox_id)
          .execute();
        return;
      }
      await this.db
        .deleteFrom("device_e2b_inventory_sightings")
        .where("org_id", "=", action.org_id)
        .where("allocation_id", "=", action.allocation_id)
        .where("sandbox_id", "=", action.sandbox_id)
        .execute();
      await this.db
        .updateTable("device_create_intents")
        .set({ phase: "deleted", claim_until: null })
        .where("org_id", "=", action.org_id)
        .where("allocation_id", "=", action.allocation_id)
        .where("phase", "=", "identified")
        .where("engine_resource_id", "=", action.sandbox_id)
        .execute();
      await audit(this.db.db, {
        orgId: action.org_id,
        action: "device.cloud_orphan_deleted_with_head",
        target: action.allocation_id,
        detail: { sandboxId: action.sandbox_id, ...(headVersion && { headVersion }) },
      });
      await this.found(action, "head");
    });
  }
}
