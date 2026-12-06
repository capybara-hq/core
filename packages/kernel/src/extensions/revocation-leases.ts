import { AsyncLocalStorage } from "node:async_hooks";
import {
  AGENTS_KEY,
  CONVERSATIONS_KEY,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
  DIAL_IN_KEY_PREFIX,
  INBOX_KEY,
  PEOPLE_KEY,
  POLICY_HOOK_KEY_PREFIX,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  SETUP_CHECK_KEY_PREFIX,
  TRIGGERS_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { GRANT_FULL_REVALIDATION_MS, type GrantEpochView } from "./isolated/authorization.js";
import {
  EXECUTION_REALMS,
  type ExecutionRealm,
  effectiveKeys,
  fullAccessKey,
  type RevisionGrant,
  type RevisionGrantState,
} from "./revision-grants.js";

/**
 * Revocation on a serving replica (extension permission model spec 2026-12-04, "Revocation, audit
 * and people"; plan task 1.3e). The write side is {@link ExtensionRevocations} in `revocation.ts`;
 * this file holds what the host and `ctx` need without depending on the Nest service: the key
 * classes, the serving surface of a grant, and the replica-local permission leases.
 *
 * A lease belongs to one extension instance (one loaded generation of one package revision). It
 * caches the revision's grant state, valid only at the grant epoch it was confirmed at and while
 * that epoch is fresh: every committed grant change advances the epoch (the grant tables' triggers
 * of migration 0235, on the 0234 epoch),
 * so a replica that missed the fan-out hint still revalidates within the 5 s bound. Revalidations
 * are coalesced, and a read started before a change can only confirm the epoch it started at.
 *
 * Shadow mode until plan task 1.5a (the plan's rollout fence): the revocation is written, audited and
 * advances the epoch, and every lease computes its decision within the bound and reports it (logs,
 * {@link RevisionLeases.statesOf}, the Partially revoked view), but nothing is refused, aborted,
 * withdrawn or unloaded on account of it, and no call waits on a lease read: the legacy approval
 * path keeps governing. Task 1.5a sets {@link REVOCATION_ENFORCED} and removes the shadow branch.
 * When enforcing, a revision with no grant never refuses, and one with a grant fails closed while
 * its state cannot be confirmed.
 */

/** The rollout fence: false until plan task 1.5a turns enforcement on and deletes this switch. */
export const REVOCATION_ENFORCED = false as boolean;

/**
 * The kernel test seam that enforces revocation before task 1.5a (a kernel test's
 * `KernelAppOptions.overrides`, value `true`), so the dual-replica tests exercise the enforcing
 * branches. Task 1.5a removes it with {@link REVOCATION_ENFORCED}.
 */
export const REVOCATION_ENFORCEMENT = Symbol("REVOCATION_ENFORCEMENT");

/**
 * A revision whose grant no longer lets it run where it would (whole grant revoked, or server full
 * access revoked while the remaining grant still needs it, or no isolated form): it waits for a new
 * review instead of failing (enforcing only).
 */
export class RevocationPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RevocationPendingError";
  }
}

/** What revoking one key does (the spec's revocation table). */
export type KeyClass =
  /** A registration (route, tool, provider, hook, view, setup check): withdrawn. */
  | { kind: "registration" }
  /** A `ctx` resource or operation: refused with `ExtensionPermissionError`, handles closed. */
  | { kind: "capability" }
  /** `execution.full-access:<realm>`: the privileged generation is unloaded. */
  | { kind: "full_access"; realm: ExecutionRealm }
  /**
   * A key no running surface can withdraw on its own (network, config, tables, embeds,
   * dependencies, client code, raw egress, migration warnings): only a whole-grant revocation,
   * which unloads the revision, takes it away, so {@link revocableKeys} refuses it alone.
   */
  | { kind: "unenforced" };

