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
    const enabled = enabledExtensionsQuery(db, orgId).as("enabled");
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

interface ActiveGrant extends IsolatedRevocation {
  abort: AbortController;
  check: () => Promise<boolean>;
  admitted: boolean;
  onRevoked: () => void;
}

/** Replica-local authority for callbacks that passed the deployment and org checks. */
export class IsolatedInvocationGrants {
  private readonly active = new Set<ActiveGrant>();

  async issue(
    scope: IsolatedRevocation,
    check: ActiveGrant["check"],
    onRevoked: () => void = () => {},
  ): Promise<IsolatedInvocationGrant | undefined> {
    const entry = { ...scope, abort: new AbortController(), check, admitted: false, onRevoked };
    this.active.add(entry);
    const release = () => {
      this.active.delete(entry);
      entry.abort.abort();
    };
    try {
      if ((await check()) && !entry.abort.signal.aborted) {
        entry.admitted = true;
        return { signal: entry.abort.signal, release };
      }
    } catch (error) {
      release();
      throw error;
    }
    release();
    return undefined;
  }

  revoke({ plugin, orgId }: IsolatedRevocation): void {
    for (const entry of this.active) {
      if (
        (plugin === undefined || entry.plugin === plugin) &&
        (orgId === undefined || entry.orgId === orgId)
      ) {
        entry.abort.abort();
        this.active.delete(entry);
      }
    }
  }

  /** Recover from missed bus notifications without querying on every broker frame. */
  async revalidate(): Promise<void> {
    await Promise.all(
      [...this.active].map(async (entry) => {
        if (!entry.admitted || (await entry.check().catch(() => false))) return;
        entry.abort.abort();
        this.active.delete(entry);
        entry.onRevoked();
      }),
    );
  }
}
