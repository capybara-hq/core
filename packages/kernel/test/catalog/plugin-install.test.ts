import { createHash, randomUUID } from "node:crypto";
import {
  type ConnectorTemplateSpec,
  connectorToolKey,
  type ExtensionManifest,
} from "@capybara-hq/plugin-sdk";
import { startFakeMcpServer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InstallFailure, PluginInstaller, planActions } from "../../src/catalog/plugin-install.js";
import { ApiError } from "../../src/errors.js";
import { enabledExtensionsQuery } from "../../src/extensions/enabled.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevisionGrants, fullAccessKey } from "../../src/extensions/revision-grants.js";
import { RevisionLeases } from "../../src/extensions/revocation-leases.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { runOutsideTransaction } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { SkillsService } from "../../src/skills/skills.service.js";
import { usableSkills } from "../../src/skills/usable.js";
import { ConnectorsService } from "../../src/tools/connectors.service.js";
import { type ConnectorAuth, Credentials } from "../../src/tools/credentials.js";
import { ToolDrift } from "../../src/tools/drift.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, waitFor } from "../helpers/runs.js";
import { SKILL_MD } from "../skills/zip.js";
import {
  auditActions,
  configureConnector,
  effectFailure,
  importPlugin,
  install,
  installConfigured,
  legacyCopies,
  MCP_TOKEN,
  type OrgEnv,
  resetOrgCatalog,
  seedPlugin,
  setPolicy,
  startOrgEnv,
  templateConnectors,
} from "./org-env.js";

let env: OrgEnv;

beforeAll(async () => {
  env = await startOrgEnv();
});

afterAll(async () => {
  await env?.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
  await env.db.deleteFrom("agent_versions").execute();
  await env.db.deleteFrom("agents").execute();
});

/** A connector as an org admin reads it (`GET …/connectors/:id`). */
async function connectorView(
  id: string,
): Promise<{ setup: string; tools: { name: string }[]; credential: unknown }> {
  const r = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors/${id}` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().connector;
}

/**
 * Makes the next template connector create fail as a failing connector step would (installs make
 * no outbound call, so a bad endpoint no longer fails them).
 */
function failNextConnectorCreate(): void {
  vi.spyOn(env.k.app.get(ConnectorsService), "createDeferredIn").mockRejectedValueOnce(
    new ApiError("connector.connect_failed", "Could not create the connector"),
  );
}

/**
 * The org's enabled extensions, `fake-connector` aside unless asked and `model-fake` always aside
 * (every test org has them on).
 */
async function enabledPlugins(withConnector = false): Promise<string[]> {
  const rows = await enabledExtensionsQuery(env.db, env.orgId).execute();
  return rows
    .map((r) => r.plugin)
    .filter((name) => name !== "model-fake" && (withConnector || name !== "fake-connector"))
    .sort();
}

const liveConnectors = () =>
  env.db.selectFrom("connectors").select("id").where("deleted_at", "is", null).execute();

/** The org item detail's connector templates as `[id, connected]` pairs. */
async function templateConnections(itemId: string): Promise<[string, boolean][]> {
  const d = await env.boss({
    method: "GET",
    url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}`,
  });
  expect(d.statusCode, d.body).toBe(200);
  return (d.json() as { templates: { id: string; connected: boolean }[] }).templates.map(
    (t) => [t.id, t.connected] as const,
  );
}
const liveSkills = () =>
  env.db.selectFrom("skills").select(["id", "name"]).where("deleted_at", "is", null).execute();
/** The org's usable skills as `<origin>:<name>` (phase 2: platform skills on in the org included). */
const usableNames = async () =>
  (await usableSkills(env.db, env.orgId)).map((s) => `${s.origin}:${s.name}`);

async function enable(plugin: string): Promise<void> {
  const r = await env.boss({
    method: "PUT",
    url: `/api/v1/orgs/${env.orgId}/extensions/${plugin}`,
    payload: { enabled: true },
  });
  expect(r.statusCode, r.body).toBe(200);
}

/** Installs `fake-connector` (its extension too) and returns the item and its connector id. */
async function installConnectorPlugin(): Promise<{ itemId: string; connectorId: string }> {
  const itemId = await seedPlugin(env, { name: "fake-connector", extension: true });
  await env.db
    .deleteFrom("component_org_switches")
    .where("kind", "=", "extension")
    .where("org_id", "=", env.orgId)
    .where("component_id", "=", "fake-connector")
    .execute();
  const r = await installConfigured(env.boss, env, itemId);
  expect(r.statusCode, r.body).toBe(201);
  const [conn] = await liveConnectors();
  return { itemId, connectorId: conn?.id as string };
}

/**
 * Leaves an agent on (it implicitly uses every connector), switches the plugin off and confirms
 * the preview: the connector is kept but switched off with the plugin, so the next install would
 * reuse it.
 */
async function switchOffKeepingConnector(itemId: string): Promise<void> {
  const agent = await env.boss({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "x",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "org",
    },
  });
  expect(agent.statusCode, agent.body).toBe(201);
  const preview = await env.boss({
    method: "PUT",
    url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
    payload: { enabled: false },
  });
  expect(preview.statusCode, preview.body).toBe(200);
  const done = await env.boss({
    method: "PUT",
    url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
    payload: { enabled: false, confirm: (preview.json() as { confirm: string }).confirm },
  });
  expect(done.statusCode, done.body).toBe(200);
  expect(await liveConnectors()).toHaveLength(1);
}

async function uninstallOf(
  installId: string,
): Promise<{ removed: unknown[]; kept: { kind: string; ref: string; reason: string }[] }> {
  const r = await env.boss({
    method: "DELETE",
    url: `/api/v1/orgs/${env.orgId}/plugin-installs/${installId}`,
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}

describe("org plugin install", () => {
  it("enables the plugin's extension, creates the template's connector (credential in secrets, default policies), records connector ownership; its skill is the platform's (no org row)", async () => {
    const appId = await seedPlugin(env, { name: "fake-tools-ui", extension: true });
    const r = await installConfigured(env.boss, env, appId);
    expect(r.statusCode, r.body).toBe(201);
    const installId = r.json().installed.pluginInstallId as string;
    expect(await enabledPlugins()).toEqual(["fake-tools-ui"]);
    const [c] = await env.db
      .selectFrom("connectors")
      .select(["id", "catalog_item_id", "catalog_version", "slug"])
      .where("deleted_at", "is", null)
      .execute();
    expect(c).toMatchObject({
      catalog_item_id: appId,
      catalog_version: "1.0.0",
      slug: "github",
    });
    const search = await env.db
      .selectFrom("connector_tools")
      .select(["default_policy", "policy_source"])
      .where("connector_id", "=", c?.id as string)
      .where("name", "=", "search")
      .executeTakeFirstOrThrow();
    expect(search).toEqual({ default_policy: "allow", policy_source: "template" });
    const secrets = await env.db.selectFrom("secrets").select("key").execute();
    expect(secrets.some((s) => s.key.includes(c?.id as string))).toBe(true);
    // phase 2: the plugin's skill is a platform component, on in the org while the plugin is
    expect(await liveSkills()).toEqual([]);
    expect(await usableNames()).toEqual(["platform:pdf-tools"]);
    const list = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs`,
    });
    const [view] = (
      list.json() as { installs: { id: string; status: string; components: unknown[] }[] }
    ).installs;
    expect(view).toMatchObject({ id: installId, status: "on" });
    expect(view?.components).toMatchObject([{ kind: "connector", ref: c?.id }]);
    expect(await auditActions(env)).toContain("plugin.org_installed");
    // 同一应用不能再装
    const again = await installConfigured(env.boss, env, appId);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("plugin.already_installed");
  });

  it("turns on content without creating an org effect ledger row", async () => {
    const itemId = await seedPlugin(env, {
      name: "only-content",
      templates: false,
      skills: ["memo"],
    });
    const result = await install(env.boss, env, itemId);
    expect(result.statusCode, result.body).toBe(201);
    expect(result.json()).toMatchObject({
      installed: { itemId, pluginInstallId: null },
      install: null,
    });
    expect(
      await env.db
        .selectFrom("plugin_installs")
        .select("id")
        .where("item_id", "=", itemId)
        .execute(),
    ).toEqual([]);
    expect(await liveSkills()).toEqual([]);
  });

  it("a connector setup failure retains bundle intent and records the failed install", async () => {
    await enable("fake-tools-ui");
    const appId = await seedPlugin(env, { name: "fake-dep-provider", extension: true });
    failNextConnectorCreate();
    const r = await install(env.boss, env, appId);
    expect(r.statusCode, r.body).toBe(502);
    expect(r.json().error.code).toBe("plugin.install_failed");
    expect(r.json().error.details[0]).toMatchObject({
      step: "connectors",
      code: "connector.connect_failed",
      rolledBack: true,
    });
    // The failed effect preserves the administrator's bundle choice for the next attempt.
    expect(await enabledPlugins()).toEqual(["fake-dep-provider", "fake-tools-ui"]);
    expect(await liveConnectors()).toHaveLength(0);
    expect(await liveSkills()).toHaveLength(0);
    const row = await env.db
      .selectFrom("plugin_installs")
      .select(["status", "error"])
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      status: "install_failed",
      error: { operation: "install", code: "connector.connect_failed" },
    });
    expect(await auditActions(env)).toContain("plugin.org_install_failed");
    const ok = await installConfigured(env.boss, env, appId);
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it("serves a synchronous extension-defined method from its admission while the lease confirms", async () => {
    const release = gate();
    const readOne = RevisionLeases.prototype.readOne;
    vi.spyOn(RevisionLeases.prototype, "readOne").mockImplementation(async function (
      this: RevisionLeases,
      key,
    ) {
      if (key.startsWith("rev:fake-dep-provider@")) await release.promise;
      return readOne.call(this, key);
    });
    try {
      const instance = await env.k.app.get(ExtensionHost).reload("fake-dep-provider");
      const counter = instance.provided.get("counter@1") as { ping(): string };
      expect(counter.ping()).toBe("pong from fake-dep-provider");
    } finally {
      release.open();
    }
  });

  it("seeds an installed extension with its package digest at activation and reload", async () => {
    const name = "installed-lease-counter";
    const bytes = await pluginTgz({
      manifest: { name },
      extension: {
        manifest: { provides: ["counter@1"] },
        entry: [
          'import { defineExtension } from "@capybara-hq/plugin-sdk";',
          `export default defineExtension({
            name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: ["counter@1"],
            setup(ctx) { ctx.provide("counter@1", { ping: () => "pong" }); }
          });`,
        ].join("\n"),
      },
    });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const release = gate();
    const readOne = RevisionLeases.prototype.readOne;
    const admissions = vi.spyOn(RevisionLeases.prototype, "open");
    vi.spyOn(RevisionLeases.prototype, "readOne").mockImplementation(async function (
      this: RevisionLeases,
      key,
    ) {
      if (key === sha256) await release.promise;
      return readOne.call(this, key);
    });
    try {
      await importPlugin(env, bytes);
      const host = env.k.app.get(ExtensionHost);
      const first = await waitFor(async () => host.current(name));
      const counter = first.provided.get("counter@1") as { ping(): string };
      expect(counter.ping()).toBe("pong");
      const reloaded = await host.reload(name);
      expect(reloaded).not.toBe(first);
      const reloadedCounter = reloaded.provided.get("counter@1") as { ping(): string };
      expect(reloadedCounter.ping()).toBe("pong");
      const installed = admissions.mock.calls.filter(([options]) => options.plugin === name);
      expect(installed).toHaveLength(2);
      for (const [options] of installed) {
        expect(options).toMatchObject({ sha256, admission: { key: sha256 } });
      }
    } finally {
      release.open();
    }
  });

  it("waits for the new provider lease and lists connector tools on the first attempt", async () => {
    const itemId = await seedPlugin(env, { name: "connector-template" });
    const installed = await install(env.boss, env, itemId);
    expect(installed.statusCode, installed.body).toBe(201);
    const [connector] = await templateConnectors(env, { itemId });
    if (!connector) throw new Error("install did not create the template connector");

    const host = env.k.app.get(ExtensionHost);
    const previous = host.current("fake-connector");
    if (!previous) throw new Error("Expected the connector provider to be loaded");
    const leases = host["revisionLeases"];
    const reader = leases["options"];
    const read = reader.read;
    const release = gate();
    const readingGrant = gate();
    // Both individual confirmations and epoch-wide revalidations use this reader.
    vi.spyOn(reader, "read").mockImplementation(async (keys) => {
      if (keys.includes(previous.revisionKey)) {
        readingGrant.open();
        await release.promise;
      }
      return read(keys);
    });

    type Listing = ReturnType<ConnectorsService["listToolsForJob"]>;
    const listingStarted = gate();
    const service = env.k.app.get(ConnectorsService);
    const listTools = service.listToolsForJob.bind(service);
    let firstListing: Listing | undefined;
    vi.spyOn(service, "listToolsForJob").mockImplementation((data) => {
      const result = listTools(data);
      if (data.connectorId === connector.id && firstListing === undefined) {
        firstListing = result;
        listingStarted.open();
      }
      return result;
    });

    let epochRefresh: Promise<void> | undefined;
    try {
      const instance = await host.reload("fake-connector");
      expect(instance).not.toBe(previous);
      const lease = instance["permissionLease"];
      if (!lease) throw new Error("Expected a lease on the reloaded connector provider");
      const providerKey = "provides:connector@1";
      const awaitingGrant = gate();
      const check = lease.check.bind(lease);
      vi.spyOn(lease, "check").mockImplementation((key) => {
        const decision = check(key);
        if (key === providerKey && typeof decision !== "boolean") awaitingGrant.open();
        return decision;
      });

      // Exercise the batch path that used to bypass the gate on the initial confirmation.
      epochRefresh = leases.epochChanged();
      await configureConnector(env, connector.id, { tools: false });
      await listingStarted.promise;
      const result = firstListing;
      if (!result) throw new Error("Expected the first connector listing");
      await Promise.race([
        Promise.all([readingGrant.promise, awaitingGrant.promise]),
        result.then((status) => {
          throw new Error(`Connector listing finished (${status}) before waiting for its grant`);
        }),
      ]);
      expect(lease.confirmedAllows(providerKey)).toBe(false);

      release.open();
      await expect(result).resolves.toBe("listed");
      expect(await connectorView(connector.id)).toMatchObject({
        tools: expect.arrayContaining([expect.objectContaining({ name: "search" })]),
      });
    } finally {
      release.open();
      await Promise.allSettled([epochRefresh, firstListing]);
    }
  });

  it("the extension's switch never runs the install saga: once its plugin is uninstalled, switching on is extension.plugin_not_installed", async () => {
    const { itemId } = await installConnectorPlugin();
    // the extension comes from this one plugin: its switch needs the plugin installed
    await env.db
      .insertInto("extension_catalog_sources")
      .values({ plugin: "fake-connector", item_id: itemId })
      .onConflict((oc) => oc.doNothing())
      .onConflict((oc) => oc.doNothing())
      .execute();
    const url = `/api/v1/orgs/${env.orgId}/extensions/fake-connector`;
    const installer = env.k.app.get(PluginInstaller);
    const saga = vi.spyOn(installer, "install");
    try {
      // installed: off and on write the extension only
      expect((await env.boss({ method: "PUT", url, payload: { enabled: false } })).statusCode).toBe(
        200,
      );
      expect((await env.boss({ method: "PUT", url, payload: { enabled: true } })).statusCode).toBe(
        200,
      );
      const { id } = await env.db
        .selectFrom("plugin_installs")
        .select("id")
        .executeTakeFirstOrThrow();
      const del = await env.boss({
        method: "DELETE",
        url: `/api/v1/orgs/${env.orgId}/plugin-installs/${id}`,
      });
      expect(del.statusCode, del.body).toBe(200);
      const r = await env.boss({ method: "PUT", url, payload: { enabled: true } });
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json().error.code).toBe("extension.plugin_not_installed");
      expect(saga).not.toHaveBeenCalled();
      expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toEqual([]);
    } finally {
      saga.mockRestore();
    }
  });

  it("members cannot install a plugin; uninstalling a missing install is 404", async () => {
    const appId = await seedPlugin(env);
    expect((await installConfigured(env.mem, env, appId)).statusCode).toBe(403);
    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs/00000000-0000-4000-8000-000000000000`,
    });
    expect(del.statusCode).toBe(404);
    expect(del.json().error.code).toBe("plugin.install_not_found");
  });
});

