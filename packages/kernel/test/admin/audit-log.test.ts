import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditLogService } from "../../src/admin/audit-log.service.js";
import { auditTargetKind } from "../../src/admin/audit-targets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { audit } from "../../src/identity/audit.js";
import { giveUploadAvatar, UPLOAD_AVATAR_URL } from "../helpers/avatar.js";
import { truncateTables } from "../helpers/db.js";
import { handlesFor } from "../helpers/identity.js";

/**
 * The audit log reader (admin overview spec §4.4, §5.2, §9; table pagination spec §2.3, §3): the
 * platform scope reads `org_id IS NULL` rows only, an org scope that org's only; newest id first,
 * page numbers on a snapshot of ids, the filters, the targets' names, never `detail` (only
 * `detail.via === "agent"` as `viaAgent`).
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let service: AuditLogService;

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pgc.url, 3);
  service = new AuditLogService(handlesFor(raw).db, { maybeMarkers: async () => undefined });
});

afterAll(async () => {
  await raw?.destroy();
  await pgc?.stop();
});

beforeEach(async () => {
  await truncateTables(
    raw,
    "capybara.accounts, capybara.audit_events, capybara.orgs, capybara.connectors, capybara.catalog_items, capybara.api_tokens",
  );
});

const db = () => kernelDb(raw);
const PLATFORM = { platform: true } as const;
const P1 = { page: 1, size: 20 } as const;

async function seed(): Promise<void> {
  await db()
    .insertInto("accounts")
    .values({ id: "acc-root", display_name: "Root", email: "root@example.com" })
    .execute();
  // 1: a platform row by the root account through a personal token
  await audit(db(), {
    actorAccountId: "acc-root",
    actorTokenId: "tok-1",
    action: "deployment.settings.updated",
    target: "settings",
    detail: { fields: ["priceCurrency"] },
  });
  // 2: an org row (never listed)
  await audit(db(), {
    actorAccountId: "acc-root",
    orgId: "org-1",
    action: "org.member.added",
    target: "acc-x",
  });
  // 3: a platform row whose actor account no longer exists
  await audit(db(), { actorAccountId: "acc-gone", action: "marketplace.added", target: "m-1" });
  // 4: a platform row written through the Platform tool (detail.via === "agent")
  await audit(db(), {
    actorAccountId: "acc-root",
    action: "account.created",
    target: "acc-new",
    detail: { via: "agent", operation: "accounts.create", agentId: "a-1" },
  });
  // 5: a connector action by the kernel itself
  await audit(db(), { action: "connector.created", target: "conn-1" });
}

/** Org rows: org-1 has four (one whose name a LIKE wildcard would match), org-2 one. */
async function seedOrgs(): Promise<void> {
  await db()
    .insertInto("accounts")
    .values({ id: "acc-admin", display_name: "Ada", email: "ada@example.com" })
    .execute();
  await audit(db(), {
    actorAccountId: "acc-admin",
    orgId: "org-1",
    action: "org.member.added",
    target: "acc-x",
    detail: { role: "member", secretish: "s3cr3t" },
  });
  await audit(db(), { orgId: "org-2", action: "org.member.added", target: "acc-y" });
  await audit(db(), { actorAccountId: "acc-admin", orgId: "org-1", action: "connector.updated" });
  await audit(db(), {
    actorAccountId: "acc-admin",
    orgId: "org-1",
    action: "org.settings_updated",
    target: "org-1",
  });
  await audit(db(), { actorAccountId: "acc-admin", orgId: "org-1", action: "orgxsettings" });
  // a platform row (never in an org's log)
  await audit(db(), { actorAccountId: "acc-admin", action: "account.created", target: "acc-new" });
}

/** `n` platform rows `bulk.<i>` (i from 1), in one statement. */
async function bulk(n: number, orgId: string | null = null): Promise<void> {
  await sql`INSERT INTO capybara.audit_events (org_id, action, target)
    SELECT ${orgId}, 'bulk.' || i, 't-' || i FROM generate_series(1, ${n}) i`.execute(raw);
}

