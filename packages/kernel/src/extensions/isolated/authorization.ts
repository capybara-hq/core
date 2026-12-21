import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { kernelWaitStart, publishKernelWait } from "../../infra/database/query-trace.js";
import { linkSignals } from "../../linked-signal.js";
import { admittedApprovalCovers } from "../approved-permissions.js";
import type { PermissionSet } from "../permission-set.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/** All broker grants are checked against one database snapshot, under the invocation's org scope. */
export async function readIsolatedGrant(
  db: KernelSchemaDb,
  grant: {
    sameGrant?: ((identity: string) => boolean) | undefined;
    plugin: string;
    installedSha: string | null | undefined;
    /** A config-declared extension's revision (see `admittedApprovalCovers`). */
    revision?: { version: string; sha512: string } | undefined;
    permissions: PermissionSet;
    orgId: string | undefined;
  },
): Promise<boolean> {
  return admittedApprovalCovers(db, grant, grant.permissions);
}

export interface IsolatedInvocationGrant {
  signal: AbortSignal;
  /** The org grant outlives any individual invocation of this revision. */
  authoritySignal?: AbortSignal;
  validNow?(): boolean;
  watchFence?(notify: (uncertain: boolean) => void): () => void;
  /** Workspace destinations require the admission epoch even after a successful recheck. */
  confirm?(binding?: "sameEpoch"): Promise<boolean>;
  release(): void;
  /** Whether this admission checked the grant against PostgreSQL (a cold grant, for metrics). */
  checked?: boolean;
}

/**
 * Why a grant was fenced without a revocation: its recheck query failed (a transient database
 * error), it was still unconfirmed at the settle deadline after an epoch change, the epoch could
 * not be confirmed for an admission, or the epoch expired. Bounded: it labels logs and metrics.
 */
export type GrantUncertainReason =
  | "recheck_failed"
  | "recheck_deadline"
  | "epoch_unconfirmed"
  | "epoch_expired";

/**
 * A call refused or cancelled because its grant could not be confirmed, not because it was
 * revoked. The code stays `refused` (fail closed: no work runs on an unverified grant), but a
 * long-lived caller (a gateway connection) may reopen once a fresh admission confirms the grant.
 * `admission`: a new admission's own check was inconclusive; `in_flight`: a running call's grant
 * was fenced.
 */
export class IsolatedGrantUncertain extends IsolatedRpcError {
  constructor(
    readonly reason: GrantUncertainReason,
    readonly phase: "admission" | "in_flight",
  ) {
    super("refused");
  }
}

/**
 * Work refused or cancelled without a revocation (the host logs and counts it): `calls` in flight
 * fenced by a failed recheck, the settle deadline or an expired epoch, or one admission refused
 * because the epoch could not be confirmed.
 */
export interface GrantFence {
  plugin: string | undefined;
  orgId: string | undefined;
  reason: GrantUncertainReason;
  calls: number;
}

/** An aborted grant's admission: a fence without a decision throws, a revocation refuses. */
function refusal(signal: AbortSignal): undefined {
  if (signal.reason instanceof IsolatedGrantUncertain)
    throw new IsolatedGrantUncertain(signal.reason.reason, "admission");
  return undefined;
}

export interface IsolatedRevocation {
  plugin?: string;
  orgId?: string;
}

type Decision = "allowed" | "refused" | "unconfirmed";

interface CachedGrant {
  plugin: string | undefined;
  orgId: string | undefined;
  abort: AbortController;
  check: () => Promise<boolean>;
  onRevoked: () => void;
  pending?: Promise<Decision>;
  /** The grant epoch known when the last successful check started; undefined until checked. */
  epoch: string | undefined;
  /** When the last successful check started, for the periodic full revalidation backstop. */
  checkedAt: number;
  calls: number;
  /** Admissions waiting in {@link IsolatedInvocationGrants.issue}: the entry is not idle. */
  admitting: number;
}

// The host's instance signal identifies one loaded revision, including its lifetime.
type FenceTarget = { orgId: string; revision: AbortSignal; epoch: string };
type PausedGrant = {
  plugin: string | undefined;
  orgId: string | undefined;
  revision: AbortSignal;
  epoch: string | undefined;
  confirmed: string | undefined;
  notify: (uncertain: boolean) => void;
};

