import { createHash, randomUUID } from "node:crypto";
import { defineExtension, secret, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { enabledExtensionsQuery, isExtensionEnabled } from "../../src/extensions/enabled.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { type PluginIconScope, PluginIcons } from "../../src/extensions/plugin-icons.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { SkillsService } from "../../src/skills/skills.service.js";
import { usableSkills } from "../../src/skills/usable.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { Credentials } from "../../src/tools/credentials.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { seedLinkedOAuthTokens } from "../helpers/personal-credentials.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { createOrg, waitFor } from "../helpers/runs.js";
import { SKILL_MD } from "../skills/zip.js";
import {
  auditActions,
  configureConnector,
  importDeployedPlugin,
  importPlugin,
  importSkill,
  importTemplate,
  install,
  legacyCopies,
  MCP_TOKEN,
  type OrgEnv,
  resetOrgCatalog,
  scopeQueueIdle,
  seedPlugin,
  seedPluginItem,
  setBuiltin,
  setDeployment,
  setPolicy,
  setScope,
  startOrgEnv,
  TEMPLATE_ID,
  templateConnectors,
} from "./org-env.js";
import { mcpTemplate, SVG_ICON, skillPlugin, templateFiles, templatePlugin } from "./packages.js";

let env: OrgEnv;

beforeAll(async () => {
  env = await startOrgEnv();
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
});

type Item = {
  id: string;
  state: string;
  scope: string;
  builtin: boolean;
  switchable: boolean;
  notDeployed: boolean;
  installed: Record<string, string> | null;
};

async function orgList(req: OrgEnv["root"]): Promise<Item[]> {
  const r = await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { items: Item[] }).items;
}

/** A display name the same in both languages. */
const named = (name: string) => ({ zh: name, en: name });

/** The platform connector template's id of {@link importTemplate}'s plugin. */
async function platformTemplateId(itemId: string): Promise<string> {
  const t = await env.db
    .selectFrom("platform_connector_templates")
    .select("id")
    .where("catalog_item_id", "=", itemId)
    .where("template_id", "=", TEMPLATE_ID)
    .executeTakeFirstOrThrow();
  return t.id;
}