const REGISTRATION_PREFIXES = [
  "provides:",
  "permissions.http",
  "permissions.tools:",
  "permissions.hooks:",
  POLICY_HOOK_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  "ui.query:",
  "ui.action:",
  SETUP_CHECK_KEY_PREFIX,
];
/** Capability keys `ctx` refuses (create-ctx.ts gates each of them). */
const CAPABILITY_KEYS = new Set([
  "permissions.secrets",
  "permissions.storage",
  "permissions.kv",
  "permissions.lock",
  "permissions.bus",
  "permissions.queue",
  "permissions.outbox",
  INBOX_KEY,
  AGENTS_KEY,
  CONVERSATIONS_KEY,
  PEOPLE_KEY,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
]);
const CAPABILITY_PREFIXES = [
  PRIVATE_ENDPOINT_KEY_PREFIX,
  "permissions.models:",
  DIAL_IN_KEY_PREFIX,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  TRIGGERS_KEY_PREFIX,
];

export function classifyKey(key: string): KeyClass {
  for (const realm of EXECUTION_REALMS) {
    if (key === fullAccessKey(realm)) return { kind: "full_access", realm };
  }
  if (REGISTRATION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { kind: "registration" };
  }
  if (CAPABILITY_KEYS.has(key) || CAPABILITY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { kind: "capability" };
  }
  return { kind: "unenforced" };
}

/** The keys a partial revocation cannot honour on its own (revoke the whole grant instead). */
export function unrevocableKeys(keys: readonly string[]): string[] {
  return keys.filter((key) => classifyKey(key).kind === "unenforced");
}

/** The grant fields revocation reads. */
export type GrantSurface = Pick<
  RevisionGrant,
  "keys" | "disabledKeys" | "retiredKeys" | "realms" | "retiredForcing" | "state" | "generation"
>;

/**
 * What a full-access realm whose key no longer serves becomes: `isolated` when the remaining grant
 * fits the sandbox, otherwise `pending_approval`. The remaining grant fits when none of the realm's
 * forcing keys still applies: each was retired, or is a permission key that no longer serves (a
 * host reason such as `host.no-isolation` is never a grant key, so it keeps the realm pending).
 */
export function realmAfterRevocation(
  grant: GrantSurface,
  realm: ExecutionRealm,
): "isolated" | "pending_approval" {
  if (grant.state === "revoked" || grant.state === "retired") return "pending_approval";
  const serving = new Set(effectiveKeys(grant));
  const retired = new Set(grant.retiredForcing[realm] ?? []);
  const inForce = (grant.realms[realm] ?? []).filter(
    (key) => !retired.has(key) && (serving.has(key) || !grant.keys.includes(key)),
  );
  return inForce.length === 0 ? "isolated" : "pending_approval";
}

/** The realms a grant reviewed whose full access no longer serves. */
function revokedRealms(grant: GrantSurface): ExecutionRealm[] {
  const serving = new Set(grant.state === "revoked" ? [] : effectiveKeys(grant));
  return EXECUTION_REALMS.filter(
    (realm) => grant.realms[realm] !== undefined && !serving.has(fullAccessKey(realm)),
  );
}

/**
 * A revision grant as the inventory shows it: the withdrawn keys by class and the remaining
 * serving surface (**Partially revoked** when some, not all, keys are withdrawn).
 */
export interface RevocationView {
  state: RevisionGrantState;
  generation: number;
  /** Keys revoked or retired (every key once the grant is revoked). */
  withdrawn: string[];
  /** Keys still serving. */
  serving: string[];
  registrations: string[];
  capabilities: string[];
  fullAccess: { realm: ExecutionRealm; next: "isolated" | "pending_approval" }[];
}

export function revocationView(grant: GrantSurface): RevocationView {
  const serving =
    grant.state === "revoked" || grant.state === "retired" ? [] : effectiveKeys(grant);
  const kept = new Set(serving);
  const withdrawn = grant.keys.filter((key) => !kept.has(key));
  const registrations: string[] = [];
  const capabilities: string[] = [];
  for (const key of withdrawn) {
    const kind = classifyKey(key).kind;
    if (kind === "registration") registrations.push(key);
    else if (kind === "capability") capabilities.push(key);
  }
  return {
    state: grant.state,
    generation: grant.generation,
    withdrawn,
    serving,
    registrations,
    capabilities,
    fullAccess: revokedRealms(grant).map((realm) => ({
      realm,
      next: realmAfterRevocation(grant, realm),
    })),
  };
}