describe("full-access disclosure on enablement (plan task 1.4c)", () => {
  /**
   * Gives `fake-tools-ui` an installed revision (a package row and an install record of the seeded
   * item) with a live grant conferring server full access; returns the cleanup.
   */
  async function withFullAccessRevision(itemId: string): Promise<() => Promise<void>> {
    const sha256 = "f".repeat(64);
    const sha512 = "e".repeat(128);
    await sql`INSERT INTO capybara.extension_packages
        (sha256, name, package_name, version, size, section, blob_store, source, source_ref, sha512)
      VALUES (${sha256}, 'fake-tools-ui', '@fixture/fake-tools-ui', '1.0.0', 1, '{}', 'pg', 'file',
        'fixture', ${sha512})`.execute(env.db);
    await sql`INSERT INTO capybara.extension_installs
        (name, sha256, version, source, required, catalog_item_id)
      VALUES ('fake-tools-ui', ${sha256}, '1.0.0', 'catalog', false, ${itemId})`.execute(env.db);
    await env.k.app.get(ExtensionRevisionGrants).record({
      revision: { plugin: "fake-tools-ui", version: "1.0.0", sha512 },
      purposes: [
        { key: fullAccessKey("server"), zh: "在内核进程中运行", en: "Runs in the kernel process" },
      ],
      realms: { server: ["host.no-isolation"] },
      reviewHash: "review-fake-tools-ui",
      approvalScope: { mode: "all" },
      source: "review",
      publisher: { evidence: "pin_only" },
      approvedBy: env.rootId,
    });
    return async () => {
      await env.db.deleteFrom("extension_installs").where("name", "=", "fake-tools-ui").execute();
      await env.db.deleteFrom("extension_packages").where("sha256", "=", sha256).execute();
      await env.db
        .deleteFrom("extension_revision_grants")
        .where("plugin", "=", "fake-tools-ui")
        .execute();
    };
  }
  const disclosures = () =>
    env.db
      .selectFrom("audit_events")
      .select(["org_id", "detail", "actor_account_id"])
      .where("action", "=", "extension.full_access_enabled")
      .where("target", "=", "fake-tools-ui")
      .orderBy("id")
      .execute();

  it("an org install and the org's switch from off to on write it in the org and the deployment audit", async () => {
    const itemId = await seedPlugin(env, { name: "fake-tools-ui", extension: true });
    const cleanup = await withFullAccessRevision(itemId);
    try {
      await env.db
        .deleteFrom("audit_events")
        .where("action", "=", "extension.full_access_enabled")
        .execute();
      const r = await installConfigured(env.boss, env, itemId);
      expect(r.statusCode, r.body).toBe(201);
      let rows = await disclosures();
      expect(rows.map((row) => row.org_id).sort()).toEqual([env.orgId, null].sort());
      expect(rows.find((row) => row.org_id === null)?.detail).toMatchObject({
        orgId: env.orgId,
        via: "org",
        realms: { server: ["host.no-isolation"] },
      });
      expect(rows.find((row) => row.org_id === env.orgId)?.detail).toMatchObject({
        via: "org",
        plugin: "fake-tools-ui",
      });
      expect(rows.every((row) => row.actor_account_id === env.bossId)).toBe(true);

      // the org's switch: off writes nothing, back on writes the disclosure again
      for (const enabled of [false, true]) {
        const sw = await env.boss({
          method: "PUT",
          url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
          payload: { enabled },
        });
        expect(sw.statusCode, sw.body).toBe(200);
      }
      rows = await disclosures();
      expect(rows.filter((row) => row.org_id === env.orgId)).toHaveLength(2);
      expect(rows.filter((row) => row.org_id === null)).toHaveLength(2);

      // the org's audit log shows it to its admins only; a member without audit rights gets 403
      const url = `/api/v1/orgs/${env.orgId}/audit?action=extension.full_access_enabled`;
      const asAdmin = await env.boss({ method: "GET", url });
      expect(asAdmin.statusCode, asAdmin.body).toBe(200);
      const items = (asAdmin.json() as { items: { action: string; target: string }[] }).items;
      expect(items.map((item) => [item.action, item.target])).toEqual([
        ["extension.full_access_enabled", "fake-tools-ui"],
        ["extension.full_access_enabled", "fake-tools-ui"],
      ]);
      expect(JSON.stringify(asAdmin.json())).not.toContain("deploymentEventId");
      const asMember = await env.mem({ method: "GET", url });
      expect(asMember.statusCode, asMember.body).toBe(403);
    } finally {
      await cleanup();
    }
  });

  it("a plugin without full access writes no disclosure", async () => {
    const itemId = await seedPlugin(env, { name: "fake-tools-ui", extension: true });
    await env.db
      .deleteFrom("audit_events")
      .where("action", "=", "extension.full_access_enabled")
      .execute();
    const r = await installConfigured(env.boss, env, itemId);
    expect(r.statusCode, r.body).toBe(201);
    expect(await disclosures()).toEqual([]);
  });
});