/** One more connector from a platform connector template (`POST …/connector-templates/:id/connectors`). */
const addFromTemplate = (templateId: string, config: Record<string, unknown>) =>
  env.boss({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/connector-templates/${templateId}/connectors`,
    payload: { config },
  });

/** The plugin install of an item in the org (from the org list). */
async function installOf(itemId: string): Promise<string> {
  const id = (await orgList(env.boss)).find((i) => i.id === itemId)?.installed?.pluginInstallId;
  expect(id).toBeDefined();
  return id as string;
}

/** Check a temporary policy block while keeping the existing install for explicit removal. */
async function expectReinstallBlocked(itemId: string): Promise<void> {
  // setPolicy writes directly. A late sync owed by the install would see the temporary
  // disabled flag and uninstall the plugin, with no sync owed when we restore the policy.
  await waitFor(() => scopeQueueIdle(env), 30_000, "the initial install's scope work to settle");
  await setPolicy(env, itemId, "disabled");
  const blocked = await install(env.boss, env, itemId);
  expect(blocked.statusCode, blocked.body).toBe(409);
  expect(blocked.json().error.code).toBe("plugin.disabled");
  await setPolicy(env, itemId, "allow");
}

/** Uninstalls the item's plugin install in the org. */
async function uninstall(itemId: string): Promise<void> {
  const r = await env.boss({
    method: "DELETE",
    url: `/api/v1/orgs/${env.orgId}/plugin-installs/${await installOf(itemId)}`,
  });
  expect(r.statusCode, r.body).toBe(200);
}

/** The org skill created from an item. */
const skillOfItem = (itemId: string) =>
  env.db
    .selectFrom("skills")
    .select(["id", "catalog_item_id", "catalog_version", "name", "current_version"])
    .where("catalog_item_id", "=", itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();

describe("组织从目录安装：三档策略", () => {
  it("optional content turns on without owned resources; disabling it hides it from members", async () => {
    const itemId = await importSkill(env);
    const ok = await install(env.boss, env, itemId);
    expect(ok.statusCode, ok.body).toBe(201);
    // phase 2: the skill is the platform's, on in the org while the plugin is (no org row)
    expect((await usableSkills(env.db, env.orgId)).map((x) => [x.origin, x.name])).toEqual([
      ["platform", "pdf-tools"],
    ]);
    expect(await auditActions(env)).toContain("catalog.scope_changed");
    expect((await orgList(env.boss)).find((i) => i.id === itemId)).toMatchObject({
      installed: null,
      state: "on",
    });
    // 已装的不受 disabled 影响，但不能新装
    await setPolicy(env, itemId, "disabled");
    const dup = await install(env.boss, env, itemId);
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("plugin.disabled");
    expect(await orgList(env.mem)).toHaveLength(0);
    expect((await orgList(env.boss)).find((i) => i.id === itemId)?.state).toBe("unavailable");
    expect(
      await env.db.selectFrom("skills").select("id").where("deleted_at", "is", null).execute(),
    ).toHaveLength(0);
    await setPolicy(env, itemId, "allow");
    const switchedOff = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: false },
    });
    expect(switchedOff.json().item.state).toBe("off");
    const again = await install(env.boss, env, itemId);
    expect(again.statusCode, again.body).toBe(201);
  });

  it("returns schema titles only for editable endpoint fields", async () => {
    const itemId = await importTemplate(env, {
      template: mcpTemplate({
        endpoint: {
          url: env.mcp.url,
          apiUrl: "https://api.example.com",
          headers: { "X-Team": "test" },
        },
        editableEndpoint: ["apiUrl", "headers.X-Team"],
      }),
    });
    const detail = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}`,
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().templates).toMatchObject([
      {
        editableEndpoint: ["apiUrl", "headers.X-Team"],
        editableEndpointTitles: { apiUrl: "Service base address" },
      },
    ]);
    expect(detail.json().templates[0].editableEndpointTitles).toEqual({
      apiUrl: "Service base address",
    });
  });

  it("connector templates: the install makes the connector without input; its configured credential goes to secrets and the first listing applies the template policies; disabled 409", async () => {
    const itemId = await importTemplate(env);
    const ok = await install(env.boss, env, itemId);
    expect(ok.statusCode, ok.body).toBe(201);
    const [made] = await templateConnectors(env, { itemId });
    await configureConnector(env, made?.id as string);
    const c = await env.db
      .selectFrom("connectors")
      .select(["id", "catalog_item_id", "catalog_version", "endpoint", "auth"])
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const connectorId = c.id;
    expect(c).toMatchObject({
      catalog_item_id: itemId,
      catalog_version: "1.0.0",
      endpoint: { url: env.mcp.url },
      auth: { type: "bearer", ownership: "org" },
    });
    const tools = await env.db
      .selectFrom("connector_tools")
      .select(["name", "default_policy", "policy_source"])
      .where("connector_id", "=", connectorId)
      .orderBy("name")
      .execute();
    expect(tools).toEqual([
      { name: "delete_all", default_policy: "ask", policy_source: "derived" },
      { name: "search", default_policy: "allow", policy_source: "template" },
    ]);
    const secrets = await env.db
      .selectFrom("secrets")
      .select("key")
      .where("org_id", "=", env.orgId)
      .execute();
    expect(secrets.some((s) => s.key.includes(connectorId))).toBe(true);

    await expectReinstallBlocked(itemId);
    await uninstall(itemId);
    const again = await install(env.boss, env, itemId);
    expect(again.statusCode, again.body).toBe(201);
  });

  it("one more connector from a template: a non-editable endpoint field or a smuggled auth method is refused 400, nothing created", async () => {
    const itemId = await importTemplate(env);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const tpl = await platformTemplateId(itemId);
    const bad = await addFromTemplate(tpl, {
      endpoint: { url: env.mcp.url, headers: { "X-Tenant": "evil" } },
      credential: { token: MCP_TOKEN },
    });
    expect(bad.statusCode).toBe(400);
    expect(JSON.stringify(bad.json().error)).toContain("config.endpoint.headers");
    const withAuth = await addFromTemplate(tpl, {
      endpoint: { url: env.mcp.url },
      auth: { type: "none" },
    });
    expect(withAuth.statusCode).toBe(400);
    // Credential-like URL user info is refused on the merged endpoint too (the template only allows url)
    const leak = await addFromTemplate(tpl, {
      endpoint: { url: `https://user:pw@127.0.0.1/mcp` },
      credential: { token: "x" },
    });
    expect(leak.statusCode).not.toBe(201);
    // the org credential the template needs is required here, as on the connectors page
    const bare = await addFromTemplate(tpl, {});
    expect(bare.statusCode).toBe(400);
    expect(JSON.stringify(bare.json().error)).toContain("config.credential");
    // only the install's connector exists
    expect(await env.db.selectFrom("connectors").select("id").execute()).toHaveLength(1);
  });

  it("OAuth templates: the org install re-checks tokenUrl against the deployment's OAuth URL policy (the import only checked it statically)", async () => {
    const itemId = await importTemplate(env, {
      name: "oauth-mcp",
      template: mcpTemplate({
        auth: { type: "oauth_client", ownership: "org", tokenUrl: "http://token.example.com/t" },
        defaultToolPolicies: {},
      }),
    });
    const r = await install(env.boss, env, itemId);
    expect(r.statusCode, r.body).toBe(400);
    expect(JSON.stringify(r.json().error)).toContain(`connectors.${TEMPLATE_ID}.auth.tokenUrl`);
    expect(await env.db.selectFrom("connectors").select("id").execute()).toHaveLength(0);
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
  });

  it("授权码模板：安装时没有快照，首个快照时按模板 defaultToolPolicies 设默认策略（policy_source template）", async () => {
    const itemId = await importTemplate(env, {
      name: "code-mcp",
      template: mcpTemplate({
        endpoint: { url: env.mcp.url },
        auth: {
          type: "oauth_code",
          ownership: "personal",
          discovery: "manual",
          authorizationUrl: "https://auth.example.com/authorize",
          tokenUrl: "https://auth.example.com/token",
          client: "manual",
        },
      }),
    });
    const r = await install(env.boss, env, itemId);
    expect(r.statusCode, r.body).toBe(201);
    const connectorId = (
      await env.db
        .selectFrom("connectors")
        .select("id")
        .where("catalog_item_id", "=", itemId)
        .executeTakeFirstOrThrow()
    ).id;
    // needs_config until an org admin saves the OAuth client
    await configureConnector(env, connectorId, { credential: { clientId: "c" }, tools: false });
    expect(
      await env.db
        .selectFrom("connector_tools")
        .select("name")
        .where("connector_id", "=", connectorId)
        .execute(),
    ).toHaveLength(0);
    // Seed the member's tokens, then refresh their first tool snapshot.
    await withOrgScope(env.orgId, () =>
      seedLinkedOAuthTokens(
        env.db,
        env.k.app.get(Credentials),
        env.orgId,
        connectorId,
        env.bossId,
        { access_token: MCP_TOKEN, token_type: "Bearer", expires_at: null },
      ),
    );
    const refreshed = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connectorId}/refresh`,
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    const tools = await env.db
      .selectFrom("connector_tools")
      .select(["name", "default_policy", "policy_source"])
      .where("connector_id", "=", connectorId)
      .orderBy("name")
      .execute();
    expect(tools).toEqual([
      { name: "delete_all", default_policy: "ask", policy_source: "derived" },
      { name: "search", default_policy: "allow", policy_source: "template" },
    ]);
  });

  it("the org list and detail carry the latest version's zh description (descriptionZh)", async () => {
    const id = await importPlugin(
      env,
      await skillPlugin("zh-desc", {
        manifest: { description: { en: "English text", zh: "中文描述" } },
      }),
    );
    const listed = (await orgList(env.root)).find((i) => i.id === id) as unknown;
    expect(listed).toMatchObject({ description: "English text", descriptionZh: "中文描述" });
    const d = await env.root({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog/${id}` });
    expect(d.statusCode, d.body).toBe(200);
    expect(d.json().item).toMatchObject({ descriptionZh: "中文描述" });
  });

  it("projects agent connector needs in the org detail of an off plugin", async () => {
    await importPlugin(env, await templatePlugin("directory", mcpTemplate(), { name: "shared" }));
    const analystPath = "agents/analyst.md";
    const writerPath = "agents/writer.md";
    const itemId = await importPlugin(
      env,
      await pluginTgz({
        manifest: {
          name: "agent-needs",
          agents: [analystPath, writerPath].map((path) => ({ path: `./${path}` })),
        },
        files: {
          ...templateFiles("search"),
          [analystPath]: [
            "---",
            "name: analyst",
            "description: Reviews reports",
            "connectors:",
            "  - template: search",
            "    tools: [find-report]",
            "    policies: {find-report: ask}",
            "  - template: shared:directory",
            "  - needs:",
            "      protocol: mcp",
            "      label: Reporting",
            '      endpoint: "https://example.com:8443/mcp?view=all"',
            "      tools: [read-report]",
            "  - needs:",
            "      protocol: mcp",
            "      label: Secure reporting",
            '      endpoint: "https://reader:443@example.com/mcp?view=:443#section"',
            "      tools: []",
            "  - needs:",
            "      protocol: mcp",
            "      label: Default port",
            '      endpoint: "https://example.com:443/mcp"',
            "      tools: []",
            "  - needs:",
            "      protocol: mcp",
            "      label: IPv6 reporting",
            '      endpoint: "https://reader:sample-password@[2001:db8::1]:443/mcp?view=all"',
            "      tools: []",
            "  - needs:",
            "      protocol: mcp",
            "      label: Local reports",
            '      endpoint: "unconfigured"',
            "      tools: []",
            "---",
            "Private analyst instructions.",
          ].join("\n"),
          [writerPath]: "---\nname: writer\ndescription: Writes reports\n---\nWrite a report.\n",
        },
      }),
    );
    const detail = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}`,
    });
    expect(detail.statusCode, detail.body).toBe(200);
    const body = detail.json();
    expect(body.item).toMatchObject({ state: "off", installed: null });
    expect(body.agents).toEqual([analystPath, writerPath]);
    expect(body.agentConnectorNeeds).toEqual({
      [analystPath]: [
        { template: "search" },
        { template: "shared:directory" },
        { label: "Reporting", host: "example.com:8443" },
        { label: "Secure reporting", host: "example.com" },
        { label: "Default port", host: "example.com:443" },
        { label: "IPv6 reporting", host: "[2001:db8::1]:443" },
        { label: "Local reports" },
      ],
    });
  });

  it("a disabled plugin blocks reinstallation after its extension is switched off", async () => {
    const itemId = await seedPluginItem(env, "fake-tools-ui");
    const ok = await install(env.boss, env, itemId);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await isExtensionEnabled(env.db, env.orgId, "fake-tools-ui")).toBe(true);
    const off = await env.root({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
    await expectReinstallBlocked(itemId);
    await uninstall(itemId);
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    // An extension not on the deployment
    const ghost = await seedPluginItem(env, "ghost");
    expect((await orgList(env.boss)).find((i) => i.id === ghost)?.notDeployed).toBe(true);
    const nd = await install(env.boss, env, ghost);
    expect(nd.statusCode).toBe(409);
    expect(nd.json().error.code).toBe("catalog.not_deployed");
  });

  it("a plugin with an extension, a template and a skill: one install, its policy only (not the extension item's)", async () => {
    // Another item with the same extension name is irrelevant: the installed plugin's policy decides
    const appId = await seedPlugin(env, { name: "fake-tools-ui", extension: true });
    await setPolicy(env, appId, "disabled");
    expect((await install(env.boss, env, appId)).json().error.code).toBe("plugin.disabled");
    await setPolicy(env, appId, "allow");
    const ok = await install(env.boss, env, appId);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().installed.pluginInstallId).toEqual(expect.any(String));
    expect((await orgList(env.boss)).find((i) => i.id === appId)?.installed).toMatchObject({
      pluginInstallId: ok.json().installed.pluginInstallId,
    });
    const comps = await env.db
      .selectFrom("plugin_install_components")
      .select(["kind", "created"])
      .orderBy("kind")
      .execute();
    expect(comps).toEqual([{ kind: "connector", created: true }]);
    // The plugin's extension not on the deployment
    const ghostApp = await seedPlugin(env, { name: "ghost", extension: true, templates: false });
    expect((await orgList(env.boss)).find((i) => i.id === ghostApp)?.notDeployed).toBe(true);
    const nd = await install(env.boss, env, ghostApp);
    expect(nd.json().error.code).toBe("catalog.not_deployed");
  });

  it("deployment disable cuts extension intent while retaining the org's switch", async () => {
    const appId = await seedPluginItem(env, "fake-tools-ui", "disabled");
    const enable = () =>
      env.boss({
        method: "PUT",
        url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
        payload: { enabled: true },
      });
    const enabled = () => isExtensionEnabled(env.db, env.orgId, "fake-tools-ui");
    expect((await enable()).json().error.code).toBe("catalog.item_disabled");
    await setPolicy(env, appId, "allow");
    expect((await enable()).json().error.code).toBe("extension.plugin_not_installed");

    const installed = await install(env.boss, env, appId);
    expect(installed.statusCode, installed.body).toBe(201);
    expect((await enable()).statusCode).toBe(200);
    expect(await enabled()).toBe(true);

    await setPolicy(env, appId, "disabled");
    expect(await enabled()).toBe(false);
    const choice = await env.db
      .selectFrom("component_org_switches")
      .where("kind", "=", "extension")
      .where("org_id", "=", env.orgId)
      .where("component_id", "=", "fake-tools-ui")
      .select("enabled")
      .executeTakeFirstOrThrow();
    expect(choice.enabled).toBe(true);
    await setPolicy(env, appId, "allow");
    expect(await enabled()).toBe(true);
  });

  it("a template's connector extension pluginVersion not satisfied by the loaded one -> catalog.not_deployed at install; refused at import too", async () => {
    const tpl = await importTemplate(env);
    // Edit the stored template directly (the import checked it against the loaded version)
    const v = await env.db
      .selectFrom("catalog_item_versions")
      .select(["object_prefix", "files"])
      .where("item_id", "=", tpl)
      .executeTakeFirstOrThrow();
    const path = `connectors/${TEMPLATE_ID}.json`;
    const data = new TextEncoder().encode(
      JSON.stringify({
        displayName: { zh: "GitHub", en: "GitHub" },
        template: mcpTemplate({ pluginVersion: "^9.0.0" }),
      }),
    );
    await env.k.app.get(StorageService).deployment().put(`${v.object_prefix}${path}`, data, {
      contentType: "application/octet-stream",
      size: data.byteLength,
    });
    await env.db
      .updateTable("catalog_item_versions")
      .set({
        files: JSON.stringify(
          v.files.map((f) =>
            f.path === path
              ? {
                  path,
                  size: data.byteLength,
                  sha256: createHash("sha256").update(data).digest("hex"),
                }
              : f,
          ),
        ),
      })
      .where("item_id", "=", tpl)
      .execute();
    const r = await install(env.boss, env, tpl);
    expect(r.json().error.details?.[0]?.code ?? r.json().error.code).toBe("catalog.not_deployed");
    const bad = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await templatePlugin("other", mcpTemplate({ pluginVersion: "^9.0.0" }))),
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.body).toContain("pluginVersion");
  });
});

describe("直接启用来自目录的插件（C22，按全部来源条目判定）", () => {
  it("应用带进部署的插件：PUT /plugins 也受应用条目策略约束，最严格的来源生效；不经目录重装不清来源", async () => {
    const { itemId: pluginItem, sha256 } = await importDeployedPlugin(env, "dirplug");
    const row = await env.db
      .selectFrom("extension_installs")
      .select("catalog_item_id")
      .where("name", "=", "dirplug")
      .executeTakeFirstOrThrow();
    expect(row.catalog_item_id).toBe(pluginItem);
    // Another plugin item brought it into the deployment too (the source is recorded when an item's
    // extension is installed on the deployment)
    const appId = await seedPlugin(env, { name: "dirplug-bundle", templates: false });
    await env.db
      .insertInto("extension_catalog_sources")
      .values({ plugin: "dirplug", item_id: appId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const enable = (enabled: boolean) =>
      env.boss({
        method: "PUT",
        url: `/api/v1/orgs/${env.orgId}/extensions/dirplug`,
        payload: { enabled },
      });
    // 插件条目 allow、应用条目 disabled → 最严格的生效
    await setPolicy(env, appId, "disabled");
    const off = await enable(true);
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe("catalog.item_disabled");
    await setPolicy(env, appId, "allow");
    expect((await enable(true)).statusCode).toBe(200);
    expect((await enable(false)).statusCode).toBe(200);
    // 不经目录重装同一个包：来源条目保留，插件条目禁用后照样拦住
    await asPlatform("Reinstall the deployment extension as the super admin", () =>
      env.k.app.get(ExtensionAdminOps).install("dirplug", sha256, env.rootId),
    );
    const kept = await env.db
      .selectFrom("extension_installs")
      .select("catalog_item_id")
      .where("name", "=", "dirplug")
      .executeTakeFirstOrThrow();
    expect(kept.catalog_item_id).toBe(pluginItem);
    await setPolicy(env, pluginItem, "disabled");
    expect((await enable(true)).json().error.code).toBe("catalog.item_disabled");
    // Deleting the item withdraws its constraint (an enabled extension refuses the delete: disable
    // it first, then enable it again)
    const refused = await env.root({
      method: "DELETE",
      url: `/api/v1/admin/catalog/items/${pluginItem}`,
    });
    expect(refused.json().error.code).toBe("catalog.extension_enabled");
    await env.root({ method: "POST", url: "/api/v1/admin/extensions/dirplug/disable" });
    const del = await env.root({
      method: "DELETE",
      url: `/api/v1/admin/catalog/items/${pluginItem}`,
    });
    expect(del.statusCode, del.body).toBe(204);
    // the admin enable commits and publishes plugins.changed; this replica loads the extension
    // when it handles that message, and the org switch needs it loaded
    await env.root({ method: "POST", url: "/api/v1/admin/extensions/dirplug/enable" });
    await waitFor(
      async () => env.k.app.get(ExtensionHost).current("dirplug") !== undefined,
      15_000,
      "loaded",
    );
    // Its one item left is the bundle, not installed in the org: the extension switch does not
    // install it (extension switch spec 2026-12-02 §3.1)
    const res = await enable(true);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "extension.plugin_not_installed",
      details: [{ itemId: appId, plugin: "dirplug-bundle" }],
    });
  });

  it("插件从部署卸载时一并删除来源条目：之后不经目录重装不受旧条目约束（disabled 仍是总开关）", async () => {
    const { itemId, sha256 } = await importDeployedPlugin(env, "dirplug2");
    const enable = () =>
      env.boss({
        method: "PUT",
        url: `/api/v1/orgs/${env.orgId}/extensions/dirplug2`,
        payload: { enabled: true },
      });
    expect(
      (await env.root({ method: "POST", url: "/api/v1/admin/extensions/dirplug2/disable" }))
        .statusCode,
    ).toBe(200);
    await waitFor(
      async () => env.k.app.get(ExtensionHost).current("dirplug2") === undefined,
      15_000,
      "unloaded",
    );
    const del = await env.root({ method: "DELETE", url: "/api/v1/admin/extensions/dirplug2" });
    expect(del.statusCode, del.body).toBe(204);
    expect(
      await env.db
        .selectFrom("extension_catalog_sources")
        .select("item_id")
        .where("plugin", "=", "dirplug2")
        .execute(),
    ).toEqual([]);
    // 不经目录重装（同一个包，已在包存储里）：没有来源条目，不受条目 disabled 约束
    await asPlatform("Install and enable the deployment extension as the super admin", async () => {
      const admin = env.k.app.get(ExtensionAdminOps);
      await admin.install("dirplug2", sha256, env.rootId);
      await admin.enable("dirplug2", env.rootId);
    });
    await waitFor(
      async () => env.k.app.get(ExtensionHost).current("dirplug2") !== undefined,
      15_000,
      "loaded",
    );
    const row = await env.db
      .selectFrom("extension_installs")
      .select("catalog_item_id")
      .where("name", "=", "dirplug2")
      .executeTakeFirstOrThrow();
    expect(row.catalog_item_id).toBeNull();
    // 插件自己的条目 disabled：不论有没有来源行都不能新启用（裁决 M-5）
    await setPolicy(env, itemId, "disabled");
    expect((await enable()).json().error.code).toBe("catalog.item_disabled");
    await setPolicy(env, itemId, "allow");
    const ok = await enable();
    expect(ok.statusCode, ok.body).toBe(200);
  });
});

describe("skill provenance follows the latest version (a skill of the same name exists)", () => {
  const skillRow = (id: string) =>
    env.db
      .selectFrom("skills")
      .select(["current_version", "catalog_item_id", "catalog_version"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const customUpload = async () => {
    const md = new TextEncoder().encode(SKILL_MD("pdf-tools"));
    return withOrgScope(env.orgId, () =>
      env.k.app.get(SkillsService).createVersionFromFiles(env.orgId, env.bossId, {
        name: "pdf-tools",
        description: "Custom",
        files: [
          {
            path: "SKILL.md",
            size: md.byteLength,
            sha256: createHash("sha256").update(md).digest("hex"),
            data: md,
          },
        ],
      }),
    );
  };

  it("a catalog skill over the org's own skill of the same name: 409 plugin.skill_conflict, the skill and the org list unchanged", async () => {
    const custom = await customUpload();
    expect(custom.created).toBe(true);
    const itemId = await importSkill(env);
    const r = await install(env.boss, env, itemId);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error).toMatchObject({
      code: "plugin.skill_conflict",
      message:
        'Skill "pdf-tools" already exists in this org (source: the org\'s own skill). Remove or rename it, then install again.',
    });
    expect(await skillRow(custom.skill.id)).toEqual({
      current_version: 1,
      catalog_item_id: null,
      catalog_version: null,
    });
    expect((await orgList(env.boss)).find((i) => i.id === itemId)?.installed).toBeNull();
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toEqual([]);
  });

  it("an install after the platform moved to a newer version records that version", async () => {
    const itemId = await importSkill(env);
    const first = await install(env.boss, env, itemId);
    expect(first.statusCode, first.body).toBe(201);
    await importSkill(env, { version: "2.0.0" });

    // an import does not move the platform version (ruling P2-17); an update does
    await env.db
      .updateTable("catalog_items")
      .set({ platform_synced_version: "2.0.0" })
      .where("id", "=", itemId)
      .execute();
    const up = await install(env.boss, env, itemId);
    expect(up.statusCode, up.body).toBe(201);
    expect(up.json()).toMatchObject({ installed: { version: "2.0.0", pluginInstallId: null } });
  });

  it("目录技能上再自建上传：清掉目录来源（内容已是自定义的）", async () => {
    const itemId = await importSkill(env);
    const first = await install(env.boss, env, itemId);
    expect(first.statusCode, first.body).toBe(201);
    // an org copy an install wrote before phase 2 (not linked yet)
    await legacyCopies(env, env.orgId, itemId);
    const skillId = (await skillOfItem(itemId)).id;
    const custom = await customUpload();
    expect(custom.skill.id).toBe(skillId);
    expect(await skillRow(skillId)).toEqual({
      current_version: 2,
      catalog_item_id: null,
      catalog_version: null,
    });
    const versions = await env.db
      .selectFrom("skill_versions")
      .select(["version", "catalog_item_id", "catalog_version"])
      .where("skill_id", "=", skillId)
      .orderBy("version")
      .execute();
    expect(versions).toEqual([
      { version: 1, catalog_item_id: itemId, catalog_version: "1.0.0" },
      { version: 2, catalog_item_id: null, catalog_version: null },
    ]);
  });
});

describe("自建开关与权限", () => {
  it("customConnectors / customSkills 为 deny：自建 403，从目录安装不受影响", async () => {
    await setDeployment(env, { customConnectors: "deny", customSkills: "deny" });
    const custom = await env.boss({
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
    expect(custom.statusCode).toBe(403);
    expect(custom.json().error.code).toBe("catalog.custom_disabled");
    const upload = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/skills/uploads`,
      payload: { name: "s.zip", size: 100 },
    });
    expect(upload.statusCode).toBe(403);
    expect(upload.json().error.code).toBe("catalog.custom_disabled");
    const create = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/skills`,
      payload: { uploadId: randomUUID() },
    });
    expect(create.json().error.code).toBe("catalog.custom_disabled");

    // 预览也不替组织连任意端点
    const preview = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors/preview`,
      payload: {
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: MCP_TOKEN },
      },
    });
    expect(preview.statusCode).toBe(403);
    expect(preview.json().error.code).toBe("catalog.custom_disabled");

    const tpl = await importTemplate(env);
    expect((await install(env.boss, env, tpl)).statusCode).toBe(201);
    // a credential for one more connector from the template is size-limited too (the same
    // CredentialValue as a custom connector's)
    const huge = await addFromTemplate(await platformTemplateId(tpl), {
      credential: { token: "x".repeat(20_000) },
    });
    expect(huge.statusCode).toBe(400);
    const skill = await importSkill(env);
    expect((await install(env.boss, env, skill)).statusCode).toBe(201);

    await setDeployment(env, { customConnectors: "allow" });
    const allowed = await env.boss({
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
    expect(allowed.statusCode, allowed.body).toBe(201);
  });

  it("members cannot install, guests cannot browse, and super admins see intent and effect counts", async () => {
    const itemId = await importSkill(env);
    const r = await install(env.mem, env, itemId);
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe("forbidden");
    // 成员拿 disabled 条目 / 不存在的版本：先判角色，一律 forbidden（不能借错误码探测条目）
    const off = await importSkill(env, { name: "off", policy: "disabled" });
    for (const body of [{}, { templatesOn: [] }]) {
      const x = await install(env.mem, env, off, body);
      expect(x.json().error.code).toBe("forbidden");
    }
    expect(await env.db.selectFrom("skills").select("id").execute()).toHaveLength(0);
    await env.db
      .updateTable("memberships")
      .set({ role: "guest" })
      .where("account_id", "=", env.memId)
      .execute();
    try {
      const g = await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
      expect(g.statusCode).toBe(403);
    } finally {
      await env.db
        .updateTable("memberships")
        .set({ role: "member" })
        .where("account_id", "=", env.memId)
        .execute();
    }
    expect((await install(env.boss, env, itemId)).statusCode).toBe(201);
    const admin = await env.root({ method: "GET", url: "/api/v1/admin/catalog/items" });
    const item = (
      admin.json() as { items: { id: string; installs: number; enabledOrgs: number }[] }
    ).items.find((i) => i.id === itemId);
    expect(item).toMatchObject({ installs: 0, enabledOrgs: 1 });
  });

  it("组织管理员被降级后再安装：锁内复核拒绝", async () => {
    const itemId = await importSkill(env);
    await env.db
      .updateTable("memberships")
      .set({ role: "member" })
      .where("account_id", "=", env.bossId)
      .execute();
    try {
      const r = await install(env.boss, env, itemId);
      expect(r.statusCode).toBe(403);
    } finally {
      await env.db
        .updateTable("memberships")
        .set({ role: "admin" })
        .where("account_id", "=", env.bossId)
        .execute();
    }
  });
});