/** A revision's grant state as one lease caches it. */
export interface LeaseState {
  status: "no_grant" | RevisionGrantState;
  generation?: number;
  /** Grant keys that no longer serve: revoked or retired, every key once the grant is revoked. */
  refused: ReadonlySet<string>;
  /** Realms the grant reviewed whose full access no longer serves. */
  realmsRevoked: readonly ExecutionRealm[];
}

export const NO_GRANT: LeaseState = { status: "no_grant", refused: new Set(), realmsRevoked: [] };

/**
 * The lease state of a revision's newest grant generation. A retired grant is not a revocation
 * (its revision was superseded; admission of a superseded revision belongs to the enforcing
 * cutover), so it refuses nothing here.
 */
export function leaseStateOf(grant: GrantSurface | undefined): LeaseState {
  if (!grant) return NO_GRANT;
  if (grant.state === "retired") {
    return {
      status: "retired",
      generation: grant.generation,
      refused: new Set(),
      realmsRevoked: [],
    };
  }
  const serving = new Set(grant.state === "revoked" ? [] : effectiveKeys(grant));
  return {
    status: grant.state,
    generation: grant.generation,
    refused: new Set(grant.keys.filter((key) => !serving.has(key))),
    realmsRevoked: revokedRealms(grant),
  };
}

const hasGrant = (state: LeaseState | undefined): boolean =>
  state !== undefined && state.status !== "no_grant" && state.status !== "retired";

/**
 * The newest grant generation of each revision stored under the given package sha256s (the
 * package's sha512 names the revision): one query for all of them. A package without a recorded
 * digest or a review has no entry. Grants and packages are deployment rows (no org_id), read
 * outside any org scope.
 */
export async function readGrantSurfacesBySha256(
  db: KernelSchemaDb,
  sha256s: readonly string[],
): Promise<Map<string, GrantSurface>> {
  const out = new Map<string, GrantSurface>();
  if (sha256s.length === 0) return out;
  const rows = await db
    .selectFrom("extension_packages as p")
    .innerJoin("extension_revision_grants as g", (join) =>
      join
        .onRef("g.plugin", "=", "p.name")
        .onRef("g.version", "=", "p.version")
        .onRef("g.sha512", "=", "p.sha512"),
    )
    .select([
      "p.sha256",
      "g.generation",
      "g.keys",
      "g.disabled_keys",
      "g.retired_keys",
      "g.realms",
      "g.retired_forcing",
      "g.state",
    ])
    .where("p.sha256", "in", [...new Set(sha256s)])
    .orderBy("g.generation", "desc")
    .execute();
  for (const row of rows) {
    if (out.has(row.sha256)) continue;
    out.set(row.sha256, {
      generation: row.generation,
      keys: row.keys as string[],
      disabledKeys: row.disabled_keys,
      retiredKeys: row.retired_keys,
      realms: row.realms as GrantSurface["realms"],
      retiredForcing: row.retired_forcing as GrantSurface["retiredForcing"],
      state: row.state,
    });
  }
  return out;
}

/** The newest grant generation of the revision stored under one package sha256, or undefined. */
export async function readGrantSurfaceBySha256(
  db: KernelSchemaDb,
  sha256: string,
): Promise<GrantSurface | undefined> {
  return (await readGrantSurfacesBySha256(db, [sha256])).get(sha256);
}

/** Newly refused keys of a lease, after a revalidation that saw them (enforcing only). */
export type LeaseRefusalListener = (keys: string[], state: LeaseState) => void;

export interface LeaseOptions {
  plugin: string;
  /** The package of the instance; null (a config-declared extension): no lease. */
  sha256: string | null;
  /** The instance runs in the kernel process (full access for the server realm, today's trusted tier). */
  inProcess: boolean;
}

