import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import {
  ExtensionRevisionGrants,
  effectiveKeys,
  type NewRevisionGrant,
  purposesDigest,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles } from "../helpers/database.js";

/**
 * The revision grant store (plan task 1.2a): grants bound to an exact package revision, their
 * state transitions, the approved and candidate revision of an install, and the grant epoch bump
 * of every write. Shadow mode: nothing here is read by admission yet.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let grants: ExtensionRevisionGrants;

const hex = (seed: string) => createHash("sha512").update(seed).digest("hex");
const revision = (plugin: string, version: string): RevisionIdentity => ({
  plugin,
  version,
  sha512: hex(`${plugin}@${version}`),
});

const purposes = [
  { key: "permissions.storage", zh: "存储附件", en: "Stores attachments" },
  { key: "permissions.network:api.example.com", zh: "调用接口", en: "Calls the API" },
  { key: "table:todos", zh: "保存待办", en: "Keeps the to-dos" },
];

const grant = (
  rev: RevisionIdentity,
  overrides: Partial<NewRevisionGrant> = {},
): NewRevisionGrant => ({
  revision: rev,
  purposes,
  reviewHash: `review-${rev.version}`,
  orgScope: { mode: "all" },
  authority: "super_admin",
  publisher: { evidence: "none" },
  approvedBy: "admin",
  ...overrides,
});

async function seedInstall(db: ReturnType<typeof createDb>, plugin: string, version: string) {
  const sha256 = createHash("sha256").update(`${plugin}@${version}`).digest("hex");
  await sql`INSERT INTO capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
    VALUES (${sha256}, ${plugin}, ${`@acme/plugin-${plugin}`}, ${version}, 1, '{}', 'pg', 'file', 'upload')
    ON CONFLICT DO NOTHING`.execute(db);
  await sql`INSERT INTO capybara.extension_installs (name, sha256, version, source)
    VALUES (${plugin}, ${sha256}, ${version}, 'file')`.execute(db);
}

const epoch = async () =>
  BigInt(
    (
      await sql<{
        epoch: string;
      }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
    ).rows[0]?.epoch ?? "0",
  );
const moved = async (write: () => Promise<unknown>) => {
  const before = await epoch();
  await write();
  return (await epoch()) - before;
};

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 3);
  const handles = databaseHandles(raw, createLogger("error"));
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost);
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('admin', 'Admin')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('org-a', 'a', 'A'), ('org-b', 'b', 'B')`.execute(
    raw,
  );
});
afterAll(async () => {
  await raw?.destroy();
  await pgc?.stop();
});

describe("record and read", () => {
  it("round-trips a grant with sorted keys, its purposes digest and a named org scope", async () => {
    const rev = revision("roundtrip", "1.0.0");
    const stored = await grants.record(
      grant(rev, {
        realms: { server: ["host.no-isolation", "host.no-isolation"] },
        orgScope: { mode: "named", orgs: ["org-b", "org-a"] },
        publisher: {
          evidence: "verified",
          identity: {
            issuer: "https://token.actions.githubusercontent.com",
            identity: "repo:acme/x",
          },
        },
      }),
    );
    expect(stored).toMatchObject({
      revision: rev,
      keys: ["permissions.network:api.example.com", "permissions.storage", "table:todos"],
      purposesDigest: purposesDigest(purposes),
      realms: { server: ["host.no-isolation"] },
      orgScope: { mode: "named", orgs: ["org-a", "org-b"] },
      publisherEvidence: "verified",
      state: "approved",
      disabledKeys: [],
      approvedBy: "admin",
    });
    expect(await grants.get(rev)).toEqual(stored);
    expect(await grants.live(rev)).toEqual(stored);
    expect(await grants.forPlugin("roundtrip")).toEqual([stored]);
  });

  it("returns the stored grant for the same review and refuses another review of the revision", async () => {
    const rev = revision("idempotent", "1.0.0");
    const first = await grants.record(grant(rev));
    expect(await grants.record(grant(rev))).toEqual(first);
    await expect(grants.record(grant(rev, { reviewHash: "other" }))).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("digests purposes independently of row order, and a changed string changes the digest", () => {
    expect(purposesDigest([...purposes].reverse())).toBe(purposesDigest(purposes));
    expect(
      purposesDigest(purposes.map((row, i) => (i === 0 ? { ...row, en: `${row.en}.` } : row))),
    ).not.toBe(purposesDigest(purposes));
  });

  it.each([
    ["a missing purpose language", { purposes: [{ key: "k", zh: "", en: "x" }] }],
    ["a duplicate key", { purposes: [purposes[0], purposes[0]] as NewRevisionGrant["purposes"] }],
    ["full access without forcing keys", { realms: { server: [] } }],
    ["an empty named scope", { orgScope: { mode: "named", orgs: [] } as const }],
    ["continuity without a source", { authority: "continuity" } as const],
  ])("refuses %s", async (_name, overrides) => {
    await expect(
      grants.record(grant(revision("invalid", "1.0.0"), overrides as Partial<NewRevisionGrant>)),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("refuses a revision whose sha512 is not lowercase hex", async () => {
    await expect(
      grants.record(grant({ plugin: "bad", version: "1.0.0", sha512: "sha512-abc" })),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("records continuity only from a live grant of the same plugin", async () => {
    const source = revision("continued", "1.0.0");
    await grants.record(grant(source));
    const next = revision("continued", "1.1.0");
    const continued = await grants.record(
      grant(next, { authority: "continuity", continuedFrom: source, approvedBy: null }),
    );
    expect(continued.continuedFrom).toEqual(source);
    await grants.revoke(source, "admin");
    await expect(
      grants.record(
        grant(revision("continued", "1.2.0"), { authority: "continuity", continuedFrom: source }),
      ),
    ).rejects.toMatchObject({ code: "not_live" });
    await expect(
      grants.record(
        grant(revision("continued", "1.3.0"), {
          authority: "continuity",
          continuedFrom: revision("elsewhere", "1.0.0"),
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("state transitions", () => {
  it("partially revokes, then revokes when every key is withdrawn", async () => {
    const rev = revision("partial", "1.0.0");
    await grants.record(grant(rev));
    const partial = await grants.revokeKeys(rev, ["permissions.storage"], "admin");
    expect(partial).toMatchObject({
      state: "partially_revoked",
      disabledKeys: ["permissions.storage"],
    });
    expect(partial.purposes).toHaveLength(3);
    expect(effectiveKeys(partial)).toEqual(["permissions.network:api.example.com", "table:todos"]);
    expect(await grants.live(rev)).toBeDefined();
    const revoked = await grants.revokeKeys(
      rev,
      ["permissions.network:api.example.com", "table:todos"],
      "admin",
    );
    expect(revoked).toMatchObject({ state: "revoked", stateChangedBy: "admin" });
    expect(await grants.live(rev)).toBeUndefined();
  });

  it("refuses unknown keys and any transition out of a terminal state", async () => {
    const rev = revision("terminal", "1.0.0");
    await grants.record(grant(rev));
    await expect(grants.revokeKeys(rev, ["nope"], null)).rejects.toMatchObject({
      code: "unknown_keys",
    });
    await expect(grants.revokeKeys(rev, [], null)).rejects.toMatchObject({ code: "unknown_keys" });
    await grants.retire(rev, null);
    expect((await grants.get(rev))?.state).toBe("retired");
    await expect(grants.revoke(rev, null)).rejects.toMatchObject({ code: "terminal" });
    await expect(grants.retire(rev, null)).rejects.toMatchObject({ code: "terminal" });
    await expect(grants.revokeKeys(rev, ["table:todos"], null)).rejects.toMatchObject({
      code: "terminal",
    });
    await expect(grants.revoke(revision("absent", "1.0.0"), null)).rejects.toMatchObject({
      code: "not_found",
    });
    // A retired revision is never approved again by recording it.
    await expect(grants.record(grant(rev))).rejects.toMatchObject({ code: "conflict" });
  });

  it("keeps the table consistent: an approved grant has no disabled keys", async () => {
    const rev = revision("constraint", "1.0.0");
    await grants.record(grant(rev));
    await expect(
      sql`UPDATE capybara.extension_revision_grants SET disabled_keys = '["table:todos"]'
        WHERE plugin = 'constraint'`.execute(raw),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("install revisions", () => {
  it("accepts a candidate without a grant and promotes only a live grant", async () => {
    await seedInstall(raw, "installed", "1.0.0");
    expect(await grants.installRevisions("installed")).toEqual({
      approved: undefined,
      candidate: undefined,
    });
    const candidate = revision("installed", "1.0.0");
    await grants.setCandidate("installed", candidate);
    expect((await grants.installRevisions("installed")).candidate).toEqual(candidate);
    await expect(grants.promote(candidate)).rejects.toMatchObject({ code: "not_found" });

    await grants.record(grant(candidate));
    await grants.promote(candidate);
    expect(await grants.installRevisions("installed")).toEqual({
      approved: candidate,
      candidate: undefined,
    });

    const next = revision("installed", "1.1.0");
    await grants.setCandidate("installed", next);
    await grants.record(grant(next));
    await grants.revoke(next, "admin");
    await expect(grants.promote(next)).rejects.toMatchObject({ code: "terminal" });
    expect((await grants.installRevisions("installed")).approved).toEqual(candidate);
    await grants.setCandidate("installed", null);
    expect((await grants.installRevisions("installed")).candidate).toBeUndefined();
  });

  it("refuses a candidate of another plugin and an approved revision without a grant", async () => {
    await seedInstall(raw, "guarded", "1.0.0");
    await expect(grants.setCandidate("guarded", revision("other", "1.0.0"))).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(
      sql`UPDATE capybara.extension_installs SET approved_version = '9.9.9',
        approved_sha512 = ${hex("missing")} WHERE name = 'guarded'`.execute(raw),
    ).rejects.toThrow(/foreign key/);
    await expect(grants.setCandidate("nobody", null)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("grant epoch", () => {
  it("bumps once for each write and never for a read", async () => {
    await seedInstall(raw, "epoch", "1.0.0");
    const rev = revision("epoch", "1.0.0");
    expect(await moved(() => grants.record(grant(rev)))).toBe(1n);
    expect(await moved(() => grants.record(grant(rev)))).toBe(0n);
    expect(await moved(() => grants.get(rev))).toBe(0n);
    expect(await moved(() => grants.setCandidate("epoch", rev))).toBe(1n);
    expect(await moved(() => grants.promote(rev))).toBe(1n);
    expect(await moved(() => grants.revokeKeys(rev, ["table:todos"], "admin"))).toBe(1n);
    expect(await moved(() => grants.revoke(rev, "admin"))).toBe(1n);
    const named = revision("epoch-named", "1.0.0");
    expect(
      await moved(() =>
        grants.record(grant(named, { orgScope: { mode: "named", orgs: ["org-a"] } })),
      ),
    ).toBe(1n);
    expect(await moved(() => grants.retire(named, null))).toBe(1n);
  });
});

describe("databases", () => {
  it("fresh: the erasure fingerprint matches the reviewed schema", async () => {
    expect(await orgCatalogDrift(kernelDb(raw))).toBeUndefined();
  });

  it("inherited: an install from before 0235 has no revisions and gains a grant later", async () => {
    const pg = await startTestPostgres();
    const db = createDb(pg.url, 2);
    const dir = await mkdtemp(join(tmpdir(), "cap-revision-grants-"));
    try {
      for (const file of await readdir(KERNEL_MIGRATIONS_DIR)) {
        if (/^\d{4}_.*\.sql$/.test(file) && file < "0235_") {
          await cp(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
        }
      }
      await migrate(pg.url, { schema: "capybara", dir });
      await seedInstall(db, "legacy", "1.0.0");
      await sql`INSERT INTO capybara.extension_permission_snapshots (plugin, version, permissions, source)
        VALUES ('legacy', '1.0.0', '{}', 'bootstrap')`.execute(db);
      await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const handles = databaseHandles(db, createLogger("error"));
      const store = new ExtensionRevisionGrants(handles.db, handles.txHost);
      expect(await store.installRevisions("legacy")).toEqual({
        approved: undefined,
        candidate: undefined,
      });
      // The legacy snapshot stays usable (shadow mode until 1.5a).
      const snapshots = await sql<{ plugin: string }>`
        SELECT plugin FROM capybara.extension_permission_snapshots`.execute(db);
      expect(snapshots.rows).toEqual([{ plugin: "legacy" }]);
      const rev = revision("legacy", "1.0.0");
      await store.record(grant(rev, { approvedBy: null, authority: "operator_config" }));
      await store.promote(rev);
      expect((await store.installRevisions("legacy")).approved).toEqual(rev);
    } finally {
      await db.destroy();
      await pg.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
