import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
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
import {
  type E2bEndpoint,
  E2bEndpointError,
  isE2bError,
} from "../sandbox/provider-transports/e2b-endpoint.js";
import { CloudKeys } from "./cloud-keys.js";
import { CloudSchedule } from "./cloud-schedule.js";

/** One immutable E2B route (§3.1): where its sandboxes live. Never a key. */
export type InventoryRoute = {
  routeVersion: string;
  engineId: string;
  deploymentId: string;
  endpointDigest: Buffer;
  cleanupPolicy?: string | null;
};
export type InventoryItem = { sandboxID: string; metadata: Record<string, unknown> };
export type InventoryPage = { items: InventoryItem[]; nextToken?: string };
/** A DELETE either proved the sandbox gone (204, or E2B's own 404) or proved nothing. */
export type DeleteOutcome = "deleted" | "unknown";

/** The kernel's E2B sender, as the extension host owns it (`ExtensionHost.e2bEndpoint`). */
export const E2B_ENDPOINT_SOURCE = Symbol("E2B_ENDPOINT_SOURCE");
export type E2bEndpointSource = { e2bEndpoint(): E2bEndpoint };

/**
 * The E2B calls of the inventory sweep, made with the route's head key through the kernel-owned
 * {@link E2bEndpoint} (spec N7): only while the configured endpoint is the route's pin, under
 * `device-e2b`'s standing decisions. Without a source the host is closed: it lists nothing, so
 * the sweep deletes nothing.
 */
@Injectable()
export class E2bInventoryHost {
  constructor(
    @Optional() @Inject(E2B_ENDPOINT_SOURCE) private readonly source?: E2bEndpointSource,
  ) {}
  /** Whether isolated E2B placement is configured here: only then does a closed run page anyone. */
  placementConfigured(): boolean {
    return false;
  }
  /**
   * One page of this deployment's sandboxes, running and paused; undefined when unavailable.
   * Throws an `endpoint` {@link E2bEndpointError} when the route's endpoint is no longer the
   * configured one.
   */
  async list(
    route: InventoryRoute,
    apiKey: string,
    deploymentMarker: string,
    nextToken: string | undefined,
    signal: AbortSignal,
  ): Promise<InventoryPage | undefined> {
    if (!this.source) return;
    const reply = await this.source
      .e2bEndpoint()
      .cleanup(route.endpointDigest, route.cleanupPolicy ?? null)
      .requestFor(
        route.endpointDigest,
        ({ apiOrigin }) =>
          wire(apiOrigin, "GET", "/v2/sandboxes", apiKey, {
            metadata: `${DEPLOYMENT}=${deploymentMarker}`,
            state: "running,paused",
            limit: "100",
            ...(nextToken !== undefined && { nextToken }),
          }),
        signal,
      );
    if (reply.status !== 200) return;
    const items = z.array(listedItem).max(100).safeParse(reply.body);
    if (!items.success) return;
    return {
      items: items.data,
      ...(reply.nextToken !== undefined && { nextToken: reply.nextToken }),
    };
  }
  /** The single confined `DELETE /sandboxes/{id}`: no other request, no envd use. */
  async deleteSandbox(
    route: InventoryRoute,
    apiKey: string,
    sandboxId: string,
    signal: AbortSignal,
  ): Promise<DeleteOutcome> {
    if (!this.source || !SANDBOX.test(sandboxId)) return "unknown";
    try {
      const reply = await this.source
        .e2bEndpoint()
        .cleanup(route.endpointDigest, route.cleanupPolicy ?? null, sandboxId)
        .requestFor(
          route.endpointDigest,
          ({ apiOrigin }) => wire(apiOrigin, "DELETE", `/sandboxes/${sandboxId}`, apiKey, {}),
          signal,
        );
      return reply.status === 204 || isE2bNotFound(reply) ? "deleted" : "unknown";
    } catch {
      return "unknown";
    }
  }
}

function wire(
  origin: string,
  method: "GET" | "DELETE",
  path: string,
  apiKey: string,
  query: Record<string, string>,
) {
  return JSON.stringify({ origin, method, path, headers: { "X-API-Key": apiKey }, query });
}

const listedItem = z.object({ sandboxID: z.string(), metadata: z.record(z.string(), z.unknown()) });
/** E2B's own 404 (`{ code: 404, message }`): a bare 404 from a proxy proves nothing. */
function isE2bNotFound(reply: { status: number; body: unknown }): boolean {
  return reply.status === 404 && isE2bError(reply);
}