describe("AuditLogService.list (platform scope)", () => {
  it("lists only platform rows, newest first, by page number with a total", async () => {
    await seed();
    const first = await service.list(PLATFORM, P1);
    expect(first.items.map((e) => e.action)).toEqual([
      "connector.created",
      "account.created",
      "marketplace.added",
      "deployment.settings.updated",
    ]);
    expect(first).toMatchObject({ page: 1, size: 20, total: 4, totalCapped: false, newer: 0 });
    expect(first.asOf).toBe(first.items[0]?.id);
    // ids are strings, decreasing
    const ids = first.items.map((e) => BigInt(e.id));
    expect([...ids].sort((a, b) => (a > b ? -1 : 1))).toEqual(ids);
  });

  it("pages by offset under the snapshot; rows added later stay out and count as newer", async () => {
    await bulk(45);
    const p1 = await service.list(PLATFORM, P1);
    expect(p1.total).toBe(45);
    expect(p1.items.map((e) => e.action).slice(0, 2)).toEqual(["bulk.45", "bulk.44"]);
    await bulk(3); // newer rows arrive (bulk.1..3 again, with higher ids)
    const p3 = await service.list(PLATFORM, { page: 3, size: 20, asOf: p1.asOf });
    expect(p3.items.map((e) => e.action)).toEqual([
      "bulk.5",
      "bulk.4",
      "bulk.3",
      "bulk.2",
      "bulk.1",
    ]);
    expect(p3).toMatchObject({ total: 45, asOf: p1.asOf, newer: 3 });
    const p2 = await service.list(PLATFORM, { page: 2, size: 20, asOf: p1.asOf });
    expect(p2.items[0]?.action).toBe("bulk.25");
    expect(p2.items).toHaveLength(20);
    // a new snapshot sees them
    const fresh = await service.list(PLATFORM, P1);
    expect(fresh).toMatchObject({ total: 48, newer: 0 });
    expect(BigInt(fresh.asOf)).toBeGreaterThan(BigInt(p1.asOf));
    // newer follows the filters
    const filtered = await service.list(PLATFORM, { ...P1, asOf: p1.asOf, action: "bulk.2" });
    expect(filtered.newer).toBe(1);
  });

  it("caps total at 10000 and refuses pages past the cap", async () => {
    await bulk(10_005);
    const p = await service.list(PLATFORM, { page: 1, size: 100 });
    expect(p).toMatchObject({ total: 10_000, totalCapped: true });
    const last = await service.list(PLATFORM, { page: 100, size: 100, asOf: p.asOf });
    expect(last.items).toHaveLength(100);
    await expect(service.list(PLATFORM, { page: 101, size: 100 })).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringMatching(/narrow the filters/),
    });
    await expect(service.list(PLATFORM, { page: 501, size: 20 })).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringMatching(/narrow the filters/),
    });
  });

  it("an empty log is an empty page with snapshot 0", async () => {
    expect(await service.list(PLATFORM, P1)).toEqual({
      items: [],
      page: 1,
      size: 20,
      total: 0,
      totalCapped: false,
      asOf: "0",
      newer: 0,
    });
  });

  it("carries the actor's avatar URL: the upload of one account, null for another", async () => {
    await seed();
    await giveUploadAvatar(db(), "acc-root");
    const { items } = await service.list(PLATFORM, P1);
    expect(items.find((e) => e.action === "deployment.settings.updated")?.actor?.avatarUrl).toEqual(
      expect.stringContaining(`${UPLOAD_AVATAR_URL("acc-root")}`),
    );
    expect(items.find((e) => e.action === "marketplace.added")?.actor?.avatarUrl).toBeNull();
  });

  it("carries the actor, the token and agent flags, the label, and never the detail", async () => {
    await seed();
    const { items } = await service.list(PLATFORM, P1);
    const by = (action: string) => items.find((e) => e.action === action);
    expect(by("deployment.settings.updated")).toEqual({
      id: expect.any(String),
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      actor: { id: "acc-root", name: "Root", email: "root@example.com", avatarUrl: null },
      viaToken: true,
      viaAgent: false,
      action: "deployment.settings.updated",
      target: "settings",
      targetLabel: null,
      targetDeleted: false,
    });
    expect(by("marketplace.added")?.actor).toEqual({
      id: "acc-gone",
      name: null,
      email: null,
      avatarUrl: null,
    });
    expect(by("account.created")).toMatchObject({ viaAgent: true, viaToken: false });
    // a connector is an org's object: the platform's log does not name it
    expect(by("connector.created")).toMatchObject({
      actor: null,
      target: "conn-1",
      targetLabel: null,
      targetDeleted: false,
    });
    for (const e of items) expect(Object.keys(e)).not.toContain("detail");
    expect(JSON.stringify(items)).not.toMatch(/priceCurrency|accounts\.create|"a-1"/);
  });

  it("filters by time, actor (account, system, token) and action", async () => {
    await seed();
    await sql`UPDATE capybara.audit_events SET at = '2026-01-01T00:00:00Z'
      WHERE action = 'marketplace.added'`.execute(raw);
    const actions = async (f: Record<string, string>) =>
      (await service.list(PLATFORM, { ...P1, ...f })).items.map((e) => e.action);
    expect(await actions({ to: "2026-01-01T00:00:00Z" })).toEqual([]);
    expect(await actions({ to: "2026-01-01T00:00:01Z" })).toEqual(["marketplace.added"]);
    expect(await actions({ from: "2026-01-01T00:00:01Z" })).not.toContain("marketplace.added");
    expect(await actions({ from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" })).toEqual([
      "marketplace.added",
    ]);
    expect(await actions({ actor: "acc-root" })).toEqual([
      "account.created",
      "deployment.settings.updated",
    ]);
    expect(await actions({ actor: "system" })).toEqual(["connector.created"]);
    expect(await actions({ actor: "token:tok-1" })).toEqual(["deployment.settings.updated"]);
    expect(await actions({ action: "account." })).toEqual(["account.created"]);
    const p = await service.list(PLATFORM, { ...P1, actor: "acc-root" });
    expect(p.total).toBe(2);
  });

  it("q matches the target id exactly or the name of an account, catalog item or extension", async () => {
    await seed();
    await db()
      .insertInto("accounts")
      .values({ id: "acc-new", display_name: "Newcomer Nina", email: null })
      .execute();
    const item = "00000000-0000-4000-8000-000000000001";
    await sql`INSERT INTO capybara.catalog_items
      (id, name, package_name, publisher, description, latest_version)
      VALUES (${item}, 'slack-bridge', 'slack-bridge', 'acme', 'd', '1.0.0')`.execute(raw);
    await audit(db(), { action: "catalog.scope_changed", target: item });
    await audit(db(), { action: "extension.enabled", target: "lark-channel" });
    const targets = async (q: string) =>
      (await service.list(PLATFORM, { ...P1, q })).items.map((e) => e.target);
    expect(await targets("settings")).toEqual(["settings"]);
    expect(await targets("sett")).toEqual([]); // ids match exactly
    expect(await targets("nina")).toEqual(["acc-new"]);
    expect(await targets("SLACK")).toEqual([item]);
    expect(await targets("lark")).toEqual(["lark-channel"]);
    expect(await targets("%")).toEqual([]); // no wildcard
    const page = await service.list(PLATFORM, P1);
    const at = (t: string) => page.items.find((e) => e.target === t);
    expect(at(item)).toMatchObject({ targetLabel: "slack-bridge", targetDeleted: false });
    expect(at("acc-new")).toMatchObject({ targetLabel: "Newcomer Nina", targetDeleted: false });
    expect(at("lark-channel")).toMatchObject({ targetLabel: "lark-channel" });
    // a known kind whose object is gone
    expect(at("m-1")).toMatchObject({ targetLabel: null, targetDeleted: true });
    await sql`UPDATE capybara.catalog_items SET deleted_at = now()`.execute(raw);
    const after = await service.list(PLATFORM, P1);
    expect(after.items.find((e) => e.target === item)).toMatchObject({
      targetLabel: "slack-bridge",
      targetDeleted: true,
    });
  });

  it("reads through the partial index audit_events_platform_idx", async () => {
    await bulk(64);
    await bulk(4_096, "org-1");
    const asOf = await analyzeAuditFixture();
    const plan = await explain(sql`SELECT id FROM capybara.audit_events
        WHERE org_id IS NULL AND id <= ${asOf} ORDER BY id DESC OFFSET 20 LIMIT 20`);
    expect(plan).toContain("audit_events_platform_idx");
  });
});

