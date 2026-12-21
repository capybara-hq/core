import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const FILE = "0206_retire_org_extension_uploads.sql";
const WAITING = "00000000-0000-0000-0000-000000000001";
const INTERRUPTED = "00000000-0000-0000-0000-000000000002";
const APPROVED = "00000000-0000-0000-0000-000000000003";
const DECLARATIVE = "00000000-0000-0000-0000-000000000004";
const PLATFORM = "00000000-0000-0000-0000-000000000005";
const ORPHAN = "00000000-0000-0000-0000-000000000006";
const REIMPORTED = "00000000-0000-0000-0000-000000000007";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let dir: string;

const notice = (kind: string) =>
  sql`insert into capybara.org_notices (id, org_id, kind, detail)
    values (gen_random_uuid(), 'org-a', ${kind}, '{}'::jsonb)`.execute(db);

async function seedVersion(o: {
  id: string;
  name: string;
  version: string;
  extension: boolean;
  installed?: boolean;
  applied?: boolean;
  rejected?: boolean;
}) {
  const sha = o.extension ? o.id.slice(-1).repeat(64) : null;
  if (sha !== null) {
    await sql`insert into capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
      values (${sha}, ${o.name}, ${o.name}, ${o.version}, 1, '{}', 'pg', 'catalog', 'upload')`.execute(
      db,
    );
    if (o.installed) {
      await sql`insert into capybara.extension_installs
        (name, sha256, version, source, desired_state, enabled_at, catalog_item_id)
        values (${o.name}, ${sha}, ${o.version}, 'catalog', 'enabled', now(), ${o.id}::uuid)`.execute(
        db,
      );
    }
  }
  await sql`insert into capybara.catalog_item_versions
    (item_id, version, manifest, extension_sha256, source, source_ref, size, applied_at, rejected_at)
    values (${o.id}::uuid, ${o.version},
      ${JSON.stringify(o.extension ? { extension: {} } : {})}::jsonb, ${sha}, 'file', 'upload', 1,
      case when ${o.applied ?? false} then now() end,
      case when ${o.rejected ?? false} then now() end)`.execute(db);
}

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  dir = mkdtempSync(join(tmpdir(), "cap-mig-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < FILE) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir });
  await sql`insert into capybara.orgs (id, slug, name)
    values ('org-a', 'org-a', 'Acme'), ('org-b', 'org-b', 'Beta')`.execute(db);
  await sql`insert into capybara.accounts (id, display_name) values ('admin', 'Admin')`.execute(db);
  await sql`insert into capybara.catalog_items
    (id, name, package_name, publisher, description, latest_version, platform_synced_version,
     owner_org_id, scope, shareable, shown_to_others, awaiting_confirmation, pending_version,
     pending_by, pending_at)
    values
      (${WAITING}::uuid, 'waiting', 'waiting', 'p', 'd', '1', null, 'org-a', 'named', false, false, true, '1', 'admin', now()),
      (${INTERRUPTED}::uuid, 'interrupted', 'interrupted', 'p', 'd', '1', null, 'org-a', 'named', false, false, true, '1', 'admin', now()),
      (${APPROVED}::uuid, 'approved', 'approved', 'p', 'd', '1', '1', 'org-a', 'all', true, true, false, null, null, null),
      (${DECLARATIVE}::uuid, 'declarative', 'declarative', 'p', 'd', '1', '1', 'org-a', 'named', false, false, false, '2', 'admin', now()),
      (${PLATFORM}::uuid, 'platform', 'platform', 'p', 'd', '1', '1', null, 'all', false, true, false, null, null, null)`.execute(
    db,
  );
  await seedVersion({ id: WAITING, name: "waiting", version: "1", extension: true });
  await seedVersion({
    id: INTERRUPTED,
    name: "interrupted",
    version: "1",
    extension: true,
    installed: true,
  });
  await seedVersion({
    id: APPROVED,
    name: "approved",
    version: "1",
    extension: true,
    installed: true,
    applied: true,
  });
  await seedVersion({
    id: DECLARATIVE,
    name: "declarative",
    version: "1",
    extension: false,
    applied: true,
  });
  await seedVersion({ id: DECLARATIVE, name: "declarative", version: "2", extension: true });
  await seedVersion({
    id: DECLARATIVE,
    name: "declarative",
    version: "3",
    extension: false,
    applied: true,
    rejected: true,
  });
  await seedVersion({
    id: PLATFORM,
    name: "platform",
    version: "1",
    extension: true,
    installed: true,
    applied: true,
  });
  await sql`insert into capybara.catalog_items
    (id, name, package_name, publisher, description, latest_version, owner_org_id, deleted_at)
    values
      (${ORPHAN}::uuid, 'orphan', 'orphan', 'p', 'd', '1', 'org-a', now()),
      (${REIMPORTED}::uuid, 'platform', 'platform', 'p', 'd', '1', 'org-a', now())`.execute(db);
  await seedVersion({
    id: ORPHAN,
    name: "orphan",
    version: "1",
    extension: true,
    installed: true,
    applied: true,
  });
  // The same package was already imported by a super admin and kept its older install record.
  await sql`update capybara.extension_installs
    set catalog_item_id = ${REIMPORTED}::uuid where name = 'platform'`.execute(db);
  await sql`insert into capybara.extension_name_owners (name, package_name)
    values ('waiting', 'waiting'), ('interrupted', 'interrupted'), ('approved', 'approved'), ('platform', 'platform'), ('orphan', 'orphan')`.execute(
    db,
  );
  await sql`insert into capybara.catalog_item_scope_orgs (item_id, org_id)
    values (${WAITING}::uuid, 'org-a'), (${APPROVED}::uuid, 'org-b'), (${DECLARATIVE}::uuid, 'org-a')`.execute(
    db,
  );
  await sql`insert into capybara.platform_skills
    (id, name, description, current_version, catalog_item_id, owner_org_id, origin_org_id,
     shareable, shown_to_others)
    values ('skill-1', 'notes', 'd', 1, ${APPROVED}::uuid, 'org-a', 'org-a', false, true)`.execute(
    db,
  );
  await notice("item_shared");
  await notice("shared_item_updated");
  await notice("upload_confirmed");
  await notice("upload_rejected");
  await sql`insert into capybara.outbox (queue, job_name, job_id, data)
    values ('cap-kernel-maintenance', 'owned-plugin-cleanup', 'old-cleanup', jsonb_build_object('itemId', ${ORPHAN}::text)),
    ('cap-kernel-maintenance', 'automation-fire', 'keep', '{}')`.execute(db);
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), join(dir, FILE));
  await migrate(pg.url, { schema: "capybara", dir });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const items = async () =>
  (
    await sql`select name, owner_org_id, scope, latest_version, deleted_at is not null as deleted,
      shown_to_others from capybara.catalog_items order by id`.execute(db)
  ).rows;

