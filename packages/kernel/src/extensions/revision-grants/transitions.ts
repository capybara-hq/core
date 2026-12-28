import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { ExtensionRevisionGrantsHost } from "./host.js";
import { oweLostHostServices, updateGrantRow } from "./host-services.js";
import {
  canRestoreRevisionKeys,
  checkGrantKeys,
  checkRevision,
  isLive,
  sortedUnion,
} from "./model.js";
import { advanceApprovedGeneration, hydrateGrant, requireLiveRow, revisionIs } from "./queries.js";
import {
  type ExecutionRealm,
  fullAccessKey,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./types.js";

export async function revokeGrantKeys(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  keys: readonly string[],
  actor: string | null,
): Promise<RevisionGrant> {
  const row = await requireLiveRow(host.db, revision);
  checkGrantKeys(row, keys);
  const disabled = sortedUnion(row.disabled_keys, keys);
  const remaining = row.keys.filter(
    (key) => !disabled.includes(key) && !row.retired_keys.includes(key),
  );
  return updateGrantRow(host, row, actor, {
    state: remaining.length === 0 ? "revoked" : "partially_revoked",
    revoked_by_keys: remaining.length === 0,
    disabled_keys: disabled,
  });
}

export async function restoreGrantKeys(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  keys: readonly string[],
  actor: string | null,
  expected: { generation: number; disabledKeys: readonly string[] },
): Promise<RevisionGrant> {
  const row = await host.db
    .selectFrom("extension_revision_grants")
    .selectAll()
    .where(revisionIs(revision))
    .orderBy("generation", "desc")
    .limit(1)
    .forUpdate()
    .executeTakeFirst();
  const restorable =
    row !== undefined &&
    canRestoreRevisionKeys({
      state: row.state,
      revokedByKeys: row.revoked_by_keys,
    });
  if (
    !row ||
    !restorable ||
    row.generation !== expected.generation ||
    canonicalJson([...row.disabled_keys].sort()) !==
      canonicalJson([...expected.disabledKeys].sort())
  ) {
    throw new RevisionGrantError(
      "conflict",
      `The grant of ${revision.plugin}@${revision.version} changed since it was reviewed; review it again`,
    );
  }
  const disabled = row.disabled_keys.filter((key) => !keys.includes(key));
  const restored = await updateGrantRow(host, row, actor, {
    state: disabled.length === 0 ? "approved" : "partially_revoked",
    revoked_by_keys: false,
    disabled_keys: disabled,
  });
  // A replacement born revoked (its revocations carried over) left the install pointing at the
  // generation it retired: the restored one now serves, so the pointer follows it
  const pointer = await host.db
    .selectFrom("extension_installs")
    .select("approved_generation")
    .where("name", "=", revision.plugin)
    .where("approved_version", "=", revision.version)
    .where("approved_sha512", "=", revision.sha512)
    .executeTakeFirst();
  const from = pointer?.approved_generation;
  if (from !== null && from !== undefined && from < restored.generation) {
    const at = await host.db
      .selectFrom("extension_revision_grants")
      .select("state")
      .where(revisionIs(revision))
      .where("generation", "=", from)
      .executeTakeFirst();
    if (at && !isLive(at.state)) await advanceApprovedGeneration(host.db, restored, from);
  }
  return restored;
}

export async function revokeGrant(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  actor: string | null,
): Promise<RevisionGrant> {
  const row = await requireLiveRow(host.db, revision);
  if (row.plugin === "object-store-s3" && row.personal_storage !== null) {
    // Only this explicit whole-revision transition can preserve a prior reservation.
    // The trigger consumes the exact transaction and generation once.
    await sql`select set_config('capybara.storage_whole_revoke',
      concat_ws(':',txid_current(),${row.sha512}::text,${row.generation}::int,${row.version}::text),true)`.execute(
      host.db,
    );
  }
  return updateGrantRow(host, row, actor, { state: "revoked", revoked_by_keys: false });
}

export async function retireGrant(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  actor: string | null,
): Promise<RevisionGrant> {
  const row = await requireLiveRow(host.db, revision);
  return updateGrantRow(host, row, actor, { state: "retired" });
}

export async function retireGrantKeys(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  keys: readonly string[],
  actor: string | null,
): Promise<RevisionGrant> {
  const row = await requireLiveRow(host.db, revision);
  checkGrantKeys(row, keys);
  return updateGrantRow(host, row, actor, { retired_keys: sortedUnion(row.retired_keys, keys) });
}

export async function retireGrantForcing(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  realm: ExecutionRealm,
  forcingKey: string,
  actor: string | null,
): Promise<RevisionGrant> {
  const row = await requireLiveRow(host.db, revision);
  const forcing = row.realms[realm];
  if (!forcing?.includes(forcingKey)) {
    throw new RevisionGrantError("unknown_keys", `${forcingKey} does not force ${realm} here`);
  }
  const retiredForcing = { ...row.retired_forcing };
  retiredForcing[realm] = sortedUnion(retiredForcing[realm] ?? [], [forcingKey]);
  const exhausted = forcing.every((key) => retiredForcing[realm]?.includes(key));
  return updateGrantRow(host, row, actor, {
    retired_forcing: retiredForcing,
    ...(exhausted && { retired_keys: sortedUnion(row.retired_keys, [fullAccessKey(realm)]) }),
  });
}

export async function readInstallRevisions(
  db: KernelSchemaDb,
  plugin: string,
): Promise<{
  approved: (RevisionIdentity & { generation: number }) | undefined;
  candidate: RevisionIdentity | undefined;
}> {
  const row = await db
    .selectFrom("extension_installs")
    .select([
      "approved_version",
      "approved_sha512",
      "approved_generation",
      "candidate_version",
      "candidate_sha512",
    ])
    .where("name", "=", plugin)
    .executeTakeFirst();
  if (!row) throw new RevisionGrantError("not_found", `No install record for ${plugin}`);
  return {
    approved:
      row.approved_version !== null &&
      row.approved_sha512 !== null &&
      row.approved_generation !== null
        ? {
            plugin,
            version: row.approved_version,
            sha512: row.approved_sha512,
            generation: row.approved_generation,
          }
        : undefined,
    candidate:
      row.candidate_version !== null && row.candidate_sha512 !== null
        ? { plugin, version: row.candidate_version, sha512: row.candidate_sha512 }
        : undefined,
  };
}

export async function setInstallCandidate(
  db: KernelSchemaDb,
  plugin: string,
  candidate: RevisionIdentity | null,
): Promise<void> {
  if (candidate) {
    checkRevision(candidate);
    if (candidate.plugin !== plugin) {
      throw new RevisionGrantError("invalid", "The candidate belongs to another plugin");
    }
  }
  const result = await db
    .updateTable("extension_installs")
    .set({
      candidate_version: candidate?.version ?? null,
      candidate_sha512: candidate?.sha512 ?? null,
    })
    .where("name", "=", plugin)
    .executeTakeFirst();
  if (result.numUpdatedRows === 0n) {
    throw new RevisionGrantError("not_found", `No install record for ${plugin}`);
  }
}

export async function promoteInstallRevision(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
): Promise<void> {
  const row = await requireLiveRow(host.db, revision);
  // the approved revision this promotion replaces, with the install row locked: a concurrent
  // promotion waits and compares against this one's outcome
  const previous = await host.db
    .selectFrom("extension_installs")
    .select(["approved_version", "approved_sha512"])
    .where("name", "=", revision.plugin)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const isThis = sql<boolean>`candidate_version = ${revision.version}
    AND candidate_sha512 = ${revision.sha512}`;
  const result = await host.db
    .updateTable("extension_installs")
    .set({
      approved_version: revision.version,
      approved_sha512: revision.sha512,
      approved_generation: row.generation,
      candidate_version: sql<
        string | null
      >`CASE WHEN ${isThis} THEN NULL ELSE candidate_version END`,
      candidate_sha512: sql<string | null>`CASE WHEN ${isThis} THEN NULL ELSE candidate_sha512 END`,
    })
    .where("name", "=", revision.plugin)
    .executeTakeFirst();
  if (result.numUpdatedRows === 0n) {
    throw new RevisionGrantError("not_found", `No install record for ${revision.plugin}`);
  }
  // the plugin now runs this revision: the host services the previous approved revision's grant
  // covered and this one does not are owed a stop
  const old =
    previous?.approved_version != null && previous.approved_sha512 != null
      ? {
          plugin: revision.plugin,
          version: previous.approved_version,
          sha512: previous.approved_sha512,
        }
      : undefined;
  if (old !== undefined && (old.version !== revision.version || old.sha512 !== revision.sha512)) {
    const before = await host.get(old);
    if (before !== undefined)
      await oweLostHostServices(
        host,
        before,
        await hydrateGrant(host.db, row),
        "a revision promoted over another",
      );
  }
}
