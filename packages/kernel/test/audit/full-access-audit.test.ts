import { createHash } from "node:crypto";
import { prepareRlsTestDb, startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogService } from "../../src/admin/audit-log.service.js";
import { BROWSER_KILLED_ACTION, orgDetail } from "../../src/audit/full-access.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  type ExecutionRealm,
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionGrant,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { audit } from "../../src/identity/audit.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";

/**
 * Full-access audit in the affected orgs (plan task 1.4c). A full-access event is written once to
 * the deployment audit and copied into each org it affects, in the same transaction: an org sees
 * exactly the events that affect it, never another org's, and its copy carries an allowlisted
 * detail with no secret, session material, payload or free-text reason. The enablement disclosure
 * runs through the real install and switch in `catalog/plugin-install.test.ts`.
 *
 * The code under test runs as the runtime login (`capybara_runtime`, not the owner) with
 * `db.rls: enforce`, as production does; fixtures are seeded and inspected through the admin pool.
 */

let pgc: TestContainer;
/** The admin connection: seeds fixtures and reads every row, bypassing RLS. */
let raw: ReturnType<typeof createDb>;
/** The runtime login with RLS enforced: every write and read under test goes through it. */
let app: ReturnType<typeof createDb>;
let handles: ReturnType<typeof databaseHandles>;
let grants: ExtensionRevisionGrants;
let logs: AuditLogService;

const ORGS = ["org-a", "org-b", "org-c"] as const;

const revision = (plugin: string): RevisionIdentity => ({
  plugin,
  version: "1.0.0",
  sha512: createHash("sha512").update(plugin).digest("hex"),
});

const record = (
  rev: RevisionIdentity,
  realms: Partial<Record<ExecutionRealm, string[]>>,
  approvalScope: { mode: "all" } | { mode: "named"; orgs: string[] } = { mode: "all" },
) =>
  grants.record({
    revision: rev,
    purposes: [
      { key: "permissions.kv", zh: "缓存", en: "Caches" },
      ...(Object.keys(realms) as ExecutionRealm[]).map((realm) => ({
        key: fullAccessKey(realm),
        zh: "完全访问",
        en: "Full access",
      })),
    ],
    realms,
    reviewHash: `review-${rev.plugin}`,
    approvalScope,
    source: "review",
    publisher: { evidence: "pin_only" },
    approvedBy: "admin",
  });

/** The revision-grant audit an emit site writes (1.3a's shape). */
const granted = (grant: RevisionGrant, extra: Record<string, unknown> = {}) =>
  platformAudit({
    actorAccountId: "admin",
    action: "extension.revision_granted",
    target: grant.revision.plugin,
    detail: {
      plugin: grant.revision.plugin,
      version: grant.revision.version,
      sha512: grant.revision.sha512,
      generation: grant.generation,
      reviewHash: grant.reviewHash,
      realms: grant.realms,
      ...extra,
    },
  });

/** An audit write as a super admin's request makes it: in the platform scope, as the runtime login. */
const platformAudit = (e: Parameters<typeof audit>[1]) =>
  asPlatform("test: a super admin's write", () => audit(kernelDb(app), e));

const rowsOf = (action: string, plugin: string) =>
  kernelDb(raw)
    .selectFrom("audit_events")
    .select(["id", "org_id", "detail", "actor_account_id"])
    .where("action", "=", action)
    .where("target", "=", plugin)
    .orderBy("org_id")
    .execute();

