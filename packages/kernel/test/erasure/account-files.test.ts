import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  type AccountFileIntent,
  accountFileBatch,
  verifyAccountFileObjects,
} from "../../src/erasure/account-files.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let server: Awaited<ReturnType<typeof startTestPostgres>>;
let pool: ReturnType<typeof createDb>;
beforeAll(async () => {
  server = await startTestPostgres();
  await migrate(server.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(server.url, 2);
});
afterAll(async () => {
  await pool?.destroy();
  await server?.stop();
});
async function fixture() {
  const db = kernelDb(pool);
  const org = randomUUID(),
    target = randomUUID(),
    other = randomUUID();
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES(${org},${org},'Org')`.execute(db);
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES
    (${target},'Target','disabled',true),(${other},'Other','active',false)`.execute(db);
  const batch = (prior?: AccountFileIntent, cutoff = new Date(Date.now() + 10_000)) =>
    withOrgScope(org, () =>
      db.transaction().execute((tx) => accountFileBatch(tx, org, target, cutoff, prior)),
    );
  return { db, org, target, other, batch };
}

it("removes the subject's share and file and retains a different person's deleted file and live snapshot", async () => {
  const { db, org, target, other, batch } = await fixture();
  await sql`INSERT INTO capybara.blobs(id,org_id,size,object_key,status) VALUES('shared',${org},1,'blobs/shared','ready')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.files(id,org_id,account_id,blob_id,name,content_type,size,origin,status)
    VALUES('mine',${org},${target},'shared','file','text/plain',1,'delivered','ready'),
    ('theirs',${org},${other},'shared','file','text/plain',1,'delivered','deleted')`.execute(db);
  const mine = randomUUID(),
    theirs = randomUUID();
  await sql`INSERT INTO capybara.file_shares(id,org_id,code,file_id,created_by,audience,name,content_type,size,blob_id,source_file_id)
    VALUES(${mine},${org},${mine},'mine',${target},'internal','mine','text/plain',1,'shared','mine'),
    (${theirs},${org},${theirs},'mine',${other},'internal','theirs','text/plain',1,'shared','mine')`.execute(
    db,
  );
  const share = (await batch()).intent;
  expect(share?.id).toBe(mine);
  expect(await batch(share, new Date(0))).toEqual({ blocked: "account-file-recovery-hold" });
  expect((await batch(share)).intent).toMatchObject({ phase: "objects", blob: null });
  const file = (await batch()).intent;
  expect(file?.id).toBe("mine");
  expect((await batch(file)).intent).toEqual(file);
  expect((await batch(file)).intent).toMatchObject({ phase: "objects", blob: null });
  expect(await batch()).toEqual({ done: true });
  expect(await db.selectFrom("files").select("id").where("org_id", "=", org).execute()).toEqual([
    { id: "theirs" },
  ]);
  expect(
    await db
      .selectFrom("file_shares")
      .select(["revoked_at", "blob_id", "source_file_id"])
      .where("id", "=", theirs)
      .executeTakeFirst(),
  ).toEqual({ revoked_at: null, blob_id: "shared", source_file_id: null });
  expect(
    await db.selectFrom("blobs").select("status").where("id", "=", "shared").executeTakeFirst(),
  ).toEqual({ status: "ready" });
});

it("waits out upload forms, persists exclusive blob keys, and rejects an unverified object deletion", async () => {
  const { db, org, target, batch } = await fixture();
  await sql`INSERT INTO capybara.blobs(id,org_id,size,object_key,status) VALUES('exclusive',${org},1,'blobs/exclusive','ready')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.files(id,org_id,account_id,blob_id,name,content_type,size,origin,status)
    VALUES('upload',${org},${target},'exclusive','upload','text/plain',1,'upload','ready')`.execute(
    db,
  );
  const captured = (await batch()).intent;
  if (!captured) throw new Error("File was not captured");
  expect(captured.stagingKey).toBe("uploads/upload");
  expect(await batch(captured)).toEqual({ blocked: "account-file-upload-window" });
  const released = (await batch({ ...captured, phase: "release", uploadUntil: null })).intent;
  if (!released) throw new Error("Blob was not claimed");
  expect(released).toMatchObject({
    phase: "objects",
    blob: { id: "exclusive", key: "blobs/exclusive" },
  });
  expect(
    await db.selectFrom("blobs").select("status").where("id", "=", "exclusive").executeTakeFirst(),
  ).toEqual({ status: "deleting" });
  const head = vi.fn().mockResolvedValue({ size: 1 });
  const objects = { deleteBlob: vi.fn(), deleteStaging: vi.fn() };
  await expect(
    verifyAccountFileObjects({ kernel: () => ({ head }) }, objects, released),
  ).rejects.toThrow("unverified");
  head.mockResolvedValue(null);
  await verifyAccountFileObjects({ kernel: () => ({ head }) }, objects, released);
  expect(head).toHaveBeenCalledWith("blobs/exclusive");
});