const transfers = async () =>
  (
    await sql`select detail from capybara.platform_notices where kind = 'ownership_transferred'`.execute(
      db,
    )
  ).rows;

describe("retiring organization extension uploads", () => {
  it("archives awaiting items and disables orphaned installs while preserving used claims", async () => {
    expect((await items()).slice(0, 2)).toEqual([
      expect.objectContaining({ name: "waiting", deleted: true }),
      expect.objectContaining({ name: "interrupted", deleted: true }),
    ]);
    expect(
      (await sql`select name from capybara.extension_name_owners order by name`.execute(db)).rows,
    ).toEqual([
      { name: "approved" },
      { name: "interrupted" },
      { name: "orphan" },
      { name: "platform" },
    ]);
    expect(
      (
        await sql`select name, desired_state from capybara.extension_installs order by name`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      { name: "approved", desired_state: "enabled" },
      { name: "interrupted", desired_state: "disabled" },
      { name: "orphan", desired_state: "disabled" },
      { name: "platform", desired_state: "enabled" },
    ]);
  });

  it("transfers the active extension and narrows its catalog scope to the former owner", async () => {
    expect((await items())[2]).toMatchObject({
      name: "approved",
      owner_org_id: null,
      scope: "named",
      deleted: false,
      shown_to_others: false,
    });
    expect(
      (
        await sql`select org_id from capybara.catalog_item_scope_orgs
      where item_id = ${APPROVED}::uuid`.execute(db)
      ).rows,
    ).toEqual([{ org_id: "org-a" }]);
    expect(
      (
        await sql`select owner_org_id, origin_org_id, shown_to_others from capybara.platform_skills
      where id = 'skill-1'`.execute(db)
      ).rows,
    ).toEqual([{ owner_org_id: null, origin_org_id: "org-a", shown_to_others: false }]);
    expect(await transfers()).toEqual([
      {
        detail: {
          ref: { kind: "plugin", id: APPROVED },
          name: "approved",
          fromOrg: { id: "org-a", name: "Acme" },
          reason: "extension_upload_retired",
          usedBy: 1,
        },
      },
    ]);
  });

  it("keeps declarative and platform items and leaves retired versions unapplied", async () => {
    expect((await items()).slice(3, 5)).toEqual([
      expect.objectContaining({
        name: "declarative",
        owner_org_id: "org-a",
        scope: "named",
        latest_version: "1",
        deleted: false,
      }),
      expect.objectContaining({
        name: "platform",
        owner_org_id: null,
        scope: "all",
        deleted: false,
      }),
    ]);
    expect(
      (
        await sql`select version, applied_at is not null as applied from capybara.catalog_item_versions
      where item_id = ${DECLARATIVE}::uuid order by version`.execute(db)
      ).rows,
    ).toEqual([
      { version: "1", applied: true },
      { version: "2", applied: false }, // Pending before migration.
      { version: "3", applied: false }, // Rejected despite an earlier application.
    ]);
  });

  it("preserves the supported organization notices and rejects the retired kinds", async () => {
    expect(
      (await sql`select kind from capybara.org_notices order by kind`.execute(db)).rows,
    ).toEqual([{ kind: "item_shared" }, { kind: "shared_item_updated" }]);
    await expect(notice("upload_confirmed")).rejects.toThrow(/org_notices_kind_check/);
    await expect(notice("upload_rejected")).rejects.toThrow(/org_notices_kind_check/);
  });

  it("discards the retired cleanup job and owes a sync for the transferred item", async () => {
    const rows = (
      await sql<{ job_name: string; data: { itemId: string } }>`
      select job_name, data from capybara.outbox order by id`.execute(db)
    ).rows;
    expect(rows.map((r) => r.job_name).sort()).toEqual(["automation-fire", "scope-item"]);
    expect(
      rows
        .filter((r) => r.job_name === "scope-item")
        .map((r) => r.data.itemId)
        .sort(),
    ).toEqual([APPROVED]);
  });

  it("drops the retired columns", async () => {
    expect(
      (
        await sql`select column_name from information_schema.columns
      where table_schema = 'capybara'
        and table_name in ('catalog_items', 'catalog_item_versions')
        and column_name in ('awaiting_confirmation', 'pending_version', 'pending_by', 'pending_at', 'rejected_at')`.execute(
          db,
        )
      ).rows,
    ).toEqual([]);
  });

  it("can rerun its SQL without duplicating notices or work", async () => {
    const before = await transfers();
    const text = readFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), "utf8");
    await sql.raw(`set search_path to capybara; ${text}`).execute(db);
    expect(await transfers()).toEqual(before);
    expect((await sql`select job_name from capybara.outbox`.execute(db)).rows).toHaveLength(2);
  });
});
