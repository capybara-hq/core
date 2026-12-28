import { AsyncLocalStorage } from "node:async_hooks";
import { GRANT_FULL_REVALIDATION_MS, type GrantEpochView } from "../isolated/authorization.js";
import { revisionLeaseKey } from "./store.js";
import {
  classifyKey,
  hasGrant,
  type LeaseState,
  leaseAllows,
  NO_GRANT,
  restoreNeedsSetup,
} from "./surface.js";

/**
 * Revocation on a serving replica (extension permission model spec 2026-12-04, "Revocation, audit
 * and people"; plan task 1.3e). The write side is {@link ExtensionRevocations} in `revocation.ts`;
 * this module holds the replica-local permission leases.
 *
 * A lease belongs to one extension instance (one loaded generation of one package revision). It
 * caches the revision's grant state, valid only at the grant epoch it was confirmed at and while
 * that epoch is fresh: every committed grant change advances the epoch (the grant tables' triggers
 * of migration 0235, on the 0234 epoch),
 * so a replica that missed the fan-out hint still revalidates within the 5 s bound. Revalidations
 * are coalesced, and a read started before a change can only confirm the epoch it started at.
 *
 * A revocation is enforced (plan task 1.5a): a refused key is refused, its handles abort, its
 * registrations are withdrawn, and a generation that lost its server full access or its whole grant
 * is unloaded. A key a revocation can withdraw serves only while the grant serves it (never a key
 * the grant never had, nothing without a grant), and a revision with a grant fails closed while its
 * state cannot be confirmed.
 */

/** Newly refused keys of a lease, after a revalidation that saw them. */
export type LeaseRefusalListener = (keys: string[], state: LeaseState) => void;

/**
 * How old a lease's last confirmation may be for a dispatch that cannot wait for a read (the
 * grant epoch bound: a revocation takes effect within 5 s).
 */
export const SYNC_CONFIRMATION_MS = 5_000;

/** The reads {@link PermissionLease.confirm} makes while the grant epoch keeps moving. */
const CONFIRM_ATTEMPTS = 3;

/** Why a lease refuses a key ({@link PermissionLease.refusalOf}). */
export type LeaseRefusal = "revoked" | "undeclared" | "unconfirmed";

/** A grant read for this exact lease key during admission. It does not confirm a grant epoch. */
export interface AdmissionLeaseState {
  key: string;
  state: LeaseState;
  checkedAt: number;
}

export interface LeaseOptions {
  /** A staged registration may only attach to the live lease set after commit. */
  defer?: ((start: () => Promise<void>) => void) | undefined;
  plugin: string;
  /** The package of the instance; null for a config-declared extension. */
  sha256: string | null;
  /**
   * A config-declared extension's revision: its lease is keyed by it ({@link revisionLeaseKey}),
   * never by its archive's digest (a configured archive is no stored package).
   */
  revision?: { version: string; sha512: string } | undefined;
  admission?: AdmissionLeaseState | undefined;
  /** The instance runs in the kernel process (full access for the server realm, today's trusted tier). */
  inProcess: boolean;
}

/** One revalidation's read: the epoch captured before it, and the state (undefined: it failed). */
interface LeaseRead {
  epoch: string | undefined;
  checkedAt: number;
  state: (sha256: string) => LeaseState | undefined;
}

/**
 * The revision authority of one extension instance. {@link check} answers synchronously while the
 * state is confirmed at the fresh epoch, and otherwise after one coalesced revalidation.
 */