const NAME = "capybara-sandbox-name";
const DEPLOYMENT = "capybara-deployment";
const SANDBOX = /^[a-z0-9]{1,56}$/;
const PAGES = 50;
const PER_ORG = 20;
/** Unresolved DELETEs take at most this much of an org's budget: fresh orphans keep the rest. */
const UNRESOLVED_PER_ORG = 5;
const RUN_MS = 300_000;
const CALL_MS = 15_000;
/** An attempted DELETE is due again after 10 min, doubling per attempt, capped at 2^7 (~21 h). */
const RETRY_DUE = sql<boolean>`(s.attempted_at IS NULL OR s.attempted_at <=
  now()-interval '10 minutes'*power(2,least(greatest(s.attempts,1)-1,7)))`;
/** Whether cloud erasure recovery still holds work for the sighted sandbox (path a in flight). */
const RECOVERY_LIVE = sql<boolean>`EXISTS (SELECT FROM capybara.device_cleanup_resources r
  JOIN capybara.device_cleanup_recovery c USING (key_version,digest)
  WHERE r.provider='device-e2b' AND r.engine_id::text=a.engine_id::text
  AND r.deployment_id::text=a.deployment_id::text AND r.engine_resource_id=s.sandbox_id)`;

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
};
type Phase = "seen" | "staged" | "deleting" | "outcome_unknown";
type Sighting = {
  org_id: string;
  allocation_id: string;
  sandbox_id: string;
  phase: Phase;
  due: boolean;
  retry_due: boolean;
  recovery_live: boolean;
};
type Action = Sighting & { allocation: Allocation; route: InventoryRoute };
export type InventoryReport = {
  unavailable?: "markers" | "closed";
  /** Routes skipped because no unretired head key opens. */
  noHead: number;
  /** Routes skipped because the configured endpoint is no longer theirs (reason `endpoint`). */
  unreachable: number;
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
const unresolved = (phase: Phase) => phase === "deleting" || phase === "outcome_unknown";
/** Positive evidence that nothing will use the allocation's sandbox: decided again under the
 * sighting lock before every action. */
function dead(a: Pick<Allocation, "state" | "intent_phase">) {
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
  async sweep(signal?: AbortSignal) {
    const linked = linkSignals([signal]);
    linked.deadline(RUN_MS);
    const active = linked.signal;
    try {
      let cursor: string | undefined;
      do {
        active.throwIfAborted();
        cursor = await this.recoverCreates(cursor);
      } while (cursor);
    } finally {
      try {
        if (!active.aborted) await this.run(active);
      } finally {
        linked.dispose();
      }
    }
  }

  /** A lost Redis job cannot keep a pending allocation alive indefinitely. The
   * reconcile still checks the dispatch fence, claim and phase under row lock. */
  @Transactional()
  private async recoverCreates(cursor?: string): Promise<string | undefined> {
    // org-filter: deployment-wide recover pending and frozen E2B creates across all orgs.
    return asPlatform("restore missing E2B create reconciliation jobs", async () => {
      const { rows } = await sql<{ org_id: string; allocation_id: string }>`
        WITH due AS (
          SELECT i.org_id,i.allocation_id,i.phase FROM capybara.device_create_intents i
          WHERE i.provider='device-e2b' AND i.credential_origin='platform'
            AND i.dispatch_until<=now() AND i.retry_at<=now()
            AND (i.claim_until IS NULL OR i.claim_until<=now())
            AND (i.phase='pending' OR (
              i.phase IN ('abandoned_unresolved','transferred') AND i.source_id IS NOT NULL
              AND EXISTS (SELECT FROM capybara.device_cleanup_credentials c
                WHERE c.version_id=i.platform_version AND c.route_version=i.route_version AND c.retired_at IS NULL)
              AND NOT EXISTS (SELECT FROM capybara.device_e2b_backstop b
                WHERE b.org_id=i.org_id AND b.allocation_id=i.allocation_id AND b.retry_at>now())
            ))
            ${cursor ? sql`AND i.allocation_id>${cursor}` : sql``}
          ORDER BY i.allocation_id LIMIT 256 FOR KEY SHARE
        ), scheduled AS (
          INSERT INTO capybara.device_e2b_backstop(org_id,allocation_id,retry_at)
          SELECT org_id,allocation_id,now()+interval '24 hours' FROM due WHERE phase<>'pending'
          ON CONFLICT (org_id,allocation_id) DO UPDATE SET retry_at=excluded.retry_at
        )
        SELECT org_id,allocation_id FROM due ORDER BY allocation_id`.execute(this.db.db);
      if (rows.length) await this.schedule.recoverCreates(rows);
      return rows.length === 256 ? rows.at(-1)?.allocation_id : undefined;
    });
  }

  async run(signal: AbortSignal = AbortSignal.timeout(RUN_MS)): Promise<InventoryReport> {
    const report: InventoryReport = {
      noHead: 0,
      unreachable: 0,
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
      if (key === undefined) {
        // Nothing can list this route: its sandboxes wait for a new key (or are never swept).
        report.noHead++;
        this.recordUnavailable("no_head");
        continue;
      }
      const listed = await this.list(route, key, markers, signal);
      if (listed === "endpoint") {
        report.unreachable++;
        this.recordUnavailable("endpoint");
        continue;
      }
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
      await this.actForOrg(org, list, signal, report);
    }
    return report;
  }

  private async actForOrg(
    org: string,
    list: Action[],
    signal: AbortSignal,
    report: InventoryReport,
  ): Promise<void> {
    // Two replicas never act for one org at once (the cron lock aside: a manual run).
    const lock = await this.lockService.acquire(`device-e2b-inventory-${org}`, {
      ttlMs: 60_000,
      waitMs: 0,
    });
    if (!lock) return;
    try {
      // Unresolved DELETEs first, but at most UNRESOLVED_PER_ORG of them: rows stuck at E2B
      // (a refused head key) can never take the budget fresh orphans need.
      let budget = PER_ORG;
      let retries = UNRESOLVED_PER_ORG;
      const ordered = [
        ...list.filter((a) => unresolved(a.phase)),
        ...list.filter((a) => !unresolved(a.phase)),
      ];
      for (const action of ordered) {
        if (budget <= 0 || lock.lost.aborted) break;
        const retry = unresolved(action.phase);
        if (retry && retries <= 0) continue;
        if (await this.act(action, signal, report)) {
          budget--;
          if (retry) retries--;
        }
      }
    } finally {
      await lock.release();
    }
  }

  private recordUnavailable(reason: "markers" | "closed" | "no_head" | "endpoint") {
    meter()
      .createCounter("capybara.device.e2b_inventory_unavailable")
      .add(1, { reason, placement: this.host.placementConfigured() ? "configured" : "none" });
    this.log.debug("device-e2b inventory unavailable", { reason });
  }

  private unavailable(report: InventoryReport, reason: "markers" | "closed") {
    report.unavailable = reason;
    this.recordUnavailable(reason);
    return report;
  }

  /** The E2B platform routes that retain a version. */
  private routes(): Promise<InventoryRoute[]> {
    // org-filter: deployment-wide routes carry no org.
    return asPlatform("list E2B inventory routes", async () =>
      (
        await this.db
          .selectFrom("device_cleanup_routes as r")
          .select([
            "r.route_version",
            "r.engine_id",
            "r.deployment_id",
            "r.endpoint_digest",
            "r.e2b_private_policy",
          ])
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
        cleanupPolicy: r.e2b_private_policy,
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
      } catch (error) {
        // A route whose endpoint changed is unreachable, not unavailable: the others still run.
        if (page === 0 && error instanceof E2bEndpointError && error.reason === "endpoint")
          return "endpoint" as const;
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
      // A malformed cursor cannot prove absence of a previously sighted VM.
      if (!nextToken.trim() || !reply.items.length) return { items, truncated: true };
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
    // org-filter: deployment-wide every E2B allocation, to recompute its marker.
    return asPlatform("classify E2B inventory", async () => {
      // Markers are matched across every E2B route of the deployment (one team seen through a
      // changed endpoint is not "unknown"), but only an allocation of this route is acted on.
      const { rows } = await sql<Allocation>`
   SELECT a.org_id,a.allocation_id,a.state,a.fence::text AS fence,a.provider,a.engine_id,a.deployment_id,
    coalesce(i.platform_version,a.platform_credential_ref) AS pin,i.phase AS intent_phase
   FROM capybara.device_provider_allocations a
   LEFT JOIN capybara.device_create_intents i ON i.org_id=a.org_id AND i.allocation_id=a.allocation_id
   WHERE a.provider='device-e2b'`.execute(this.db.db);
      const byMarker = new Map(rows.map((a) => [markers.sandbox(a.allocation_id), a]));
      const own = (a: Allocation) =>
        a.engine_id === route.engineId && a.deployment_id === route.deploymentId;
      const seen = new Set<string>();
      for (const [sandbox, marker] of listed.items) {
        const allocation = byMarker.get(marker);
        if (!allocation) {
          report.unknown++;
          meter().createCounter("capybara.device.e2b_orphans").add(1, { reason: "unknown" });
          continue;
        }
        if (!own(allocation) || !dead(allocation)) continue;
        seen.add(sandbox);
        await sql`INSERT INTO capybara.device_e2b_inventory_sightings
     (org_id,allocation_id,route_version,sandbox_id) VALUES
     (${allocation.org_id},${allocation.allocation_id},${route.routeVersion},${sandbox})
     ON CONFLICT (org_id,allocation_id,sandbox_id) DO UPDATE SET last_seen_at=now()`.execute(
          this.db.db,
        );
      }
      const { rows: sightings } = await sql<Sighting>`
   SELECT s.org_id,s.allocation_id,s.sandbox_id,s.phase,
    s.first_seen_at<=now()-interval '10 minutes' AS due,${RETRY_DUE} AS retry_due,
    ${RECOVERY_LIVE} AS recovery_live
   FROM capybara.device_e2b_inventory_sightings s
   JOIN capybara.device_provider_allocations a USING (org_id,allocation_id)
   WHERE s.route_version=${route.routeVersion}
   ORDER BY s.first_seen_at,s.sandbox_id`.execute(this.db.db);
      const actions: Action[] = [];
      for (const s of sightings) {
        const allocation = rows.find(
          (a) => a.org_id === s.org_id && a.allocation_id === s.allocation_id,
        );
        if (!allocation) continue;
        const listedNow = seen.has(s.sandbox_id);
        if (!listedNow && !unresolved(s.phase)) {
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
        let due: boolean;
        if (unresolved(s.phase))
          // Retried only after this re-listing, once its backoff ran out: listed again (still
          // there), or absent from a complete listing (its DELETE answers E2B's 404 then).
          due = s.retry_due && (listedNow || !listed.truncated);
        else if (s.phase === "staged")
          // Recovery finished or was abandoned, yet the sandbox is still listed: path (b).
          due = !s.recovery_live;
        else due = s.due;
        if (due) actions.push({ ...s, allocation, route });
      }
      return actions;
    });
  }

  /** One deletion; true when it spent the org's budget. */
  private async act(action: Action, signal: AbortSignal, report: InventoryReport) {
    const pin = action.phase === "seen" ? await this.pinOpens(action.allocation.pin) : undefined;
    if (pin)
      return this.stage(action, pin).then((staged) => {
        if (staged) report.staged++;
        return staged;
      });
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
    else {
      report.outcomeUnknown++;
      meter().createCounter("capybara.device.e2b_orphans_outcome_unknown").add(1);
    }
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

  /** The sighting, locked, with everything an action decides again under that lock. */
  private async locked(action: Action) {
    return (
      await sql<{
        phase: Phase;
        state: string;
        intent_phase: string | null;
        retry_due: boolean;
        recovery_live: boolean;
      }>`
   SELECT s.phase,a.state,i.phase AS intent_phase,${RETRY_DUE} AS retry_due,${RECOVERY_LIVE} AS recovery_live
   FROM capybara.device_e2b_inventory_sightings s
   JOIN capybara.device_provider_allocations a USING (org_id,allocation_id)
   LEFT JOIN capybara.device_create_intents i USING (org_id,allocation_id)
   WHERE s.org_id=${action.org_id} AND s.allocation_id=${action.allocation_id}
   AND s.sandbox_id=${action.sandbox_id} FOR UPDATE OF s`.execute(this.db.db)
    ).rows[0];
  }

  private async found(action: Action, path: "recovery" | "head") {
    meter().createCounter("capybara.device.e2b_orphans").add(1, { reason: "late_create" });
    // The age since the create's dispatch deadline, in PG time.
    const {
      rows: [age],
    } = await sql<{ seconds: number | null }>`
   SELECT greatest(0,round(extract(epoch FROM now()-dispatch_until)))::int AS seconds
   FROM capybara.device_create_intents WHERE org_id=${action.org_id} AND allocation_id=${action.allocation_id}`.execute(
      this.db.db,
    );
    await audit(this.db.db, {
      orgId: action.org_id,
      action: "device.cloud_orphan_found",
      target: action.allocation_id,
      detail: {
        sandboxId: action.sandbox_id,
        path,
        ...(typeof age?.seconds === "number" && { ageSeconds: age.seconds }),
      },
    });
  }

  /** Path (a): hands the sandbox to cloud erasure recovery on the allocation's own pin. */
  @Transactional()
  private async stage(action: Action, pin: string) {
    // org-filter: deployment-wide one sighting, its route and the recovery registry.
    return asPlatform("stage a late E2B orphan", async () => {
      const row = await this.locked(action);
      if (row?.phase !== "seen" || !dead(row)) return false;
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
            e2b_allocation_id: allocation.allocation_id,
            e2b_dispatch_until: sql<Date>`(SELECT dispatch_until FROM capybara.device_create_intents WHERE org_id=${allocation.org_id} AND allocation_id=${allocation.allocation_id})`,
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
      if (!row || !dead(row)) return false;
      // Recovery still holds the sandbox: path (a) is in flight.
      if (row.phase === "staged" && row.recovery_live) return false;
      // A recent attempt (another run's DELETE may still be in flight) is never re-claimed.
      if (unresolved(row.phase) && !row.retry_due) return false;
      await this.db
        .updateTable("device_e2b_inventory_sightings")
        .set((eb) => ({
          phase: "deleting",
          attempted_at: sql`now()`,
          attempts: eb("attempts", "+", 1),
        }))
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
