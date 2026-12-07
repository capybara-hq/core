import { prepareRlsTestDb, startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  asPlatform,
  withOrgScope,
  withUnscopedQueryCheck,
} from "../../src/infra/database/org-scope.js";
import { DirectorySyncStates } from "../../src/orgs/directory-sync-state.js";
import { handlesFor } from "../helpers/identity.js";

// directory_sync_state under db.rls=enforce: the restricted runtime login (prepareRlsTestDb)
// reads and writes through the org_scope policy; the fixture rows are seeded as an admin.

let pgc: TestContainer;
// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
let raw: Kysely<any>;
// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
let enforce: Kysely<any>;
let states: DirectorySyncStates;
let policy: { enabled: boolean; forced: boolean; policies: string[] };
const ORG_A = "dss-rls-a";
const ORG_B = "dss-rls-b";

beforeAll(async () => {
  pgc = await startTestPostgres();
  raw = createDb(pgc.url, 2);
  const config = KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: "redis://127.0.0.1:1" },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0, publicUrl: "https://cap.example" },
  });
  const db = await prepareRlsTestDb(config.db, async () => {
    await sql`insert into capybara.orgs (id, slug, name) values
      (${ORG_A}, 'dss-rls-a', 'A'), (${ORG_B}, 'dss-rls-b', 'B')`.execute(raw);
    await sql`insert into capybara.directory_sync_state (org_id, plugin, last_outcome, last_error)
      values (${ORG_A}, 'dir', 'failed', 'a only')`.execute(raw);
    // the extension is on in both orgs (an org switch; no catalog source)
    await sql`insert into capybara.component_org_switches (kind, component_id, org_id, enabled)
      values ('extension', 'dir', ${ORG_A}, true), ('extension', 'dir', ${ORG_B}, true)`.execute(
      raw,
    );
    const r = await sql<{ enabled: boolean; forced: boolean; policies: string[] }>`
      select c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
        array(select p.polname::text from pg_policy p where p.polrelid = c.oid order by 1) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'capybara' and c.relname = 'directory_sync_state'`.execute(raw);
    policy = r.rows[0] as typeof policy;
  });
  expect(db.rls).toBe("enforce");
  enforce = createDb(db.url, 2, () => {}, { rls: "enforce" });
  const h = handlesFor(enforce);
  // no lock is ever held here
  states = new DirectorySyncStates(h.db, h.txHost, { exists: async () => 0 } as never, {
    listPlatform: async () => [
      { point: "directory", extension: "dir", enabled: true, effective: true },
    ],
  });
});

afterAll(async () => {
  await enforce?.destroy();
  await raw?.destroy();
  await pgc?.stop();
});

describe("directory_sync_state RLS", () => {
  it("ships the org_scope policy with RLS enabled and forced", () => {
    expect(policy).toEqual({ enabled: true, forced: true, policies: ["org_scope"] });
  });

  it("org B's scope reads no row of org A; org A's scope reads its own", async () => {
    expect(await withOrgScope(ORG_B, () => states.get(ORG_A, "dir"))).toBeNull();
    expect(await withOrgScope(ORG_A, () => states.get(ORG_A, "dir"))).toMatchObject({
      orgId: ORG_A,
      lastOutcome: "failed",
      lastError: "a only",
    });
  });

  it("org B's scope cannot write a row of org A", async () => {
    await expect(
      withOrgScope(ORG_B, () => states.markStarted(ORG_A, "dir2", "manual")),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withOrgScope(ORG_B, () =>
        states.markFinished(ORG_A, "dir", new Date(), {
          outcome: "synced",
          counts: { added: 0, removed: 0, failed: 0, total: 0, skippedLastOwner: 0 },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
    const rows = await sql<{ plugin: string; last_outcome: string }>`
      select plugin, last_outcome from capybara.directory_sync_state where org_id = ${ORG_A}
      order by plugin`.execute(raw);
    expect(rows.rows).toEqual([{ plugin: "dir", last_outcome: "failed" }]);
  });

  it("the platform list reads across orgs inside asPlatform only", async () => {
    await withOrgScope(ORG_B, () => states.markStarted(ORG_B, "dir", "schedule"));
    const all = await sql<{ org_id: string }>`
      select org_id from capybara.directory_sync_state order by org_id`.execute(raw);
    expect(all.rows.map((r) => r.org_id)).toEqual([ORG_A, ORG_B]);
    const platform = await asPlatform("test: read across orgs", () =>
      handlesFor(enforce)
        .db.selectFrom("directory_sync_state")
        .select("org_id")
        .orderBy("org_id")
        .execute(),
    );
    expect(platform.map((r) => r.org_id)).toEqual([ORG_A, ORG_B]);
  });

  it("a read without a scope, or under another org's, sees no row", async () => {
    const read = () =>
      handlesFor(enforce).db.selectFrom("directory_sync_state").select("org_id").execute();
    expect(await withUnscopedQueryCheck(undefined, read)).toEqual([]);
    expect(await withOrgScope("dss-rls-nobody", read)).toEqual([]);
    expect(await withOrgScope("dss-rls-nobody", () => states.get(ORG_A, "dir"))).toBeNull();
  });

  it("listForPlugin reads every enabled org inside its own asPlatform, under any caller scope", async () => {
    // called from org B's scope: the list still covers both orgs (it scopes itself)
    const list = await withOrgScope(ORG_B, () => states.listForPlugin("dir"));
    expect(list.items.map((r) => [r.orgId, r.lastOutcome])).toEqual([
      [ORG_A, "failed"],
      [ORG_B, null],
    ]);
    expect(list.items[0]).toMatchObject({ orgName: "A", config: { kind: "platform" }, people: 0 });
    const attention = await states.listForPlugin("dir", { attention: true });
    expect(attention.items.map((r) => r.orgId)).toEqual([ORG_A]);
  });
});
