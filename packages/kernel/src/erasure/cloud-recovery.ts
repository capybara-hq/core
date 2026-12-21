import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type {
  DeviceCleanupLookupsTable,
  DeviceCleanupRecoveryTable,
  DeviceCleanupResourcesTable,
  DeviceCleanupRoutesTable,
  DeviceCreateIntentsTable,
  DeviceOrphanRecordsTable,
} from "../db/kernel-schema.js";
import { DeviceCleanupAllowance } from "../extensions/isolated/lanes.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { linkSignals } from "../linked-signal.js";
import { CloudKeys } from "./cloud-keys.js";
import { type RecoveryKey, retireCloud } from "./cloud-outcomes.js";
import { CloudSchedule } from "./cloud-schedule.js";

type Pin = Selectable<DeviceCleanupRoutesTable> & {
  fence: string;
  credential_version: string | null;
};
export type Request = Pin & { dispatchUntil?: Date | null; requestDigest?: Buffer | null } & Pick<
    Selectable<DeviceOrphanRecordsTable>,
    "allocation_id" | "instance_generation" | "resource_role"
  >;
export type Target = Pin & {
  engine_resource_id: string;
  allocationId?: string | null;
  dispatchUntil?: Date | null;
};
export type Access = { credential: Buffer | null; signal: AbortSignal };
type Ownership = {
  independentExactInspection: boolean;
  exclusiveImmutable: boolean;
  uniqueMatch: boolean;
  fullMarkerAndRole: boolean;
};
export type Receipt = Request & {
  authenticated: boolean;
  terminal: boolean;
  lateSendExcluded: boolean;
} & (
    | { result: "no_effect" }
    | {
        result: "identified";
        engine_resource_id: string;
        inspected: Request & Ownership & { engine_resource_id: string };
      }
  );
export type Observation = Target & {
  authenticated: boolean;
  fresh: boolean;
  futureStartsExcluded: boolean;
} & (
    | {
        state: "absent";
        documentedMissing: boolean;
        noOutstandingCreate: boolean;
        noOwnershipMatches: boolean;
        inventory:
          | "docker_all_containers_and_volumes"
          | "e2b_running_and_paused"
          | "kubernetes_pods_pvcs_policies";
      }
    | (Ownership & { state: "running" | "stopped" | "paused"; dependenciesCleared: boolean })
  );

/** A single-use capability scoped to this exact attempt. Neither the constructor
 * nor a raw delete operation is exported to callers. */
class Stopped {
  #used = false;
  constructor(
    readonly target: Target,
    private readonly access: Access,
  ) {}
  static consume(handle: Stopped, access: Access) {
    if (
      !(handle instanceof Stopped) ||
      handle.#used ||
      handle.access !== access ||
      access.signal.aborted
    )
      throw new Error("Missing verified stop");
    handle.#used = true;
  }
}

function transportCopy<T extends Pin>(pin: T): T {
  return Object.freeze({ ...pin, endpoint_digest: Buffer.from(pin.endpoint_digest) });
}

/** Closed until a reviewed adapter can supply all evidence from the pinned authenticated scope.
 * No request accepts a deployment digest or an org identity. */
@Injectable()
export class CloudErasureHost {
  async lookup(_request: Request, _access: Access): Promise<Receipt | undefined> {
    return;
  }
  async inspect(_target: Target, _access: Access): Promise<Observation | undefined> {
    return;
  }
  async stop(_target: Target, _access: Access): Promise<void> {
    throw new Error("Cloud erasure unavailable");
  }
  async deleteStopped(handle: Stopped, access: Access): Promise<void> {
    Stopped.consume(handle, access);
    await this.remove(handle, access);
  }
  protected async remove(_handle: Stopped, _access: Access): Promise<void> {
    throw new Error("Cloud erasure unavailable");
  }
}

function samePin(a: Pin, b: Pin) {
  return (
    a.provider === b.provider &&
    a.engine_id === b.engine_id &&
    a.deployment_id === b.deployment_id &&
    a.route_version === b.route_version &&
    a.endpoint_digest.equals(b.endpoint_digest) &&
    a.e2b_private_policy === b.e2b_private_policy &&
    a.credential_origin === b.credential_origin &&
    a.credential_version === b.credential_version &&
    a.fence === b.fence
  );
}
function sameRequest(a: Request, b: Request) {
  return (
    samePin(a, b) &&
    a.allocation_id === b.allocation_id &&
    a.instance_generation === b.instance_generation &&
    a.resource_role === b.resource_role
  );
}
function owned(proof: Ownership) {
  return (
    proof.independentExactInspection === true &&
    proof.exclusiveImmutable === true &&
    proof.uniqueMatch === true &&
    proof.fullMarkerAndRole === true
  );
}