interface InstanceGrants {
  revision: AbortSignal;
  plugin: string | undefined;
  orgs: Map<string | undefined, CachedGrant>;
}

interface RetainedGrant {
  orgs: InstanceGrants["orgs"];
  orgId: string | undefined;
  entry: CachedGrant;
}

/**
 * The epoch source the cache depends on ({@link GrantEpoch} in production). `fresh` answers only
 * while the last successful epoch read is younger than the configured maximum age.
 */
export interface GrantEpochView {
  start(): void;
  fresh(): string | undefined;
  ensureFresh(): Promise<string | undefined>;
}

/**
 * A grant checked at the current epoch is still rechecked after this long (backstop only): the
 * default of `extensionHost.capacity.grantFullRevalidationMs`.
 */
export const GRANT_FULL_REVALIDATION_MS = 5 * 60_000;
const REVALIDATION_BATCH = 8;
const IN_FLIGHT_RECHECK_BATCH = 64;

/**
 * Replica-local cache of authority checked against deployment and org state.
 *
 * A cached grant is valid only while it was checked at the current grant epoch and the epoch was
 * read successfully within its maximum age. When the epoch cannot be confirmed, new admissions
 * wait for a fresh read and are refused if it fails (fail closed). Bus hints still fence affected
 * grants at once; the epoch covers hints that never arrive.
 */
export class IsolatedInvocationGrants {
  // Failed checks evict the ordinary grant immediately. A paused socket still
  // observes the original epoch deadline and revocations between admissions.
  private readonly paused = new Set<PausedGrant>();
  private fencePaused(target?: FenceTarget | string) {
    for (const watch of this.paused) {
      if (typeof target === "string") {
        // The settle timer belongs to the superseded snapshot. A later pause
        // whose grant already passed that epoch has its own deadline.
        if (watch.confirmed !== target) continue;
      } else if (
        target &&
        (watch.orgId !== target.orgId ||
          watch.revision !== target.revision ||
          watch.epoch !== target.epoch)
      )
        continue;
      watch.notify(true);
    }
  }
  private readonly instances = new Map<AbortSignal, InstanceGrants>();
  private readonly rechecks = new Map<CachedGrant, RetainedGrant>();
  /** Every cached grant across instances, least recently used first. */
  private readonly lru = new Map<CachedGrant, RetainedGrant>();
  private revalidating: Promise<void> | undefined;

  constructor(
    private readonly epochs: GrantEpochView,
    private readonly capacity: number,
    private readonly now: () => number = () => performance.now(),
    private readonly fullRevalidationMs: number = GRANT_FULL_REVALIDATION_MS,
    /** Reports a fence of in-flight calls that is not a revocation (silent otherwise). */
    private readonly onFence: (fence: GrantFence) => void = () => {},
  ) {}

