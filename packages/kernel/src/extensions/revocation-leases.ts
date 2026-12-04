import { AsyncLocalStorage } from "node:async_hooks";
import {
  POLICY_HOOK_KEY_PREFIX,
  SETUP_CHECK_KEY_PREFIX,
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
 * that epoch is fresh: every committed grant change advances the epoch (migration 0234 triggers),
 * so a replica that missed the fan-out hint still revalidates within the 5 s bound. Revalidations
 * are coalesced, and a read started before a change can only confirm the epoch it started at.
 *
 * Revocation is an explicit decision on an existing grant, so it is enforced now; the rollout fence
 * (shadow mode until plan task 1.5a) covers admission by the new rules, not revocation. A revision
 * with no grant (every revision until reviews mint the first grants) is governed by the legacy
 * snapshot path: its lease never refuses, and never blocks a call on a read. A revision whose last
 * confirmed state has a grant fails closed while its state cannot be confirmed.
 */

/** What revoking one key does (the spec's revocation table). */
export type KeyClass =
  /** A registration (route, tool, provider, hook, view, setup check): withdrawn. */
  | { kind: "registration" }
  /** A `ctx` resource or operation: refused with `ExtensionPermissionError`, handles closed. */
  | { kind: "capability" }
  /** `execution.full-access:<realm>`: the privileged generation is unloaded. */
  | { kind: "full_access"; realm: ExecutionRealm };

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
  "ui.embed:",
  SETUP_CHECK_KEY_PREFIX,
];