describe("条目详情与图标（安装向导、网页只以 <img> 显示）", () => {
  /** A templates-only plugin whose plugin.json has an icon (the item's icon). */
  const importIconPlugin = async () =>
    importPlugin(
      env,
      await templatePlugin(TEMPLATE_ID, mcpTemplate(), {
        manifest: { icon: `./icons/${TEMPLATE_ID}.svg` },
      }),
    );

  it("serves named icons by version and scheme behind the catalog visibility gate", async () => {
    const dark = '<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>';
    const itemId = await importPlugin(
      env,
      await skillPlugin("named-logo", {
        manifest: {
          icons: { one: "./light.svg", two: { light: "./light.svg", dark: "./dark.svg" } },
        },
        files: { "light.svg": SVG_ICON, "dark.svg": dark },
      }),
    );
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const row = await env.db
      .selectFrom("catalog_item_versions")
      .select(["icons", "version"])
      .where("item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(row.icons).toEqual({
      one: { light: sha(SVG_ICON) },
      two: { light: sha(SVG_ICON), dark: sha(dark) },
    });
    const base = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icons`;
    const version = encodeURIComponent(row.version);
    for (const [req, url, body] of [
      [env.mem, `${base}/two?v=${version}&scheme=dark`, dark],
      [env.mem, `${base}/one?v=${version}&scheme=dark`, SVG_ICON],
      [env.root, `/api/v1/admin/catalog/items/${itemId}/icons/two`, SVG_ICON],
    ] as const) {
      const r = await req({ method: "GET", url });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.body).toBe(body);
      expect(r.headers["content-type"]).toBe("image/svg+xml");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-security-policy"]).toContain("sandbox");
      expect(r.headers["cache-control"]).toContain("private");
    }
    const denied = async (path: string) => {
      const r = await env.mem({ method: "GET", url: `${base}/${path}` });
      expect(r.statusCode, r.body).toBe(404);
      expect(r.json().error.code).toBe("component.not_found");
    };
    for (const key of ["unknown", "constructor", "one?v=0.0.0"]) await denied(key);
    const newer = await importPlugin(
      env,
      await skillPlugin("named-logo", {
        version: "2.0.0",
        manifest: { icons: { one: "./changed.svg" } },
        files: { "changed.svg": dark },
      }),
    );
    expect(newer).toBe(itemId);
    const get = (path: string) => env.mem({ method: "GET", url: `${base}/${path}` });
    expect((await get("one")).body).toBe(dark);
    expect((await get(`one?v=${version}`)).body).toBe(SVG_ICON);
    await denied("two");
    const rejected = await importPlugin(
      env,
      await skillPlugin("named-logo", {
        version: "3.0.0",
        manifest: { icons: { one: "./third.svg" } },
        files: { "third.svg": SVG_ICON },
      }),
    );
    expect(rejected).toBe(itemId);
    expect((await get("one?v=3.0.0")).statusCode).toBe(200);
    const owner = await createOrg(env.root, `Icons ${randomUUID().slice(0, 8)}`);
    await env.db
      .updateTable("catalog_items")
      .set({ owner_org_id: owner, shareable: true, latest_version: row.version })
      .where("id", "=", itemId)
      .execute();
    // 0206 folded rejected uploads into the same unapplied state as pending uploads.
    await env.db
      .updateTable("catalog_item_versions")
      .set({ applied_at: null })
      .where("item_id", "=", itemId)
      .where("version", "in", ["2.0.0", "3.0.0"])
      .execute();
    await denied("one?v=2.0.0"); // Pending.
    await denied("one?v=3.0.0"); // Previously rejected (see migrations/0206.test.ts).
    expect((await get(`one?v=${version}`)).statusCode).toBe(200);
    await env.db
      .updateTable("catalog_items")
      .set({ owner_org_id: owner, shareable: false })
      .where("id", "=", itemId)
      .execute();
    await denied("one");
    await denied(`two?v=${version}&scheme=dark`);
  });

  it("图标经内核路由给出：svg 类型、nosniff、CSP sandbox；没有图标 404；成员看不到 disabled 的图标", async () => {
    const itemId = await importIconPlugin();
    for (const [req, url] of [
      [env.mem, `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon`],
      [env.root, `/api/v1/admin/catalog/items/${itemId}/icon`],
    ] as const) {
      const r = await req({ method: "GET", url });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["content-type"]).toBe("image/svg+xml");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-security-policy"]).toBe(
        "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      );
      expect(r.body).toContain("<svg");
    }
    const skillId = await importSkill(env);
    const none = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${skillId}/icon`,
    });
    expect(none.statusCode).toBe(404);
    expect(none.json().error.code).toBe("catalog.icon_not_found");
    await setPolicy(env, itemId, "disabled");
    const hidden = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon`,
    });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.code).toBe("catalog.item_not_found");
    const admin = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon`,
    });
    expect(admin.statusCode).toBe(200);
  });

  it("没有图标的 disabled 条目：成员得到 item_not_found（不因「没有图标」暴露条目存在）", async () => {
    const skillId = await importSkill(env, { policy: "disabled" });
    const r = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${skillId}/icon`,
    });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("catalog.item_not_found");
    const admin = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${skillId}/icon`,
    });
    expect(admin.json().error.code).toBe("catalog.icon_not_found");
  });

  it("plugin icons: a URL only when the latest version has an icon, on the reader's routes", async () => {
    const itemId = await importIconPlugin();
    await importSkill(env);
    const icons = env.k.app.get(PluginIcons);
    const member = { kind: "org", orgId: env.orgId, isAdmin: false } as const;
    const org = await withOrgScope(member.orgId, () =>
      icons.many([TEMPLATE_ID, "pdf-tools", "no-such-plugin"], member),
    );
    // the skill plugin has no icon, the unknown name no item: both absent
    expect([...org.keys()]).toEqual([TEMPLATE_ID]);
    const url = org.get(TEMPLATE_ID) as string;
    expect(url).toBe(`/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon?v=1.0.0`);
    // the URL is one the member can load
    const r = await env.mem({ method: "GET", url });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers["content-type"]).toBe("image/svg+xml");
    // the catalog lists carry each item's icon (null without one)
    const orgItems = (
      await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` })
    ).json() as { items: { id: string; name: string; icon: string | null }[] };
    expect(orgItems.items.find((i) => i.id === itemId)?.icon).toBe(url);
    expect(orgItems.items.find((i) => i.name === "pdf-tools")?.icon).toBeNull();
    const adminItems = (
      await env.root({ method: "GET", url: "/api/v1/admin/catalog/items" })
    ).json() as { items: { id: string; icon: string | null }[] };
    expect(adminItems.items.find((i) => i.id === itemId)?.icon).toBe(
      `/api/v1/admin/catalog/items/${itemId}/icon?v=1.0.0`,
    );
    const admin = await icons.many([TEMPLATE_ID], { kind: "admin" });
    expect(admin.get(TEMPLATE_ID)).toBe(`/api/v1/admin/catalog/items/${itemId}/icon?v=1.0.0`);
    expect(
      (await env.root({ method: "GET", url: admin.get(TEMPLATE_ID) as string })).statusCode,
    ).toBe(200);
  });

  it("plugin icons follow the org's catalog: disabled, named lists, the share gate", async () => {
    const itemId = await importIconPlugin();
    const icons = env.k.app.get(PluginIcons);
    const member = { kind: "org", orgId: env.orgId, isAdmin: false } as const;
    const orgAdmin = { kind: "org", orgId: env.orgId, isAdmin: true } as const;
    const has = async (scope: PluginIconScope) => {
      const read = () => icons.many([TEMPLATE_ID], scope);
      const visible = scope.kind === "org" ? await withOrgScope(scope.orgId, read) : await read();
      return visible.size > 0;
    };
    const iconUrl = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon`;
    const directIcon = (viewer: OrgEnv["boss"]) => viewer({ method: "GET", url: iconUrl });
    const catalogListsItem = async () => {
      const result = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog` });
      expect(result.statusCode, result.body).toBe(200);
      return (result.json() as { items: { id: string }[] }).items.some(
        (item) => item.id === itemId,
      );
    };
    // Disabled items remain visible to admins. A member cannot load their icon directly.
    await setPolicy(env, itemId, "disabled");
    expect((await directIcon(env.mem)).statusCode).toBe(404);
    expect((await directIcon(env.boss)).statusCode).toBe(200);
    expect(await has(member)).toBe(false);
    expect(await has(orgAdmin)).toBe(true);
    expect(await has({ kind: "admin" })).toBe(true);
    await setPolicy(env, itemId, "allow");
    // a named item that does not list the org and is not shown to others: absent, even for admins
    await setScope(env, itemId, "named", []);
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: false })
      .where("id", "=", itemId)
      .execute();
    expect(await has(orgAdmin)).toBe(false);
    expect((await directIcon(env.boss)).statusCode).toBe(404);
    expect(await has({ kind: "admin" })).toBe(true);
    // shown to other orgs: requestable, so the org sees it
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: true })
      .where("id", "=", itemId)
      .execute();
    expect(await has(member)).toBe(true);
    expect((await directIcon(env.mem)).statusCode).toBe(200);
    // listed: on the list
    await setScope(env, itemId, "named", [env.orgId]);
    expect(await has(member)).toBe(true);
    // owned by another org that has not made it shareable: hidden outside its list
    const otherOrg = await createOrg(env.root, `Icons ${randomUUID().slice(0, 8)}`);
    await setScope(env, itemId, "all");
    await env.db
      .updateTable("catalog_items")
      .set({ owner_org_id: otherOrg, shareable: false })
      .where("id", "=", itemId)
      .execute();
    expect(await has(orgAdmin)).toBe(false);
    expect((await directIcon(env.boss)).statusCode).toBe(404);
    expect(await has({ kind: "org", orgId: otherOrg, isAdmin: false })).toBe(true);
    // A stale named association cannot override the share gate.
    await env.db
      .updateTable("catalog_items")
      .set({ scope: "named" })
      .where("id", "=", itemId)
      .execute();
    await env.db
      .insertInto("catalog_item_scope_orgs")
      .values({ item_id: itemId, org_id: env.orgId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    expect(await has(orgAdmin)).toBe(false);
    expect(await catalogListsItem()).toBe(false);
    expect((await directIcon(env.boss)).statusCode).toBe(404);
    await env.db
      .updateTable("catalog_items")
      .set({ shareable: true })
      .where("id", "=", itemId)
      .execute();
    expect(await has(member)).toBe(true);
    expect(await catalogListsItem()).toBe(true);
    expect((await directIcon(env.boss)).statusCode).toBe(200);
  });

  it("connector templates show their own icons, else the plugin's; connectors follow their template", async () => {
    // a plugin icon, two templates with different icons, one without an icon of its own
    const mailSvg = SVG_ICON.replace("/>", "><title>mail</title></svg>");
    const driveSvg = SVG_ICON.replace("/>", "><title>drive</title></svg>");
    const itemId = await importPlugin(
      env,
      await pluginTgz({
        manifest: {
          name: "suite",
          icon: "./icon.svg",
          connectorTemplates: ["mail", "drive", "plain"].map((t) => ({
            path: `./connectors/${t}.json`,
          })),
        },
        files: {
          "icon.svg": SVG_ICON,
          ...templateFiles("mail", mcpTemplate(), { icon: mailSvg, displayName: named("mail") }),
          ...templateFiles("drive", mcpTemplate(), { icon: driveSvg, displayName: named("drive") }),
          ...templateFiles("plain", mcpTemplate(), { icon: null, displayName: named("plain") }),
        },
      }),
    );
    const rows = await env.db
      .selectFrom("platform_connector_templates")
      .select(["id", "template_id"])
      .where("catalog_item_id", "=", itemId)
      .execute();
    const tpl = Object.fromEntries(rows.map((r) => [r.template_id, r.id]));
    const orgTplUrl = (t: string) =>
      `/api/v1/orgs/${env.orgId}/connector-templates/${tpl[t]}/icon?v=1.0.0`;
    const adminTplUrl = (t: string) =>
      `/api/v1/admin/catalog/connector-templates/${tpl[t]}/icon?v=1.0.0`;
    const orgPluginUrl = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon?v=1.0.0`;
    const iconsOf = async (req: OrgEnv["root"], url: string) =>
      Object.fromEntries(
        (
          (await req({ method: "GET", url })).json() as {
            components: { name: string; icon: string | null }[];
          }
        ).components.map((c) => [c.name, c.icon]),
      );
    // the template cards: two different own icons, the plugin's for the template without one
    expect(
      await iconsOf(
        env.mem,
        `/api/v1/orgs/${env.orgId}/components?kind=connector_template&itemId=${itemId}`,
      ),
    ).toEqual({ mail: orgTplUrl("mail"), drive: orgTplUrl("drive"), plain: orgPluginUrl });
    // the install wizard's template list (the item detail) resolves them the same way
    const detail = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}`,
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(
      Object.fromEntries(
        (detail.json() as { templates: { id: string; icon: string | null }[] }).templates.map(
          (t) => [t.id, t.icon],
        ),
      ),
    ).toEqual({ mail: orgTplUrl("mail"), drive: orgTplUrl("drive"), plain: orgPluginUrl });
    const adminIcons = await iconsOf(env.root, "/api/v1/admin/components?kind=connector_template");
    expect(adminIcons.mail).toBe(adminTplUrl("mail"));
    expect(adminIcons.drive).toBe(adminTplUrl("drive"));
    expect(adminIcons.plain).toBe(`/api/v1/admin/catalog/items/${itemId}/icon?v=1.0.0`);
    // each URL serves its own icon, with the item icon's headers
    for (const [req, url, title] of [
      [env.mem, orgTplUrl("mail"), "mail"],
      [env.mem, orgTplUrl("drive"), "drive"],
      [env.root, adminTplUrl("mail"), "mail"],
      [env.root, adminTplUrl("drive"), "drive"],
    ] as const) {
      const r = await req({ method: "GET", url });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["content-type"]).toBe("image/svg+xml");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-security-policy"]).toBe(
        "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      );
      expect(r.body).toContain(`<title>${title}</title>`);
    }
    // no icon of its own; unknown template ids
    const plain = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/connector-templates/${tpl.plain}/icon`,
    });
    expect(plain.statusCode).toBe(404);
    expect(plain.json().error.code).toBe("catalog.icon_not_found");
    for (const id of [randomUUID(), "not-a-uuid"]) {
      const r = await env.root({
        method: "GET",
        url: `/api/v1/admin/catalog/connector-templates/${id}/icon`,
      });
      expect(r.statusCode).toBe(404);
      expect(r.json().error.code).toBe("component.not_found");
    }
    // the connectors made from the templates show their template's icon, else the plugin's
    const made = await install(env.boss, env, itemId);
    expect(made.statusCode, made.body).toBe(201);
    const list = await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` });
    const conns = (list.json() as { connectors: { id: string; name: string; icon: string }[] })
      .connectors;
    const connId = (name: string) => conns.find((c) => c.name === name)?.id as string;
    // served on the connector's own route; `v` names the source (template / plugin) and version
    const connUrl = (name: string, v: string) =>
      `/api/v1/orgs/${env.orgId}/connectors/${connId(name)}/icon?v=${v}`;
    expect(Object.fromEntries(conns.map((c) => [c.name, c.icon]))).toEqual({
      mail: connUrl("mail", "t-1.0.0"),
      drive: connUrl("drive", "t-1.0.0"),
      plain: connUrl("plain", "p-1.0.0"),
    });
    const one = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/connectors/${connId("mail")}`,
    });
    expect(one.json().connector.icon).toBe(connUrl("mail", "t-1.0.0"));
    // a guest reads the connector pages: every icon URL there loads, the catalog stays closed
    await env.db
      .updateTable("memberships")
      .set({ role: "guest" })
      .where("account_id", "=", env.memId)
      .where("org_id", "=", env.orgId)
      .execute();
    try {
      const guestList = await env.mem({
        method: "GET",
        url: `/api/v1/orgs/${env.orgId}/connectors`,
      });
      expect(guestList.statusCode, guestList.body).toBe(200);
      for (const c of (guestList.json() as { connectors: { name: string; icon: string }[] })
        .connectors) {
        const r = await env.mem({ method: "GET", url: c.icon });
        expect(r.statusCode, r.body).toBe(200);
        expect(r.headers["content-type"]).toBe("image/svg+xml");
        expect(r.headers["x-content-type-options"]).toBe("nosniff");
        // the template-less fallback is the plugin icon itself
        expect(r.body).toBe(c.name === "plain" ? SVG_ICON : c.name === "mail" ? mailSvg : driveSvg);
      }
      for (const url of [
        `/api/v1/orgs/${env.orgId}/catalog`,
        `/api/v1/orgs/${env.orgId}/catalog/${itemId}`,
        `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon`,
        `/api/v1/orgs/${env.orgId}/components?kind=connector_template`,
      ]) {
        expect((await env.mem({ method: "GET", url })).statusCode, url).toBe(403);
      }
    } finally {
      await env.db
        .updateTable("memberships")
        .set({ role: "member" })
        .where("account_id", "=", env.memId)
        .where("org_id", "=", env.orgId)
        .execute();
    }
    // a plugin the org's catalog no longer shows: no icon URL, the routes say not found
    await setScope(env, itemId, "named", []);
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: false })
      .where("id", "=", itemId)
      .execute();
    const after = await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` });
    expect(
      (after.json() as { connectors: { icon: string | null }[] }).connectors.map((c) => c.icon),
    ).toEqual([null, null, null]);
    const hidden = await env.boss({ method: "GET", url: orgTplUrl("mail") });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.code).toBe("component.not_found");
    const hiddenConn = await env.boss({ method: "GET", url: connUrl("plain", "p-1.0.0") });
    expect(hiddenConn.statusCode).toBe(404);
    expect(hiddenConn.json().error.code).toBe("catalog.icon_not_found");
    const unknownConn = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/connectors/${randomUUID()}/icon`,
    });
    expect(unknownConn.json().error.code).toBe("connector.not_found");
    const icons = env.k.app.get(PluginIcons);
    const member = { kind: "org", orgId: env.orgId, isAdmin: false } as const;
    const visible = await withOrgScope(member.orgId, () =>
      icons.ofTemplates([tpl.mail as string], member),
    );
    expect(visible.size).toBe(0);
    expect((await env.root({ method: "GET", url: adminTplUrl("mail") })).statusCode).toBe(200);
  });

  it("connector template descriptions in zh and en reach the template views and their connectors", async () => {
    const both = { zh: "邮件与日历", en: "Mail and calendar" };
    const itemId = await importPlugin(
      env,
      await pluginTgz({
        manifest: {
          name: "described",
          connectorTemplates: ["mail", "drive", "bare"].map((t) => ({
            path: `./connectors/${t}.json`,
          })),
        },
        files: {
          ...templateFiles("mail", mcpTemplate(), {
            icon: null,
            description: both,
            displayName: named("d-mail"),
          }),
          ...templateFiles("drive", mcpTemplate(), {
            icon: null,
            description: "Files over MCP",
            displayName: named("d-drive"),
          }),
          ...templateFiles("bare", mcpTemplate(), {
            icon: null,
            description: null,
            displayName: named("d-bare"),
          }),
        },
      }),
    );
    const expected = {
      mail: { description: both.en, descriptionZh: both.zh },
      drive: { description: "Files over MCP", descriptionZh: null },
      bare: { description: null, descriptionZh: null },
    };
    type Described = { description: string | null; descriptionZh: string | null };
    const pick = (x: Described) => ({ description: x.description, descriptionZh: x.descriptionZh });
    // the component lists (org and admin)
    for (const [req, url] of [
      [env.mem, `/api/v1/orgs/${env.orgId}/components?kind=connector_template&itemId=${itemId}`],
      [env.root, "/api/v1/admin/components?kind=connector_template"],
    ] as const) {
      const r = await req({ method: "GET", url });
      expect(r.statusCode, r.body).toBe(200);
      const byName = Object.fromEntries(
        (r.json() as { components: (Described & { name: string })[] }).components
          .filter((c) => c.name in expected)
          .map((c) => [c.name, pick(c)]),
      );
      expect(byName, url).toEqual(expected);
    }
    // the install wizard's templates ("" rather than null without one)
    const detail = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}`,
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(
      Object.fromEntries(
        (detail.json() as { templates: (Described & { id: string })[] }).templates.map((t) => [
          t.id,
          pick(t),
        ]),
      ),
    ).toEqual({ ...expected, bare: { description: "", descriptionZh: null } });
    // connectors made from the templates carry their template's description; a custom one none
    const made = await install(env.boss, env, itemId);
    expect(made.statusCode, made.body).toBe(201);
    const custom = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: {
        name: "d-custom",
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: MCP_TOKEN },
      },
    });
    expect(custom.statusCode, custom.body).toBe(201);
    type Shown = {
      description: string | null;
      templateDescription: string | null;
      templateDescriptionZh: string | null;
    };
    const shown = (x: Shown) => ({
      own: x.description,
      template: { description: x.templateDescription, descriptionZh: x.templateDescriptionZh },
    });
    const none = { description: null, descriptionZh: null };
    const listed = async () => {
      const list = await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` });
      expect(list.statusCode, list.body).toBe(200);
      return (list.json() as { connectors: (Shown & { id: string; name: string })[] }).connectors;
    };
    const conns = await listed();
    expect(
      Object.fromEntries(
        conns.filter((c) => c.name.startsWith("d-")).map((c) => [c.name, shown(c)]),
      ),
    ).toEqual({
      "d-mail": { own: null, template: expected.mail },
      "d-drive": { own: null, template: expected.drive },
      "d-bare": { own: null, template: none },
      "d-custom": { own: null, template: none },
    });
    const mail = conns.find((c) => c.name === "d-mail") as { id: string };
    const detailOf = async () => {
      const r = await env.mem({
        method: "GET",
        url: `/api/v1/orgs/${env.orgId}/connectors/${mail.id}`,
      });
      expect(r.statusCode, r.body).toBe(200);
      return shown(r.json().connector);
    };
    expect(await detailOf()).toEqual({ own: null, template: expected.mail });
    // an own description sits next to the template's (the page shows the own one first)
    const set = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${mail.id}`,
      payload: { description: "Our team mailbox" },
    });
    expect(set.statusCode, set.body).toBe(200);
    expect(shown(set.json().connector)).toEqual({
      own: "Our team mailbox",
      template: expected.mail,
    });
    expect(await detailOf()).toEqual({ own: "Our team mailbox", template: expected.mail });
    // a plugin the org's catalog no longer shows: the template's goes with the icon, the own stays
    await setScope(env, itemId, "named", []);
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: false })
      .where("id", "=", itemId)
      .execute();
    expect(await detailOf()).toEqual({ own: "Our team mailbox", template: none });
  });

  it("refuses endpoint edits before calling a connector extension outside the org scope", async () => {
    const itemId = await importTemplate(env);
    const made = await install(env.boss, env, itemId);
    expect(made.statusCode, made.body).toBe(201);
    const [row] = await templateConnectors(env, { itemId });
    if (!row) throw new Error("The installed connector is missing");
    const off = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/fake-connector`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
    const extension = env.k.app.get(ToolRegistry).findConnector("fake");
    if (!extension) throw new Error("The connector extension is not loaded");
    const parse = vi.spyOn(extension.endpointSchema, "safeParse");
    try {
      const res = await env.boss({
        method: "PATCH",
        url: `/api/v1/orgs/${env.orgId}/connectors/${row.id}`,
        payload: { endpoint: { url: `${env.mcp.url}/other` } },
      });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe("validation_failed");
      expect(res.json().error.details[0].message).toContain('Unknown connector "fake"');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("mentionable connectors carry their template's icon and descriptions", async () => {
    const itemId = await importPlugin(
      env,
      await pluginTgz({
        manifest: { name: "mentioned", connectorTemplates: [{ path: "./connectors/mail.json" }] },
        files: templateFiles("mail", mcpTemplate({ endpoint: { url: env.mcp.url } }), {
          description: { zh: "邮件与日历", en: "Mail and calendar" },
          displayName: named("m-mail"),
        }),
      }),
    );
    const made = await install(env.boss, env, itemId);
    expect(made.statusCode, made.body).toBe(201);
    const [conn] = await templateConnectors(env, { itemId });
    const id = conn?.id as string;
    const created = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents`,
      payload: {
        definition: { name: "Helper", model: { provider: "model-fake", model: "fake-1" } },
        visibility: "org",
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const agentId = (created.json() as { agent: { id: string } }).agent.id;
    const mentionable = async () => {
      const r = await env.mem({
        method: "GET",
        url: `/api/v1/orgs/${env.orgId}/agents/${agentId}/mentionable-connectors`,
      });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as { connectors: Record<string, unknown>[] }).connectors.find(
        (c) => c.id === id,
      );
    };
    const icon = `/api/v1/orgs/${env.orgId}/connectors/${id}/icon?v=t-1.0.0`;
    // installed without its org credential: shown as needs_config, with the template's look
    expect(await mentionable()).toMatchObject({
      state: "needs_config",
      toolCount: 0,
      icon,
      description: "Mail and calendar",
      descriptionZh: "邮件与日历",
    });
    // the icon URL loads for the member
    const img = await env.mem({ method: "GET", url: icon });
    expect(img.statusCode, img.body).toBe(200);
    await configureConnector(env, id);
    expect(await mentionable()).toMatchObject({ state: "ready", icon });
    expect((await mentionable())?.toolCount).toBeGreaterThan(0);
    // its own description replaces the template's in both languages
    const set = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${id}`,
      payload: { description: "Our team mailbox" },
    });
    expect(set.statusCode, set.body).toBe(200);
    const own = await mentionable();
    expect(own?.description).toBe("Our team mailbox");
    expect(own).not.toHaveProperty("descriptionZh");
  });

  it("the org extensions list carries each extension's plugin icon (null without one)", async () => {
    const itemId = await seedPluginItem(env, "fake-tools-ui");
    const list = async () => {
      const r = await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/extensions` });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as { extensions: { plugin: string; icon: string | null }[] }).extensions;
    };
    expect((await list()).find((e) => e.plugin === "fake-tools-ui")?.icon).toBeNull();
    // the latest version declares an icon that its files hold
    const v = await env.db
      .selectFrom("catalog_item_versions")
      .select(["version", "manifest", "files"])
      .where("item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    await env.db
      .updateTable("catalog_item_versions")
      .set({
        manifest: JSON.stringify({ ...(v.manifest as object), icon: "./icon.svg" }),
        files: JSON.stringify([
          ...(v.files as { path: string }[]),
          { path: "icon.svg", size: 10, sha256: "0".repeat(64) },
        ]),
      })
      .where("item_id", "=", itemId)
      .execute();
    const items = await list();
    expect(items.find((e) => e.plugin === "fake-tools-ui")?.icon).toBe(
      `/api/v1/orgs/${env.orgId}/catalog/${itemId}/icon?v=${v.version}`,
    );
    // extensions without a catalog item have none
    expect(items.find((e) => e.plugin === "fake-connector")?.icon).toBeNull();
    // the admin extension list has the admin route
    const adminList = (
      await env.root({ method: "GET", url: "/api/v1/admin/extensions" })
    ).json() as {
      extensions: { name: string; icon: string | null }[];
    };
    expect(adminList.extensions.find((e) => e.name === "fake-tools-ui")?.icon).toBe(
      `/api/v1/admin/catalog/items/${itemId}/icon?v=${v.version}`,
    );
    expect(adminList.extensions.find((e) => e.name === "fake-connector")?.icon).toBeNull();
  });

  it("the admin detail gives hasIcon: true for a plugin with an icon, false without", async () => {
    const tplId = await importIconPlugin();
    const skillId = await importSkill(env);
    const t = await env.root({ method: "GET", url: `/api/v1/admin/catalog/items/${tplId}` });
    expect(t.json().hasIcon).toBe(true);
    const k = await env.root({ method: "GET", url: `/api/v1/admin/catalog/items/${skillId}` });
    expect(k.json().hasIcon).toBe(false);
  });

  it("详情：成员看不到 disabled 的条目（404），组织管理员看得到", async () => {
    const itemId = await importSkill(env, { policy: "disabled" });
    const url = `/api/v1/orgs/${env.orgId}/catalog/${itemId}`;
    const hidden = await env.mem({ method: "GET", url });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.code).toBe("catalog.item_not_found");
    const admin = await env.boss({ method: "GET", url });
    expect(admin.statusCode).toBe(200);
    expect(admin.json().item).toMatchObject({ id: itemId, state: "unavailable" });
  });

  it("detail: the templates (endpoint preset, editable paths, auth preset), the extension, dependencies and skills", async () => {
    const tplId = await importIconPlugin();
    const r = await env.boss({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${tplId}`,
    });
    expect(r.statusCode, r.body).toBe(200);
    const tpl = mcpTemplate();
    expect(r.json()).toMatchObject({
      item: { id: tplId, state: "off", switchable: true, scope: "optional" },
      hasIcon: true,
      extension: null,
      dependencies: [],
      templates: [
        {
          id: TEMPLATE_ID,
          plugin: tpl.plugin,
          connector: tpl.connector,
          endpoint: tpl.endpoint,
          editableEndpoint: tpl.editableEndpoint ?? [],
          auth: tpl.auth,
        },
      ],
      skills: [],
    });
    expect(r.json().item).not.toHaveProperty("marketplaceId");
    expect(r.json().item).not.toHaveProperty("kind");
    const appId = await seedPlugin(env, {
      name: "fake-tools-ui",
      extension: true,
      dependencies: [{ name: "fake-dep-provider", version: "^0.1.0" }],
    });
    const a = await env.mem({ method: "GET", url: `/api/v1/orgs/${env.orgId}/catalog/${appId}` });
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toMatchObject({
      item: { id: appId },
      hasIcon: false,
      extension: "fake-tools-ui",
      templates: [{ id: "gh", displayName: { en: "GitHub" }, connector: "fake" }],
      dependencies: [{ name: "fake-dep-provider", range: "^0.1.0" }],
      skills: ["skills/pdf-tools"],
    });
    const missing = await env.mem({
      method: "GET",
      url: `/api/v1/orgs/${env.orgId}/catalog/${randomUUID()}`,
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe("the org switch (plugin scope)", () => {
  const switchUrl = (itemId: string) => `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
  const put = (req: OrgEnv["root"], itemId: string, payload: Record<string, unknown>) =>
    req({ method: "PUT", url: switchUrl(itemId), payload });
  const switchRow = (itemId: string) =>
    env.db
      .selectFrom("catalog_item_org_switches")
      .select("enabled")
      .where("item_id", "=", itemId)
      .where("org_id", "=", env.orgId)
      .executeTakeFirst();

  it("optional: listed off and switchable; switching on records content intent", async () => {
    const itemId = await importSkill(env);
    const item = (await orgList(env.mem)).find((i) => i.id === itemId);
    expect(item).toMatchObject({
      scope: "optional",
      state: "off",
      switchable: true,
      installed: null,
    });
    const r = await put(env.boss, itemId, { enabled: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().item).toMatchObject({
      id: itemId,
      state: "on",
      installed: null,
    });
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    expect(await switchRow(itemId)).toEqual({ enabled: true });
    // Switching on again is idempotent
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
  });

  it("switching off: a preview naming the agents using its skill, then the hash stores off intent", async () => {
    const itemId = await importSkill(env);
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    const skill = await env.db
      .selectFrom("platform_skills")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const agentId = randomUUID();
    await env.db
      .insertInto("agents")
      .values({
        id: agentId,
        org_id: env.orgId,
        owner_account_id: env.bossId,
        visibility: "private",
        current_version: 1,
      })
      .execute();
    await env.db
      .insertInto("agent_versions")
      .values({
        agent_id: agentId,
        version: 1,
        definition: JSON.stringify({
          name: "Helper",
          subagents: {
            inline: [
              { name: "helper", description: "Helps.", instructions: "Help.", skills: [skill.id] },
            ],
          },
        }),
        created_by: env.bossId,
      })
      .execute();
    const first = await put(env.boss, itemId, { enabled: false });
    expect(first.statusCode, first.body).toBe(200);
    const { preview, confirm } = first.json() as {
      preview: { agents: { id: string; name: string }[]; kept: { reason: string }[] };
      confirm: string;
    };
    expect(preview.agents).toEqual([
      { id: agentId, name: "Helper", uses: [{ kind: "skill", ref: skill.id }] },
    ]);
    // the platform skill goes off with the plugin (spec §5 rule 8): nothing is kept for it
    expect(preview.kept).toEqual([]);
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    const stale = await put(env.boss, itemId, { enabled: false, confirm: "0".repeat(64) });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("plugin.switch_stale");
    const done = await put(env.boss, itemId, { enabled: false, confirm });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().item).toMatchObject({ id: itemId, state: "off", installed: null });
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    expect(await switchRow(itemId)).toEqual({ enabled: false });
  });

  it("named: not_offered (shown) or absent (hidden) for an org not on the list, listed and switchable for one that is", async () => {
    const itemId = await importSkill(env);
    await setScope(env, itemId, "named", []);
    // Shown to other orgs (the default): requestable, not switchable
    expect((await orgList(env.boss)).find((i) => i.id === itemId)).toMatchObject({
      state: "not_offered",
      switchable: false,
      installed: null,
      request: null,
    });
    const shown = await put(env.boss, itemId, { enabled: true });
    expect(shown.statusCode).toBe(403);
    expect(shown.json().error.code).toBe("catalog.approval_required");
    // Hidden: absent, 404
    await env.db
      .updateTable("catalog_items")
      .set({ shown_to_others: false })
      .where("id", "=", itemId)
      .execute();
    expect(await orgList(env.boss)).toHaveLength(0);
    const r = await put(env.boss, itemId, { enabled: true });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("catalog.item_not_found");
    expect((await install(env.boss, env, itemId)).statusCode).toBe(404);
    await setScope(env, itemId, "named", [env.orgId]);
    // A named offer gives this org on intent before scope effects run.
    expect((await orgList(env.mem)).find((i) => i.id === itemId)).toMatchObject({
      scope: "named",
      state: "on",
      switchable: true,
    });
    const off = await put(env.boss, itemId, { enabled: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().item).toMatchObject({ state: "off" });
    expect(await switchRow(itemId)).toEqual({ enabled: false });
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
  });

  it("an extension's switch stops and starts the extension only: the plugin stays installed", async () => {
    // fake-tools-ui ships in this one plugin, with a skill and a connector template
    const itemId = await seedPlugin(env, { name: "fake-tools-ui", extension: true });
    await env.db
      .insertInto("extension_catalog_sources")
      .values({ plugin: "fake-tools-ui", item_id: itemId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    const url = `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`;
    const installs = () =>
      env.db.selectFrom("plugin_installs").select(["id", "status", "version"]).execute();
    const components = () =>
      env.db
        .selectFrom("plugin_install_components")
        .select(["kind", "ref", "created"])
        .orderBy("kind")
        .orderBy("ref")
        .execute();
    const connectors = () =>
      env.db
        .selectFrom("connectors")
        .select(["id", "status"])
        .where("org_id", "=", env.orgId)
        .execute();
    const skills = async () =>
      (await usableSkills(env.db, env.orgId)).map((x) => [x.origin, x.name]);
    const toolOffers = async () => {
      const r = await env.boss({
        method: "GET",
        url: `/api/v1/orgs/${env.orgId}/tools/extensions`,
      });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as { extensions: { plugin: string }[] }).extensions.map((e) => e.plugin);
    };
    const [connector] = await connectors();
    if (!connector) throw new Error("missing the plugin's template connector");
    await configureConnector(env, connector.id, { tools: false });
    const credentials = () =>
      env.db
        .selectFrom("secrets")
        .select(["namespace", "key", "updated_at"])
        .where("org_id", "=", env.orgId)
        .where("key", "like", `%${connector.id}%`)
        .orderBy("namespace")
        .orderBy("key")
        .execute();
    const before = {
      installs: await installs(),
      components: await components(),
      connectors: await connectors(),
      skills: await skills(),
      credentials: await credentials(),
    };
    expect(before.credentials).not.toHaveLength(0);
    expect(before.installs).toHaveLength(1);
    expect(before.connectors).toHaveLength(1);
    expect(before.skills).toEqual([["platform", "pdf-tools"]]);
    expect(await toolOffers()).toContain("fake-tools-ui");
    const listed = async () =>
      (
        (await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/extensions` })).json() as {
          extensions: { plugin: string; enabled: boolean; pluginUsable: boolean | null }[];
        }
      ).extensions.find((e) => e.plugin === "fake-tools-ui");
    expect(await listed()).toMatchObject({ enabled: true, pluginUsable: true });

    // Off: no preview, no uninstall; the extension alone stops
    const off = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().extension).toMatchObject({
      plugin: "fake-tools-ui",
      enabled: false,
      pluginUsable: true,
    });
    expect(await installs()).toEqual(before.installs);
    expect(await components()).toEqual(before.components);
    expect(await connectors()).toEqual(before.connectors);
    expect(await credentials()).toEqual(before.credentials);
    expect(await skills()).toEqual(before.skills);
    expect(await switchRow(itemId)).toEqual({ enabled: true });
    expect((await orgList(env.boss)).find((i) => i.id === itemId)).toMatchObject({ state: "on" });
    expect(await toolOffers()).not.toContain("fake-tools-ui");
    expect(
      (await enabledExtensionsQuery(env.db, env.orgId).execute()).map((r) => r.plugin),
    ).not.toContain("fake-tools-ui");
    expect(await listed()).toMatchObject({ enabled: false, pluginUsable: true });
    const audits = await env.db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("target", "=", "fake-tools-ui")
      .orderBy("id")
      .execute();
    expect(audits.map((a) => a.action)).not.toContain("plugin.org_uninstalled");
    expect(audits.at(-1)).toMatchObject({
      action: "org.plugin_config.updated",
      detail: { enabled: false, reason: "org_switch" },
    });

    // On again: no install, the same install row
    const on = await env.boss({ method: "PUT", url, payload: { enabled: true } });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json().extension).toMatchObject({ plugin: "fake-tools-ui", enabled: true });
    expect(await installs()).toEqual(before.installs);
    expect(await toolOffers()).toContain("fake-tools-ui");

    // The plugin's switch on while installed leaves a stopped extension stopped
    expect((await env.boss({ method: "PUT", url, payload: { enabled: false } })).statusCode).toBe(
      200,
    );
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    expect(await listed()).toMatchObject({ enabled: false });
    expect(await installs()).toEqual(before.installs);
  });

  it("a concurrent extension enable cannot leave it enabled after its bundle is turned off", async () => {
    const { itemId } = await importDeployedPlugin(env, "racing-extension");
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    const url = `/api/v1/orgs/${env.orgId}/extensions/racing-extension`;
    const extensionSwitch = (enabled: boolean) =>
      env.boss({ method: "PUT", url, payload: { enabled } });
    expect((await extensionSwitch(false)).statusCode).toBe(200);
    const preview = await put(env.boss, itemId, { enabled: false });
    expect(preview.statusCode, preview.body).toBe(200);
    const [bundleOff, extensionOn] = await Promise.all([
      put(env.boss, itemId, { enabled: false, confirm: preview.json().confirm }),
      extensionSwitch(true),
    ]);
    expect(bundleOff.statusCode, bundleOff.body).toBe(200);
    if (extensionOn.statusCode !== 200) {
      expect(extensionOn.statusCode, extensionOn.body).toBe(409);
      expect(extensionOn.json().error.code).toBe("extension.plugin_not_installed");
    }
    const enabled = async () =>
      (await enabledExtensionsQuery(env.db, env.orgId).execute()).map(({ plugin }) => plugin);
    expect(await switchRow(itemId)).toEqual({ enabled: false });
    expect(await enabled()).not.toContain("racing-extension");

    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    expect(await enabled()).toContain("racing-extension");
  });

  it("switching on an extension whose plugin is not installed is extension.plugin_not_installed; off writes nothing", async () => {
    const { itemId } = await importDeployedPlugin(env, "scoped-ext");
    const url = `/api/v1/orgs/${env.orgId}/extensions/scoped-ext`;
    const listed = async () =>
      (
        (await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/extensions` })).json() as {
          extensions: { plugin: string; enabled: boolean; pluginUsable: boolean | null }[];
        }
      ).extensions.find((e) => e.plugin === "scoped-ext");
    // still in the list (the plugin detail page and readiness read it), marked not installed
    expect(await listed()).toMatchObject({ enabled: false, pluginUsable: false });
    const on = await env.boss({ method: "PUT", url, payload: { enabled: true } });
    expect(on.statusCode, on.body).toBe(409);
    expect(on.json().error).toMatchObject({
      code: "extension.plugin_not_installed",
      details: [{ itemId, plugin: "scoped-ext" }],
    });
    expect(on.json().error.message).toContain("Plugins page");
    const off = await env.boss({ method: "PUT", url, payload: { enabled: false } });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().extension).toMatchObject({ plugin: "scoped-ext", enabled: false });
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    expect(await switchRow(itemId)).toBeUndefined();
    expect(
      await env.db
        .selectFrom("component_org_switches")
        .where("kind", "=", "extension")
        .select("enabled")
        .where("component_id", "=", "scoped-ext")
        .execute(),
    ).toEqual([]);
    // the plugin's switch installs it and starts the extension
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    expect(await listed()).toMatchObject({ enabled: true, pluginUsable: true });
  });

  it("uninstalling the plugin still disables its extension (plugin_uninstall) and keeps the org copy", async () => {
    const name = "uninstall-ext";
    const real = defineExtension({
      name,
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      permissions: {},
      config: { deployment: z.object({ region: z.string().optional() }) },
      setup() {},
    });
    const entry = [
      'import { defineExtension } from "@capybara-hq/plugin-sdk";',
      'import { z } from "zod";',
      `export default defineExtension({ name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [], permissions: {}, config: { deployment: z.object({ region: z.string().optional() }) }, setup() {} });`,
    ].join("\n");
    const { itemId } = await importDeployedPlugin(env, name, {
      manifest: { ...staticManifestOf(real) },
      entry,
    });
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    const saved = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/${name}/overrides`,
      payload: { values: { region: "eu" } },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const preview = await put(env.boss, itemId, { enabled: false });
    const off = await put(env.boss, itemId, { enabled: false, confirm: preview.json().confirm });
    expect(off.statusCode, off.body).toBe(200);
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    const audit = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "org.plugin_config.updated")
      .where("target", "=", name)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ enabled: false, reason: "plugin_uninstall" });
    expect(
      await env.db
        .selectFrom("extension_org_overrides")
        .select("plugin")
        .where("org_id", "=", env.orgId)
        .where("plugin", "=", name)
        .execute(),
    ).toHaveLength(1);
  });

  it("an extension's PUT with an invalid config fails before the plugin switches", async () => {
    const { itemId } = await importDeployedPlugin(env, "scoped-ext2");
    const r = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/scoped-ext2`,
      payload: { enabled: true, config: { a: 1 } },
    });
    expect(r.statusCode, r.body).toBe(400);
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    expect(
      await env.db
        .selectFrom("catalog_item_org_switches")
        .select("enabled")
        .where("item_id", "=", itemId)
        .execute(),
    ).toHaveLength(0);
  });

  describe("an extension with a required overridable secret the platform leaves empty", () => {
    /** Deploys a plugin whose extension's deployment config needs the overridable secret `apiKey`. */
    const deploy = async (name: string) => {
      const real = defineExtension({
        name,
        version: "1.0.0",
        sdk: "^0.1.0-rc.0",
        provides: [],
        permissions: {},
        config: {
          deployment: z.object({ apiKey: secret(z.string()), region: z.string().optional() }),
        },
        setup() {},
      });
      const entry = [
        'import { defineExtension, secret } from "@capybara-hq/plugin-sdk";',
        'import { z } from "zod";',
        `export default defineExtension({ name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [], permissions: {}, config: { deployment: z.object({ apiKey: secret(z.string()), region: z.string().optional() }) }, setup() {} });`,
      ].join("\n");
      const { itemId } = await importDeployedPlugin(env, name, {
        manifest: { ...staticManifestOf(real) },
        entry,
      });
      return { itemId, url: `/api/v1/orgs/${env.orgId}/extensions/${name}` };
    };

    it("switching its plugin on installs it and reports needsConfig until the org saves its copy", async () => {
      const name = "needs-key1";
      const { itemId, url } = await deploy(name);
      expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
      const r = await env.boss({ method: "PUT", url, payload: { enabled: true } });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().extension).toMatchObject({
        plugin: name,
        enabled: true,
        configurable: true,
        needsConfig: true,
      });
      expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(1);
      const saved = await env.boss({
        method: "PUT",
        url: `${url}/overrides`,
        payload: { values: { apiKey: "k-1" } },
      });
      expect(saved.statusCode, saved.body).toBe(200);
      const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/extensions` });
      expect(
        (list.json().extensions as { plugin: string }[]).find((e) => e.plugin === name),
      ).toMatchObject({ enabled: true, overrideState: "copy", needsConfig: false });
    });

    it("the switch body takes no config: 400 validation_failed, nothing installed", async () => {
      const name = "needs-key2";
      const { itemId, url } = await deploy(name);
      const r = await env.boss({
        method: "PUT",
        url,
        payload: { enabled: true, config: { apiKey: "k-1" } },
      });
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error.code).toBe("validation_failed");
      expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
      expect(await switchRow(itemId)).toBeUndefined();
    });
  });

  it("all is switchable (on unless switched off); builtin is not: switching off is 409 plugin.scope_locked", async () => {
    const allId = await importSkill(env, { name: "all-skill" });
    await setScope(env, allId, "all");
    // An all-scoped item has on intent before scope effects run.
    expect((await orgList(env.mem)).find((i) => i.id === allId)).toMatchObject({
      scope: "all",
      switchable: true,
      state: "on",
    });
    const off = await put(env.boss, allId, { enabled: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().item).toMatchObject({ state: "off" });
    expect(await switchRow(allId)).toEqual({ enabled: false });
    const builtinId = await importSkill(env, { name: "builtin-skill", skillName: "builtin-skill" });
    await setBuiltin(env, builtinId);
    expect((await orgList(env.mem)).find((i) => i.id === builtinId)).toMatchObject({
      builtin: true,
      state: "on",
      switchable: false,
      installed: null,
    });
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    const locked = await put(env.boss, builtinId, { enabled: false });
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.code).toBe("plugin.scope_locked");
  });

  it("an org admin switches an all plugin's extension off (the org's enabled set lacks it) and on again", async () => {
    const { itemId } = await importDeployedPlugin(env, "all-ext");
    const url = `/api/v1/orgs/${env.orgId}/extensions/all-ext`;
    // installed in the org (as the scope sync would), then scoped to every org
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    await setScope(env, itemId, "all");
    const enabled = async () =>
      (await enabledExtensionsQuery(env.db, env.orgId).execute()).map((r) => r.plugin);
    expect(await enabled()).toContain("all-ext");
    const view = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/extensions` });
    expect(view.statusCode, view.body).toBe(200);
    expect(
      (view.json() as { extensions: { plugin: string }[] }).extensions.find(
        (e) => e.plugin === "all-ext",
      ),
    ).toMatchObject({ catalogItem: { itemId, scope: "all" }, switchable: true });
    const preview = await put(env.boss, itemId, { enabled: false });
    expect(preview.statusCode, preview.body).toBe(200);
    const off = await put(env.boss, itemId, { enabled: false, confirm: preview.json().confirm });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().item).toMatchObject({ id: itemId, scope: "all", state: "off" });
    expect(await switchRow(itemId)).toEqual({ enabled: false });
    expect(await enabled()).not.toContain("all-ext");
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    // the admin list counts the org that turned it off
    const admin = await env.root({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(admin.statusCode, admin.body).toBe(200);
    expect(
      (admin.json() as { items: { id: string; offCount: number }[] }).items.find(
        (i) => i.id === itemId,
      )?.offCount,
    ).toBe(1);
    // The extension's switch does not install its plugin; the plugin's switch does
    const refused = await env.boss({ method: "PUT", url, payload: { enabled: true } });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.code).toBe("extension.plugin_not_installed");
    const on = await put(env.boss, itemId, { enabled: true });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json().item).toMatchObject({ id: itemId, state: "on" });
    expect(await switchRow(itemId)).toEqual({ enabled: true });
    expect(await enabled()).toContain("all-ext");
    const after = await env.root({ method: "GET", url: "/api/v1/admin/catalog/items" });
    expect(
      (after.json() as { items: { id: string; offCount: number }[] }).items.find(
        (i) => i.id === itemId,
      )?.offCount,
    ).toBe(0);
  });

  it("switching off an all dependency an on plugin needs keeps it on (rule 9, as for named)", async () => {
    const depId = await seedPlugin(env, { name: "dep", skills: ["dep-skill"], templates: false });
    const appId = await seedPlugin(env, {
      name: "app",
      skills: ["app-skill"],
      templates: false,
      dependencies: [{ name: "dep", version: "^1.0.0" }],
    });
    expect((await install(env.boss, env, appId)).statusCode).toBe(201);
    await setScope(env, depId, "all");
    const preview = await put(env.boss, depId, { enabled: false });
    expect(preview.statusCode, preview.body).toBe(200);
    const done = await put(env.boss, depId, { enabled: false, confirm: preview.json().confirm });
    expect(done.statusCode, done.body).toBe(200);
    // The dependent keeps the content usable without creating an ownership row.
    expect(done.json().item).toMatchObject({ id: depId, state: "on", switchable: true });
    expect(
      await env.db
        .selectFrom("plugin_installs")
        .select("item_id")
        .where("item_id", "=", depId)
        .execute(),
    ).toHaveLength(0);
  });

  it("an all-scoped plugin is on before install; its connector separately needs configuration", async () => {
    const itemId = await importTemplate(env);
    await setScope(env, itemId, "all");
    expect((await orgList(env.boss)).find((i) => i.id === itemId)?.state).toBe("on");
    const r = await put(env.boss, itemId, { enabled: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().item).toMatchObject({ state: "on" });
    const [c] = await templateConnectors(env, { itemId });
    const list = await env.boss({ method: "GET", url: `/api/v1/orgs/${env.orgId}/connectors` });
    expect(
      (list.json().connectors as { id: string; setup: string }[]).find((x) => x.id === c?.id)
        ?.setup,
    ).toBe("needs_config");
  });

  it("members read the list but cannot switch; disabled items are refused", async () => {
    const itemId = await importSkill(env);
    const m = await put(env.mem, itemId, { enabled: true });
    expect(m.statusCode).toBe(403);
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
    await setPolicy(env, itemId, "disabled");
    const d = await put(env.boss, itemId, { enabled: true });
    expect(d.statusCode).toBe(409);
    expect(d.json().error.code).toBe("plugin.disabled");
  });

  it("DELETE plugin-installs follows switch-off semantics: optional and all write switch false", async () => {
    const itemId = await seedPlugin(env, {
      name: "own-connectors",
      skills: [],
      templates: { own: {} },
    });
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    expect(await switchRow(itemId)).toEqual({ enabled: true });
    await uninstall(itemId);
    expect(await switchRow(itemId)).toEqual({ enabled: false });
    expect((await orgList(env.boss)).find((i) => i.id === itemId)).toMatchObject({
      state: "off",
      installed: null,
    });
    // all: installed through the alias, removable here like an optional one (layering §4)
    const allId = await seedPlugin(env, {
      name: "all-connectors",
      skills: [],
      templates: { other: {} },
    });
    expect((await install(env.boss, env, allId)).statusCode).toBe(201);
    await setScope(env, allId, "all");
    await uninstall(allId);
    expect(await switchRow(allId)).toEqual({ enabled: false });
    expect(await env.db.selectFrom("plugin_installs").select("id").execute()).toHaveLength(0);
  });

  it("an org outside a named item's list cannot enable its extension: no install through the extension, the plugin's is catalog.approval_required", async () => {
    const itemId = await seedPlugin(env, {
      name: "fake-tools-ui",
      extension: true,
      templates: false,
    });
    await env.db
      .insertInto("extension_catalog_sources")
      .values({ plugin: "fake-tools-ui", item_id: itemId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    await setScope(env, itemId, "named", []);
    const enable = () =>
      env.boss({
        method: "PUT",
        url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
        payload: { enabled: true },
      });
    const r = await enable();
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("extension.plugin_not_installed");
    const viaPlugin = await put(env.boss, itemId, { enabled: true });
    expect(viaPlugin.statusCode, viaPlugin.body).toBe(403);
    expect(viaPlugin.json().error.code).toBe("catalog.approval_required");
    await setScope(env, itemId, "named", [env.orgId]);
    expect((await put(env.boss, itemId, { enabled: true })).statusCode).toBe(200);
    // installed: the extension's own switch works now
    expect(
      (
        await env.boss({
          method: "PUT",
          url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
          payload: { enabled: false },
        })
      ).statusCode,
    ).toBe(200);
    expect((await enable()).statusCode).toBe(200);
  });
});
