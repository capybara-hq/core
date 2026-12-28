import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { GrantSurface } from "./surface.js";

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
      "g.personal_storage",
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
      ...(row.personal_storage && { personalStorage: row.personal_storage }),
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

/** The lease key of a config-declared revision (no package): its exact revision. */
export const revisionLeaseKey = (
  plugin: string,
  revision: { version: string; sha512: string },
): string => `rev:${plugin}@${revision.version}#${revision.sha512}`;

/**
 * The newest grant generation of each lease key: a package sha256 ({@link
 * readGrantSurfacesBySha256}), or a config-declared revision's {@link revisionLeaseKey}. One query
 * per kind.
 */
export async function readGrantSurfacesByLeaseKey(
  db: KernelSchemaDb,
  keys: readonly string[],
): Promise<Map<string, GrantSurface>> {
  const revisions = keys.filter((key) => key.startsWith("rev:"));
  const out = await readGrantSurfacesBySha256(
    db,
    keys.filter((key) => !key.startsWith("rev:")),
  );
  if (revisions.length === 0) return out;
  const parsed = revisions.flatMap((key) => {
    const m = /^rev:(.+)@([^@#]+)#([0-9a-f]{128})$/.exec(key);
    return m
      ? [{ key, plugin: m[1] as string, version: m[2] as string, sha512: m[3] as string }]
      : [];
  });
  if (parsed.length === 0) return out;
  const rows = await db
    .selectFrom("extension_revision_grants as g")
    .select([
      "g.plugin",
      "g.version",
      "g.sha512",
      "g.generation",
      "g.personal_storage",
      "g.keys",
      "g.disabled_keys",
      "g.retired_keys",
      "g.realms",
      "g.retired_forcing",
      "g.state",
    ])
    .where((eb) =>
      eb.or(
        parsed.map((r) =>
          eb.and([
            eb("g.plugin", "=", r.plugin),
            eb("g.version", "=", r.version),
            eb("g.sha512", "=", r.sha512),
          ]),
        ),
      ),
    )
    .orderBy("g.generation", "desc")
    .execute();
  for (const row of rows) {
    const key = revisionLeaseKey(row.plugin, row);
    if (out.has(key)) continue;
    out.set(key, {
      ...(row.personal_storage && { personalStorage: row.personal_storage }),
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