/** Refresh statistics after seeding and take a snapshot bound from the actual rows. */
async function analyzeAuditFixture(): Promise<string> {
  await sql`ANALYZE capybara.audit_events`.execute(raw);
  const { id } = await db()
    .selectFrom("audit_events")
    .select("id")
    .orderBy("id", "desc")
    .executeTakeFirstOrThrow();
  return id;
}

/** The plan of `query` with sequential scans disabled only for this transaction. */
async function explain(query: ReturnType<typeof sql>): Promise<string> {
  return raw.transaction().execute(async (trx) => {
    await sql`SET LOCAL enable_seqscan = off`.execute(trx);
    const r = await sql<{ "QUERY PLAN": string }>`EXPLAIN ${query}`.execute(trx);
    return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
  });
}

describe("AuditLogService.list (org scope)", () => {
  it("lists only the org's rows, newest first", async () => {
    await seedOrgs();
    const org = { orgId: "org-1" };
    const first = await service.list(org, { page: 1, size: 20 });
    expect(first.items.map((e) => e.action)).toEqual([
      "orgxsettings",
      "org.settings_updated",
      "connector.updated",
      "org.member.added",
    ]);
    expect(first.total).toBe(4);
    expect((await service.list({ orgId: "org-2" }, P1)).items).toEqual([
      expect.objectContaining({ action: "org.member.added", target: "acc-y", actor: null }),
    ]);
    expect(await service.list({ orgId: "org-none" }, P1)).toMatchObject({
      items: [],
      total: 0,
      asOf: "0",
    });
    // the platform log has none of them
    expect((await service.list(PLATFORM, P1)).items.map((e) => e.action)).toEqual([
      "account.created",
    ]);
  });

  it("carries the actor and never the detail", async () => {
    await seedOrgs();
    const { items } = await service.list({ orgId: "org-1" }, P1);
    expect(items.find((e) => e.action === "org.member.added")).toEqual({
      id: expect.any(String),
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      actor: { id: "acc-admin", name: "Ada", email: "ada@example.com", avatarUrl: null },
      viaToken: false,
      viaAgent: false,
      action: "org.member.added",
      target: "acc-x",
      targetLabel: null,
      targetDeleted: true,
    });
    expect(JSON.stringify(items)).not.toMatch(/s3cr3t|secretish|"role"/);
  });

  it("filters by an action prefix of literal characters", async () => {
    await seedOrgs();
    const actions = async (action: string) =>
      (await service.list({ orgId: "org-1" }, { ...P1, action })).items.map((e) => e.action);
    expect(await actions("org.")).toEqual(["org.settings_updated", "org.member.added"]);
    expect(await actions("org.settings_")).toEqual(["org.settings_updated"]);
    // "_" is no wildcard: it matches neither org.… nor orgxsettings
    expect(await actions("org_")).toEqual([]);
    expect(await actions("connector.")).toEqual(["connector.updated"]);
    expect(await actions("org.member.added")).toEqual(["org.member.added"]);
  });

  it("names its own objects only: another org's connector or org is never labelled or matched", async () => {
    await db()
      .insertInto("accounts")
      .values({ id: "acc-admin", display_name: "Ada", email: null })
      .execute();
    for (const [id, name] of [
      ["org-a", "Alpha"],
      ["org-b", "Beta"],
    ] as const) {
      await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES (${id}, ${id}, ${name})`.execute(
        raw,
      );
    }
    for (const [id, org, name] of [
      ["conn-a", "org-a", "Alpha Jira"],
      ["conn-b", "org-b", "Beta Jira"],
    ] as const) {
      await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, created_by)
        VALUES (${id}, ${org}, ${id}, ${name}, 'mcp', 'acc-admin')`.execute(raw);
    }
    await audit(db(), { orgId: "org-a", action: "connector.created", target: "conn-a" });
    // a row of org A naming org B's objects (never resolved in A's scope)
    await audit(db(), { orgId: "org-a", action: "connector.updated", target: "conn-b" });
    await audit(db(), { orgId: "org-a", action: "org.updated", target: "org-b" });
    await audit(db(), { orgId: "org-a", action: "org.updated", target: "org-a" });
    await audit(db(), { orgId: "org-b", action: "connector.created", target: "conn-b" });
    const a = await service.list({ orgId: "org-a" }, P1);
    const label = (action: string, target: string) =>
      a.items.find((e) => e.action === action && e.target === target);
    expect(label("connector.created", "conn-a")).toMatchObject({ targetLabel: "Alpha Jira" });
    expect(label("connector.updated", "conn-b")).toMatchObject({
      targetLabel: null,
      targetDeleted: true,
    });
    expect(label("org.updated", "org-a")).toMatchObject({ targetLabel: "Alpha" });
    expect(label("org.updated", "org-b")).toMatchObject({ targetLabel: null });
    expect(JSON.stringify(a)).not.toMatch(/Beta/);
    const q = async (orgId: string, text: string) =>
      (await service.list({ orgId }, { ...P1, q: text })).items.map((e) => e.target);
    expect(await q("org-a", "jira")).toEqual(["conn-a"]);
    expect(await q("org-a", "beta")).toEqual([]);
    expect(await q("org-b", "jira")).toEqual(["conn-b"]);
    // a soft-deleted connector keeps its name and reads as deleted
    await sql`UPDATE capybara.connectors SET deleted_at = now() WHERE id = 'conn-a'`.execute(raw);
    const again = await service.list({ orgId: "org-a" }, { ...P1, q: "conn-a" });
    expect(again.items).toEqual([
      expect.objectContaining({ targetLabel: "Alpha Jira", targetDeleted: true }),
    ]);
  });

  it("q matches names of several kinds at once, every match, stable across pages", async () => {
    await db()
      .insertInto("accounts")
      .values([
        { id: "acc-admin", display_name: "Ada", email: null },
        { id: "acc-m", display_name: "Mira Atlas", email: null },
      ])
      .execute();
    await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('org-a', 'org-a', 'Alpha')`.execute(
      raw,
    );
    // 30 connectors named "Atlas <i>", each audited twice; a member and an extension named so too
    await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, created_by)
      SELECT 'conn-' || i, 'org-a', 'c' || i, 'Atlas ' || i, 'mcp', 'acc-admin'
      FROM generate_series(1, 30) i`.execute(raw);
    await sql`INSERT INTO capybara.audit_events (org_id, action, target)
      SELECT 'org-a', a, 'conn-' || i FROM generate_series(1, 30) i,
        unnest(ARRAY['connector.created', 'connector.updated']) a`.execute(raw);
    await audit(db(), { orgId: "org-a", action: "org.member.added", target: "acc-m" });
    await audit(db(), { orgId: "org-a", action: "extension.enabled", target: "atlas-sync" });
    // noise: other names, and an unknown kind whose target contains the term
    await audit(db(), { orgId: "org-a", action: "connector.created", target: "conn-x" });
    await audit(db(), { orgId: "org-a", action: "tool.called", target: "atlas-tool" });
    const first = await service.list({ orgId: "org-a" }, { page: 1, size: 20, q: "atlas" });
    expect(first).toMatchObject({ total: 62, totalCapped: false });
    const seen = [...first.items];
    for (let page = 2; page <= 4; page++) {
      const p = await service.list(
        { orgId: "org-a" },
        { page, size: 20, q: "atlas", asOf: first.asOf },
      );
      expect(p.total).toBe(62);
      seen.push(...p.items);
    }
    expect(seen).toHaveLength(62);
    expect(new Set(seen.map((e) => e.id)).size).toBe(62);
    expect(seen.map((e) => e.target)).toEqual(
      expect.arrayContaining(["acc-m", "atlas-sync", "conn-1", "conn-30"]),
    );
    expect(seen.map((e) => e.target)).not.toContain("conn-x");
    expect(seen.map((e) => e.target)).not.toContain("atlas-tool");
    // the same order as reading everything at once
    const all = await service.list({ orgId: "org-a" }, { page: 1, size: 100, q: "atlas" });
    expect(seen.map((e) => e.id)).toEqual(all.items.map((e) => e.id));
  });

  it("labels catalog items an org may see: the platform's, its own and shared ones", async () => {
    const platformItem = "00000000-0000-4000-8000-000000000001";
    const shared = "00000000-0000-4000-8000-000000000002";
    const privateItem = "00000000-0000-4000-8000-000000000003";
    await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('org-b', 'org-b', 'Beta')`.execute(
      raw,
    );
    for (const [id, name, owner, shareable] of [
      [platformItem, "plat-plugin", null, false],
      [shared, "shared-plugin", "org-b", true],
      [privateItem, "private-plugin", "org-b", false],
    ] as const) {
      await sql`INSERT INTO capybara.catalog_items
        (id, name, package_name, publisher, description, latest_version, owner_org_id, shareable)
        VALUES (${id}, ${name}, ${name}, 'acme', 'd', '1.0.0', ${owner}, ${shareable})`.execute(
        raw,
      );
    }
    for (const id of [platformItem, shared, privateItem]) {
      await audit(db(), { orgId: "org-a", action: "catalog.scope_changed", target: id });
    }
    // an uninstall's install row is gone: the label comes from the event's plugin (detail.itemId)
    await audit(db(), {
      orgId: "org-a",
      action: "plugin.org_uninstalled",
      target: "00000000-0000-4000-8000-0000000000ff",
      detail: { itemId: shared },
    });
    const page = await service.list({ orgId: "org-a" }, P1);
    const by = (target: string, action = "catalog.scope_changed") =>
      page.items.find((e) => e.target === target && e.action === action);
    expect(by(platformItem)).toMatchObject({ targetLabel: "plat-plugin", targetDeleted: false });
    expect(by(shared)).toMatchObject({ targetLabel: "shared-plugin", targetDeleted: false });
    expect(by(privateItem)).toMatchObject({ targetLabel: null, targetDeleted: true });
    expect(page.items.find((e) => e.action === "plugin.org_uninstalled")).toMatchObject({
      targetLabel: "shared-plugin",
      targetDeleted: false,
    });
    const q = async (text: string) =>
      (await service.list({ orgId: "org-a" }, { ...P1, q: text })).items.map((e) => e.action);
    expect(await q("shared-plugin")).toEqual(["plugin.org_uninstalled", "catalog.scope_changed"]);
    expect(await q("private-plugin")).toEqual([]);
  });

  it("reads through the partial index audit_events_org_id_idx", async () => {
    await seedOrgs();
    await bulk(4_096, "org-2");
    const asOf = await analyzeAuditFixture();
    const plan = await explain(sql`SELECT id FROM capybara.audit_events
        WHERE org_id = ${"org-1"} AND id <= ${asOf} ORDER BY id DESC LIMIT 20`);
    expect(plan).toContain("audit_events_org_id_idx");
  });

  it("filters by actor through audit_events_actor_idx, by time through an (org_id, at) index", async () => {
    await seedOrgs();
    // Make the actor selective within both the org and platform logs.
    await bulk(4_096, "org-1");
    await bulk(4_096);
    await analyzeAuditFixture();
    const actor = await explain(sql`SELECT id FROM capybara.audit_events
        WHERE org_id = ${"org-1"} AND actor_account_id = ${"acc-admin"} ORDER BY id DESC LIMIT 20`);
    expect(actor).toContain("audit_events_actor_idx");
    const platformActor = await explain(sql`SELECT id FROM capybara.audit_events
        WHERE org_id IS NULL AND actor_account_id = ${"acc-admin"} ORDER BY id DESC LIMIT 20`);
    expect(platformActor).toContain("audit_events_actor_idx");
    const time = await explain(sql`SELECT id FROM capybara.audit_events
        WHERE org_id IS NULL AND at >= ${"2026-01-01T00:00:00Z"} ORDER BY at DESC LIMIT 20`);
    // audit_events_org_at_idx and retention_audit (0217) both lead with (org_id, at): either serves
    expect(time).toMatch(/audit_events_org_at_idx|retention_audit/);
    expect(time).not.toContain("Seq Scan");
  });
});

describe("AuditLogService.actors", () => {
  it("lists the accounts and tokens that acted in the scope, by name", async () => {
    await db()
      .insertInto("accounts")
      .values([
        { id: "acc-z", display_name: "Zed", email: "z@example.com" },
        { id: "acc-a", display_name: "Ann", email: "a@example.com" },
      ])
      .execute();
    await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('org-1', 'org-1', 'One')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.api_tokens (id, kind, account_id, org_id, role, name, token_hash, created_by)
      VALUES ('svc-1', 'service', NULL, 'org-1', 'admin', 'ci', 'h1', 'acc-a'),
             ('pat-1', 'personal', 'acc-z', NULL, NULL, 'laptop', 'h2', 'acc-z')`.execute(raw);
    await audit(db(), { actorAccountId: "acc-z", orgId: "org-1", action: "a.b" });
    await audit(db(), { actorAccountId: "acc-a", orgId: "org-1", action: "a.b" });
    await audit(db(), { actorAccountId: "acc-a", orgId: "org-1", action: "a.c" });
    await audit(db(), { actorAccountId: "acc-gone", orgId: "org-1", action: "a.b" });
    await audit(db(), { actorTokenId: "svc-1", orgId: "org-1", action: "a.b" });
    await audit(db(), { actorAccountId: "acc-x", orgId: "org-2", action: "a.b" });
    await audit(db(), { actorAccountId: "acc-z", actorTokenId: "pat-1", action: "p.q" });
    expect(await service.actors({ orgId: "org-1" })).toEqual({
      accounts: [
        { id: "acc-a", name: "Ann", email: "a@example.com", avatarUrl: null },
        { id: "acc-z", name: "Zed", email: "z@example.com", avatarUrl: null },
        { id: "acc-gone", name: null, email: null, avatarUrl: null },
      ],
      tokens: [{ id: "svc-1", name: "ci", accountId: null }],
      truncated: false,
    });
    expect(await service.actors(PLATFORM)).toEqual({
      accounts: [{ id: "acc-z", name: "Zed", email: "z@example.com", avatarUrl: null }],
      tokens: [{ id: "pat-1", name: "laptop", accountId: "acc-z" }],
      truncated: false,
    });
    expect(await service.actors({ orgId: "org-none" })).toEqual({
      accounts: [],
      tokens: [],
      truncated: false,
    });
  });

  it("stops at 200 accounts", async () => {
    await sql`INSERT INTO capybara.audit_events (org_id, actor_account_id, action)
      SELECT 'org-1', 'acc-' || lpad(i::text, 4, '0'), 'a.b' FROM generate_series(1, 205) i`.execute(
      raw,
    );
    const r = await service.actors({ orgId: "org-1" });
    expect(r.accounts).toHaveLength(200);
    expect(r.truncated).toBe(true);
  });
});