export class PermissionLease {
  private state: LeaseState | undefined;
  /** The epoch the state was confirmed at; undefined while unconfirmed. */
  private epoch: string | undefined;
  private checkedAt = Number.NEGATIVE_INFINITY;
  /**
   * When this lease's state was last known current on the lease's clock: either a full grant read
   * ({@link checkedAt}) or an unchanged grant-epoch poll while the lease was valid at that epoch.
   */
  private confirmedAt = Number.NEGATIVE_INFINITY;
  /** The last revalidation failed (no epoch or no grant read): what is known is not confirmed. */
  private readFailed = false;
  private pending: Promise<LeaseState | undefined> | undefined;
  private readonly controllers = new Map<
    string,
    { controller: AbortController; fence: AbortSignal; signal: AbortSignal }
  >();
  /** Aborted when the whole lease is fenced: closes every handle that relied on it. */
  private fenced = new AbortController();
  private readonly listeners = new Set<LeaseRefusalListener>();
  /** Set by {@link detach}: callbacks off, checks on. */
  private detached = false;
  closed = false;

  constructor(
    private readonly owner: RevisionLeases,
    readonly plugin: string,
    readonly sha256: string,
    readonly inProcess: boolean,
    admission?: AdmissionLeaseState,
    private held = false,
  ) {
    if (admission?.key === sha256) {
      this.state = admission.state;
      this.checkedAt = admission.checkedAt;
      this.confirmedAt = admission.checkedAt;
    }
  }

  async startAfterPublication() {
    if (!this.held || this.closed) throw new Error("The staged lease is no longer available");
    this.held = false;
    const state = await this.revalidate();
    if (state?.status !== "approved" || this.closed)
      throw new Error("Cannot confirm the published grant");
  }

  /** A decision without I/O. An expired or unconfirmed lease confers no authority. */
  confirmedAllows(key: string): boolean {
    const epoch = this.owner.epochs.fresh();
    return !this.closed && epoch !== undefined && this.valid(epoch) && this.wouldAllow(key);
  }

  /** Positive evidence of a missing capability. Never infer this from a failed confirmation. */
  confirmedMissing(key: string): boolean {
    const epoch = this.owner.epochs.fresh();
    return (
      !this.closed &&
      !this.held &&
      !this.detached &&
      epoch !== undefined &&
      this.valid(epoch) &&
      this.state?.status === "approved" &&
      classifyKey(key).kind === "capability" &&
      !this.state.refused.has(key) &&
      !this.state.serving.has(key)
    );
  }

  /** Only a fully confirmed, unrevoked lease can keep a generation serving during prewarm. */
  confirmedForCutover(): boolean {
    const epoch = this.owner.epochs.fresh();
    return (
      !this.closed &&
      epoch !== undefined &&
      this.valid(epoch) &&
      this.state?.status === "approved" &&
      this.state.refused.size === 0 &&
      this.state.realmsRevoked.length === 0
    );
  }

  /**
   * Whether `key` may be used now: {@link wouldAllow} after one coalesced revalidation when the
   * state is not confirmed.
   */
  check(key: string): boolean | Promise<boolean> {
    if (this.held) return false;
    if (this.closed) return this.wouldAllow(key);
    const epoch = this.owner.epochs.fresh();
    const confirmed = epoch !== undefined && this.valid(epoch);
    if (confirmed) return this.wouldAllow(key);
    if (this.state !== undefined && !hasGrant(this.state) && !this.readFailed) {
      // no grant: nothing a revocation could change; never block a call on a read, refresh in the
      // background (a key a revocation can withdraw is refused without a grant)
      void this.revalidate();
      return this.wouldAllow(key);
    }
    return this.revalidate().then(() => this.wouldAllow(key));
  }