async function reconcile(host: CloudErasureHost, request: Request, access: Access) {
  const proof = await host.lookup(transportCopy(request), access);
  if (
    proof?.authenticated !== true ||
    proof.terminal !== true ||
    proof.lateSendExcluded !== true ||
    !sameRequest(request, proof)
  )
    return;
  if (proof.result === "no_effect") return "no_effect" as const;
  if (
    proof.result === "identified" &&
    sameRequest(request, proof.inspected) &&
    owned(proof.inspected) &&
    typeof proof.engine_resource_id === "string" &&
    proof.engine_resource_id === proof.inspected.engine_resource_id &&
    /^[A-Za-z0-9_-]{1,255}$/.test(proof.engine_resource_id)
  )
    return { engine_resource_id: proof.engine_resource_id };
}

const inventoryByProvider = {
  "device-docker": "docker_all_containers_and_volumes",
  "device-e2b": "e2b_running_and_paused",
  "device-kubernetes": "kubernetes_pods_pvcs_policies",
} as const;

/** Every retry starts with inspection. A receipt from stop or delete is never terminal proof. */
async function inspect(host: CloudErasureHost, target: Target, access: Access) {
  const proof = await host.inspect(transportCopy(target), access);
  if (
    proof?.authenticated !== true ||
    proof.fresh !== true ||
    proof.futureStartsExcluded !== true ||
    !samePin(target, proof) ||
    (target.provider === "device-kubernetes" &&
      (!target.allocationId || proof.allocationId !== target.allocationId)) ||
    proof.engine_resource_id !== target.engine_resource_id
  )
    return;
  if (proof.state === "absent") {
    if (
      proof.documentedMissing === true &&
      proof.noOutstandingCreate === true &&
      proof.noOwnershipMatches === true &&
      proof.inventory === inventoryByProvider[target.provider]
    )
      return "deleted";
    return;
  }
  if (!owned(proof)) return;
  if (proof.state === "running") return "running";
  if (proof.state === "stopped" && proof.dependenciesCleared === true) return "stopped";
}

type Intent = Selectable<DeviceCreateIntentsTable>;
type Lookup = Selectable<DeviceCleanupLookupsTable> & { created_at_exact: string };
type Resource = Selectable<DeviceCleanupResourcesTable> & Selectable<DeviceCleanupRecoveryTable>;
type Work = Lookup | Resource;
type Timing = { remaining: string; due: boolean; leased: boolean | null };
type Claim = Work & Timing;
const expiry = sql`staged_at+interval '168 hours'`;
const timing = sql`extract(epoch from (${expiry}-clock_timestamp()))*1000 AS remaining,
 retry_at<=clock_timestamp() AS due,claim_until>clock_timestamp() AS leased`;
const match = (key: RecoveryKey) => sql`key_version=${key.key_version} AND digest=${key.digest}`;
function table(row: Work) {
  return row.phase === "lookup" ? "device_cleanup_lookups" : "device_cleanup_recovery";
}
function request(pin: Pin, row: Lookup | Intent): Request {
  return {
    ...pin,
    ...(pin.provider === "device-e2b" && {
      dispatchUntil: "dispatch_until" in row ? row.dispatch_until : row.e2b_dispatch_until,
      requestDigest: "request_digest" in row ? row.request_digest : row.e2b_request_digest,
    }),
    allocation_id: row.allocation_id,
    instance_generation: row.instance_generation,
    resource_role: row.resource_role,
  };
}
function alive(deadline: number) {
  if (!(performance.now() < deadline)) throw new Error("Cleanup expired");
}
function observe(event: "late" | "overdue") {
  kernelMeter().createCounter("capybara.device.cleanup_attempts").add(1, { event });
}
function timeout(deadline: number, parent?: AbortSignal) {
  const linked = linkSignals([parent]);
  linked.deadline(Math.ceil(Math.max(0, deadline - performance.now())));
  return linked;
}