describe("auditTargetKind", () => {
  it("maps actions to the kind of object their target names", () => {
    expect(auditTargetKind("org.member.added")).toBe("account");
    expect(auditTargetKind("org.updated")).toBe("org");
    expect(auditTargetKind("org.invitation.created")).toBeNull();
    expect(auditTargetKind("agent.created")).toBe("agent");
    expect(auditTargetKind("agent_template.created")).toBe("agent_template");
    expect(auditTargetKind("catalog.request_decided")).toBeNull();
    expect(auditTargetKind("plugin.org_installed")).toBe("plugin_install");
    expect(auditTargetKind("extension.enabled")).toBe("extension");
    expect(auditTargetKind("extension_point.default_set")).toBeNull();
    expect(auditTargetKind("tool.called")).toBeNull();
  });
});

describe("orphan candidate markers", () => {
  it("shows the kernel's keyed E2B marker, a Docker allocation id, and none without markers", async () => {
    const { E2bMarkerSet } = await import("../../src/sandbox/e2b-markers.js");
    const set = new E2bMarkerSet(Buffer.alloc(32, 3));
    const [e2b, docker] = [crypto.randomUUID(), crypto.randomUUID()];
    await sql`DELETE FROM capybara.device_orphan_expiry`.execute(raw);
    await sql`INSERT INTO capybara.device_orphan_expiry (orphan_id, abandoned_at)
      VALUES (gen_random_uuid(),now()-interval '1 hour'),(gen_random_uuid(),now()-interval '2 hours'),
      (gen_random_uuid(),now()-interval '3 hours')`.execute(raw);
    await sql`WITH o AS (SELECT orphan_id, row_number() OVER (ORDER BY abandoned_at DESC) AS n FROM capybara.device_orphan_expiry)
      INSERT INTO capybara.device_orphan_records
      (orphan_id,allocation_id,cleanup_resource_id,reason,provider,deployment_id,engine_id,instance_generation,resource_role,created_at)
      SELECT orphan_id,
        CASE n WHEN 1 THEN ${e2b}::uuid WHEN 2 THEN ${docker}::uuid END,
        CASE n WHEN 3 THEN 'sbresource' END,
        CASE n WHEN 3 THEN 'erasure_abandoned' ELSE 'key_revoked' END,
        CASE n WHEN 2 THEN 'device-docker' ELSE 'device-e2b' END,
        gen_random_uuid(),gen_random_uuid(),
        CASE WHEN n < 3 THEN gen_random_uuid() END,
        CASE WHEN n < 3 THEN 'instance' END,
        CASE WHEN n < 3 THEN now() END
      FROM o`.execute(raw);
    const marked = new AuditLogService(handlesFor(raw).db, { maybeMarkers: async () => set });
    const markers = async (s: AuditLogService) =>
      (await s.orphanCandidates(1)).items.map((i) => i.marker);
    expect(await markers(marked)).toEqual([set.sandbox(e2b), docker, null]);
    expect(await markers(service)).toEqual([null, docker, null]);
  });
});