  /**
   * Whether `key` is allowed by a lease confirmed at the current grant epoch: {@link check}, then
   * {@link confirmedAllows}. A grant epoch that advanced while the check read (any committed grant
   * change, or a late poll) leaves a fresh read unconfirmed; it reads again, at most
   * {@link CONFIRM_ATTEMPTS} times, and otherwise refuses (fail closed).
   */
  async confirm(key: string): Promise<boolean> {
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt++) {
      if (!(await this.check(key))) return false;
      if (this.confirmedAllows(key)) return true;
    }
    return false;
  }

  /**
   * The computed decision from what is known: {@link leaseAllows} under the last state, and a
   * refusal when the last read failed and the revision has a grant or was never confirmed (fail
   * closed; a revision confirmed without a grant has nothing to revoke).
   */
  wouldAllow(key: string): boolean {
    if (this.held) return false;
    // a closed lease (its instance unloaded) confirms nothing any more
    if (this.closed) return classifyKey(key).kind === "unenforced";
    if (this.readFailed && (this.state === undefined || hasGrant(this.state))) return false;
    return this.state ? leaseAllows(this.state, key, this.inProcess) : true;
  }

  /**
   * Why `key` is refused, for the extension's error: the platform revoked it (or the whole grant,
   * or the server full access of an in-process generation), the revision's grant never had it
   * (the manifest does not declare it), or the grant could not be confirmed now.
   */
  refusalOf(key: string): LeaseRefusal {
    if (this.readFailed || this.state === undefined) return "unconfirmed";
    const state = this.state;
    const revoked =
      state.refused.has(key) ||
      state.status === "revoked" ||
      (this.inProcess && state.realmsRevoked.includes("server"));
    // closed (its instance unloaded, often because of this very revocation): the last confirmed
    // state still says why, and that refusal cannot be undone by this lease
    if (this.closed) return revoked ? "revoked" : "unconfirmed";
    // a confirmation neither at the current epoch nor recent (a read that hangs)
    const epoch = this.owner.epochs.fresh();
    const current = epoch !== undefined && this.valid(epoch);
    if (!current && !this.recentlyConfirmed()) return "unconfirmed";
    return revoked ? "revoked" : "undeclared";
  }

  /**
   * Whether the last confirmation is recent enough to decide a dispatch that cannot wait for a
   * read (a synchronous call): confirmed within {@link SYNC_CONFIRMATION_MS} (an invalidation since
   * changes nothing), with no failed read since, and the lease open. A read that hangs past the
   * window, or a lease never confirmed, is not.
   */
  recentlyConfirmed(): boolean {
    // an invalidation (a hint, an epoch change) keeps the last state for this window: a
    // dispatch is not refused everywhere on every grant change, only once no confirmation
    // succeeded in it (full grant read or unchanged grant-epoch poll)
    return (
      !this.closed &&
      !this.readFailed &&
      this.state !== undefined &&
      this.owner.now() - this.confirmedAt < SYNC_CONFIRMATION_MS
    );
  }

  /**
   * The instance is closing: no refusal listener or unload / restore callback runs any more (its
   * revalidation goes on, so its checks stay right until {@link close}).
   */
  detach(): void {
    this.detached = true;
    this.listeners.clear();
  }

  /** The keys refused by the last confirmed state. */
  refusedKeys(): string[] {
    return [...(this.state?.refused ?? [])];
  }

  /** The last confirmed state, if any. */
  current(): LeaseState | undefined {
    return this.state;
  }

  /**
   * Aborted when `key` is refused or the lease is fenced: the handles that relied on it close. A
   * key restored by a new grant gets a fresh signal.
   */
  signal(key: string): AbortSignal {
    const current = this.controllers.get(key);
    const fence = this.fenced.signal;
    if (current?.fence === fence) return current.signal;
    const controller = current?.controller ?? new AbortController();
    if (this.state && !leaseAllows(this.state, key, this.inProcess)) controller.abort();
    // abort-any(cached): built once per key and fence, kept in controllers until the next fence
    const signal = AbortSignal.any([controller.signal, fence]);
    this.controllers.set(key, { controller, fence, signal });
    return signal;
  }

  onRefused(listener: LeaseRefusalListener): () => void {
    if (this.detached) return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.owner.forget(this);
  }

  /** Drops the confirmation (a hint or a fence): the next check reads the grant again. */
  invalidate(): void {
    this.epoch = undefined;
    this.pending = undefined;
  }

  /**
   * The settle deadline or an epoch outage: a lease with a grant that is not confirmed at the
   * current epoch is unconfirmed: its handles close, and the next check revalidates (failing
   * closed if it cannot).
   */
  fenceIfStale(epoch: string | undefined): void {
    if (!hasGrant(this.state) || (epoch !== undefined && this.valid(epoch))) return;
    this.invalidate();
    this.fenced.abort();
    this.fenced = new AbortController();
  }

  /**
   * An unchanged grant-epoch poll started at `readAt`: while this lease is open and valid at
   * `epoch`, no grant changed before `readAt`, so synchronous dispatches keep the
   * {@link SYNC_CONFIRMATION_MS} window across a later epoch change's revalidation read.
   * {@link checkedAt} stays on the last full grant read so {@link GRANT_FULL_REVALIDATION_MS}
   * still triggers periodic full revalidation.
   */
  confirmUnchanged(epoch: string, readAt: number): void {
    if (this.closed || this.held || !this.valid(epoch)) return;
    if (readAt > this.confirmedAt) this.confirmedAt = readAt;
  }

  /** Refreshes a confirmation that aged out while migrations or setup ran. */
  async refreshAfterSetup(): Promise<void> {
    if (this.closed || this.owner.now() - this.confirmedAt < SYNC_CONFIRMATION_MS) return;
    // A read begun during setup may still carry an old confirmation time.
    this.invalidate();
    await this.revalidate();
  }

  /** Revalidates alone, or with a read shared by every lease of a fence or epoch change. */
  revalidate(shared?: Promise<LeaseRead>): Promise<LeaseState | undefined> {
    if (this.held) return Promise.resolve(undefined);
    if (this.pending) return this.pending;
    // declared first: the read compares itself with `this.pending` after its awaits
    let pending: Promise<LeaseState | undefined> | undefined;
    pending = (async (): Promise<LeaseState | undefined> => {
      const read = await (shared ?? this.owner.readOne(this.sha256));
      if (this.pending !== pending) {
        // A hint superseded this read: share the newer one.
        return this.closed ? undefined : this.revalidate();
      }
      this.pending = undefined;
      if (this.closed) return undefined;
      const next = read.epoch === undefined ? undefined : read.state(this.sha256);
      if (next === undefined || read.epoch === undefined) {
        this.readFailed = true;
        return undefined;
      }
      this.readFailed = false;
      this.apply(next, read.epoch, read.checkedAt);
      return next;
    })();
    this.pending = pending;
    return pending;
  }

  private valid(epoch: string): boolean {
    return (
      this.pending === undefined &&
      !this.readFailed &&
      this.epoch === epoch &&
      this.owner.now() - this.checkedAt < GRANT_FULL_REVALIDATION_MS
    );
  }

  private apply(next: LeaseState, epoch: string, checkedAt: number): void {
    const previous = this.state;
    this.state = next;
    this.epoch = epoch;
    this.checkedAt = checkedAt;
    this.confirmedAt = checkedAt;
    const added = [...next.refused].filter((key) => !previous?.refused.has(key));
    const restored = [...(previous?.refused ?? [])].filter((key) => !next.refused.has(key));
    const hadServer = previous?.realmsRevoked.includes("server") ?? false;
    const lostServer = this.inProcess && next.realmsRevoked.includes("server") && !hadServer;
    const regainedServer = this.inProcess && hadServer && !next.realmsRevoked.includes("server");
    const revokedWhole = next.status === "revoked" && previous?.status !== "revoked";
    // A key a new grant serves again gets a fresh controller (an aborted one would refuse it).
    for (const key of restored) this.controllers.delete(key);
    if (regainedServer) this.controllers.clear();
    if (lostServer || revokedWhole) {
      for (const { controller } of this.controllers.values()) controller.abort();
      this.fenced.abort();
      this.fenced = new AbortController();
    } else {
      for (const key of added) this.controllers.get(key)?.controller.abort();
    }
    if (added.length > 0) {
      for (const listener of [...this.listeners]) {
        try {
          listener(added, next);
        } catch (err) {
          this.owner.fault(this, err);
        }
      }
    }
    if (this.detached) return;
    if (lostServer || revokedWhole) this.owner.mustUnload(this);
    // a key whose refusal only refused calls serves again in place (its fresh controller above);
    // one whose refusal disposed what setup made (a registration, server full access, bus
    // subscriptions, queue workers, host-service event handlers) comes back only with a new
    // setup, so restoring it reloads the instance
    else if (regainedServer || restored.some(restoreNeedsSetup)) {
      this.owner.restored(this);
    }
  }
}

