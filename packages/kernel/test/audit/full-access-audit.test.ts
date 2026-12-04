import { createHash } from "node:crypto";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogService } from "../../src/admin/audit-log.service.js";
import { BROWSER_KILLED_ACTION, orgDetail } from "../../src/audit/full-access.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  type ExecutionRealm,
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionGrant,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { audit } from "../../src/identity/audit.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles } from "../helpers/database.js";

/**
 * Full-access audit in the affected orgs (plan task 1.4c). A full-access event is written once to
 * the deployment audit and copied into each org it affects, in the same transaction: an org sees
 * exactly the events that affect it, never another org's, and its copy carries an allowlisted
 * detail with no secret, session material, payload or free-text reason.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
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
  audit(kernelDb(raw), {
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
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 4);
  handles = databaseHandles(raw, createLogger("error"));
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost);
  logs = new AuditLogService(handles.db);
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
      (await logs.list({ orgId }, { page: 1, size: 100 })).items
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
    const grant = await record(revision("fa-events"), { server: ["permissions.secrets"] });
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
        { ...base, realms: grant.realms, keys: ["permissions.secrets"], state: "revoked" },
      ],
      ["extension.full_access_continued", { ...base, realms: grant.realms, continuedFrom: base }],
      [
        "extension.full_access_retired",
        { ...base, realm: "server", forcingKey: "host.no-isolation", realmRetired: true },
      ],
      [BROWSER_KILLED_ACTION, base],
    ] as const) {
      await audit(kernelDb(raw), {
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
    await audit(kernelDb(raw), {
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
        await audit(trx, {
          action: "extension.revision_granted",
          target: "fa-rollback",
          detail: {
            plugin: "fa-rollback",
            version: grant.revision.version,
            sha512: grant.revision.sha512,
            generation: grant.generation,
            realms: grant.realms,
          },
        });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await rowsOf("extension.revision_granted", "fa-rollback")).toEqual([]);
  });
});

describe("enablement of an optional full-access plugin", () => {
  const install = async (plugin: string, required: boolean) => {
    const rev = revision(plugin);
    const sha256 = createHash("sha256").update(plugin).digest("hex");
    await sql`INSERT INTO capybara.extension_packages
        (sha256, name, package_name, version, size, section, blob_store, source, source_ref, sha512)
      VALUES (${sha256}, ${plugin}, ${`@fixture/${plugin}`}, ${rev.version}, 1, '{}', 'pg', 'file',
        'fixture', ${rev.sha512})`.execute(raw);
    await sql`INSERT INTO capybara.extension_installs (name, sha256, version, source, required)
      VALUES (${plugin}, ${sha256}, ${rev.version}, 'file', ${required})`.execute(raw);
    return rev;
  };
  const switched = (orgId: string, plugin: string, to: boolean) =>
    audit(kernelDb(raw), {
      actorAccountId: "admin",
      orgId,
      action: "component.org_switched",
      target: plugin,
      detail: { kind: "extension", name: plugin, plugin, from: !to, to },
    });

  it("an org turning on a full-access plugin writes the disclosure in that org and the deployment", async () => {
    const rev = await install("fa-optional", false);
    const grant = await record(rev, { server: ["host.no-isolation"] });
    await switched("org-a", "fa-optional", true);
    const rows = await rowsOf("extension.full_access_enabled", "fa-optional");
    expect(rows.map((r) => r.org_id)).toEqual(["org-a", null]);
    expect(rows.find((r) => r.org_id === null)?.detail).toMatchObject({
      orgId: "org-a",
      generation: grant.generation,
      realms: { server: ["host.no-isolation"] },
    });
    expect(rows.find((r) => r.org_id === "org-a")?.detail).toMatchObject({
      via: "org",
      plugin: "fa-optional",
    });
    // no other org sees it
    const b = await logs.list({ orgId: "org-b" }, { page: 1, size: 100 });
    expect(b.items.some((e) => e.action === "extension.full_access_enabled")).toBe(false);
  });

  it("turning it off, a plugin without full access or a required one writes nothing", async () => {
    await switched("org-b", "fa-optional", false);
    const plain = await install("plain-optional", false);
    await record(plain, {});
    await switched("org-b", "plain-optional", true);
    const required = await install("fa-required", true);
    await record(required, { server: ["host.no-isolation"] });
    await switched("org-b", "fa-required", true);
    const enabled = await kernelDb(raw)
      .selectFrom("audit_events")
      .select(["org_id", "target"])
      .where("action", "=", "extension.full_access_enabled")
      .execute();
    expect(enabled.filter((r) => r.org_id === "org-b")).toEqual([]);
    expect(enabled.map((r) => r.target)).not.toContain("plain-optional");
    expect(enabled.map((r) => r.target)).not.toContain("fa-required");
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
