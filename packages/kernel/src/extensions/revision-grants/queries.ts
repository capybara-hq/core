import type { ExpressionBuilder } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../../db/kernel-schema.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { revisionKey } from "../approved-permissions.js";
import { checkRevision, grantHostServices, missingGrantRealms, toGrant } from "./model.js";
import {
  type GrantRow,
  LIVE_STATES,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./types.js";

export function revisionIs({ plugin, version, sha512 }: RevisionIdentity) {
  return (eb: ExpressionBuilder<KernelDatabase, "extension_revision_grants">) =>
    eb.and([eb("plugin", "=", plugin), eb("version", "=", version), eb("sha512", "=", sha512)]);
}

export function selectGrants(db: KernelSchemaDb) {
  return db.selectFrom("extension_revision_grants").selectAll();
}

export async function hydrateGrant(db: KernelSchemaDb, row: GrantRow): Promise<RevisionGrant> {
  if (row.approval_scope !== "named") return toGrant(row, []);
  // org-filter: deployment-wide: a platform approval's named scope spans orgs.
  const orgs = await asPlatform("read the named approval scope of a revision grant", () =>
    db
      .selectFrom("extension_revision_grant_orgs")
      .select("org_id")
      .where("plugin", "=", row.plugin)
      .where("version", "=", row.version)
      .where("sha512", "=", row.sha512)
      .where("generation", "=", row.generation)
      .execute(),
  );
  return toGrant(
    row,
    orgs.map((org) => org.org_id),
  );
}

/** The live generation, optionally locked for this transaction (callers run inside one). */
export async function queryLiveRow(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
  lock?: "update" | "share",
): Promise<GrantRow | undefined> {
  let query = selectGrants(db).where(revisionIs(revision)).where("state", "in", LIVE_STATES);
  // NO KEY UPDATE: the row's key never changes, so promotions taking the installs foreign key's
  // KEY SHARE lock on this row don't queue behind it.
  if (lock === "update") query = query.forNoKeyUpdate();
  if (lock === "share") query = query.forShare();
  return (await query.executeTakeFirst()) as GrantRow | undefined;
}

/** The newest generation of a revision's grant in any state, or undefined. */
export async function queryNewestGrant(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
): Promise<RevisionGrant | undefined> {
  const row = (await selectGrants(db)
    .where(revisionIs(revision))
    .orderBy("generation", "desc")
    .limit(1)
    .executeTakeFirst()) as GrantRow | undefined;
  return row ? hydrateGrant(db, row) : undefined;
}

export async function requireLiveRow(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
): Promise<GrantRow> {
  checkRevision(revision);
  const row = await queryLiveRow(db, revision, "update");
  if (row) return row;
  const newest = await queryNewestGrant(db, revision);
  // A row lock can wait out a scope replacement and reject the retired generation.
  // Read again with a fresh statement snapshot to lock the live successor.
  if (newest) {
    const successor = await queryLiveRow(db, revision, "update");
    if (successor) return successor;
  }
  throw newest
    ? new RevisionGrantError(
        "terminal",
        `The grant of ${revision.plugin}@${revision.version} is ${newest.state}`,
      )
    : new RevisionGrantError("not_found", `${revision.plugin}@${revision.version} has no grant`);
}

/** Live grants by exact revision, with named scopes read by generation in one batch. */
export async function queryLiveManyGrants(
  db: KernelSchemaDb,
  revisions: readonly RevisionIdentity[],
): Promise<Map<string, RevisionGrant>> {
  const unique = new Map(revisions.map((revision) => [revisionKey(revision), revision]));
  if (unique.size === 0) return new Map();
  const rows = await selectGrants(db)
    .where("state", "in", LIVE_STATES)
    .where((eb) => eb.or([...unique.values()].map((revision) => revisionIs(revision)(eb))))
    .execute();
  const named = rows.filter((row) => row.approval_scope === "named");
  const namedOrgs = new Map<string, string[]>();
  const generationKey = (row: RevisionIdentity & { generation: number }) =>
    `${revisionKey(row)}:${row.generation}`;
  if (named.length > 0) {
    // org-filter: deployment-wide: a platform approval's named scope spans organizations.
    const orgs = await asPlatform("read the named scopes of revision grants", () =>
      db
        .selectFrom("extension_revision_grant_orgs")
        .select(["plugin", "version", "sha512", "generation", "org_id"])
        .where((eb) =>
          eb.or(
            named.map((row) =>
              eb.and([
                eb("plugin", "=", row.plugin),
                eb("version", "=", row.version),
                eb("sha512", "=", row.sha512),
                eb("generation", "=", row.generation),
              ]),
            ),
          ),
        )
        .execute(),
    );
    for (const org of orgs) {
      const key = generationKey(org);
      const existing = namedOrgs.get(key);
      if (existing === undefined) namedOrgs.set(key, [org.org_id]);
      else existing.push(org.org_id);
    }
  }
  return new Map(
    rows.map((row) => [
      revisionKey(row),
      toGrant(row as GrantRow, namedOrgs.get(generationKey(row)) ?? []),
    ]),
  );
}

/** Every generation of a revision's grant, oldest first. */
export async function queryGrantHistory(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
): Promise<RevisionGrant[]> {
  const rows = (await selectGrants(db)
    .where(revisionIs(revision))
    .orderBy("generation")
    .execute()) as GrantRow[];
  return Promise.all(rows.map((row) => hydrateGrant(db, row)));
}

/** Every grant of a plugin, newest approval first. */
export async function queryPluginGrants(
  db: KernelSchemaDb,
  plugin: string,
): Promise<RevisionGrant[]> {
  const rows = (await selectGrants(db)
    .where("plugin", "=", plugin)
    .orderBy("approved_at", "desc")
    .orderBy("generation", "desc")
    .execute()) as GrantRow[];
  return Promise.all(rows.map((row) => hydrateGrant(db, row)));
}

/** Only advance a pointer that already approved this exact revision and generation. */
export async function advanceApprovedGeneration(
  db: KernelSchemaDb,
  next: RevisionGrant,
  from: number,
): Promise<void> {
  await db
    .updateTable("extension_installs")
    .set({ approved_generation: next.generation })
    .where("name", "=", next.revision.plugin)
    .where("approved_version", "=", next.revision.version)
    .where("approved_sha512", "=", next.revision.sha512)
    .where("approved_generation", "=", from)
    .execute();
}

/**
 * The revision an instance runs: its config-declared revision, or the revision of its package
 * (`sha256`); undefined when it has neither (no revision record: no grant governs it), null when
 * its package is not recorded.
 */
export async function instanceRevision(
  db: KernelSchemaDb,
  plugin: string,
  instance: { sha256?: string | null; revision?: { version: string; sha512: string } },
): Promise<RevisionIdentity | null | undefined> {
  if (instance.revision !== undefined) return { plugin, ...instance.revision };
  if (instance.sha256 == null) return undefined;
  const pkg = await db
    .selectFrom("extension_packages")
    .select(["version", "sha512"])
    .where("sha256", "=", instance.sha256)
    .where("name", "=", plugin)
    .executeTakeFirst();
  return pkg === undefined || pkg.sha512 === null
    ? null
    : { plugin, version: pkg.version, sha512: pkg.sha512 };
}

/**
 * Whether the live grant of `revision` covers the host service, read with the grant row locked `FOR SHARE` in
 * the caller's transaction: it waits for a writer holding the row (a revocation, `lockLive` /
 * `requireLive`; a scope replacement) and then reads its outcome. A wait that ends on a generation
 * retired meanwhile reads once more with a fresh snapshot, as `requireLive` does, so a scope
 * replacement's live successor is seen. False without a live grant.
 */
export async function grantCoversHostServiceLocked(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
  service: string,
): Promise<boolean> {
  const read = () =>
    db
      .selectFrom("extension_revision_grants")
      .select(["state", "keys", "disabled_keys", "retired_keys", "realms", "retired_forcing"])
      .where(revisionIs(revision))
      .where("state", "in", LIVE_STATES)
      .forShare()
      .executeTakeFirst();
  const row = (await read()) ?? (await read());
  if (row === undefined) return false;
  return grantHostServices({
    state: row.state,
    realms: row.realms,
    retiredForcing: row.retired_forcing,
    keys: row.keys as string[],
    disabledKeys: row.disabled_keys,
    retiredKeys: row.retired_keys,
  }).includes(service);
}

/** Read-only upgrade check. Includes live generations that are not currently installed. */
export async function checkGrantRealms(db: KernelSchemaDb) {
  const rows = await db
    .selectFrom("extension_revision_grants")
    .select(["plugin", "version", "sha512", "generation", "keys", "realms"])
    .where("state", "in", LIVE_STATES)
    .orderBy("plugin")
    .orderBy("version")
    .orderBy("sha512")
    .execute();
  return rows.flatMap(({ keys, realms, ...identity }) => {
    const missing = missingGrantRealms(keys as string[], realms, undefined, identity.plugin);
    return missing.length ? [{ ...identity, missing }] : [];
  });
}

/**
 * The live grant of one revision on `db`, outside the Nest application (`capybara migrate`'s
 * admission of config-declared extensions); `ExtensionRevisionGrants.live` otherwise.
 */
export async function readLiveGrant(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
): Promise<RevisionGrant | undefined> {
  const row = await queryLiveRow(db, revision);
  return row ? hydrateGrant(db, row) : undefined;
}