export interface RevisionLeasesOptions {
  epochs: GrantEpochView;
  /** The lease states of the revisions stored under package sha256s (one query for all). */
  read: (sha256s: readonly string[]) => Promise<Map<string, LeaseState>>;
  /**
   * An in-process generation lost its server full access, or the whole grant was revoked: converge, so the generation is unloaded (and restarted isolated when the
   * remaining grant fits).
   */
  onUnload: (plugin: string) => void;
  /**
   * A new grant serves withdrawn keys again: reload the instance, since withdrawn
   * registrations come back only with a new setup.
   */
  onRestored: (plugin: string) => void;
  onFault?: (plugin: string, err: unknown) => void;
  now?: () => number;
}

/** The leases of every instance on this replica (one per instance with a package). */
export class RevisionLeases {
  private readonly leases = new Set<PermissionLease>();
  readonly epochs: GrantEpochView;
  readonly now: () => number;
  /** Callbacks run in the context the leases were built in, never a caller's org scope. */
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(private readonly options: RevisionLeasesOptions) {
    this.epochs = options.epochs;
    this.now = options.now ?? (() => performance.now());
  }

  /** Opens the lease of an instance and starts confirming it; undefined without a package. */
  open({
    plugin,
    sha256: packageSha,
    revision,
    admission,
    inProcess,
    defer,
  }: LeaseOptions): PermissionLease | undefined {
    // a config-declared revision's key (its archive is no stored package, whatever its digest),
    // else the install's package sha256; neither: no lease
    const sha256 = revision !== undefined ? revisionLeaseKey(plugin, revision) : packageSha;
    if (sha256 === null) return undefined;
    this.epochs.start();
    const lease = new PermissionLease(
      this,
      plugin,
      sha256,
      inProcess,
      defer ? undefined : admission,
      !!defer,
    );
    if (defer) {
      defer(async () => {
        await this.inOwnContext(() => lease.startAfterPublication());
        this.leases.add(lease);
      });
      return lease;
    }
    this.leases.add(lease);
    void this.inOwnContext(() => lease.revalidate());
    return lease;
  }