describe("org plugin uninstall", () => {
  it("switch-off cuts extension access and retains the connector and its configuration", async () => {
    const a = await seedPlugin(env, { name: "fake-connector", extension: true });
    const b = await seedPlugin(env, { name: "notes", templates: false, skills: ["notes"] });
    // The install under test is what enables the connector extension here
    await env.db
      .deleteFrom("component_org_switches")
      .where("kind", "=", "extension")
      .where("org_id", "=", env.orgId)
      .where("component_id", "=", "fake-connector")
      .execute();
    const ra = await installConfigured(env.boss, env, a);
    expect(ra.statusCode, ra.body).toBe(201);
    const rb = await install(env.boss, env, b);
    expect(rb.statusCode, rb.body).toBe(201);
    const [conn] = await liveConnectors();
    const agent = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents`,
      payload: {
        definition: {
          name: "Helper",
          instructions: "x",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: onlyBuiltins([{ kind: "connector", connectorId: conn?.id, tools: "all" }]),
        },
        visibility: "org",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);

    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs/${ra.json().installed.pluginInstallId}`,
    });
    expect(del.statusCode, del.body).toBe(200);
    const report = del.json() as {
      removed: { kind: string; ref: string }[];
      kept: { kind: string; ref: string; reason: string }[];
    };
    // phase 2: skills are platform components; the plugin's goes off with it, nothing to remove
    expect(report.removed).toEqual([]);
    expect(report.kept).toEqual(
      expect.arrayContaining([
        { kind: "connector", ref: conn?.id, reason: "disabled_with_plugin" },
        { kind: "extension", ref: "fake-connector", reason: "used_by_connectors" },
      ]),
    );
    expect(report.kept).toHaveLength(2);
    expect(await enabledPlugins(true)).toEqual([]);
    expect(await usableNames()).toEqual(["platform:notes"]);
    // Kept, but switched off with its plugin: endpoint and credentials stay for the next switch-on
    expect(await liveConnectors()).toHaveLength(1);
    expect(
      await env.db
        .selectFrom("connectors")
        .select(["status", "disabled_by_plugin_id"])
        .where("id", "=", conn?.id as string)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "disabled", disabled_by_plugin_id: a });
    const audit = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "plugin.org_uninstalled")
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ removed: report.removed });
    const list = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs`,
    });
    expect((list.json() as { installs: unknown[] }).installs).toHaveLength(0);
  });

  it("switching the plugin back on reuses the connector an earlier switch-off disabled and switches it back on", async () => {
    const a = await seedPlugin(env, { name: "fake-connector", extension: true });
    await env.db
      .deleteFrom("component_org_switches")
      .where("kind", "=", "extension")
      .where("org_id", "=", env.orgId)
      .where("component_id", "=", "fake-connector")
      .execute();
    const ra = await installConfigured(env.boss, env, a);
    expect(ra.statusCode, ra.body).toBe(201);
    const [conn] = await liveConnectors();
    const cid = conn?.id as string;
    const connectorUrl = `/api/v1/orgs/${env.orgId}/connectors/${cid}`;
    const editedEndpoint = `${env.mcp.url}?reused=1`;
    const edit = await env.boss({
      method: "PATCH",
      url: connectorUrl,
      payload: { endpoint: { url: editedEndpoint } },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    // an agent that leaves the connector on keeps it through the switch-off
    const agent = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents`,
      payload: {
        definition: {
          name: "Helper",
          instructions: "x",
          model: { provider: "model-fake", model: "fake-1" },
        },
        visibility: "org",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);
    const preview = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${a}/switch`,
      payload: { enabled: false },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const done = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${a}/switch`,
      payload: { enabled: false, confirm: (preview.json() as { confirm: string }).confirm },
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(await liveConnectors()).toHaveLength(1);
    const statusOf = () =>
      env.db
        .selectFrom("connectors")
        .select(["status", "disabled_by_plugin_id"])
        .where("id", "=", conn?.id as string)
        .executeTakeFirstOrThrow();
    expect(await statusOf()).toEqual({ status: "disabled", disabled_by_plugin_id: a });
    const refusedEdit = await env.boss({
      method: "PATCH",
      url: connectorUrl,
      payload: { endpoint: { url: `${env.mcp.url}?reused=2` } },
    });
    expect(refusedEdit.statusCode, refusedEdit.body).toBe(400);
    expect(refusedEdit.json().error.code).toBe("validation_failed");
    // Model a connector whose edited endpoint was not listed before the plugin switched off.
    await env.db
      .updateTable("connectors")
      .set({ tools_synced_at: null })
      .where("id", "=", cid)
      .executeTakeFirstOrThrow();
    const outbox = vi.spyOn(env.k.app.get(OutboxService), "add");
    // switching back on: the disabled connector is taken back (not duplicated; its slug would
    // clash) and switched back on
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${a}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect((await liveConnectors()).map((c) => c.id)).toEqual([conn?.id]);
    expect(await statusOf()).toEqual({ status: "active", disabled_by_plugin_id: null });
    const retained = await env.db
      .selectFrom("connectors")
      .select("endpoint")
      .where("id", "=", cid)
      .executeTakeFirstOrThrow();
    expect(retained.endpoint).toMatchObject({ url: editedEndpoint });
    expect(outbox).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: expect.stringContaining(`${cid}-reactivated`) }),
    );
  });

  it("switching back on leaves a connector an org admin disabled by hand off", async () => {
    const { itemId, connectorId } = await installConnectorPlugin();
    const statusOf = () =>
      env.db
        .selectFrom("connectors")
        .select(["status", "disabled_by_plugin_id"])
        .where("id", "=", connectorId)
        .executeTakeFirstOrThrow();
    // The org's own disable before the switch-off: not the plugin's, and no marker is left on
    // the switch-off (a marker would let a later switch-on turn it back on)
    const off = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connectorId}`,
      payload: { status: "disabled" },
    });
    expect(off.statusCode, off.body).toBe(200);
    const preview = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const done = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false, confirm: (preview.json() as { confirm: string }).confirm },
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(await statusOf()).toEqual({ status: "disabled", disabled_by_plugin_id: null });
    // The install takes the connector back, but does not switch it back on
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect((await liveConnectors()).map((c) => c.id)).toEqual([connectorId]);
    expect(await statusOf()).toEqual({ status: "disabled", disabled_by_plugin_id: null });
  });

  it("switch-off switches off the connectors on the install's ledger and leaves one the organization made from the same template alone", async () => {
    const { itemId, connectorId } = await installConnectorPlugin();
    expect(await liveConnectors()).toHaveLength(1);
    // A second connector from the same template, made by the organization and not recorded on any
    // install: the ledger is what a switch-off may touch
    const tpl = await env.db
      .selectFrom("platform_connector_templates")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const own = randomUUID();
    await env.db
      .insertInto("connectors")
      .values({
        id: own,
        org_id: env.orgId,
        slug: "gh-own",
        name: "GitHub (own)",
        connector: "mcp",
        endpoint: JSON.stringify({ url: env.mcp.url }),
        auth: JSON.stringify({ type: "none" }),
        created_by: env.bossId,
        catalog_item_id: itemId,
        platform_template_id: tpl.id,
      })
      .execute();
    const preview = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const done = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false, confirm: (preview.json() as { confirm: string }).confirm },
    });
    expect(done.statusCode, done.body).toBe(200);
    const rows = await env.db
      .selectFrom("connectors")
      .select(["id", "status", "disabled_by_plugin_id"])
      .where("id", "in", [connectorId, own])
      .orderBy("id")
      .execute();
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: connectorId, status: "disabled", disabled_by_plugin_id: itemId },
        { id: own, status: "active", disabled_by_plugin_id: null },
      ]),
    );
  });

  it("the switch-off preview lists the plugin's connectors as disabled with it, not removed", async () => {
    const { itemId, connectorId } = await installConnectorPlugin();
    const r = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false },
    });
    expect(r.statusCode, r.body).toBe(200);
    const { preview } = r.json() as {
      preview: {
        components: { kind: string; ref: string; created: boolean }[];
        kept: { kind: string; ref: string; reason: string }[];
      };
    };
    expect(preview.components).toEqual(
      expect.arrayContaining([{ kind: "connector", ref: connectorId, created: true }]),
    );
    expect(preview.kept).toEqual(
      expect.arrayContaining([
        { kind: "connector", ref: connectorId, reason: "disabled_with_plugin" },
      ]),
    );
  });

  it("a connector switched off with its plugin offers no tools to agents", async () => {
    const { itemId, connectorId } = await installConnectorPlugin();
    const { slug } = await env.db
      .selectFrom("connectors")
      .select("slug")
      .where("id", "=", connectorId)
      .executeTakeFirstOrThrow();
    const preview = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const done = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false, confirm: (preview.json() as { confirm: string }).confirm },
    });
    expect(done.statusCode, done.body).toBe(200);
    const { tools, hidden } = await withOrgScope(env.orgId, () =>
      withOrgScope(env.orgId, () =>
        env.k.app.get(ToolRegistry).forAgent(env.orgId, { source: "web", disabledTools: [] }),
      ),
    );
    expect(tools.map((t) => t.key).filter((k) => k.startsWith(`mcp__${slug}__`))).toEqual([]);
    expect(hidden).toContainEqual({
      ref: connectorToolKey(slug, "*"),
      reason: `App ${slug} is disabled`,
    });
  });

  it("cleaning up a failed install still deletes the connector that install created", async () => {
    const { itemId } = await installConnectorPlugin();
    const row = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    // A failed install (its rollback did not finish): the cleanup is a rollback, not a switch-off
    await env.db
      .updateTable("plugin_installs")
      .set({ version: null, status: "install_failed", error: effectFailure("install") })
      .where("id", "=", row.id)
      .execute();
    const report = await uninstallOf(row.id);
    expect(report.removed).toEqual(
      expect.arrayContaining([{ kind: "connector", ref: expect.any(String) }]),
    );
    expect(await liveConnectors()).toHaveLength(0);
  });

  it("the item detail marks the template whose connector a switch-off kept (connected), and stops once that connector is deleted", async () => {
    const { itemId, connectorId } = await installConnectorPlugin();
    expect(await templateConnections(itemId)).toEqual([["gh", true]]);
    await switchOffKeepingConnector(itemId);
    // The kept connector is what the next install reuses: the wizard can skip the template's input
    expect(await templateConnections(itemId)).toEqual([["gh", true]]);
    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connectorId}`,
    });
    expect(del.statusCode, del.body).toBe(204);
    // Nothing is left to reuse: the next install creates a connector again
    expect(await templateConnections(itemId)).toEqual([["gh", false]]);
  });

  it("a reused connector deleted between plan and execute fails with catalog.connector_removed (not a silent install)", async () => {
    const { itemId, connectorId } = await installConnectorPlugin();
    await switchOffKeepingConnector(itemId);
    const installer = env.k.app.get(PluginInstaller);
    const plan = await withOrgScope(env.orgId, () =>
      installer.plan(env.orgId, env.bossId, itemId, "1.0.0", {}, "", undefined),
    );
    // The kept connector is reused, so the plan creates no connector for the template
    expect(plan.connectors.size).toBe(0);
    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connectorId}`,
    });
    expect(del.statusCode, del.body).toBe(204);
    const failure = await withOrgScope(env.orgId, () =>
      installer.execute(env.orgId, env.bossId, plan, {}, { actions: planActions(plan) }).then(
        () => undefined,
        (e: unknown) => e,
      ),
    );
    expect(failure).toBeInstanceOf(InstallFailure);
    expect((failure as InstallFailure).cause).toMatchObject({ code: "catalog.connector_removed" });
    expect(
      await env.db
        .selectFrom("plugin_installs")
        .select("id")
        .where("item_id", "=", itemId)
        .execute(),
    ).toEqual([]);
    expect(await liveConnectors()).toHaveLength(0);
  });

  it("cleaning up a failed install does not roll back twice: an extension re-enabled by hand stays", async () => {
    const appId = await seedPlugin(env, { name: "fake-tools-ui", extension: true, skills: [] });
    failNextConnectorCreate();
    const failed = await install(env.boss, env, appId);
    expect(failed.statusCode, failed.body).toBe(502);
    // 回滚成功的组件行已删掉
    const row = await env.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("item_id", "=", appId)
      .executeTakeFirstOrThrow();
    expect(
      await env.db
        .selectFrom("plugin_install_components")
        .select("ref")
        .where("install_id", "=", row.id)
        .execute(),
    ).toEqual([]);
    // 之后：管理员手动重新启用 fake-tools-ui
    await enable("fake-tools-ui");
    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs/${row.id}`,
    });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({ removed: [], kept: [] });
    expect(await enabledPlugins()).toEqual(["fake-tools-ui"]);
  });

  it("uninstalls a dependency's extension after the dependent's (reverse requires order); both were enabled dependencies first", async () => {
    await seedPlugin(env, { name: "dep-provider", extension: true, skills: [], templates: false });
    const p = await seedPlugin(env, {
      name: "dep-requirer",
      extension: true,
      skills: [],
      templates: false,
      dependencies: [{ name: "dep-provider", version: "^1.0.0" }],
    });
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(await enabledPlugins()).toEqual(["dep-provider", "dep-requirer"]);
    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs/${r.json().installed.pluginInstallId}`,
    });
    expect(del.statusCode, del.body).toBe(200);
    const removed = (del.json() as UninstallBody).removed;
    expect(removed.map((x) => `${x.kind}:${x.kind === "plugin" ? "dep" : x.ref}`)).toEqual([
      "extension:dep-requirer",
      "extension:dep-provider",
      "plugin:dep",
    ]);
    expect(await enabledPlugins()).toEqual([]);
    expect(await liveInstalls()).toEqual([]);
  });
});

describe("org plugin install: the template's connector extension is an implied dependency", () => {
  const offConnector = () =>
    env.db
      .deleteFrom("component_org_switches")
      .where("kind", "=", "extension")
      .where("org_id", "=", env.orgId)
      .where("component_id", "=", "fake-connector")
      .execute();

  it("switches the provider on first, records it as a dependency, and an uninstall hands it back", async () => {
    await offConnector();
    await seedPlugin(env, {
      name: "fake-connector",
      extension: true,
      skills: [],
      templates: false,
    });
    const p = await seedPlugin(env, { name: "bridge", skills: [] });
    const r = await installConfigured(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(await enabledPlugins(true)).toEqual(["fake-connector"]);
    expect(await liveConnectors()).toHaveLength(1);
    const comps = r.json().install.components as { kind: string; ref: string }[];
    expect(comps.map((c) => c.kind)).toContain("plugin");
    const del = await env.boss({
      method: "DELETE",
      url: `/api/v1/orgs/${env.orgId}/plugin-installs/${r.json().installed.pluginInstallId}`,
    });
    expect(del.statusCode, del.body).toBe(200);
    // The connector is retained, and the provider loses intent with its last root.
    expect(await enabledPlugins(true)).toEqual([]);
    expect(await liveConnectors()).toHaveLength(1);
    expect(await liveInstalls()).toEqual([]);
  });

  it("a provider hidden from the org (disabled) or missing from the catalog: a clear 4xx, nothing written", async () => {
    await offConnector();
    const p = await seedPlugin(env, { name: "bridge", skills: [] });
    const missing = await installConfigured(env.boss, env, p);
    expect(missing.statusCode, missing.body).toBe(409);
    expect(missing.json().error.code).toBe("connector.kind_unavailable");
    expect(missing.body).toContain("fake-connector");
    await seedPlugin(env, {
      name: "fake-connector",
      extension: true,
      skills: [],
      templates: false,
      policy: "disabled",
    });
    const banned = await installConfigured(env.boss, env, p);
    expect(banned.statusCode, banned.body).toBe(409);
    expect(banned.json().error.code).toBe("connector.kind_unavailable");
    expect(await liveInstalls()).toEqual([]);
    expect(await liveConnectors()).toHaveLength(0);
    expect(await enabledPlugins(true)).toEqual([]);
  });
});

describe("org plugin install: implied providers, scope and state", () => {
  const offConnector = () =>
    env.db
      .deleteFrom("component_org_switches")
      .where("kind", "=", "extension")
      .where("org_id", "=", env.orgId)
      .where("component_id", "=", "fake-connector")
      .execute();

  it("a named provider whose list excludes the org is not installed into it: 409, nothing written", async () => {
    await offConnector();
    const prov = await seedPlugin(env, {
      name: "fake-connector",
      extension: true,
      skills: [],
      templates: false,
    });
    await env.db
      .updateTable("catalog_items")
      .set({ scope: "named" })
      .where("id", "=", prov)
      .execute();
    const p = await seedPlugin(env, { name: "bridge", skills: [] });
    const r = await installConfigured(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("connector.kind_unavailable");
    expect(await liveInstalls()).toEqual([]);
    expect(await liveConnectors()).toHaveLength(0);
    expect(await enabledPlugins(true)).toEqual([]);
  });

  it("a provider that is installed but switched off in the org: refused saying so", async () => {
    await offConnector();
    const prov = await seedPlugin(env, {
      name: "fake-connector",
      extension: true,
      skills: [],
      templates: false,
    });
    const first = await install(env.boss, env, prov);
    expect(first.statusCode, first.body).toBe(201);
    const stop = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/fake-connector`,
      payload: { enabled: false },
    });
    expect(stop.statusCode, stop.body).toBe(200);
    const p = await seedPlugin(env, { name: "bridge", skills: [] });
    const r = await installConfigured(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("connector.kind_unavailable");
    expect(r.body).toContain("switched off");
    expect(await liveConnectors()).toHaveLength(0);
  });

  it("the item detail lists the implied provider among the dependencies", async () => {
    await offConnector();
    await seedPlugin(env, {
      name: "fake-connector",
      extension: true,
      skills: [],
      templates: false,
    });
    const p = await seedPlugin(env, { name: "bridge", skills: [] });
    const r = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog/${p}` });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().detail?.dependencies ?? r.json().dependencies).toEqual([
      { name: "fake-connector", range: "*", implied: true },
    ]);
  });
});

interface UninstallBody {
  removed: { kind: string; ref: string }[];
  kept: { kind: string; ref: string; reason: string }[];
}

const liveInstalls = async () =>
  (
    await env.db
      .selectFrom("plugin_installs as a")
      .innerJoin("catalog_items as i", "i.id", "a.item_id")
      .select(["i.name", "a.version", "a.status"])
      .orderBy("i.name")
      .execute()
  ).map((r) => `${r.name}@${r.version}:${r.status}`);

const uninstallId = async (id: string) => {
  const r = await env.boss({
    method: "DELETE",
    url: `/api/v1/orgs/${env.orgId}/plugin-installs/${id}`,
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as UninstallBody;
};

const installIdOf = async (name: string) =>
  (
    await env.db
      .selectFrom("plugin_installs as a")
      .innerJoin("catalog_items as i", "i.id", "a.item_id")
      .select("a.id")
      .where("i.name", "=", name)
      .executeTakeFirstOrThrow()
  ).id;

/** A plugin whose connector gives dependency tests a concrete setup effect. */
const skillsPlugin = (
  name: string,
  dependencies?: { name: string; version: string }[],
  o: { version?: string; addTo?: string; policy?: "allow" | "needs_approval" | "disabled" } = {},
) =>
  seedPlugin(env, {
    name,
    templates: { [name]: {} },
    skills: [`${name}-skill`],
    ...(dependencies !== undefined && { dependencies }),
    ...o,
  });

describe("org plugin install: skill name conflicts (spec §9.2)", () => {
  const line = (skill: string, source: string) =>
    `Skill "${skill}" already exists in this org (source: ${source}). Remove or rename it, then install again.`;
  const snapshot = async () => ({
    skills: await env.db
      .selectFrom("skills")
      .select(["id", "name", "current_version", "catalog_item_id", "deleted_at"])
      .orderBy("name")
      .execute(),
    versions: await env.db.selectFrom("skill_versions").select(["skill_id", "version"]).execute(),
    installs: await env.db.selectFrom("plugin_installs").select(["id", "status"]).execute(),
    components: await env.db.selectFrom("plugin_install_components").select("ref").execute(),
    connectors: await liveConnectors(),
    enabled: await enabledPlugins(),
  });
  const ownSkill = (name: string) => {
    const md = new TextEncoder().encode(SKILL_MD(name));
    return withOrgScope(env.orgId, () =>
      env.k.app.get(SkillsService).createVersionFromFiles(env.orgId, env.bossId, {
        name,
        description: "Mine.",
        files: [{ path: "SKILL.md", size: md.byteLength, sha256: "x".repeat(64), data: md }],
      }),
    );
  };

  it("the org's own skill: 409 plugin.skill_conflict with one line per skill, nothing written", async () => {
    await ownSkill("pdf-tools");
    await ownSkill("notes");
    const appId = await seedPlugin(env, {
      name: "fake-tools-ui",
      extension: true,
      skills: ["pdf-tools", "fresh", "notes"],
    });
    const before = await snapshot();
    const r = await installConfigured(env.boss, env, appId);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error).toEqual({
      code: "plugin.skill_conflict",
      message: [
        line("pdf-tools", "the org's own skill"),
        line("notes", "the org's own skill"),
      ].join("\n"),
      details: [
        { skill: "pdf-tools", source: { kind: "org" } },
        { skill: "notes", source: { kind: "org" } },
      ],
    });
    expect(await snapshot()).toEqual(before);
  });

  it("another plugin's skill: the message names that plugin and its version; a disabled item is refused by the preflight", async () => {
    const alpha = await seedPlugin(env, { name: "alpha", templates: false, skills: ["shared"] });
    expect((await install(env.boss, env, alpha)).statusCode).toBe(201);
    const beta = await seedPlugin(env, {
      name: "beta",
      templates: false,
      skills: ["shared"],
      version: "3.1.0",
    });
    const before = await snapshot();
    const r = await install(env.boss, env, beta);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.message).toBe(line("shared", 'plugin "alpha" 1.0.0'));
    expect(r.json().error.details).toEqual([
      { skill: "shared", source: { kind: "plugin", name: "alpha", version: "1.0.0" } },
    ]);
    // disabled: refused before the preflight
    await setPolicy(env, beta, "disabled");
    const off = await install(env.boss, env, beta);
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json().error.code).toBe("plugin.disabled");
    expect(await snapshot()).toEqual(before);
  });

  it("two plugins of one install tree bringing the same skill: refused naming the dependency", async () => {
    await seedPlugin(env, { name: "dep", templates: false, skills: ["shared"] });
    const top = await seedPlugin(env, {
      name: "top",
      templates: false,
      skills: ["shared"],
      dependencies: [{ name: "dep", version: "^1.0.0" }],
    });
    const before = await snapshot();
    const r = await install(env.boss, env, top);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.message).toBe(line("shared", 'plugin "dep" 1.0.0'));
    expect(await snapshot()).toEqual(before);
  });

  it("an org copy of the same item (kept from an earlier install) is no conflict; the reinstall writes no skill row", async () => {
    const appId = await seedPlugin(env, { name: "notes", templates: true, skills: ["notes"] });
    const first = await install(env.boss, env, appId);
    expect(first.statusCode, first.body).toBe(201);
    await legacyCopies(env, env.orgId, appId);
    const [skill] = await liveSkills();
    await uninstallOf(first.json().installed.pluginInstallId);
    const again = await install(env.boss, env, appId);
    expect(again.statusCode, again.body).toBe(201);
    expect((await liveSkills()).map((s) => s.id)).toEqual([skill?.id]);
    expect(again.json().install.components.map((entry: { kind: string }) => entry.kind)).toEqual([
      "connector",
    ]);
  });
});

describe("org plugin install: one kind per component", () => {
  it("a skills-only plugin turns its platform skill on in the org (no org row, no component)", async () => {
    const id = await seedPlugin(env, { name: "notes", templates: false, skills: ["notes-skill"] });
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    expect(await liveSkills()).toEqual([]);
    expect(await usableNames()).toEqual(["platform:notes-skill"]);
    expect(r.json()).toMatchObject({
      installed: { itemId: id, pluginInstallId: null },
      install: null,
    });
  });

  it("a templates-only plugin installs without input: its connector waits needs_config with no tools and no outbound call, configuring it lists the tools", async () => {
    const id = await seedPlugin(env, { name: "github", skills: [] });
    const before = env.mcp.requests.length;
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    const [c] = await templateConnectors(env, { itemId: id });
    expect(await connectorView(c?.id as string)).toMatchObject({
      setup: "needs_config",
      tools: [],
    });
    expect(env.mcp.requests.length).toBe(before);
    expect(r.json().install.components).toEqual([
      expect.objectContaining({ kind: "connector", ref: c?.id, created: true }),
    ]);
    await configureConnector(env, c?.id as string);
    const ready = await connectorView(c?.id as string);
    expect(ready.setup).toBe("ready");
    expect(ready.tools.map((t) => t.name).sort()).toEqual(["delete_all", "search"]);
    expect(await enabledPlugins()).toEqual([]);
  });

  it("the install body rejects a connectors field and an extension config", async () => {
    const id = await seedPlugin(env, { name: "github", skills: [] });
    for (const body of [{ connectors: {} }, { extensionConfig: {} }]) {
      const r = await install(env.boss, env, id, body);
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error.code).toBe("validation_failed");
    }
    const sw = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${id}/switch`,
      payload: { enabled: true, inputs: { connectors: {} } },
    });
    expect(sw.statusCode, sw.body).toBe(400);
    expect(await liveInstalls()).toEqual([]);
  });

  it("enabling a plugin creates every template connector; those needing an org credential or OAuth client are needs_config", async () => {
    const oauthClient = {
      type: "oauth_client",
      ownership: "org",
      tokenUrl: "https://auth.example.com/token",
    };
    const manualCode = {
      type: "oauth_code",
      ownership: "personal",
      discovery: "manual",
      authorizationUrl: "https://auth.example.com/authorize",
      tokenUrl: "https://auth.example.com/token",
      client: "manual",
    };
    const auths = {
      gmail: manualCode,
      drive: manualCode,
      calendar: manualCode,
      docs: manualCode,
      sheets: oauthClient,
      chat: oauthClient,
      admin: { type: "bearer", ownership: "org" },
    } as const;
    const id = await seedPlugin(env, {
      name: "google",
      skills: [],
      templates: Object.fromEntries(
        Object.entries(auths).map(([k, auth]) => [k, { auth }]),
      ) as Record<string, Partial<ConnectorTemplateSpec>>,
    });
    const before = env.mcp.requests.length;
    // enabled by the switch with no inputs at all
    const r = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${id}/switch`,
      payload: { enabled: true },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().item.state).toBe("on");
    const made = await templateConnectors(env, { itemId: id });
    expect(made.map((c) => c.templateId).sort()).toEqual(Object.keys(auths).sort());
    const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` });
    const setups = (list.json().connectors as { id: string; setup: string }[]).filter((c) =>
      made.some((m) => m.id === c.id),
    );
    expect(setups).toHaveLength(7);
    expect(setups.every((c) => c.setup === "needs_config")).toBe(true);
    expect(env.mcp.requests.length).toBe(before);
  });

  it("personal static and none-auth template connectors are ready; a none-auth one gets its tools after the commit", async () => {
    const open = await startFakeMcpServer({
      tools: [{ name: "lookup", description: "Look up", inputSchema: { type: "object" } }],
    });
    try {
      const id = await seedPlugin(env, {
        name: "github",
        skills: [],
        templates: {
          gh: { auth: { type: "bearer", ownership: "personal" } },
          open: { auth: { type: "none" }, endpoint: { url: open.url } },
        },
      });
      const r = await install(env.boss, env, id);
      expect(r.statusCode, r.body).toBe(201);
      const made = await templateConnectors(env, { itemId: id });
      const byTemplate = new Map(made.map((c) => [c.templateId, c.id]));
      // the installer's own credential is not asked for: members connect their own
      const personal = await connectorView(byTemplate.get("gh") as string);
      expect(personal).toMatchObject({ setup: "ready", tools: [] });
      const keys = await env.db.selectFrom("secrets").select("key").execute();
      expect(keys.filter((k) => k.key.includes(byTemplate.get("gh") as string))).toEqual([]);
      const none = await waitFor(async () => {
        const v = await connectorView(byTemplate.get("open") as string);
        return v.tools.length > 0 ? v : null;
      });
      expect(none.setup).toBe("ready");
      expect(none.tools.map((t) => t.name)).toEqual(["lookup"]);
    } finally {
      await open.stop();
    }
  });

  it("a dcr template connector is ready and connectable; its tools arrive after the first member connection", async () => {
    const id = await seedPlugin(env, {
      name: "jira",
      skills: [],
      templates: {
        jira: {
          auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
        },
      },
    });
    const before = env.mcp.requests.length;
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    const [c] = await templateConnectors(env, { itemId: id });
    expect(await connectorView(c?.id as string)).toMatchObject({ setup: "ready", tools: [] });
    // no registration and no listing at install: the client registers on the first connect
    expect(env.mcp.requests.length).toBe(before);
    expect(
      await withOrgScope(env.orgId, () =>
        env.k.app.get(Credentials).oauthClient(env.orgId, c?.id as string),
      ),
    ).toBeNull();
    // a member sees a personal connector to connect (the connect registers the client, R16)
    const member = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/connectors/${c?.id}`,
    });
    expect(member.statusCode, member.body).toBe(200);
    expect(member.json().connector).toMatchObject({
      setup: "ready",
      credential: { ownership: "personal", status: "missing" },
    });
  });

  it("a default-off template creates no connector at install; switching it on creates it without an outbound call, off and on again reuses it", async () => {
    const id = await seedPlugin(env, {
      name: "github",
      skills: [],
      templates: { gh: {}, extra: {} },
      defaultOff: ["extra"],
    });
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    expect((await templateConnectors(env, { itemId: id })).map((c) => c.templateId)).toEqual([
      "gh",
    ]);
    const extra = (
      await env.db
        .selectFrom("platform_connector_templates")
        .select("id")
        .where("catalog_item_id", "=", id)
        .where("template_id", "=", "extra")
        .executeTakeFirstOrThrow()
    ).id;
    const sw = (body: Record<string, unknown>) =>
      env.boss({
        method: "PUT",
        url: `/api/v1/orgs/${env.orgId}/components/connector_template/${extra}/switch`,
        payload: body,
      });
    const before = env.mcp.requests.length;
    const on = await sw({ enabled: true });
    expect(on.statusCode, on.body).toBe(200);
    const made = (await templateConnectors(env, { itemId: id })).filter(
      (c) => c.templateId === "extra",
    );
    expect(made).toHaveLength(1);
    expect(await connectorView(made[0]?.id as string)).toMatchObject({ setup: "needs_config" });
    expect(env.mcp.requests.length).toBe(before);
    // recorded on the install, so a switch-off of the plugin takes it along
    const ledger = await env.db
      .selectFrom("plugin_install_components")
      .select(["ref", "template_id", "created"])
      .where("kind", "=", "connector")
      .where("template_id", "=", "extra")
      .execute();
    expect(ledger).toEqual([{ ref: made[0]?.id, template_id: "extra", created: true }]);
    // off (confirming the preview) and on again: the same connector, no second one
    const pre = await sw({ enabled: false });
    expect(pre.statusCode, pre.body).toBe(200);
    const off = await sw({ enabled: false, confirm: pre.json().confirm });
    expect(off.statusCode, off.body).toBe(200);
    expect((await sw({ enabled: true })).statusCode).toBe(200);
    expect(
      (await templateConnectors(env, { itemId: id })).filter((c) => c.templateId === "extra"),
    ).toEqual(made);
  });

  it("switching a template on in an org without the plugin installed creates no connector", async () => {
    const id = await seedPlugin(env, {
      name: "github",
      skills: [],
      templates: { gh: {} },
      defaultOff: ["gh"],
    });
    const gh = (
      await env.db
        .selectFrom("platform_connector_templates")
        .select("id")
        .where("catalog_item_id", "=", id)
        .executeTakeFirstOrThrow()
    ).id;
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/components/connector_template/${gh}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect(await templateConnectors(env, { itemId: id })).toEqual([]);
  });

  it("an org connector holding the template's slug does not block the install: the connector takes the next free slug", async () => {
    const id = await seedPlugin(env, { name: "github", skills: [] });
    const own = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: {
        name: "GitHub",
        slug: "github",
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: MCP_TOKEN },
      },
    });
    expect(own.statusCode, own.body).toBe(201);
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    const [c] = await templateConnectors(env, { itemId: id });
    const row = await env.db
      .selectFrom("connectors")
      .select("slug")
      .where("id", "=", c?.id as string)
      .executeTakeFirstOrThrow();
    expect(row.slug).toBe("github_2");
  });

  it("a loaded extension named like the template's slug does not move it: connector and extension tools are separate key families", async () => {
    // the Slack plugin case: its extension `slack` and its connector template's default slug
    // `slack` are one name, while the tools are `mcp__slack__*` and `plugin__slack__*`
    const registry = env.k.app.get(ExtensionRegistry);
    const loaded = registry.manifests();
    const github = { ...(loaded[0] as ExtensionManifest), name: "github" };
    vi.spyOn(registry, "manifests").mockReturnValue([...loaded, github]);
    const id = await seedPlugin(env, { name: "crm", skills: [] });
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    const [c] = await templateConnectors(env, { itemId: id });
    const row = await env.db
      .selectFrom("connectors")
      .select("slug")
      .where("id", "=", c?.id as string)
      .executeTakeFirstOrThrow();
    expect(row.slug).toBe("github");
  });

  it("a template whose connector extension is not deployed: the org list says not_deployed, install refuses it", async () => {
    const id = await seedPlugin(env, { name: "ghosted", skills: [], templatePlugin: "ghost" });
    const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
    expect(
      (list.json().items as { id: string; notDeployed: boolean }[]).find((i) => i.id === id)
        ?.notDeployed,
    ).toBe(true);
    const r = await installConfigured(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("catalog.not_deployed");
    expect(await liveInstalls()).toEqual([]);
  });

  it("an extension-only plugin enables its extension without recording extension ownership", async () => {
    const id = await seedPlugin(env, {
      name: "fake-dep-provider",
      extension: true,
      skills: [],
      templates: false,
    });
    const r = await install(env.boss, env, id);
    expect(r.statusCode, r.body).toBe(201);
    expect(await enabledPlugins()).toEqual(["fake-dep-provider"]);
    expect(r.json().install.components).toEqual([]);
  });
});

describe("a template connector's editable endpoint after install", () => {
  const patch = (id: string, body: Record<string, unknown>, req = env.boss) =>
    req({ method: "PATCH", url: `/api/v1/orgs/${env.orgId}/connectors/${id}`, payload: body });
  const refreshes = async (id: string) =>
    (
      await env.db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "connector.tools_refreshed")
        .where("target", "=", id)
        .execute()
    ).length;

  it("an org admin changes an editable endpoint field: other paths and custom connectors are 400, the tools are listed again after the commit", async () => {
    const id = await seedPlugin(env, {
      name: "github",
      skills: [],
      templates: { gh: { endpoint: { url: `${env.mcp.url}?v=1` } } },
    });
    expect((await install(env.boss, env, id)).statusCode).toBe(201);
    const [c] = await templateConnectors(env, { itemId: id });
    const cid = c?.id as string;
    await configureConnector(env, cid);
    const listedBefore = await refreshes(cid);
    // a path the template does not let the org change
    const fixed = await patch(cid, { endpoint: { headers: { "X-Tenant": "evil" } } });
    expect(fixed.statusCode).toBe(400);
    expect(fixed.json().error.details[0].path).toBe("endpoint.headers.X-Tenant");
    // a member cannot
    expect((await patch(cid, { endpoint: { url: env.mcp.url } }, env.mem)).statusCode).toBe(403);
    // the listing waits for the commit: no request to the endpoint while the edit is written
    const svc = env.k.app.get(ConnectorsService);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const original = svc.listToolsForJob.bind(svc);
    const job = vi.spyOn(svc, "listToolsForJob").mockImplementation(async (d) => {
      await gate;
      return original(d);
    });
    const before = env.mcp.requests.length;
    const ok = await patch(cid, { endpoint: { url: `${env.mcp.url}?v=2` } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(env.mcp.requests.length).toBe(before);
    const row = await env.db
      .selectFrom("connectors")
      .select("endpoint")
      .where("id", "=", cid)
      .executeTakeFirstOrThrow();
    expect(row.endpoint).toMatchObject({ url: `${env.mcp.url}?v=2` });
    release();
    await waitFor(async () => (await refreshes(cid)) > listedBefore);
    expect(job).toHaveBeenCalled();
    // the audit names the changed paths only
    const updated = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "connector.updated")
      .where("target", "=", cid)
      .executeTakeFirstOrThrow();
    expect(updated.detail).toMatchObject({ endpoint: ["url"] });
    expect(JSON.stringify(updated.detail)).not.toContain("v=2");
    // a custom connector keeps its endpoint: 400
    const own = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: {
        name: "Mine",
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: MCP_TOKEN },
      },
    });
    expect(own.statusCode, own.body).toBe(201);
    const custom = await patch(own.json().connector.id, { endpoint: { url: env.mcp.url } });
    expect(custom.statusCode).toBe(400);
    expect(custom.json().error.details[0].path).toBe("endpoint");
  });

  it.each([
    ["manual", "conflict"],
    ["queued", "skipped"],
    ["scheduled", { status: "skipped", reason: "endpoint_changed" }],
  ] as const)(
    "discards the %s listing when its endpoint changes in flight",
    async (source, expected) => {
      const id = await seedPlugin(env, {
        name: "github",
        skills: [],
        templates: { gh: { endpoint: { url: `${env.mcp.url}?v=1` } } },
      });
      expect((await install(env.boss, env, id)).statusCode).toBe(201);
      const [c] = await templateConnectors(env, { itemId: id });
      const cid = c?.id as string;
      await configureConnector(env, cid);
      const listedBefore = await refreshes(cid);

      const drift = env.k.app.get(ToolDrift);
      const fetched = gate();
      const release = gate();
      const realList = drift.listTools.bind(drift);
      vi.spyOn(drift, "listTools").mockImplementationOnce(async (...args) => {
        const listed = await realList(...args);
        fetched.open();
        await release.promise;
        return listed;
      });
      const list = () => {
        switch (source) {
          case "manual":
            return env
              .boss({
                method: "POST",
                url: `/api/v1/orgs/${env.orgId}/connectors/${cid}/refresh`,
              })
              .then((r) => (r.statusCode === 409 ? r.json().error.code : r.statusCode));
          case "queued":
            return withOrgScope(env.orgId, () =>
              env.k.app
                .get(ConnectorsService)
                .listToolsForJob({ orgId: env.orgId, connectorId: cid }),
            );
          case "scheduled":
            return withOrgScope(env.orgId, () => drift.check(env.orgId, cid, "schedule"));
        }
      };
      const listing = list();
      const syncedAt = async () =>
        (
          await env.db
            .selectFrom("connectors")
            .select(sql<string>`tools_synced_at::text`.as("synced_at"))
            .where("id", "=", cid)
            .executeTakeFirstOrThrow()
        ).synced_at;
      let fresh: string;
      try {
        await Promise.race([fetched.promise, listing]);
        const change = await patch(cid, { endpoint: { url: `${env.mcp.url}?v=2` } });
        expect(change.statusCode, change.body).toBe(200);
        await waitFor(async () => (await refreshes(cid)) > listedBefore);
        fresh = await syncedAt();
      } finally {
        release.open();
        await listing;
      }
      expect(await listing).toEqual(expected);
      expect(await syncedAt()).toEqual(fresh);
    },
  );

  it.each(["org", "platform"] as const)(
    "re-lists the edited endpoint after a disabled connector is enabled through %s",
    async (actor) => {
      const id = await seedPlugin(env, {
        name: "github",
        skills: [],
        templates: { gh: { endpoint: { url: `${env.mcp.url}?v=1` } } },
      });
      expect((await install(env.boss, env, id)).statusCode).toBe(201);
      const [c] = await templateConnectors(env, { itemId: id });
      const cid = c?.id as string;
      await configureConnector(env, cid);
      const listedBefore = await refreshes(cid);
      expect((await patch(cid, { status: "disabled" })).statusCode).toBe(200);
      const job = vi.spyOn(env.k.app.get(ConnectorsService), "listToolsForJob");
      const edit = await patch(cid, { endpoint: { url: `${env.mcp.url}?v=2` } });
      expect(edit.statusCode, edit.body).toBe(200);
      await waitFor(async () => job.mock.results.some((r) => r.type === "return"));
      await Promise.all(job.mock.results.map((r) => r.value));
      expect(await refreshes(cid)).toBe(listedBefore);
      const setStatus = (status: "disabled" | "active") =>
        actor === "org"
          ? patch(cid, { status })
          : env.root({
              method: "PATCH",
              url: `/api/v1/admin/connectors/${cid}`,
              payload: { status },
            });
      const enable = await setStatus("active");
      expect(enable.statusCode, enable.body).toBe(200);
      await waitFor(async () => (await refreshes(cid)) > listedBefore);
      const outbox = vi.spyOn(env.k.app.get(OutboxService), "add");
      expect((await setStatus("disabled")).statusCode).toBe(200);
      expect((await setStatus("active")).statusCode).toBe(200);
      expect(outbox).not.toHaveBeenCalledWith(
        expect.objectContaining({ jobId: expect.stringContaining(`${cid}-reactivated`) }),
      );
    },
  );

  it("changing a personal static connector's url clears the members' own credentials; an org credential stays", async () => {
    const id = await seedPlugin(env, {
      name: "github",
      skills: [],
      templates: {
        pat: { auth: { type: "bearer", ownership: "personal" } },
        org: { endpoint: { url: `${env.mcp.url}?org=1` } },
      },
    });
    expect((await install(env.boss, env, id)).statusCode).toBe(201);
    const made = new Map(
      (await templateConnectors(env, { itemId: id })).map((c) => [c.templateId, c.id]),
    );
    const pat = made.get("pat") as string;
    const org = made.get("org") as string;
    const mine = await env.mem({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/connectors/${pat}/credentials/me`,
      payload: { token: MCP_TOKEN },
    });
    expect(mine.statusCode, mine.body).toBe(204);
    await configureConnector(env, org);
    const memberView = async () =>
      (await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors/${pat}` })).json()
        .connector;
    expect((await memberView()).credential).toEqual({ ownership: "personal", status: "connected" });
    const before = env.mcp.requests.length;
    const r = await patch(pat, { endpoint: { url: `${env.mcp.url}?moved=1` } });
    expect(r.statusCode, r.body).toBe(200);
    // the member's token is never sent to the new url: they connect again (the connect card)
    expect((await memberView()).credential).toEqual({ ownership: "personal", status: "missing" });
    const app = await env.db
      .selectFrom("connectors")
      .select(["connector", "endpoint", "auth"])
      .where("org_id", "=", env.orgId)
      .where("id", "=", pat)
      .executeTakeFirstOrThrow();
    const provider = env.k.app.get(ToolRegistry).findConnector(app.connector);
    if (!provider) throw new Error("Expected the serving connector");
    const injected = await withOrgScope(env.orgId, () =>
      env.k.app.get(Credentials).injection(env.orgId, pat, app.auth as ConnectorAuth, env.memId, {
        operation: "tool",
        connector: provider,
        endpoint: app.endpoint,
      }),
    ).then(
      () => "sent",
      (e: unknown) => (e as Error).name,
    );
    expect(injected).toBe("CredentialMissing");
    expect(env.mcp.requests.length).toBe(before);
    // an org static credential is the org's own choice for the new url: kept
    expect((await patch(org, { endpoint: { url: `${env.mcp.url}?org=2` } })).statusCode).toBe(200);
    const orgView = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/connectors/${org}`,
    });
    expect(orgView.json().connector.credential).toEqual({ ownership: "org", status: "connected" });
  });

  /** The `credentialsCleared` of the latest `connector.updated` audit of a connector. */
  const clearedAudit = async (id: string) => {
    const rows = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "connector.updated")
      .where("target", "=", id)
      .orderBy("id", "desc")
      .execute();
    return (rows[0]?.detail as { credentialsCleared?: string[] } | undefined)?.credentialsCleared;
  };

  it("changing an OAuth connector's url clears its tokens; a manual client with fixed endpoints stays, one discovered at the old url goes (needs_config)", async () => {
    const id = await seedPlugin(env, {
      name: "code-mcp",
      skills: [],
      templates: {
        gh: {
          auth: {
            type: "oauth_code",
            ownership: "personal",
            discovery: "manual",
            authorizationUrl: "https://auth.example.com/authorize",
            tokenUrl: "https://auth.example.com/token",
            client: "manual",
          },
        },
        found: {
          auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "manual" },
        },
      },
    });
    expect((await install(env.boss, env, id)).statusCode).toBe(201);
    const made = new Map(
      (await templateConnectors(env, { itemId: id })).map((c) => [c.templateId, c.id]),
    );
    const cid = made.get("gh") as string;
    const found = made.get("found") as string;
    await configureConnector(env, cid, { credential: { clientId: "c" }, tools: false });
    const creds = env.k.app.get(Credentials);
    const boss = { kind: "user", accountId: env.bossId } as const;
    await withOrgScope(env.orgId, () =>
      creds.setOAuthTokens(env.orgId, cid, boss, {
        access_token: MCP_TOKEN,
        token_type: "bearer",
        expires_at: null,
      }),
    );
    // the same url again changes nothing
    expect((await patch(cid, { endpoint: { url: env.mcp.url } })).statusCode).toBe(200);
    expect(
      await withOrgScope(env.orgId, () => creds.oauthTokens(env.orgId, cid, boss)),
    ).not.toBeNull();
    const r = await patch(cid, { endpoint: { url: `${env.mcp.url}?other=1` } });
    expect(r.statusCode, r.body).toBe(200);
    expect(await withOrgScope(env.orgId, () => creds.oauthTokens(env.orgId, cid, boss))).toBeNull();
    expect(await withOrgScope(env.orgId, () => creds.oauthClient(env.orgId, cid))).toMatchObject({
      clientId: "c",
    });
    expect(await clearedAudit(cid)).toEqual(["tokens"]);
    // a manual client whose endpoints MCP discovery found at the old url: the admin saves it again
    // (discovered at the new url)
    await withOrgScope(env.orgId, () =>
      creds.setOAuthClient(env.orgId, found, {
        clientId: "d",
        authMethod: "none",
        authorizationEndpoint: "https://old.example.com/authorize",
        tokenEndpoint: "https://old.example.com/token",
        resource: env.mcp.url,
      }),
    );
    await withOrgScope(env.orgId, () =>
      creds.setOAuthTokens(env.orgId, found, boss, {
        access_token: MCP_TOKEN,
        token_type: "bearer",
        expires_at: null,
      }),
    );
    expect((await connectorView(found)).setup).toBe("ready");
    const moved = await patch(found, { endpoint: { url: `${env.mcp.url}?moved=1` } });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(await withOrgScope(env.orgId, () => creds.oauthClient(env.orgId, found))).toBeNull();
    expect(
      await withOrgScope(env.orgId, () => creds.oauthTokens(env.orgId, found, boss)),
    ).toBeNull();
    expect((await connectorView(found)).setup).toBe("needs_config");
    expect(await clearedAudit(found)).toEqual(["tokens", "client"]);
    // a member's connect says who can fix it
    const connect = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors/${found}/connect`,
      payload: {},
    });
    expect(connect.json().error).toMatchObject({ code: "connector.connect_failed" });
    expect(connect.json().error.message).toContain("organization admin");
  });

  it("a change to any editable endpoint field but headers moves the destination: tokens and members' own credentials are cleared; a headers-only change keeps them", async () => {
    const editable = { editableEndpoint: ["url", "apiUrl", "headers"] };
    const endpoint = { url: env.mcp.url, apiUrl: "https://api.example.com/v1" };
    const id = await seedPlugin(env, {
      name: "github",
      skills: [],
      templates: {
        pat: { ...editable, endpoint, auth: { type: "bearer", ownership: "personal" } },
        oauth: {
          ...editable,
          endpoint,
          auth: {
            type: "oauth_code",
            ownership: "personal",
            discovery: "manual",
            authorizationUrl: "https://auth.example.com/authorize",
            tokenUrl: "https://auth.example.com/token",
            client: "manual",
          },
        },
      },
    });
    expect((await install(env.boss, env, id)).statusCode).toBe(201);
    const made = new Map(
      (await templateConnectors(env, { itemId: id })).map((c) => [c.templateId, c.id]),
    );
    const pat = made.get("pat") as string;
    const oauth = made.get("oauth") as string;
    const mine = await env.mem({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/connectors/${pat}/credentials/me`,
      payload: { token: MCP_TOKEN },
    });
    expect(mine.statusCode, mine.body).toBe(204);
    await configureConnector(env, oauth, { credential: { clientId: "c" }, tools: false });
    const creds = env.k.app.get(Credentials);
    const member = { kind: "user", accountId: env.memId } as const;
    await withOrgScope(env.orgId, () =>
      creds.setOAuthTokens(env.orgId, oauth, member, {
        access_token: MCP_TOKEN,
        token_type: "bearer",
        expires_at: null,
      }),
    );
    const memberView = async () =>
      (await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors/${pat}` })).json()
        .connector;
    // headers only: the same destination, nothing cleared
    for (const c of [pat, oauth]) {
      const h = await patch(c, { endpoint: { headers: { "X-Tenant": "acme" } } });
      expect(h.statusCode, h.body).toBe(200);
      expect(await clearedAudit(c)).toBeUndefined();
    }
    expect((await memberView()).credential).toEqual({ ownership: "personal", status: "connected" });
    expect(
      await withOrgScope(env.orgId, () => creds.oauthTokens(env.orgId, oauth, member)),
    ).not.toBeNull();
    // another URL-valued field: the destination moved
    for (const c of [pat, oauth]) {
      const m = await patch(c, { endpoint: { apiUrl: "https://elsewhere.example.com/v1" } });
      expect(m.statusCode, m.body).toBe(200);
    }
    expect((await memberView()).credential).toEqual({ ownership: "personal", status: "missing" });
    expect(
      await withOrgScope(env.orgId, () => creds.oauthTokens(env.orgId, oauth, member)),
    ).toBeNull();
    expect(await withOrgScope(env.orgId, () => creds.oauthClient(env.orgId, oauth))).toMatchObject({
      clientId: "c",
    });
    expect(await clearedAudit(pat)).toEqual(["member"]);
    expect(await clearedAudit(oauth)).toEqual(["tokens"]);
  });
});

describe("org plugin install: dependencies", () => {
  it("installs the dependency's platform version first (not a newer import), as a nested install recorded as a plugin component; uninstall removes it", async () => {
    const d = await skillsPlugin("dep");
    // imported ahead of updating: an import does not move the platform version (ruling P2-17)
    await skillsPlugin("dep", undefined, { version: "1.2.0", addTo: d });
    await skillsPlugin("dep", undefined, { version: "2.0.0", addTo: d });
    const p = await skillsPlugin("app", [{ name: "dep", version: "^1.0.0" }]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "dep@1.0.0:on"]);
    const depId = await installIdOf("dep");
    expect(r.json().install.components).toEqual(
      expect.arrayContaining([
        { kind: "plugin", ref: depId, created: true, skillVersion: null, dropped: false },
      ]),
    );
    expect(await usableNames()).toEqual(["platform:app-skill", "platform:dep-skill"]);
    const audits = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "plugin.org_installed")
      .where("target", "=", depId)
      .executeTakeFirstOrThrow();
    expect(audits.detail).toMatchObject({ dependencyOf: r.json().installed.pluginInstallId });
    // The org list shows both installed
    const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
    const installed = (list.json().items as { name: string; installed: unknown }[]).map((i) => [
      i.name,
      i.installed !== null,
    ]);
    expect(installed).toEqual([
      ["app", true],
      ["dep", true],
    ]);
    const report = await uninstallId(r.json().installed.pluginInstallId);
    expect(report.kept.filter((entry) => entry.kind === "plugin")).toEqual([]);
    expect(report.removed.map((x) => x.kind)).toEqual(["plugin"]);
    expect(await liveInstalls()).toEqual([]);
    expect(await usableNames()).toEqual([]);
  });

  it("a dependency whose platform version does not satisfy the range: 409 catalog.dependency_unresolved, even with a satisfying import (ruling P2-17)", async () => {
    const d = await skillsPlugin("dep");
    await skillsPlugin("dep", undefined, { version: "2.0.0", addTo: d });
    const p = await skillsPlugin("app", [{ name: "dep", version: "^2.0.0" }]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("catalog.dependency_unresolved");
    expect(r.json().error.message).toContain("dep@^2.0.0");
    expect(await liveInstalls()).toEqual([]);
  });

  it("a dependency without a platform version yet: the highest stable version satisfying the range, a prerelease only when no stable one does (ruling P2-17)", async () => {
    const d = await seedPlugin(env, {
      name: "dep",
      templates: false,
      skills: ["dep-skill"],
      platform: false,
    });
    await skillsPlugin("dep", undefined, { version: "1.4.0", addTo: d });
    await skillsPlugin("dep", undefined, { version: "1.5.0-rc.1", addTo: d });
    await skillsPlugin("dep", undefined, { version: "2.0.0-rc.1", addTo: d });
    const p = await skillsPlugin("app", [{ name: "dep", version: "^1.0.0" }]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "dep@1.4.0:on"]);
    await uninstallId(r.json().installed.pluginInstallId);
    const q = await skillsPlugin("next", [{ name: "dep", version: ">=2.0.0-rc.0" }]);
    const n = await install(env.boss, env, q);
    expect(n.statusCode, n.body).toBe(201);
    expect(await liveInstalls()).toContain("dep@2.0.0-rc.1:on");
  });

  it("the org install takes no version: 400 validation_failed (one version per deployment, ruling P2-17)", async () => {
    const p = await skillsPlugin("app");
    await skillsPlugin("app", undefined, { version: "1.1.0", addTo: p });
    const r = await install(env.boss, env, p, { version: "1.1.0" });
    expect(r.statusCode, r.body).toBe(400);
    expect(r.json().error.code).toBe("validation_failed");
    const s = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${p}/switch`,
      payload: { enabled: true, inputs: { version: "1.1.0" } },
    });
    expect(s.statusCode, s.body).toBe(400);
    expect(await liveInstalls()).toEqual([]);
    const ok = await install(env.boss, env, p);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await liveInstalls()).toEqual(["app@1.0.0:on"]);
  });

  it("a range nothing in the catalog satisfies, or a dependency not in the catalog: 409 catalog.dependency_unresolved naming it, nothing written (no request either)", async () => {
    await skillsPlugin("dep", undefined, { version: "2.0.0" });
    const p = await skillsPlugin("app", [{ name: "dep", version: "^1.0.0" }], {
      policy: "needs_approval",
    });
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("catalog.dependency_unresolved");
    expect(r.json().error.message).toContain("dep@^1.0.0");
    const q = await skillsPlugin("other", [{ name: "missing", version: "*" }]);
    const m = await install(env.boss, env, q);
    expect(m.json().error.code).toBe("catalog.dependency_unresolved");
    expect(m.json().error.message).toContain("missing@*");
    expect(await liveInstalls()).toEqual([]);
    expect(await env.db.selectFrom("catalog_requests").select("id").execute()).toEqual([]);
    expect(await liveSkills()).toEqual([]);
  });

  it("a diamond of dependencies installs its shared leaf once in the org", async () => {
    const leaf = await skillsPlugin("diamond-leaf");
    const leafDep = [{ name: "diamond-leaf", version: "^1.0.0" }];
    const left = await skillsPlugin("diamond-left", leafDep);
    const right = await skillsPlugin("diamond-right", leafDep);
    const root = await skillsPlugin("diamond-root", [
      { name: "diamond-left", version: "^1.0.0" },
      { name: "diamond-right", version: "^1.0.0" },
    ]);
    const installed = await install(env.boss, env, root);
    expect(installed.statusCode, installed.body).toBe(201);
    const effects = await env.db
      .selectFrom("plugin_installs")
      .select("item_id")
      .where("org_id", "=", env.orgId)
      .execute();
    expect(effects.map(({ item_id }) => item_id).sort()).toEqual([leaf, left, right, root].sort());
  });

  it("a disabled dependency (anywhere in the tree): 409 catalog.dependency_disabled naming it", async () => {
    await skillsPlugin("leaf", undefined, { policy: "disabled" });
    await skillsPlugin("mid", [{ name: "leaf", version: "^1.0.0" }]);
    const p = await skillsPlugin("app", [{ name: "mid", version: "^1.0.0" }]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("catalog.dependency_disabled");
    expect(r.json().error.message).toContain("leaf");
    expect(await liveInstalls()).toEqual([]);
  });

  it("a cycle (a -> b -> a) and nesting deeper than 10 levels: 409 catalog.dependency_cycle", async () => {
    const a = await skillsPlugin("a", [{ name: "b", version: "^1.0.0" }]);
    await skillsPlugin("b", [{ name: "a", version: "^1.0.0" }]);
    const r = await install(env.boss, env, a);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("catalog.dependency_cycle");
    expect(r.json().error.message).toContain("a -> b -> a");
    // A chain c0 -> c1 -> ... -> c11 (11 levels below c0)
    for (let i = 1; i <= 11; i++) {
      await skillsPlugin(`c${i}`, i < 11 ? [{ name: `c${i + 1}`, version: "*" }] : undefined);
    }
    const c0 = await skillsPlugin("c0", [{ name: "c1", version: "*" }]);
    const deep = await install(env.boss, env, c0);
    expect(deep.json().error.code).toBe("catalog.dependency_cycle");
    expect(deep.json().error.message).toContain("10 levels");
    // Exactly ten levels are fine: c1 -> c2 -> ... -> c11
    const c1 = (
      await env.db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", "c1")
        .executeTakeFirstOrThrow()
    ).id;
    const ok = await install(env.boss, env, c1);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await liveInstalls()).toHaveLength(11);
  });

  it("a dependency already installed in the org is recorded created=false, not reinstalled, and kept (pre_existing) on uninstall", async () => {
    const d = await skillsPlugin("dep");
    const first = await install(env.boss, env, d);
    expect(first.statusCode, first.body).toBe(201);
    const depId = first.json().installed.pluginInstallId as string;
    const p = await skillsPlugin("app", [{ name: "dep", version: "^1.0.0" }]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().install.components).toEqual(
      expect.arrayContaining([
        { kind: "plugin", ref: depId, created: false, skillVersion: null, dropped: false },
      ]),
    );
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "dep@1.0.0:on"]);
    const report = await uninstallId(r.json().installed.pluginInstallId);
    expect(report.kept.filter((entry) => entry.kind === "plugin")).toEqual([
      { kind: "plugin", ref: depId, reason: "pre_existing" },
    ]);
    expect(await liveInstalls()).toEqual(["dep@1.0.0:on"]);
    expect(await usableNames()).toEqual(["platform:dep-skill"]);
    // A platform version outside the range: refused (the super admin updates the dependency first)
    const q = await skillsPlugin("strict", [{ name: "dep", version: "^2.0.0" }]);
    await skillsPlugin("dep", undefined, { version: "2.0.0", addTo: d });
    const platform = await install(env.boss, env, q);
    expect(platform.json().error.code).toBe("catalog.dependency_unresolved");
    expect(platform.json().error.message).toContain("platform version 1.0.0");
    // Installed at a version outside the range (the platform moved without this install): refused
    await env.db
      .updateTable("catalog_items")
      .set({ platform_synced_version: "2.0.0" })
      .where("id", "=", d)
      .execute();
    const strict = await install(env.boss, env, q);
    expect(strict.json().error.code).toBe("catalog.dependency_unresolved");
    expect(strict.json().error.message).toContain("1.0.0 installed");
  });

  it("uninstalling a dependency another install still uses keeps it (used_by_other_install); a dependency two installs share passes to the other one", async () => {
    await skillsPlugin("dep");
    const p = await skillsPlugin("app", [{ name: "dep", version: "^1.0.0" }]);
    const q = await skillsPlugin("app2", [{ name: "dep", version: "^1.0.0" }]);
    const rp = await install(env.boss, env, p);
    expect(rp.statusCode, rp.body).toBe(201);
    const rq = await install(env.boss, env, q);
    expect(rq.statusCode, rq.body).toBe(201);
    const depId = await installIdOf("dep");
    // Directly: kept, nothing removed
    const direct = await uninstallId(depId);
    expect(direct).toEqual({
      removed: [],
      kept: [{ kind: "plugin", ref: depId, reason: "used_by_other_install" }],
    });
    expect(await liveInstalls()).toHaveLength(3);
    // Through the install that created it: handed over to app2
    const first = await uninstallId(rp.json().installed.pluginInstallId);
    expect(first.kept.filter((entry) => entry.kind === "plugin")).toEqual([
      { kind: "plugin", ref: depId, reason: "used_by_other_install" },
    ]);
    expect(await liveInstalls()).toEqual(["app2@1.0.0:on", "dep@1.0.0:on"]);
    const second = await uninstallId(rq.json().installed.pluginInstallId);
    expect(second.kept.filter((entry) => entry.kind === "plugin")).toEqual([]);
    expect(second.removed).toEqual(expect.arrayContaining([{ kind: "plugin", ref: depId }]));
    expect(await liveInstalls()).toEqual([]);
    expect(await liveSkills()).toEqual([]);
  });

  it("a dependency two levels down shared with a direct dependency is installed once and removed with the root", async () => {
    await skillsPlugin("base");
    await skillsPlugin("mid", [{ name: "base", version: "*" }]);
    const p = await skillsPlugin("app", [
      { name: "mid", version: "*" },
      { name: "base", version: "*" },
    ]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "base@1.0.0:on", "mid@1.0.0:on"]);
    const report = await uninstallId(r.json().installed.pluginInstallId);
    expect(report.kept.filter((entry) => entry.kind === "plugin")).toEqual([]);
    expect(await liveInstalls()).toEqual([]);
    expect(await liveSkills()).toEqual([]);
  });

  it("a failed step rolls back the dependency installs this install created; a dependency failing reports its step and name", async () => {
    await skillsPlugin("dep");
    const p = await seedPlugin(env, {
      name: "app",
      skills: [],
      dependencies: [{ name: "dep", version: "*" }],
    });
    failNextConnectorCreate();
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(502);
    expect(r.json().error.details[0]).toMatchObject({
      step: "connectors",
      code: "connector.connect_failed",
      rolledBack: true,
    });
    expect(await liveInstalls()).toEqual(["app@null:install_failed"]);
    expect(await liveSkills()).toEqual([]);
    // A dependency whose own step fails (enabling its extension)
    await seedPlugin(env, {
      name: "fake-dep-provider",
      extension: true,
      templates: false,
      skills: [],
    });
    const top = await skillsPlugin("top", [
      { name: "dep", version: "*" },
      { name: "fake-dep-provider", version: "*" },
    ]);
    const installer = env.k.app.get(PluginInstaller);
    const real = installer.enableExtension.bind(installer);
    const spy = vi.spyOn(installer, "enableExtension").mockImplementation(async (...a) => {
      if (a[1] === "fake-dep-provider") throw new ApiError("internal", "boom");
      return real(...a);
    });
    const f = await install(env.boss, env, top);
    spy.mockRestore();
    expect(f.statusCode, f.body).toBe(502);
    expect(f.json().error.details[0]).toMatchObject({
      step: "extension",
      dependency: "fake-dep-provider",
      rolledBack: true,
    });
    // dep (installed by this attempt) is gone again; the failed rows stay until cleared
    expect(await liveInstalls()).toEqual(["app@null:install_failed", "top@null:install_failed"]);
    expect(await liveSkills()).toEqual([]);
  });

  it("a dependency's template needing a credential: the dependency installs with its connector needs_config", async () => {
    const dep = await seedPlugin(env, { name: "github", skills: [] });
    const p = await skillsPlugin("app", [{ name: "github", version: "*" }]);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    const [c] = await templateConnectors(env, { itemId: dep });
    expect(await connectorView(c?.id as string)).toMatchObject({ setup: "needs_config" });
  });

  it("dependencies: a disabled dependency refuses the install, enabling it lets the plugin and its dependencies install", async () => {
    await skillsPlugin("free");
    const gated = await skillsPlugin("gated");
    await setPolicy(env, gated, "disabled");
    const p = await skillsPlugin("app", [
      { name: "free", version: "*" },
      { name: "gated", version: "*" },
    ]);
    const off = await install(env.boss, env, p);
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json().error.code).toBe("catalog.dependency_disabled");
    expect(await liveInstalls()).toEqual([]);
    await setPolicy(env, gated, "allow");
    const ok = await install(env.boss, env, p);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "free@1.0.0:on", "gated@1.0.0:on"]);
  });
});