  /**
   * Admits one call: undefined when refused (revoked, denied, no capacity, instance gone); throws
   * {@link IsolatedGrantUncertain} when the grant could not be confirmed (no decision was made).
   */
  async issue(
    { plugin, orgId }: IsolatedRevocation,
    check: CachedGrant["check"],
    onRevoked: CachedGrant["onRevoked"] | undefined,
    instance: AbortSignal,
  ): Promise<IsolatedInvocationGrant | undefined> {
    if (instance.aborted) return undefined;
    this.epochs.start();
    // No await when the epoch is fresh: the grant entry must exist before a revocation can race it.
    if (this.epochs.fresh() === undefined) {
      const epoch = await this.freshEpoch();
      if (instance.aborted) return undefined;
      if (epoch === undefined) throw this.unconfirmed(plugin, orgId);
    }
    let bucket = this.instances.get(instance);
    if (!bucket) {
      bucket = { plugin, revision: instance, orgs: new Map() };
      const { orgs } = bucket;
      this.instances.set(instance, bucket);
      instance.addEventListener(
        "abort",
        () => {
          this.instances.delete(instance);
          for (const grant of orgs.values()) {
            this.lru.delete(grant);
            this.rechecks.delete(grant);
            grant.abort.abort(new IsolatedRpcError("refused"));
          }
          orgs.clear();
        },
        { once: true },
      );
    }
    const { orgs } = bucket;
    let entry = orgs.get(orgId);
    if (entry) {
      // Move it to the back so an idle least recently used grant is the first eviction candidate.
      this.lru.delete(entry);
    } else {
      if (this.lru.size >= this.capacity && !this.evictIdle()) return undefined;
      entry = {
        plugin,
        orgId,
        abort: new AbortController(),
        check,
        onRevoked: onRevoked ?? (() => {}),
        epoch: undefined,
        checkedAt: Number.NEGATIVE_INFINITY,
        calls: 0,
        admitting: 0,
      };
      orgs.set(orgId, entry);
    }
    this.lru.set(entry, { orgs, orgId, entry });
    entry.admitting += 1;
    let checked = false;
    try {
      for (;;) {
        const epoch = this.epochs.fresh() ?? (await this.freshEpoch());
        if (entry.abort.signal.aborted) return refusal(entry.abort.signal);
        if (epoch === undefined) throw this.unconfirmed(plugin, orgId);
        if (this.valid(entry, epoch)) break;
        checked = true;
        const decision = await this.decide(orgs, orgId, entry);
        if (decision === "allowed") continue;
        // A revocation or fence that landed meanwhile decides; otherwise the check's own outcome.
        if (entry.abort.signal.aborted) return refusal(entry.abort.signal);
        if (decision === "unconfirmed") throw this.unconfirmed(plugin, orgId);
        return undefined;
      }
    } finally {
      entry.admitting -= 1;
    }
    // The grant entry outlives the call: a linked signal, released with the call (linked-signal.ts).
    const call = linkSignals([entry.abort.signal]);
    let released = false;
    const issuedEpoch = entry.epoch;
    entry.calls += 1;
    return {
      checked,
      watchFence: (notify) => {
        const watch = {
          plugin,
          orgId,
          revision: instance,
          epoch: this.epochs.fresh(),
          confirmed: entry.epoch,
          notify,
        };
        this.paused.add(watch);
        return () => this.paused.delete(watch);
      },
      validNow: () => {
        const epoch = this.epochs.fresh();
        return (
          !released &&
          !call.signal.aborted &&
          orgs.get(orgId) === entry &&
          epoch !== undefined &&
          this.valid(entry, epoch)
        );
      },
      confirm: async (binding) => {
        if (released || call.signal.aborted || orgs.get(orgId) !== entry) return false;
        const epoch = this.epochs.fresh() ?? (await this.epochs.ensureFresh());
        return (
          epoch !== undefined &&
          (binding !== "sameEpoch" || epoch === issuedEpoch) &&
          !released &&
          !call.signal.aborted &&
          orgs.get(orgId) === entry &&
          (this.valid(entry, epoch) || (await this.validate(orgs, orgId, entry))) &&
          this.epochs.fresh() === epoch &&
          this.valid(entry, epoch) &&
          !call.signal.aborted &&
          !released
        );
      },
      authoritySignal: entry.abort.signal,
      signal: call.signal,
      release: () => {
        if (released) return;
        released = true;
        entry.calls -= 1;
        call.abort();
      },
    };
  }

  revoke({ plugin, orgId }: IsolatedRevocation): void {
    for (const watch of this.paused) {
      if (
        (plugin === undefined || plugin === watch.plugin) &&
        (orgId === undefined || orgId === watch.orgId)
      )
        watch.notify(false);
    }
    for (const bucket of this.instances.values()) {
      if (plugin !== undefined && plugin !== bucket.plugin) continue;
      for (const [key, entry] of bucket.orgs) {
        if (orgId !== undefined && orgId !== key) continue;
        this.drop(bucket.orgs, key, entry);
        entry.abort.abort(new IsolatedRpcError("refused"));
      }
    }
  }

  /**
   * A committed catalog change can alter eligibility through dependency edges. Fence the old
   * snapshot for every affected org grant, then close only the lanes that lose eligibility.
   */
  refreshOrgIntent(orgId?: string): Promise<void> {
    for (const grant of this.retained()) {
      if (grant.orgId === undefined || (orgId !== undefined && orgId !== grant.orgId)) continue;
      grant.entry.epoch = undefined;
      delete grant.entry.pending;
      this.rechecks.set(grant.entry, grant);
    }
    return this.runRechecks();
  }

  /** Recheck retained grants, including idle lanes, when periodic reconciliation fires. */
  revalidate(): Promise<void> {
    for (const grant of this.retained()) {
      if (grant.entry.epoch !== undefined) this.rechecks.set(grant.entry, grant);
    }
    return this.runRechecks();
  }