const switchOn = (orgId: string, plugin: string) =>
  sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
      VALUES ('extension', ${plugin}, ${orgId}, true)`.execute(raw);

beforeAll(async () => {
  pgc = await startTestPostgres();
  // migrates as the owner and provisions the runtime login; forced even when RLS is off locally
  const runtime = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pgc.url }),
    async () => {},
  );
  expect(runtime.rls).toBe("enforce");
  expect(new URL(runtime.url).username).toBe("capybara_runtime");
  raw = createDb(pgc.url, 4);
  app = createDb(runtime.url, 4, undefined, { rls: "enforce" });
  handles = databaseHandles(app, createLogger("error"));
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
  logs = new AuditLogService(handles.db, { maybeMarkers: async () => undefined });
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('admin', 'Admin')`.execute(
    raw,
  );
  for (const org of ORGS) {
    await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES (${org}, ${org}, ${org})`.execute(
      raw,
    );
  }
});

afterAll(async () => {
  await app?.destroy();
  await raw?.destroy();
  await pgc?.stop();
});

describe("full-access events in the affected orgs", () => {
  it("copies a full-access approval into the orgs where the plugin is on, and only those", async () => {
    await switchOn("org-a", "fa-all");
    const grant = await record(revision("fa-all"), { server: ["host.no-isolation"] });
    await granted(grant);
    const rows = await rowsOf("extension.revision_granted", "fa-all");
    expect(rows.map((r) => r.org_id)).toEqual(["org-a", null]);
    const deployment = rows.find((r) => r.org_id === null);
    const copy = rows.find((r) => r.org_id === "org-a");
    expect(copy?.detail).toMatchObject({
      via: "platform",
      deploymentEventId: String(deployment?.id),
      plugin: "fa-all",
      generation: grant.generation,
      realms: { server: ["host.no-isolation"] },
    });
    expect(copy?.actor_account_id).toBe("admin");
  });

  it("leaves an approval without full access in the deployment audit only", async () => {
    await switchOn("org-a", "plain");
    await granted(await record(revision("plain"), {}));
    expect((await rowsOf("extension.revision_granted", "plain")).map((r) => r.org_id)).toEqual([
      null,
    ]);
  });

  it("a platform-wide event with a named scope reaches only the named orgs", async () => {
    // on in org-a, but the grant names org-b and org-c: the grant's scope decides
    await switchOn("org-a", "fa-named");
    const grant = await record(
      revision("fa-named"),
      { browser: ["permissions.client"] },
      { mode: "named", orgs: ["org-b", "org-c"] },
    );
    await granted(grant);
    expect((await rowsOf("extension.revision_granted", "fa-named")).map((r) => r.org_id)).toEqual([
      "org-b",
      "org-c",
      null,
    ]);
  });

  it("an org's log shows exactly its own events, never another org's", async () => {
    const pageOf = async (orgId: string) =>
      (await withOrgScope(orgId, () => logs.list({ orgId }, { page: 1, size: 100 }))).items
        .filter((e) => e.target?.startsWith("fa-"))
        .map((e) => e.target)
        .sort();
    expect(await pageOf("org-a")).toEqual(["fa-all"]);
    expect(await pageOf("org-b")).toEqual(["fa-named"]);
    expect(await pageOf("org-c")).toEqual(["fa-named"]);
    // every copy is an org's own row: org-b's rows are exactly the events that affect it
    const rows = await kernelDb(raw)
      .selectFrom("audit_events")
      .select(["org_id", "target"])
      .where("target", "like", "fa-%")
      .where("org_id", "=", "org-b")
      .execute();
    expect(rows.map((r) => r.target)).toEqual(["fa-named"]);
  });

  it("copies revocation, continuity, retirement and browser kill, with redacted detail", async () => {
    await switchOn("org-b", "fa-events");
    const routeKey = "permissions.http.member:GET /probe";
    const grant = await record(revision("fa-events"), { server: [routeKey] });
    const base = {
      plugin: "fa-events",
      version: grant.revision.version,
      sha512: grant.revision.sha512,
      generation: grant.generation,
    };
    const leaky = {
      reason: "leaked token sk-live-123",
      token: "sk-live-123",
      secret: { value: "hunter2" },
      session: "sess-abc",
      payload: { body: "customer data" },
      reviewHash: "review:v1:abc",
      publisher: { repository: "https://github.com/x/y" },
    };
    for (const [action, detail] of [
      [
        "extension.grant_revoked",
        { ...base, realms: grant.realms, keys: [routeKey], state: "revoked" },
      ],
      ["extension.full_access_continued", { ...base, realms: grant.realms, continuedFrom: base }],
      [
        "extension.full_access_retired",
        { ...base, realm: "server", forcingKey: "host.no-isolation", realmRetired: true },
      ],
      [BROWSER_KILLED_ACTION, base],
    ] as const) {
      await platformAudit({
        actorAccountId: "admin",
        action,
        target: "fa-events",
        detail: { ...detail, ...leaky },
      });
      const rows = await rowsOf(action, "fa-events");
      expect(
        rows.map((r) => r.org_id),
        action,
      ).toEqual(["org-b", null]);
      const copy = JSON.stringify(rows.find((r) => r.org_id === "org-b")?.detail);
      for (const leaked of ["sk-live-123", "hunter2", "sess-abc", "customer data", "review:v1"]) {
        expect(copy, `${action} leaks ${leaked}`).not.toContain(leaked);
      }
      expect(copy).not.toContain("github.com");
    }
  });

  it("a revocation of a grant without full access stays in the deployment audit", async () => {
    await switchOn("org-a", "plain-revoked");
    await platformAudit({
      actorAccountId: "admin",
      action: "extension.grant_revoked",
      target: "plain-revoked",
      detail: { plugin: "plain-revoked", realms: {}, keys: ["permissions.kv"] },
    });
    expect((await rowsOf("extension.grant_revoked", "plain-revoked")).map((r) => r.org_id)).toEqual(
      [null],
    );
  });

  it("the copy and its deployment event roll back together", async () => {
    await switchOn("org-c", "fa-rollback");
    const grant = await record(revision("fa-rollback"), {
      device: ["permissions.deviceaccess.host:x"],
    });
    await expect(
      handles.db.db.transaction().execute(async (trx) => {
        await asPlatform("test: a super admin's write", () =>
          audit(trx, {
            action: "extension.revision_granted",
            target: "fa-rollback",
            detail: {
              plugin: "fa-rollback",
              version: grant.revision.version,
              sha512: grant.revision.sha512,
              generation: grant.generation,
              realms: grant.realms,
            },
          }),
        );
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await rowsOf("extension.revision_granted", "fa-rollback")).toEqual([]);
  });
});

describe("RLS: each copy is admitted for exactly its org", () => {
  it("writes every copy in its own org's scope, whatever scope the caller is in", async () => {
    // records the scope each audit row is inserted under (a trigger owned by the admin)
    await sql`CREATE TABLE IF NOT EXISTS capybara.test_audit_scopes
        (row_org text, scope text, scope_org text)`.execute(raw);
    await sql`CREATE OR REPLACE FUNCTION capybara.test_audit_scope() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = capybara AS $$
      BEGIN
        INSERT INTO capybara.test_audit_scopes VALUES (NEW.org_id,
          current_setting('capybara.scope', true), current_setting('capybara.org_id', true));
        RETURN NEW;
      END $$`.execute(raw);
    await sql`CREATE TRIGGER test_audit_scope BEFORE INSERT ON capybara.audit_events
        FOR EACH ROW EXECUTE FUNCTION capybara.test_audit_scope()`.execute(raw);
    try {
      const grant = await record(
        revision("fa-rls"),
        { server: ["host.no-isolation"] },
        { mode: "named", orgs: ["org-b", "org-c"] },
      );
      await sql`TRUNCATE capybara.test_audit_scopes`.execute(raw);
      // the event is raised from inside org-a's scope: the copies for org-b and org-c are still
      // admitted, each in its own scope (under org-a's scope rls_admits would refuse them)
      await withOrgScope("org-a", () =>
        audit(kernelDb(app), {
          action: "extension.revision_granted",
          target: "fa-rls",
          detail: {
            plugin: "fa-rls",
            version: grant.revision.version,
            sha512: grant.revision.sha512,
            generation: grant.generation,
            realms: grant.realms,
          },
        }),
      );
      const scopes = await sql<{ row_org: string | null; scope: string; scope_org: string }>`
        SELECT row_org, scope, scope_org FROM capybara.test_audit_scopes ORDER BY row_org`.execute(
        raw,
      );
      expect(scopes.rows).toEqual([
        { row_org: "org-b", scope: "org", scope_org: "org-b" },
        { row_org: "org-c", scope: "org", scope_org: "org-c" },
        { row_org: null, scope: "platform", scope_org: "" },
      ]);
    } finally {
      await sql`DROP TRIGGER IF EXISTS test_audit_scope ON capybara.audit_events`.execute(raw);
      await sql`DROP FUNCTION IF EXISTS capybara.test_audit_scope()`.execute(raw);
      await sql`DROP TABLE IF EXISTS capybara.test_audit_scopes`.execute(raw);
    }
  });

  it("an ordinary audit() keeps the caller's scope: org-a cannot audit into org-b", async () => {
    // only the registry's own copies switch scope; an enablement event is no exception
    for (const action of ["org.member.added", "component.org_switched", "plugin.org_installed"]) {
      await expect(
        withOrgScope("org-a", () =>
          audit(kernelDb(app), { orgId: "org-b", action, target: "fa-x", detail: {} }),
        ),
        action,
      ).rejects.toThrow(/row-level security/);
    }
  });

  it("the runtime login cannot write org-b's audit row in org-a's scope, nor read it", async () => {
    await expect(
      withOrgScope("org-a", () =>
        kernelDb(app)
          .insertInto("audit_events")
          .values({ org_id: "org-b", action: "extension.revision_granted", detail: "{}" })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    const seen = await withOrgScope("org-a", () =>
      kernelDb(app)
        .selectFrom("audit_events")
        .select("org_id")
        .where("target", "like", "fa-%")
        .execute(),
    );
    expect(new Set(seen.map((row) => row.org_id))).toEqual(new Set(["org-a"]));
  });
});

describe("orgDetail", () => {
  it("keeps only the allowlisted fields", () => {
    expect(
      orgDetail(
        {
          plugin: "p",
          version: "1.0.0",
          generation: 2,
          realms: { server: ["k"], evil: ["x"], browser: "not-a-list" },
          keys: ["permissions.kv"],
          reason: "free text",
          config: { apiKey: "secret" },
          continuedFrom: { plugin: "p", version: "0.9.0", sha512: "a", generation: 1, extra: "x" },
        },
        "42",
      ),
    ).toEqual({
      via: "platform",
      deploymentEventId: "42",
      plugin: "p",
      version: "1.0.0",
      generation: 2,
      realms: { server: ["k"] },
      keys: ["permissions.kv"],
      continuedFrom: { plugin: "p", version: "0.9.0", sha512: "a", generation: 1 },
    });
  });
});