  /** The confirmed states of a plugin's leases on this replica (the computed decisions). */
  statesOf(plugin: string): LeaseState[] {
    return [...this.leases]
      .filter((lease) => lease.plugin === plugin)
      .flatMap((lease) => {
        const state = lease.current();
        return state ? [state] : [];
      });
  }

  /**
   * Whether every lease of `plugin` on this replica allows `key` ({@link PermissionLease.check}),
   * only the leases of the instance with package `sha256` when given: the kernel bridge's check of
   * a revision's browser full access (plan task 1.5b). A refusal or a failed revalidation of any
   * lease refuses the whole check (fail closed), whatever the other leases answer; a check that
   * throws counts as a refusal.
   *
   * True with no lease, which is safe: no lease means no instance of the plugin (or of that
   * package) runs on this replica, so nothing it registered (a component's `ui.query`, an action)
   * can be dispatched here and the bridge call is refused as not found on its own. Allowing opens
   * no path.
   */
  check(plugin: string, key: string, sha256?: string): boolean | Promise<boolean> {
    const answers = [...this.leases]
      .filter((l) => l.plugin === plugin && (sha256 === undefined || l.sha256 === sha256))
      .map((l) => {
        const a = l.check(key);
        // settled now, so a pending check that rejects after an early refusal is never unhandled
        return typeof a === "boolean" ? a : a.catch(() => false);
      });
    if (answers.includes(false)) return false;
    if (answers.every((a) => a === true)) return true;
    return Promise.all(answers).then((all) => all.every((a) => a === true));
  }