  /**
   * The grant epoch advanced: some committed change may have revoked any cached grant. Every
   * entry is stale for admission already ({@link valid} compares epochs), so idle entries are
   * rechecked lazily by their next admission or the periodic reconcile. Entries with calls in
   * flight are rechecked now, all together, so a call whose grant is gone is aborted quickly;
   * {@link fenceStale} aborts the ones still unconfirmed at the settle deadline.
   */
  async epochChanged(): Promise<void> {
    const inFlight = [...this.retained()].filter(({ entry }) => entry.calls > 0);
    for (let start = 0; start < inFlight.length; start += IN_FLIGHT_RECHECK_BATCH) {
      await Promise.all(
        inFlight.slice(start, start + IN_FLIGHT_RECHECK_BATCH).map(({ orgs, orgId, entry }) => {
          // A check started before the change cannot confirm the new epoch: supersede it.
          delete entry.pending;
          return this.validate(orgs, orgId, entry);
        }),
      );
    }
  }

  /**
   * The settle deadline after an epoch change: abort calls whose grant was not confirmed at the
   * current epoch, so no call outlives a revocation by more than the bound. Lanes stay up; the
   * next admission checks PostgreSQL again.
   */
  fenceStale(target?: FenceTarget | string): void {
    this.fencePaused(target);
    const epoch = this.epochs.fresh();
    for (const { orgs, orgId, entry } of [...this.retained(target)]) {
      if (entry.calls === 0 || (epoch !== undefined && this.valid(entry, epoch))) continue;
      this.drop(orgs, orgId, entry);
      // Unconfirmed is not revoked: the next admission checks PostgreSQL again.
      this.fenced(entry, "recheck_deadline");
      entry.abort.abort(new IsolatedGrantUncertain("recheck_deadline", "in_flight"));
    }
  }

  /**
   * The epoch has not been confirmed for the whole revocation bound. Fence every cached grant:
   * in-flight calls are cancelled and the next admission checks PostgreSQL again. Lanes stay up,
   * because nothing is known to be revoked.
   */
  fenceAll(target?: FenceTarget): void {
    this.fencePaused(target);
    for (const { orgs, orgId, entry } of [...this.retained(target)]) {
      this.drop(orgs, orgId, entry);
      this.fenced(entry, "epoch_expired");
      entry.abort.abort(new IsolatedGrantUncertain("epoch_expired", "in_flight"));
    }
  }

  /**
   * A fresh epoch read an admission or check waits on. Traced as a wait (#2308): the Redis read is
   * otherwise invisible in a call's grant check.
   */
  private freshEpoch(): Promise<string | undefined> {
    const startedAt = kernelWaitStart();
    // untraced: the read itself, with nothing added
    if (startedAt === undefined) return this.epochs.ensureFresh();
    return this.epochs.ensureFresh().then((epoch) => {
      publishKernelWait("epoch", startedAt, epoch !== undefined);
      return epoch;
    });
  }

  private valid(entry: CachedGrant, epoch: string): boolean {
    return (
      entry.pending === undefined &&
      entry.epoch === epoch &&
      this.now() - entry.checkedAt < this.fullRevalidationMs
    );
  }

  private evictIdle(): boolean {
    for (const { orgs, orgId, entry } of this.lru.values()) {
      if (entry.calls !== 0 || entry.admitting !== 0 || entry.pending) continue;
      this.drop(orgs, orgId, entry);
      entry.abort.abort(new IsolatedRpcError("refused"));
      return true;
    }
    return false;
  }

  /** One admission refused because the epoch could not be confirmed, reported and returned. */
  private unconfirmed(plugin: string | undefined, orgId: string | undefined) {
    try {
      this.onFence({ plugin, orgId, reason: "epoch_unconfirmed", calls: 1 });
    } catch {
      // Diagnostics never change the refusal.
    }
    return new IsolatedGrantUncertain("epoch_unconfirmed", "admission");
  }

  private fenced(entry: CachedGrant, reason: GrantUncertainReason, calls = entry.calls): void {
    if (calls === 0) return;
    try {
      this.onFence({ plugin: entry.plugin, orgId: entry.orgId, reason, calls });
    } catch {
      // Diagnostics never change the fence.
    }
  }

