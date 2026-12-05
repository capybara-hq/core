import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { FullAccessDisclosure, FullAccessReason } from "./permissions.schemas.js";
import {
  EXECUTION_REALMS,
  type ExecutionRealm,
  type ExtensionRevisionGrants,
  effectiveRealms,
  isLive,
  type RevisionGrant,
} from "./revision-grants.js";

/**
 * The org-facing disclosure of a full-access plugin (spec "Review, updates and provenance" step 3;
 * the 1.4f org page): the install's approved revision, the realms its live grant runs with full
 * access, why (by class), who approved it and when. Nothing else of the grant: no other org's
 * names, no forcing keys, no purposes. Null when the extension is not installed, has no approved
 * revision, or its approved grant is not live or confers no full access.
 */
export async function readFullAccessDisclosure(
  db: KernelSchemaDb,
  grants: Pick<ExtensionRevisionGrants, "live">,
  plugin: string,
): Promise<FullAccessDisclosure | null> {
  const grant = await approvedGrant(db, grants, plugin);
  if (!grant) return null;
  const realms = effectiveRealms(grant);
  const present = EXECUTION_REALMS.filter((realm) => (realms[realm] ?? []).length > 0);
  if (present.length === 0) return null;
  const reasons = new Set<FullAccessReason>();
  for (const realm of present) {
    for (const key of realms[realm] ?? []) reasons.add(reasonOf(realm, key));
  }
  return {
    approvedRevision: { version: grant.revision.version },
    realms: present,
    reasons: [...reasons].sort(),
    approverAuthority: grant.authority,
    approvedAt: grant.approvedAt.toISOString(),
  };
}

/** The live grant of the install's approved revision, if any. */
export async function approvedGrant(
  db: KernelSchemaDb,
  grants: Pick<ExtensionRevisionGrants, "live">,
  plugin: string,
): Promise<RevisionGrant | undefined> {
  const row = await db
    .selectFrom("extension_installs")
    .select(["approved_version", "approved_sha512"])
    .where("name", "=", plugin)
    .executeTakeFirst();
  if (!row?.approved_version || !row.approved_sha512) return undefined;
  const grant = await grants.live({
    plugin,
    version: row.approved_version,
    sha512: row.approved_sha512,
  });
  return grant && isLive(grant.state) ? grant : undefined;
}

/** The class of one forcing key: what the org admin is told, never the key itself. */
export function reasonOf(realm: ExecutionRealm, key: string): FullAccessReason {
  if (key === "host.no-isolation") return "host_no_isolation";
  if (key.startsWith("execution.provider.unsupported:")) return "provider_contract";
  if (realm === "browser") return "client_code";
  if (realm === "device") return "device_host";
  return "declared";
}