@Injectable()
export class CloudRecovery {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
    @Inject(CloudSchedule) private readonly schedule: CloudSchedule,
    @Inject(DeviceCleanupAllowance) private readonly permits: DeviceCleanupAllowance,
    @Inject(CloudErasureHost) private readonly host: CloudErasureHost,
  ) {}

  private async pin(row: Intent | Work): Promise<Pin> {
    // Immutable route, including the original credential origin.
    const route = await this.db
      .selectFrom("device_cleanup_routes")
      .selectAll()
      .where("route_version", "=", row.route_version)
      .where("provider", "=", row.provider)
      .where("engine_id", "=", row.engine_id)
      .where("deployment_id", "=", row.deployment_id)
      .where("credential_origin", "=", row.credential_origin)
      .executeTakeFirstOrThrow();
    return {
      ...route,
      fence: row.fence,
      credential_version:
        "org_version" in row ? (row.org_version ?? row.platform_version) : row.platform_version,
    };
  }

  async orgLookup(intent: Intent, deadline: number) {
    if (this.txHost.current() || intent.phase !== "pending" || !(deadline > performance.now()))
      return;
    const end = Math.min(deadline, performance.now() + 10000);
    const timer = timeout(end);
    const { signal } = timer;
    try {
      return await this.permits.tryRunErasure(
        async () => {
          const started = performance.now();
          // org-filter: deployment-wide read only under the original terminal org's live pass.
          const claimed = await asPlatform("Recheck the live terminal erasure lookup", async () => {
            const active = await this.db
              .selectFrom("device_create_intents as i")
              .innerJoin("orgs as o", "o.id", "i.org_id")
              .innerJoin("device_erasure_passes as p", "p.org_id", "i.org_id")
              .selectAll("i")
              .select(
                sql<string>`extract(epoch from (least(i.claim_until,p.deadline_at)-clock_timestamp()))*1000`.as(
                  "remaining",
                ),
              )
              .where("i.org_id", "=", intent.org_id)
              .where("i.allocation_id", "=", intent.allocation_id)
              .where("i.claim_generation", "=", intent.claim_generation)
              .where("i.fence", "=", intent.fence)
              .where("i.phase", "=", "pending")
              .where("o.deleted_at", "is not", null)
              .where("p.phase", "=", "lookup")
              .where("p.deadline_at", ">", sql<Date>`clock_timestamp()`)
              .where("i.claim_until", ">", sql<Date>`clock_timestamp()`)
              .executeTakeFirst();
            if (!active) return;
            const pin = await this.pin(active);
            return { active, pin, credential: await this.keys.orgCredential(active) };
          });
          if (!claimed) return;
          const { credential, pin, active } = claimed;
          const limit = Math.min(end, started + Number(active.remaining));
          const linked = timeout(limit, signal);
          try {
            alive(limit);
            const proof = await reconcile(this.host, request(pin, active), {
              signal: linked.signal,
              credential,
            });
            alive(limit);
            return proof;
          } finally {
            linked.dispose();
            credential?.fill(0);
          }
        },
        signal,
        end,
        observe,
      );
    } catch {
      return;
    } finally {
      timer.dispose();
    }
  }

  async run(key: RecoveryKey, deadline = Infinity): Promise<void> {
    if (this.txHost.current())
      throw new Error("Cloud cleanup requires a committed staging transaction");
    if (!(deadline > performance.now())) return;
    // org-filter: deployment-wide recovery accepts only pre-staged obligations.
    await asPlatform("Recover terminal cloud erasure", async () => {
      const start = performance.now();
      const end = Math.min(deadline, start + 10000);
      const timer = timeout(end);
      const { signal } = timer;
      let claim: Claim | undefined;
      try {
        const pending = this.permits.tryRunErasure(
          async () => {
            claim = await this.claim(key, end);
            if (!claim) return;
            const limit = Math.min(end, start + Number(claim.remaining));
            const linked = timeout(limit, signal);
            try {
              await this.attempt(claim, limit, linked.signal);
            } finally {
              linked.dispose();
            }
          },
          signal,
          end,
          observe,
        );
        if (!pending) {
          await this.claim(key, 0);
          return;
        }
        await pending;
      } catch {
        if (claim) await this.failed(claim);
      } finally {
        timer.dispose();
      }
    });
  }

  private async lock(key: RecoveryKey, skipLocked = false): Promise<Claim | undefined> {
    const locking = skipLocked ? sql`FOR UPDATE SKIP LOCKED` : sql`FOR UPDATE`;
    // Lock on the original lookup or the immutable resource and phase.
    const lookup = await sql<
      Lookup & Timing
    >`SELECT *,extract(epoch from created_at)::text AS created_at_exact,${timing}
 FROM capybara.device_cleanup_lookups WHERE ${match(key)} ${locking}`.execute(this.db.db);
    if (lookup.rows[0]) return lookup.rows[0];
    return (
      await sql<Resource & Timing>`SELECT *,${timing} FROM capybara.device_cleanup_recovery
 JOIN capybara.device_cleanup_resources USING(key_version,digest) WHERE ${match(key)} ${locking}`.execute(
        this.db.db,
      )
    ).rows[0];
  }

  @Transactional()
  private async claim(key: RecoveryKey, end: number) {
    const row = await this.lock(key, true);
    if (!row) return;
    if (Number(row.remaining) <= 0 || row.failures >= 20) {
      await this.abandon(row);
      return;
    }
    if (row.leased) return;
    // A crashed claimant leaves its lease as the sole outstanding failure charge.
    if (row.claim_until) {
      await this.retry(row);
      return;
    }
    if (!row.due || !(performance.now() < end)) return;
    // Lease expiry also owes durable takeover work.
    const result = await sql<{
      claim_generation: string;
      claim_until: Date;
    }>`UPDATE ${sql.id("capybara", table(row))}
 SET claim_generation=claim_generation+1,claim_until=least(${expiry},clock_timestamp()+interval '10 seconds')
 WHERE ${match(key)} AND clock_timestamp()<${expiry} RETURNING claim_generation,claim_until`.execute(
      this.db.db,
    );
    const lease = result.rows[0];
    if (!lease) {
      await this.abandon(row);
      return;
    }
    await this.schedule.due(key, lease.claim_until);
    return { ...row, ...lease };
  }

  private abandon(row: Work) {
    return retireCloud(
      this.db.db,
      row,
      row.phase === "lookup" ? "abandoned_unresolved" : "abandoned",
    );
  }
  private async retry(row: Claim) {
    if (row.failures >= 19 || Number(row.remaining) <= 0) return this.abandon(row);
    const seconds = Math.min(21600, 60 * 2 ** row.failures);
    // Durable backoff never extends the original cutoff.
    const result = await sql<{ retry_at: Date }>`UPDATE ${sql.id("capybara", table(row))}
 SET claim_until=NULL, failures=failures+1,retry_at=least(${expiry},clock_timestamp()+${seconds}*interval '1 second')
 WHERE ${match(row)} RETURNING retry_at`.execute(this.db.db);
    if (!result.rows[0]) throw new Error("Missing retry row");
    await this.schedule.due(
      { key_version: row.key_version, digest: row.digest },
      result.rows[0].retry_at,
    );
  }
  @Transactional()
  private async failed(claim: Claim) {
    const row = await this.lock(claim);
    if (row?.claim_generation === claim.claim_generation && row.claim_until) await this.retry(row);
  }

  private async attempt(claim: Claim, end: number, signal: AbortSignal) {
    alive(end);
    const pin = await this.pin(claim);
    const credential = await this.keys.credential(claim);
    try {
      const access = Object.freeze({ credential, signal });
      await this.guard(claim, pin, end);
      alive(end);
      if (claim.phase === "lookup") {
        const proof = await reconcile(this.host, request(pin, claim), access);
        if (!proof) throw new Error("No terminal request proof");
        await this.resolve(claim, pin, end, proof);
        return;
      }
      const target = {
        ...pin,
        engine_resource_id: claim.engine_resource_id,
        ...(pin.provider === "device-kubernetes" && {
          allocationId: claim.kubernetes_allocation_id,
        }),
        ...(pin.provider === "device-e2b" && {
          allocationId: claim.e2b_allocation_id,
          dispatchUntil: claim.e2b_dispatch_until,
        }),
      };
      let state = await inspect(this.host, target, access);
      if (state === "running" && claim.phase === "stop") {
        await this.guard(claim, pin, end);
        alive(end);
        await this.host.stop(transportCopy(target), access);
        alive(end);
        state = await inspect(this.host, target, access);
      }
      if (state === "stopped") {
        const deleting = await this.guard(claim, pin, end, true);
        alive(end);
        if (deleting.phase !== "deleting") throw new Error("Missing deletion authority");
        await this.host.deleteStopped(new Stopped(transportCopy(target), access), access);
        alive(end);
        state = await inspect(this.host, target, access);
        claim = deleting;
      }
      if (state !== "deleted") throw new Error("Unverified deletion");
      await this.deleted(claim, pin, end);
    } finally {
      credential?.fill(0);
    }
  }

  private async current(claim: Claim, pin: Pin, end: number) {
    const row = await this.lock(claim);
    if (
      !row ||
      row.claim_generation !== claim.claim_generation ||
      !row.leased ||
      Number(row.remaining) <= 0 ||
      row.phase !== claim.phase ||
      !samePin(pin, await this.pin(row))
    )
      throw new Error("Lost cleanup authority");
    await this.keys.check(row, claim);
    alive(end);
    return row;
  }

  @Transactional()
  private async guard(claim: Claim, pin: Pin, end: number, deleting = false): Promise<Claim> {
    const row = await this.current(claim, pin, end);
    if (!deleting || row.phase === "deleting") return row;
    if (row.phase === "lookup") throw new Error("Lookup cannot authorize deletion");
    // Verified stop is a durable phase advance, never a completion.
    if (row.phase === "stop")
      await this.db
        .updateTable("device_cleanup_recovery")
        .set({ phase: "stopped_verified", failures: 0 })
        .where("key_version", "=", row.key_version)
        .where("digest", "=", row.digest)
        .execute();
    // Persist the exact deletion intent before issuing the request.
    await this.db
      .updateTable("device_cleanup_recovery")
      .set({ phase: "deleting" })
      .where("key_version", "=", row.key_version)
      .where("digest", "=", row.digest)
      .execute();
    return { ...row, phase: "deleting" };
  }

  @Transactional()
  private async deleted(claim: Claim, pin: Pin, end: number) {
    const row = await this.current(claim, pin, end);
    if (row.phase === "lookup") throw new Error("Missing resource");
    await retireCloud(this.db.db, row, "deleted");
  }

  @Transactional()
  private async resolve(
    claim: Claim,
    pin: Pin,
    end: number,
    proof: "no_effect" | { engine_resource_id: string },
  ) {
    const row = await this.current(claim, pin, end);
    if (row.phase !== "lookup") throw new Error("Missing lookup");
    if (proof === "no_effect") return retireCloud(this.db.db, row, "no_effect");
    const { provider, engine_id, deployment_id } = row;
    const target = {
      provider,
      engine_id,
      deployment_id,
      engine_resource_id: proof.engine_resource_id,
    };
    const key = await this.keys.register(target);
    alive(end);
    // Promotion must burn a fresh resource digest, including on live conflicts.
    await this.db
      .insertInto("device_cleanup_resources")
      .values({ ...target, ...key })
      .onConflict((oc) => oc.doNothing())
      .returning("key_version")
      .executeTakeFirstOrThrow();
    // Copy the original cutoff and fence at full SQL precision.
    const result = await sql<{
      retry_at: Date;
      expiry: Date;
    }>`INSERT INTO capybara.device_cleanup_recovery
 (key_version,digest,route_version,credential_origin,platform_version,fence,staged_at,claim_generation,e2b_allocation_id,e2b_dispatch_until,kubernetes_allocation_id)
 SELECT ${key.key_version},${key.digest},route_version,credential_origin,platform_version,fence,staged_at,claim_generation,
 CASE WHEN provider='device-e2b' THEN allocation_id END,e2b_dispatch_until,CASE WHEN provider='device-kubernetes' THEN allocation_id END
 FROM capybara.device_cleanup_lookups WHERE ${match(row)} AND claim_until>clock_timestamp() AND ${expiry}>clock_timestamp()
 RETURNING retry_at,${expiry} AS expiry`.execute(this.db.db);
    const work = result.rows[0];
    if (!work) throw new Error("Expired lookup");
    // Retire lookup atomically with the resource and both outbox jobs.
    await this.db
      .deleteFrom("device_cleanup_lookups")
      .where("key_version", "=", row.key_version)
      .where("digest", "=", row.digest)
      .execute();
    await this.schedule.due(key, work.retry_at);
    await this.schedule.due(key, work.expiry);
    alive(end);
  }
}
export type { Stopped };