  private drop(orgs: InstanceGrants["orgs"], orgId: string | undefined, entry: CachedGrant): void {
    if (orgs.get(orgId) === entry) orgs.delete(orgId);
    this.lru.delete(entry);
    this.rechecks.delete(entry);
  }

  private *retained(target?: FenceTarget | string): Iterable<RetainedGrant> {
    for (const { orgs, revision } of this.instances.values()) {
      for (const [orgId, entry] of orgs) {
        if (
          target &&
          typeof target !== "string" &&
          (revision !== target.revision || orgId !== target.orgId || entry.epoch !== target.epoch)
        )
          continue;
        yield { orgs, orgId, entry };
      }
    }
  }

  private runRechecks(): Promise<void> {
    this.revalidating ??= this.revalidateRetained().finally(() => {
      this.revalidating = undefined;
      if (this.rechecks.size > 0) return this.runRechecks();
    });
    return this.revalidating;
  }

  private async revalidateRetained(): Promise<void> {
    while (this.rechecks.size > 0) {
      const batch: Promise<boolean>[] = [];
      for (const { orgs, orgId, entry } of this.rechecks.values()) {
        this.rechecks.delete(entry);
        if (orgs.get(orgId) !== entry) continue;
        batch.push(this.validate(orgs, orgId, entry));
        if (batch.length === REVALIDATION_BATCH) break;
      }
      await Promise.all(batch);
    }
  }

  private async validate(
    orgs: InstanceGrants["orgs"],
    orgId: string | undefined,
    entry: CachedGrant,
  ): Promise<boolean> {
    return (await this.decide(orgs, orgId, entry)) === "allowed";
  }

  /**
   * Checks the grant: `allowed`, `refused` (denied, revoked or fenced; a fence without a decision
   * leaves an {@link IsolatedGrantUncertain} reason on the entry), or `unconfirmed` (the epoch
   * could not be read, so no check ran and the entry is kept).
   */
  private decide(
    orgs: InstanceGrants["orgs"],
    orgId: string | undefined,
    entry: CachedGrant,
  ): Promise<Decision> {
    if (entry.abort.signal.aborted || orgs.get(orgId) !== entry) return Promise.resolve("refused");
    if (entry.pending) return entry.pending;
    this.rechecks.delete(entry);
    const run = async (epoch: string | undefined): Promise<Decision> => {
      // The epoch is captured before the query starts. A revocation committed after the query's
      // snapshot advances the epoch past this value, so the result is never trusted beyond it.
      const checkedAt = this.now();
      let failed = false;
      const allowed =
        epoch !== undefined &&
        (await Promise.resolve()
          .then(entry.check)
          .catch(() => {
            failed = true;
            return false;
          }));
      if (entry.pending !== pending) {
        // A catalog hint superseded this query. Share the next decision or reuse it if complete.
        if (entry.abort.signal.aborted || orgs.get(orgId) !== entry) return "refused";
        const current = this.epochs.fresh();
        return current !== undefined && this.valid(entry, current)
          ? "allowed"
          : this.decide(orgs, orgId, entry);
      }
      delete entry.pending;
      if (entry.abort.signal.aborted) return "refused";
      if (epoch === undefined) {
        // The epoch could not be confirmed: refuse this admission but keep the lane, since
        // nothing is known to be revoked.
        entry.epoch = undefined;
        return "unconfirmed";
      }
      if (allowed) {
        entry.epoch = epoch;
        entry.checkedAt = checkedAt;
        return "allowed";
      }
      // Denied or not checkable: fence the grant (calls abort, the next admission checks again).
      // Only a decision that denies retires the lanes; a failed query (a transient database error
      // during any catalog write's recheck) is not a revocation.
      this.drop(orgs, orgId, entry);
      if (failed) {
        this.fenced(entry, "recheck_failed");
        entry.abort.abort(new IsolatedGrantUncertain("recheck_failed", "in_flight"));
        return "refused";
      }
      entry.abort.abort(new IsolatedRpcError("refused"));
      entry.onRevoked();
      return "refused";
    };
    // Start the query in this tick when the epoch is fresh, so concurrent callers coalesce on it.
    const known = this.epochs.fresh();
    const pending = known !== undefined ? run(known) : this.freshEpoch().then(run);
    entry.pending = pending;
    return pending;
  }
}