/**
 * The enforcing decision for one key under a confirmed lease state: refused when the grant no
 * longer serves it, when the whole grant is revoked, or when an in-process generation lost its
 * server full access. Keys the grant never reviewed are not revocation's to refuse.
 */
export function leaseAllows(state: LeaseState, key: string, inProcess: boolean): boolean {
  if (inProcess && state.realmsRevoked.includes("server")) return false;
  return !state.refused.has(key);
}

const NEVER_ABORTED = new AbortController().signal;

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
  /** The last revalidation failed (no epoch or no grant read): what is known is not confirmed. */
  private readFailed = false;
  private pending: Promise<LeaseState | undefined> | undefined;
  private readonly controllers = new Map<string, AbortController>();
  /** Aborted when the whole lease is fenced: closes every handle that relied on it. */
  private fenced = new AbortController();
  private readonly listeners = new Set<LeaseRefusalListener>();
  /** Keys whose computed refusal was already reported in shadow mode. */
  private readonly reported = new Set<string>();
  closed = false;

  constructor(
    private readonly owner: RevisionLeases,
    readonly plugin: string,
    readonly sha256: string,
    readonly inProcess: boolean,
  ) {}

  /** Whether this replica enforces revocation (false until plan task 1.5a). */
  get enforced(): boolean {
    return this.owner.enforced;
  }

  /**
   * Whether `key` may be used now. In shadow mode always true and never waiting: a stale lease
   * refreshes in the background, and a computed refusal is reported once per key. When enforcing:
   * {@link wouldAllow} after one coalesced revalidation when the state is not confirmed.
   */
  check(key: string): boolean | Promise<boolean> {
    const epoch = this.owner.epochs.fresh();
    const confirmed = epoch !== undefined && this.valid(epoch);
    if (!this.owner.enforced) {
      if (!confirmed) void this.revalidate();
      if (!this.wouldAllow(key) && !this.reported.has(key)) {
        this.reported.add(key);
        this.owner.shadow(this, { refusedCall: key });
      }
      return true;
    }
    if (confirmed) return this.wouldAllow(key);
    if (this.state !== undefined && !hasGrant(this.state) && !this.readFailed) {
      // no grant: nothing to revoke; never block a call on a read, refresh in the background
      void this.revalidate();
      return true;
    }
    return this.revalidate().then(() => this.wouldAllow(key));
  }

  /**
   * The computed decision from what is known: {@link leaseAllows} under the last state, and a
   * refusal when the last read failed and the revision has a grant or was never confirmed (fail
   * closed; a revision confirmed without a grant has nothing to revoke).
   */
  wouldAllow(key: string): boolean {
    if (this.readFailed && (this.state === undefined || hasGrant(this.state))) return false;
    return this.state ? leaseAllows(this.state, key, this.inProcess) : true;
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
   * Aborted when `key` is refused or the lease is fenced (enforcing only): the handles that relied
   * on it close. A key restored by a new grant gets a fresh signal.
   */
  signal(key: string): AbortSignal {
    if (!this.owner.enforced) return NEVER_ABORTED;
    let controller = this.controllers.get(key);
    if (!controller) {
      controller = new AbortController();
      if (this.state && !leaseAllows(this.state, key, this.inProcess)) controller.abort();
      this.controllers.set(key, controller);
    }
    return AbortSignal.any([controller.signal, this.fenced.signal]);
  }

  onRefused(listener: LeaseRefusalListener): () => void {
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
   * current epoch is unconfirmed; when enforcing it also closes its handles, and the next check
   * revalidates (failing closed if it cannot).
   */
  fenceIfStale(epoch: string | undefined): void {
    if (!hasGrant(this.state) || (epoch !== undefined && this.valid(epoch))) return;
    this.invalidate();
    if (!this.owner.enforced) return;
    this.fenced.abort();
    this.fenced = new AbortController();
  }

  /** Revalidates alone, or with a read shared by every lease of a fence or epoch change. */
  revalidate(shared?: Promise<LeaseRead>): Promise<LeaseState | undefined> {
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
    const added = [...next.refused].filter((key) => !previous?.refused.has(key));
    const restored = [...(previous?.refused ?? [])].filter((key) => !next.refused.has(key));
    const hadServer = previous?.realmsRevoked.includes("server") ?? false;
    const lostServer = this.inProcess && next.realmsRevoked.includes("server") && !hadServer;
    const regainedServer = this.inProcess && hadServer && !next.realmsRevoked.includes("server");
    const revokedWhole = next.status === "revoked" && previous?.status !== "revoked";
    if (!this.owner.enforced) {
      // computed and reported only: nothing is aborted, withdrawn or unloaded before 1.5a
      if (added.length > 0 || lostServer || revokedWhole) {
        this.owner.shadow(this, {
          refused: added,
          lostServerFullAccess: lostServer,
          revoked: revokedWhole,
          state: next,
        });
      }
      return;
    }
    // A key a new grant serves again gets a fresh controller (an aborted one would refuse it).
    for (const key of restored) this.controllers.delete(key);
    if (regainedServer) this.controllers.clear();
    if (lostServer || revokedWhole) {
      for (const controller of this.controllers.values()) controller.abort();
      this.fenced.abort();
      this.fenced = new AbortController();
    } else {
      for (const key of added) this.controllers.get(key)?.abort();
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
    if (lostServer || revokedWhole) this.owner.mustUnload(this);
    else if (restored.length > 0 || regainedServer) this.owner.restored(this);
  }
}

export interface RevisionLeasesOptions {
  epochs: GrantEpochView;
  /** The lease states of the revisions stored under package sha256s (one query for all). */
  read: (sha256s: readonly string[]) => Promise<Map<string, LeaseState>>;
  /**
   * An in-process generation lost its server full access, or the whole grant was revoked
   * (enforcing only): converge, so the generation is unloaded (and restarted isolated when the
   * remaining grant fits).
   */
  onUnload: (plugin: string) => void;
  /**
   * A new grant serves withdrawn keys again (enforcing only): reload the instance, since withdrawn
   * registrations come back only with a new setup.
   */
  onRestored: (plugin: string) => void;
  onFault?: (plugin: string, err: unknown) => void;
  /** A decision computed but not enforced (shadow mode): what enforcement would do. */
  onShadow?: (plugin: string, decision: ShadowRevocation) => void;
  /**
   * Enforce the decisions; defaults to {@link REVOCATION_ENFORCED}. Only the tests of the
   * enforcing branch pass true; task 1.5a removes this option with the shadow branch.
   */
  enforce?: boolean;
  now?: () => number;
}

/** What a lease would enforce, reported while revocation is computed only. */
export type ShadowRevocation =
  | { refusedCall: string }
  | { refused: string[]; lostServerFullAccess: boolean; revoked: boolean; state: LeaseState };

/** The leases of every instance on this replica (one per instance with a package). */
export class RevisionLeases {
  private readonly leases = new Set<PermissionLease>();
  readonly epochs: GrantEpochView;
  readonly now: () => number;
  readonly enforced: boolean;
  /** Callbacks run in the context the leases were built in, never a caller's org scope. */
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(private readonly options: RevisionLeasesOptions) {
    this.epochs = options.epochs;
    this.now = options.now ?? (() => performance.now());
    this.enforced = options.enforce ?? REVOCATION_ENFORCED;
  }

  /** Opens the lease of an instance and starts confirming it; undefined without a package. */
  open({ plugin, sha256, inProcess }: LeaseOptions): PermissionLease | undefined {
    if (sha256 === null) return undefined;
    this.epochs.start();
    const lease = new PermissionLease(this, plugin, sha256, inProcess);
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

  shadow(lease: PermissionLease, decision: ShadowRevocation): void {
    this.options.onShadow?.(lease.plugin, decision);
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