// The private steps the race tests hook into (same module instance as the kernel under test)
type Hooked = {
  findLiveDependency: (...args: unknown[]) => Promise<unknown>;
  plan: (...args: unknown[]) => Promise<unknown>;
};
const proto = PluginInstaller.prototype as unknown as Hooked;

describe("org plugin install: dependency races", () => {
  it("an uninstall of a pre-existing dependency between the check and the record waits for the install and then keeps it", async () => {
    const d = await skillsPlugin("dep");
    const first = await install(env.boss, env, d);
    expect(first.statusCode, first.body).toBe(201);
    const depId = first.json().installed.pluginInstallId as string;
    const p = await skillsPlugin("app", [{ name: "dep", version: "*" }]);
    const original = proto.findLiveDependency;
    let del: ReturnType<typeof env.boss> | undefined;
    vi.spyOn(proto, "findLiveDependency").mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      const found = await original.apply(this, args);
      if (args[3] === true && del === undefined) {
        // Inside the record transaction (org row locked): the uninstall starts and must wait (a
        // request of its own: outside this transaction's context, as a real concurrent request)
        del = runOutsideTransaction(() =>
          env.boss({
            method: "DELETE",
            url: `/api/v1/orgs/${env.orgId}/plugin-installs/${depId}`,
          }),
        );
        // Wait for the uninstall's transaction to block on the org row lock this one holds, not
        // for a fixed time: the race is deterministic.
        await waitFor(
          async () => {
            const r = await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`.execute(env.db);
            return (r.rows[0]?.n ?? 0) > 0;
          },
          10_000,
          "the uninstall waiting for the org row lock",
        );
      }
      return found;
    });
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(del).toBeDefined();
    const d2 = await (del as ReturnType<typeof env.boss>);
    expect(d2.statusCode, d2.body).toBe(200);
    expect(d2.json()).toEqual({
      removed: [],
      kept: [{ kind: "plugin", ref: depId, reason: "used_by_other_install" }],
    });
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "dep@1.0.0:on"]);
    expect(r.json().install.components).toContainEqual({
      kind: "plugin",
      ref: depId,
      created: false,
      skillVersion: null,
      dropped: false,
    });
  });

  it("a dependency created after planning is recorded as pre-existing under the org lock", async () => {
    const d = await skillsPlugin("dep");
    const first = await install(env.boss, env, d);
    const depId = first.json().installed.pluginInstallId as string;
    const p = await skillsPlugin("app", [{ name: "dep", version: "*" }]);
    // The plan missed the row; the org-locked ownership check must reuse it.
    vi.spyOn(proto, "findLiveDependency").mockImplementationOnce(async () => undefined);
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().install.components).toContainEqual({
      kind: "plugin",
      ref: depId,
      created: false,
      skillVersion: null,
      dropped: false,
    });
    expect(await liveInstalls()).toEqual(["app@1.0.0:on", "dep@1.0.0:on"]);
  });

  it("a dependency disabled between the plan and the install: the install fails with catalog.dependency_disabled", async () => {
    const d = await skillsPlugin("dep");
    const p = await skillsPlugin("app", [{ name: "dep", version: "*" }]);
    const original = proto.plan;
    vi.spyOn(proto, "plan").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const out = await original.apply(this, args);
      if (args[2] === p && args[4] !== null) {
        await env.db
          .updateTable("catalog_items")
          .set({ disabled: true })
          .where("id", "=", d)
          .execute();
      }
      return out;
    });
    const r = await install(env.boss, env, p);
    expect(r.statusCode, r.body).toBe(502);
    expect(r.json().error.details[0]).toMatchObject({
      code: "catalog.dependency_disabled",
      dependency: "dep",
      rolledBack: true,
    });
    expect(await liveSkills()).toEqual([]);
  });
});