  /**
   * A decision the kernel makes on a plugin's behalf with no instance call in flight (the E2B
   * endpoint's private alias, spec N7). Unlike {@link check} it fails closed with no lease: only
   * a revision serving on this replica, whose every lease allows `key` under the confirmed grant
   * epoch, has a decision that still stands. The signal aborts when any of them loses the key.
   */
  async standing(
    plugin: string,
    key: string,
  ): Promise<
    | { allowed: true; signal: AbortSignal }
    | { allowed: false; reason: LeaseRefusal | "unavailable" }
  > {
    const leases = [...this.leases].filter((l) => l.plugin === plugin);
    if (leases.length === 0) return { allowed: false, reason: "unavailable" };
    for (const lease of leases) {
      const allowed = await Promise.resolve(lease.check(key)).catch(() => false);
      if (!allowed) return { allowed: false, reason: lease.refusalOf(key) };
    }
    // Any serving lease that loses the key aborts the request, not only the first.
    const signals = leases.map((l) => l.signal(key));
    if (signals.length === 1) return { allowed: true, signal: signals[0] as AbortSignal };
    // abort-any(rare): two leases of one plugin overlap only while a revision upgrade cuts over
    return { allowed: true, signal: AbortSignal.any(signals) };
  }

  /** The local fence after a commit, or a fan-out hint: revalidate the plugin's leases now. */
  async fence(plugin?: string): Promise<void> {
    await this.revalidateAll(
      [...this.leases].filter((l) => plugin === undefined || l.plugin === plugin),
    );
  }

  /** The grant epoch advanced: every lease may be stale; revalidate them all with one read. */
  async epochChanged(): Promise<void> {
    await this.revalidateAll([...this.leases]);
  }

  /** A grant-epoch poll saw `epoch` unchanged at `readAt`: refresh leases valid at `epoch`. */
  epochUnchanged(epoch: string, readAt: number): void {
    for (const lease of this.leases) lease.confirmUnchanged(epoch, readAt);
  }

  /** The settle deadline after an epoch change: close what was not confirmed at the new epoch. */
  fenceStale(): void {
    const epoch = this.epochs.fresh();
    for (const lease of this.leases) lease.fenceIfStale(epoch);
  }

  /** No epoch read succeeded for the whole bound: close every lease that has a grant. */
  fenceAll(): void {
    for (const lease of this.leases) lease.fenceIfStale(undefined);
  }

  /** One lease's read (its first confirmation, or a check that found it stale). */
  readOne(sha256: string): Promise<LeaseRead> {
    return this.readStates([sha256]);
  }

  forget(lease: PermissionLease): void {
    this.leases.delete(lease);
  }

  mustUnload(lease: PermissionLease): void {
    this.inOwnContext(() => this.options.onUnload(lease.plugin));
  }

  restored(lease: PermissionLease): void {
    this.inOwnContext(() => this.options.onRestored(lease.plugin));
  }

  fault(lease: PermissionLease, err: unknown): void {
    this.options.onFault?.(lease.plugin, err);
  }

  private async revalidateAll(leases: PermissionLease[]): Promise<void> {
    if (leases.length === 0) return;
    for (const lease of leases) lease.invalidate();
    const shared = this.readStates(leases.map((lease) => lease.sha256));
    await Promise.all(leases.map((lease) => this.inOwnContext(() => lease.revalidate(shared))));
  }

  /**
   * The epoch is captured before the grants are read: a revocation committed after the read's
   * snapshot advances the epoch past this value, so the result never outlives it.
   */
  private async readStates(sha256s: readonly string[]): Promise<LeaseRead> {
    const epoch = await this.epochs.ensureFresh();
    const checkedAt = this.now();
    if (epoch === undefined) return { epoch, checkedAt, state: () => undefined };
    try {
      const states = await this.inOwnContext(() => this.options.read(sha256s));
      return { epoch, checkedAt, state: (sha256) => states.get(sha256) ?? NO_GRANT };
    } catch (err) {
      this.options.onFault?.("*", err);
      return { epoch: undefined, checkedAt, state: () => undefined };
    }
  }
}
