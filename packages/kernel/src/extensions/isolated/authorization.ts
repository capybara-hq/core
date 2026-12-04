import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { snapshotCovers } from "../approvals.js";
import { enabledExtensionsQuery } from "../enabled.js";
import type { PermissionSet } from "../permission-set.js";

/** All broker grants are checked against one database snapshot, under the invocation's org scope. */
export async function readIsolatedGrant(
  db: KernelSchemaDb,
  grant: {
    plugin: string;
    installedSha: string | null | undefined;
    permissions: PermissionSet;
    orgId: string | undefined;
  },
): Promise<boolean> {
  const { plugin, installedSha, permissions, orgId } = grant;
  if (installedSha === null) return false;
  let query = db
    .selectFrom("extension_permission_snapshots")
    .select("permissions")
    .where("plugin", "=", plugin);
  if (installedSha !== undefined) {
    query = query.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("extension_installs")
          .select("name")
          .where("name", "=", plugin)
          .where("sha256", "=", installedSha)
          .where("desired_state", "=", "enabled"),
      ),
    );
  }
  if (orgId !== undefined) {
    const enabled = enabledExtensionsQuery(db, orgId, plugin).as("enabled");
    query = query.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("orgs")
          .innerJoin(enabled, (join) => join.on("enabled.plugin", "=", plugin))
          .select("orgs.id")
          .where("orgs.id", "=", orgId)
          .where("orgs.deleted_at", "is", null),
      ),
    );
  }
  const snapshot = await query.executeTakeFirst();
  return snapshotCovers(snapshot as { permissions: PermissionSet } | undefined, permissions);
}

export interface IsolatedInvocationGrant {
  signal: AbortSignal;
  release(): void;
}

export interface IsolatedRevocation {
  plugin?: string;
  orgId?: string;
}

interface CachedGrant {
  abort: AbortController;
  check: () => Promise<boolean>;
  onRevoked: () => void;
  pending?: Promise<boolean>;
  checkedUntil: number;
  calls: number;
}

interface InstanceGrants {
  plugin: string | undefined;
  orgs: Map<string | undefined, CachedGrant>;
}

interface RetainedGrant {
  orgs: InstanceGrants["orgs"];
  orgId: string | undefined;
  entry: CachedGrant;
}

const MAX_GRANTS_PER_INSTANCE = 128;
const GRANT_TTL_MS = 60_000;
const REVALIDATION_BATCH = 8;

/** Replica-local cache of authority checked against deployment and org state. */
export class IsolatedInvocationGrants {
  private readonly instances = new Map<AbortSignal, InstanceGrants>();
  private readonly rechecks = new Map<CachedGrant, RetainedGrant>();
  private revalidating: Promise<void> | undefined;

  async issue(
    { plugin, orgId }: IsolatedRevocation,
    check: CachedGrant["check"],
    onRevoked: CachedGrant["onRevoked"] | undefined,
    instance: AbortSignal,
  ): Promise<IsolatedInvocationGrant | undefined> {
    if (instance.aborted) return undefined;
    let bucket = this.instances.get(instance);
    if (!bucket) {
      bucket = { plugin, orgs: new Map() };
      const { orgs } = bucket;
      this.instances.set(instance, bucket);
      instance.addEventListener(
        "abort",
        () => {
          this.instances.delete(instance);
          for (const grant of orgs.values()) grant.abort.abort();
          orgs.clear();
        },
        { once: true },
      );
    }
    const { orgs } = bucket;
    let entry = orgs.get(orgId);
    if (entry) {
      // Move it to the back so an idle least recently used grant is the first eviction candidate.
      orgs.delete(orgId);
    } else {
      if (orgs.size >= MAX_GRANTS_PER_INSTANCE) {
        for (const [key, idle] of orgs) {
          if (idle.calls !== 0 || idle.pending) continue;
          orgs.delete(key);
          break;
        }
        if (orgs.size >= MAX_GRANTS_PER_INSTANCE) return undefined;
      }
      entry = {
        abort: new AbortController(),
        check,
        onRevoked: onRevoked ?? (() => {}),
        checkedUntil: 0,
        calls: 0,
      };
    }
    orgs.set(orgId, entry);
    while (Date.now() >= entry.checkedUntil) {
      if (!(await this.validate(orgs, orgId, entry))) return undefined;
    }
    if (entry.abort.signal.aborted) return undefined;
    const call = new AbortController();
    entry.calls += 1;
    return {
      signal: AbortSignal.any([entry.abort.signal, call.signal]),
      release: () => {
        if (call.signal.aborted) return;
        entry.calls -= 1;
        call.abort();
      },
    };
  }

  revoke({ plugin, orgId }: IsolatedRevocation): void {
    for (const bucket of this.instances.values()) {
      if (plugin !== undefined && plugin !== bucket.plugin) continue;
      for (const [key, entry] of bucket.orgs) {
        if (orgId !== undefined && orgId !== key) continue;
        bucket.orgs.delete(key);
        entry.abort.abort();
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
      grant.entry.checkedUntil = 0;
      delete grant.entry.pending;
      this.rechecks.set(grant.entry, grant);
    }
    return this.runRechecks();
  }

  /** Recheck retained grants, including idle lanes, when periodic reconciliation fires. */
  revalidate(): Promise<void> {
    for (const grant of this.retained()) {
      if (grant.entry.checkedUntil > 0) this.rechecks.set(grant.entry, grant);
    }
    return this.runRechecks();
  }

  private *retained(): Iterable<RetainedGrant> {
    for (const { orgs } of this.instances.values()) {
      for (const [orgId, entry] of orgs) yield { orgs, orgId, entry };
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

  private validate(
    orgs: InstanceGrants["orgs"],
    orgId: string | undefined,
    entry: CachedGrant,
  ): Promise<boolean> {
    if (entry.abort.signal.aborted || orgs.get(orgId) !== entry) return Promise.resolve(false);
    if (entry.pending) return entry.pending;
    this.rechecks.delete(entry);
    const checkedUntil = Date.now() + GRANT_TTL_MS;
    const pending = Promise.resolve()
      .then(entry.check)
      .catch(() => false)
      .then((allowed) => {
        if (entry.pending !== pending) {
          // A catalog hint superseded this query. Share the next decision or reuse it if complete.
          if (entry.abort.signal.aborted || orgs.get(orgId) !== entry) return false;
          return entry.checkedUntil > Date.now() || this.validate(orgs, orgId, entry);
        }
        delete entry.pending;
        if (entry.abort.signal.aborted) return false;
        if (allowed) {
          entry.checkedUntil = checkedUntil;
          return true;
        }
        orgs.delete(orgId);
        entry.abort.abort();
        entry.onRevoked();
        return false;
      });
    entry.pending = pending;
    return pending;
  }
}