export function classifyKey(key: string): KeyClass {
  for (const realm of EXECUTION_REALMS) {
    if (key === fullAccessKey(realm)) return { kind: "full_access", realm };
  }
  if (REGISTRATION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { kind: "registration" };
  }
  return { kind: "capability" };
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
 * The newest grant generation of the revision stored under a package sha256 (the package's sha512
 * names the revision), or undefined: no package digest recorded yet, or never reviewed. Grants and
 * packages are deployment rows (no org_id), read outside any org scope.
 */
export async function readGrantSurfaceBySha256(
  db: KernelSchemaDb,
  sha256: string,
): Promise<GrantSurface | undefined> {
  const row = await db
    .selectFrom("extension_packages as p")
    .innerJoin("extension_revision_grants as g", (join) =>
      join
        .onRef("g.plugin", "=", "p.name")
        .onRef("g.version", "=", "p.version")
        .onRef("g.sha512", "=", "p.sha512"),
    )
    .select([
      "g.generation",
      "g.keys",
      "g.disabled_keys",
      "g.retired_keys",
      "g.realms",
      "g.retired_forcing",
      "g.state",
    ])
    .where("p.sha256", "=", sha256)
    .orderBy("g.generation", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!row) return undefined;
  return {
    generation: row.generation,
    keys: row.keys as string[],
    disabledKeys: row.disabled_keys,
    retiredKeys: row.retired_keys,
    realms: row.realms as GrantSurface["realms"],
    retiredForcing: row.retired_forcing as GrantSurface["retiredForcing"],
    state: row.state,
  };
}

/** Newly refused keys of a lease, after a revalidation that saw them. */
export type LeaseRefusalListener = (keys: string[], state: LeaseState) => void;

export interface LeaseOptions {
  plugin: string;
  /** The package of the instance; null (a config-declared extension): no lease. */
  sha256: string | null;
  /** The instance runs in the kernel process (full access for the server realm, today's trusted tier). */
  inProcess: boolean;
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
  private pending: Promise<LeaseState | undefined> | undefined;
  private readonly controllers = new Map<string, AbortController>();
  /** Aborted when the whole lease is fenced: closes every handle that relied on it. */
  private fenced = new AbortController();
  private readonly listeners = new Set<LeaseRefusalListener>();
  closed = false;

  constructor(
    private readonly owner: RevisionLeases,
    readonly plugin: string,
    readonly sha256: string,
    readonly inProcess: boolean,
  ) {}

  /**
   * Whether `key` may be used now: false when the grant no longer serves it, when the privileged
   * in-process generation lost its full access, or (with a grant) when the state cannot be
   * confirmed. Keys the grant never reviewed are not this lease's to refuse.
   */
  check(key: string): boolean | Promise<boolean> {
    const epoch = this.owner.epochs.fresh();
    if (epoch !== undefined && this.valid(epoch)) return this.decide(key);
    if (this.state !== undefined && !hasGrant(this.state)) {
      // governed by the legacy path: never block a call on a read; refresh in the background
      void this.revalidate();
      return true;
    }
    return this.revalidate().then((state) =>
      state === undefined ? !hasGrant(this.state) : this.decide(key),
    );
  }

  /** The keys refused by the last confirmed state. */
  refusedKeys(): string[] {
    return [...(this.state?.refused ?? [])];
  }

  /** The last confirmed state, if any. */
  current(): LeaseState | undefined {
    return this.state;
  }

  /** Aborted when `key` is refused or the lease is fenced: the handles that relied on it close. */
  signal(key: string): AbortSignal {
    let controller = this.controllers.get(key);
    if (!controller) {
      controller = new AbortController();
      if (this.state?.refused.has(key)) controller.abort();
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
   * current epoch closes its handles. The next check revalidates (and fails closed if it cannot).
   */
  fenceIfStale(epoch: string | undefined): void {
    if (!hasGrant(this.state) || (epoch !== undefined && this.valid(epoch))) return;
    this.invalidate();
    this.fenced.abort();
    this.fenced = new AbortController();
  }

  revalidate(): Promise<LeaseState | undefined> {
    if (this.pending) return this.pending;
    // declared first: the read compares itself with `this.pending` after its awaits
    let pending: Promise<LeaseState | undefined> | undefined;
    pending = (async (): Promise<LeaseState | undefined> => {
      // The epoch is captured before the grant is read: a revocation committed after the read's
      // snapshot advances the epoch past this value, so the result never outlives it.
      const epoch = await this.owner.epochs.ensureFresh();
      const checkedAt = this.owner.now();
      let next: LeaseState | undefined;
      if (epoch !== undefined) {
        try {
          next = await this.owner.read(this.sha256);
        } catch (err) {
          this.owner.fault(this, err);
        }
      }
      if (this.pending !== pending) {
        // A hint superseded this read: share the newer one.
        return this.closed ? undefined : this.revalidate();
      }
      this.pending = undefined;
      if (next === undefined || epoch === undefined || this.closed) return undefined;
      this.apply(next, epoch, checkedAt);
      return next;
    })();
    this.pending = pending;
    return pending;
  }

  private valid(epoch: string): boolean {
    return (
      this.pending === undefined &&
      this.epoch === epoch &&
      this.owner.now() - this.checkedAt < GRANT_FULL_REVALIDATION_MS
    );
  }

  private decide(key: string): boolean {
    const state = this.state;
    if (!state) return true;
    if (this.inProcess && state.realmsRevoked.includes("server")) return false;
    return !state.refused.has(key);
  }

  private apply(next: LeaseState, epoch: string, checkedAt: number): void {
    const previous = this.state;
    this.state = next;
    this.epoch = epoch;
    this.checkedAt = checkedAt;
    const added = [...next.refused].filter((key) => !previous?.refused.has(key));
    const lostServer =
      this.inProcess &&
      next.realmsRevoked.includes("server") &&
      !previous?.realmsRevoked.includes("server");
    if (lostServer) {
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
    if (lostServer) this.owner.fullAccessRevoked(this);
  }
}

export interface RevisionLeasesOptions {
  epochs: GrantEpochView;
  /** The lease state of the revision stored under a package sha256. */
  read: (sha256: string) => Promise<LeaseState>;
  /** An in-process generation lost its server full access: converge to unload it. */
  onFullAccessRevoked: (plugin: string) => void;
  onFault?: (plugin: string, err: unknown) => void;
  now?: () => number;
}

const REVALIDATION_BATCH = 32;

/** The leases of every instance on this replica (one per instance with a package). */
export class RevisionLeases {
  private readonly leases = new Set<PermissionLease>();
  readonly epochs: GrantEpochView;
  readonly read: (sha256: string) => Promise<LeaseState>;
  readonly now: () => number;
  /** Callbacks run in the context the leases were built in, never a caller's org scope. */
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(private readonly options: RevisionLeasesOptions) {
    this.epochs = options.epochs;
    this.read = options.read;
    this.now = options.now ?? (() => performance.now());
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

  /** The local fence after a commit, or a fan-out hint: revalidate the plugin's leases now. */
  async fence(plugin?: string): Promise<void> {
    const affected = [...this.leases].filter((l) => plugin === undefined || l.plugin === plugin);
    for (const lease of affected) lease.invalidate();
    await this.batched(affected);
  }

  /** The grant epoch advanced: every lease may be stale; revalidate them all now. */
  async epochChanged(): Promise<void> {
    const all = [...this.leases];
    for (const lease of all) lease.invalidate();
    await this.batched(all);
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

  forget(lease: PermissionLease): void {
    this.leases.delete(lease);
  }

  fullAccessRevoked(lease: PermissionLease): void {
    this.inOwnContext(() => this.options.onFullAccessRevoked(lease.plugin));
  }

  fault(lease: PermissionLease, err: unknown): void {
    this.options.onFault?.(lease.plugin, err);
  }

  private async batched(leases: PermissionLease[]): Promise<void> {
    for (let start = 0; start < leases.length; start += REVALIDATION_BATCH) {
      await Promise.all(
        leases
          .slice(start, start + REVALIDATION_BATCH)
          .map((lease) => this.inOwnContext(() => lease.revalidate())),
      );
    }
  }
}
