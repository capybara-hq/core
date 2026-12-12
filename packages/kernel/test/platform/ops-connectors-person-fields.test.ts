import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { PLATFORM_EXCLUSIONS } from "../../src/platform/exclusions.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { Credentials } from "../../src/tools/credentials.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import {
  importPlugin,
  MCP_TOKEN,
  type OrgEnv,
  startOrgEnv,
  TEMPLATE_ID,
} from "../catalog/org-env.js";
import { mcpTemplate, templateFiles } from "../catalog/packages.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  createConv,
  enableConnectorExtensions,
  eventsOf,
  postMessage,
  waitForTerminal,
} from "../helpers/runs.js";
import { consentAndSubmit } from "../helpers/secure-input.js";

/**
 * Connector and catalog operations on person fields (platform web parity spec §7.2, Task 10): a
 * connector's credential comes from its auth method (ruling R3) and is typed by the person on the
 * card; adding a template connector and installing a plugin with a template connector run end to
 * end through the `Platform` tool, the approval decision and the sealed values. The credential is
 * found in no event, approval, audit row or log line. A connector's endpoint decides where it sends
 * requests (#1519): creating a custom connector, or moving an endpoint, is a person's on the web.
 */

/** A templates-only plugin whose template `github-mcp` has the setup guide `gh`. */
const guidePlugin = () =>
  pluginTgz({
    manifest: {
      name: "gh-guide",
      setupGuides: [{ id: "gh", place: "connector-template", templates: [TEMPLATE_ID] }],
    },
    files: {
      // the template's reviewed address is the fake server's
      ...templateFiles(TEMPLATE_ID, mcpTemplate({ endpoint: { url: env.mcp.url } }), {
        displayName: { zh: "GitHub 连接器", en: "GitHub MCP" },
      }),
      "guides/gh.md": [
        "# Set up {{templateName}}",
        "",
        "::: audience admin",
        '```yaml title="App manifest"',
        "scopes: [repo]",
        "```",
        ":::",
        "",
      ].join("\n"),
    },
  });

let env: OrgEnv;
let ops: PlatformOperations;
const lines: string[] = [];

beforeAll(async () => {
  env = await startOrgEnv({
    logger: createLogger("debug", { write: (line) => lines.push(line) }),
  });
  ops = env.k.app.get(PlatformOperations);
  await enableConnectorExtensions(env.k, env.orgId);
});
afterAll(async () => {
  await env?.stop();
});

const op = (id: string) => {
  const o = ops.get(id);
  if (o === null) throw new Error(`no operation ${id}`);
  return o;
};

const ctxOf = (over: Partial<OperationContext> = {}): OperationContext => ({
  orgId: env.orgId,
  actorAccountId: env.rootId,
  agentId: randomUUID(),
  conversationId: randomUUID(),
  runId: randomUUID(),
  signal: new AbortController().signal,
  errorRole: "superAdmin",
  ...over,
});

const personFieldsOf = async (id: string, input: unknown) => {
  const o = op(id);
  const personFields = o.personFields;
  if (personFields === undefined) throw new Error(`${id} has no person fields`);
  const ctx = ctxOf();
  return withOrgScope(ctx.orgId, () => personFields(o.input.parse(input), ctx));
};

type Ev<T extends ConversationEvent["type"]> = Extract<ConversationEvent, { type: T }>;
const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], t: T) =>
  evs.filter((e): e is Ev<T> => e.type === t);

/** A private agent with the Platform tool, as the org owner (also the super admin). */
async function platformAgent(name: string): Promise<string> {
  const res = await env.root({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/agents`,
    payload: {
      definition: {
        name,
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: builtinsOff("Platform"),
      },
      visibility: "private",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

/**
 * Calls one operation through the tool, approves its consent and submits `inputs` on its secure
 * input request (none when `inputs` is empty), and waits for the run: returns the secure input's
 * field paths and the tool result.
 */
async function callWithCard(
  agentId: string,
  operation: string,
  params: Record<string, unknown>,
  inputs: Record<string, string>,
) {
  const convId = await createConv(env.root, env.orgId, agentId);
  const call = { action: "call", operation, params };
  await postMessage(env.root, env.orgId, convId, `tool:Platform:${JSON.stringify(call)}`);
  const { paths } = await consentAndSubmit(env.db, env.root, env.orgId, convId, inputs);
  await waitForTerminal(env.db, convId, 1, 30_000);
  const result = ofType(await eventsOf(env.db, convId), "tool_result").at(-1)?.payload;
  return { convId, paths, result };
}

/** The value appears in no event, approval, audit row or log line. */
async function foundNowhere(value: string) {
  const events = await sql<{
    payload: unknown;
  }>`SELECT payload FROM capybara.conversation_events`.execute(env.db);
  expect(JSON.stringify(events.rows)).not.toContain(value);
  expect(
    JSON.stringify(await env.db.selectFrom("audit_events").selectAll().execute()),
  ).not.toContain(value);
  expect(JSON.stringify(await env.db.selectFrom("approvals").selectAll().execute())).not.toContain(
    value,
  );
  expect(lines.join("\n")).not.toContain(value);
}

describe("registration", () => {
  const MOVED = [
    "GET /api/v1/orgs/:orgId/connectors/kinds",
    "POST /api/v1/orgs/:orgId/connectors/preview",
    "PATCH /api/v1/orgs/:orgId/connectors/:connectorId",
    "POST /api/v1/orgs/:orgId/connectors/:connectorId/guide-ack",
    "PUT /api/v1/orgs/:orgId/connectors/:connectorId/credentials/org",
    "PUT /api/v1/orgs/:orgId/connectors/:connectorId/credentials/me",
    "DELETE /api/v1/orgs/:orgId/connectors/:connectorId/credentials/me",
    "POST /api/v1/orgs/:orgId/catalog/:itemId/install",
    "POST /api/v1/orgs/:orgId/connector-templates/:templateId/connectors",
  ];

  it("every moved route is an operation's mirror and no longer an exclusion", () => {
    const excluded = new Set(PLATFORM_EXCLUSIONS.map((e) => e.route));
    const mirrored = new Set(ops.all().flatMap((o) => o.mirrors));
    for (const route of MOVED) {
      expect(excluded.has(route), route).toBe(false);
      expect(mirrored.has(route), route).toBe(true);
    }
  });

  it("credential writes have person fields; setting your own credential is never remembered", () => {
    for (const id of [
      "connectors.set-org-credential",
      "connectors.set-my-credential",
      "connectors.add-from-template",
    ]) {
      expect(op(id).personFields, id).toBeTypeOf("function");
    }
    expect(op("connectors.set-my-credential")).toMatchObject({
      confirm: "personal",
      rememberable: false,
    });
    // a person's attestation and a destructive personal write: confirmed each time
    for (const id of ["connectors.guide-ack", "connectors.clear-my-credential"]) {
      expect(op(id), id).toMatchObject({ confirm: "personal", rememberable: false });
    }
    expect(op("connectors.kinds").confirm).toBe("read");
    expect(op("connectors.preview")).toMatchObject({ confirm: "read", omits: ["credential"] });
  });

  it("connectors.update refuses tools (ruling R4: per-tool policy is the agent's own permission)", () => {
    const o = op("connectors.update");
    expect(o.omits).toContain("tools");
    const id = randomUUID();
    expect(o.input.safeParse({ connectorId: id, name: "Docs" }).success).toBe(true);
    expect(
      o.input.safeParse({ connectorId: id, tools: { search: { defaultPolicy: "allow" } } }).success,
    ).toBe(false);
    expect(o.input.safeParse({ connectorId: id, allowUnannotated: true }).success).toBe(false);
  });
});

/** An API token of the org owner: what a script or an outside app calls the routes with. */
const ownerToken = async () =>
  (await env.k.app.get(ApiTokenService).createPersonal(env.rootId, { name: "script" })).token;

describe("custom connectors are a person's (#1519)", () => {
  const body = (over: Record<string, unknown> = {}) => ({
    name: "Docs",
    connector: "fake",
    endpoint: { url: env.mcp.url },
    auth: { type: "bearer", ownership: "org" },
    credential: { token: MCP_TOKEN },
    ...over,
  });

  it("the create route is a human-only exclusion: no operation creates a custom connector", () => {
    const route = "POST /api/v1/orgs/:orgId/connectors";
    expect(PLATFORM_EXCLUSIONS.find((e) => e.route === route)).toMatchObject({
      category: "human-only",
    });
    expect(ops.all().some((o) => o.mirrors.includes(route))).toBe(false);
    expect(ops.get("connectors.create")).toBeNull();
  });

  it("an API token may not create one: 403, nothing written, the server never called", async () => {
    const token = await ownerToken();
    const before = env.mcp.requests.length;
    const r = await env.k.http.inject({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      headers: { authorization: `Bearer ${token}` },
      payload: body({ name: "Scripted", slug: "scripted" }),
    });
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json().error.code).toBe("connector.destination_widening_not_allowed");
    expect(env.mcp.requests.length).toBe(before);
    const rows = await env.db
      .selectFrom("connectors")
      .select("id")
      .where("org_id", "=", env.orgId)
      .where("slug", "=", "scripted")
      .execute();
    expect(rows).toEqual([]);
  });

  it("connectors.preview hands the person the install wizard prefilled with the endpoint", async () => {
    const o = op("connectors.preview");
    const input = o.input.parse({ connector: "mcp", endpoint: { url: env.mcp.url }, name: "Docs" });
    expect(o.handoff?.(input, {}, ctxOf())).toEqual({
      kind: "handoff",
      title: { zh: "在网页上审阅并创建该连接器", en: "Review and create the connector on the web" },
      target: {
        type: "link",
        url: `/connectors/install?${new URLSearchParams({ kind: "mcp", endpoint: env.mcp.url, name: "Docs" })}`,
      },
    });
    const other = o.input.parse({ connector: "fake", endpoint: { url: env.mcp.url } });
    expect(o.handoff?.(other, {}, ctxOf())).toMatchObject({
      target: { type: "link", url: "/connectors/install" },
    });
  });

  it("a person creates one in a web session", async () => {
    const r = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: body(),
    });
    expect(r.statusCode, r.body).toBe(201);
  });
});

const injectionOf = async (connectorId: string, auth: unknown) =>
  withOrgScope(env.orgId, async () => {
    const provider = env.k.app.get(ToolRegistry).findConnector("fake");
    if (!provider) throw new Error("Expected the serving connector");
    const { rows } = await sql<{ endpoint: unknown }>`
      SELECT endpoint FROM capybara.connectors WHERE org_id = ${env.orgId} AND id = ${connectorId}
    `.execute(env.db);
    return env.k.app.get(Credentials).injection(env.orgId, connectorId, auth as never, env.rootId, {
      operation: "tool",
      connector: provider,
      endpoint: rows[0]?.endpoint,
    });
  });

describe("credentials", () => {
  const NEW_ORG_TOKEN = "tok-org-rotated-Pq83Zx51";
  const MY_TOKEN = "tok-personal-Wm27Lk90";
  const NEW_SECRET = "client-secret-rotated-Hb64Tr";

  const connectorId = async (slug: string) =>
    (
      await env.db
        .selectFrom("connectors")
        .select("id")
        .where("org_id", "=", env.orgId)
        .where("slug", "=", slug)
        .where("deleted_at", "is", null)
        .executeTakeFirstOrThrow()
    ).id;

  it("connectors.set-org-credential replaces the org token with the one typed on the card", async () => {
    const id = await connectorId("docs");
    const agentId = await platformAgent("Org credential setter");
    const { paths, result } = await callWithCard(
      agentId,
      "connectors.set-org-credential",
      { connectorId: id },
      { "credential.token": NEW_ORG_TOKEN },
    );
    expect(paths).toEqual(["credential.token"]);
    expect(result?.isError, result?.content).toBe(false);
    const inj = await injectionOf(id, { type: "bearer", ownership: "org" });
    expect(inj.headers?.Authorization).toBe(`Bearer ${NEW_ORG_TOKEN}`);
    const audit = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "connector.credential.set")
      .where("target", "=", id)
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({
      operation: "connectors.set-org-credential",
      inputsProvided: ["credential.token"],
    });
    await foundNowhere(NEW_ORG_TOKEN);
  });

  it("connectors.set-org-credential rotates an OAuth client: the id as a param, the secret on the card", async () => {
    const created = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: {
        name: "Auth app",
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: {
          type: "oauth_code",
          ownership: "personal",
          discovery: "manual",
          authorizationUrl: "https://auth.example.com/authorize",
          tokenUrl: "https://auth.example.com/token",
          client: "manual",
        },
        credential: { clientId: "cid-old", clientSecret: "client-secret-old" },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { connector: { id: string } }).connector.id;
    const o = op("connectors.set-org-credential");
    // the client id is required for an OAuth connector
    expect(
      await withOrgScope(env.orgId, () =>
        o.precheck?.(o.input.parse({ connectorId: id }), ctxOf()),
      ),
    ).toMatchObject({
      ok: false,
      code: "validation_failed",
    });
    const agentId = await platformAgent("Client rotator");
    const { paths, result } = await callWithCard(
      agentId,
      "connectors.set-org-credential",
      { connectorId: id, client: { clientId: "cid-new" }, askPerson: ["client.clientSecret"] },
      { "client.clientSecret": NEW_SECRET },
    );
    expect(paths).toEqual(["client.clientSecret"]);
    expect(result?.isError, result?.content).toBe(false);
    const client = await withOrgScope(env.orgId, () =>
      env.k.app.get(Credentials).oauthClient(env.orgId, id),
    );
    expect(client).toMatchObject({ clientId: "cid-new", clientSecret: NEW_SECRET });
    await foundNowhere(NEW_SECRET);
  });

  it("connectors.set-my-credential stores your own token typed on the card", async () => {
    const created = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: {
        name: "Mine",
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: { type: "bearer", ownership: "personal" },
        credential: { token: MCP_TOKEN },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { connector: { id: string } }).connector.id;
    // cleared first, so the stored token can only come from the card
    await withOrgScope(env.orgId, () =>
      op("connectors.clear-my-credential").run({ connectorId: id }, ctxOf()),
    );
    const cleared = (await withOrgScope(env.orgId, () =>
      op("connectors.get").run({ connectorId: id }, ctxOf()),
    )) as {
      connector: { credential: { status: string } };
    };
    expect(cleared.connector.credential.status).toBe("missing");
    const agentId = await platformAgent("Own credential setter");
    const { paths, result } = await callWithCard(
      agentId,
      "connectors.set-my-credential",
      { connectorId: id },
      { "credential.token": MY_TOKEN },
    );
    expect(paths).toEqual(["credential.token"]);
    expect(result?.isError, result?.content).toBe(false);
    const inj = await injectionOf(id, { type: "bearer", ownership: "personal" });
    expect(inj.headers?.Authorization).toBe(`Bearer ${MY_TOKEN}`);
    await foundNowhere(MY_TOKEN);
  });
});

describe("a plugin with a template connector", () => {
  let itemId = "";

  it("plugins.install takes no connector input: no person fields, no template params", async () => {
    itemId = await importPlugin(env, await guidePlugin());
    const o = op("plugins.install");
    expect(o.personFields).toBeUndefined();
    expect(
      o.input.safeParse({ itemId, templates: { [TEMPLATE_ID]: { name: "GitHub" } } }).success,
    ).toBe(false);
    expect(o.input.safeParse({ itemId, askPerson: [] }).success).toBe(false);
    // the route's own limits: an id is a non-empty string
    expect(o.input.safeParse({ itemId, templatesOn: [""] }).success).toBe(false);
    expect(o.input.safeParse({ itemId, templatesOn: [TEMPLATE_ID] }).success).toBe(true);
  });

  it("plugins.install installs without a card field; the template connector waits needs_config until connectors.set-org-credential", async () => {
    // the plugin the test above imported
    const agentId = await platformAgent("Installer");
    const { paths, result } = await callWithCard(agentId, "plugins.install", { itemId }, {});
    expect(paths).toEqual([]);
    expect(result?.isError, result?.content).toBe(false);
    const install = await env.db
      .selectFrom("plugin_installs")
      .select(["id", "status"])
      .where("org_id", "=", env.orgId)
      .where("item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(install.status).toBe("on");
    const connector = await env.db
      .selectFrom("connectors")
      .select(["id", "catalog_item_id"])
      .where("org_id", "=", env.orgId)
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .executeTakeFirstOrThrow();
    const before = (await withOrgScope(env.orgId, () =>
      op("connectors.get").run({ connectorId: connector.id }, ctxOf()),
    )) as {
      connector: { credential: unknown; setup: string };
    };
    expect(before.connector).toMatchObject({
      setup: "needs_config",
      credential: { ownership: "org", status: "missing" },
    });
    const set = await callWithCard(
      await platformAgent("Configurer"),
      "connectors.set-org-credential",
      { connectorId: connector.id },
      { "credential.token": MCP_TOKEN },
    );
    expect(set.result?.isError, set.result?.content).toBe(false);
    const read = (await withOrgScope(env.orgId, () =>
      op("connectors.get").run({ connectorId: connector.id }, ctxOf()),
    )) as {
      connector: { credential: unknown; setup: string };
    };
    expect(read.connector).toMatchObject({
      setup: "ready",
      credential: { ownership: "org", status: "connected" },
    });
    await foundNowhere(MCP_TOKEN);

    // installed now: a second install is refused before the card
    const o = op("plugins.install");
    expect(
      await withOrgScope(env.orgId, () => o.precheck?.(o.input.parse({ itemId }), ctxOf())),
    ).toMatchObject({
      ok: false,
      code: "plugin.already_installed",
    });
  });

  /** The live connectors of the plugin's template in the org. */
  const templateConnectors = () =>
    env.db
      .selectFrom("connectors")
      .select(["id", "guide_ack"])
      .where("org_id", "=", env.orgId)
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .orderBy("created_at")
      .execute();

  it("connectors.guide-ack records the guide the person confirmed on the card", async () => {
    const [c] = await templateConnectors();
    if (c === undefined) throw new Error("no template connector");
    await env.db
      .updateTable("connectors")
      .set({ guide_ack: null })
      .where("id", "=", c.id)
      .execute();
    const read = (await withOrgScope(env.orgId, () =>
      op("connectors.get").run({ connectorId: c.id }, ctxOf()),
    )) as {
      connector: { setupGuide: { guideId: string; hash: string } | null };
    };
    expect(read.connector.setupGuide).toMatchObject({ guideId: "gh" });
    const hash = read.connector.setupGuide?.hash as string;
    // a hash that is not the current guide's is refused before the card
    const o = op("connectors.guide-ack");
    expect(
      await withOrgScope(env.orgId, () =>
        o.precheck?.(o.input.parse({ connectorId: c.id, hash: "0".repeat(64) }), ctxOf()),
      ),
    ).toMatchObject({ ok: false, code: "connector.guide_changed" });
    const agentId = await platformAgent("Guide acker");
    const { paths, result } = await callWithCard(
      agentId,
      "connectors.guide-ack",
      { connectorId: c.id, hash },
      {},
    );
    expect(paths).toEqual([]);
    expect(result?.isError, result?.content).toBe(false);
    const [after] = await templateConnectors();
    expect(after?.guide_ack).toMatchObject({ guideId: "gh", hash });
    const audit = await env.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "connector.guide_confirmed")
      .where("target", "=", c.id)
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ via: "agent", operation: "connectors.guide-ack" });
  });

  it("connectors.add-from-template creates one more connector with the token typed on the card", async () => {
    const tpl = await env.db
      .selectFrom("platform_connector_templates")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const t = await personFieldsOf("connectors.add-from-template", {
      templateId: tpl.id,
      name: "Ops GitHub",
    });
    // the card names the template, not the model's name
    expect(t.target.en).toBe("Connector GitHub MCP (org)");
    const agentId = await platformAgent("Template user");
    const { paths, result } = await callWithCard(
      agentId,
      "connectors.add-from-template",
      { templateId: tpl.id, name: "Ops GitHub", endpoint: { url: env.mcp.url } },
      { "credential.token": MCP_TOKEN },
    );
    expect(paths).toEqual(["credential.token"]);
    expect(result?.isError, result?.content).toBe(false);
    const all = await templateConnectors();
    expect(all).toHaveLength(2);
    const read = (await withOrgScope(env.orgId, () =>
      op("connectors.get").run({ connectorId: all[1]?.id }, ctxOf()),
    )) as {
      connector: { name: string; credential: unknown };
    };
    expect(read.connector).toMatchObject({
      name: "Ops GitHub",
      credential: { ownership: "org", status: "connected" },
    });
  });

  it("moving a template connector's address is refused to this tool and to a token; a person does it (#1519)", async () => {
    const tpl = await env.db
      .selectFrom("platform_connector_templates")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const moved = { url: "https://elsewhere.example.com/mcp" };
    // one more connector, off the template's address: refused before the card, and by the run
    const add = op("connectors.add-from-template");
    const addInput = add.input.parse({ templateId: tpl.id, endpoint: moved });
    expect(await withOrgScope(env.orgId, () => add.precheck?.(addInput, ctxOf()))).toMatchObject({
      ok: false,
      code: "connector.destination_widening_not_allowed",
    });
    await expect(withOrgScope(env.orgId, () => add.run(addInput, ctxOf()))).rejects.toMatchObject({
      code: "connector.destination_widening_not_allowed",
    });
    // the template's own address passes the precheck
    expect(
      await withOrgScope(env.orgId, () =>
        add.precheck?.(
          add.input.parse({ templateId: tpl.id, endpoint: { url: env.mcp.url } }),
          ctxOf(),
        ),
      ),
    ).toEqual({ ok: true });
    const token = await ownerToken();
    const viaToken = await env.k.http.inject({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connector-templates/${tpl.id}/connectors`,
      headers: { authorization: `Bearer ${token}` },
      payload: { config: { endpoint: moved, credential: { token: MCP_TOKEN } } },
    });
    expect(viaToken.statusCode, viaToken.body).toBe(403);
    expect(viaToken.json().error.code).toBe("connector.destination_widening_not_allowed");

    // an existing template connector's endpoint: the same
    const [c] = await templateConnectors();
    if (c === undefined) throw new Error("no template connector");
    const update = op("connectors.update");
    const updateInput = update.input.parse({ connectorId: c.id, endpoint: moved });
    expect(
      await withOrgScope(env.orgId, () => update.precheck?.(updateInput, ctxOf())),
    ).toMatchObject({ ok: false, code: "connector.destination_widening_not_allowed" });
    await expect(
      withOrgScope(env.orgId, () => update.run(updateInput, ctxOf())),
    ).rejects.toMatchObject({ code: "connector.destination_widening_not_allowed" });
    const patch = (headers: Record<string, string>) =>
      env.k.http.inject({
        method: "PATCH",
        url: `/api/v1/orgs/${env.orgId}/connectors/${c.id}`,
        headers,
        payload: { endpoint: moved },
      });
    const tokenPatch = await patch({ authorization: `Bearer ${token}` });
    expect(tokenPatch.statusCode, tokenPatch.body).toBe(403);
    expect(tokenPatch.json().error.code).toBe("connector.destination_widening_not_allowed");
    const stored = await env.db
      .selectFrom("connectors")
      .select("endpoint")
      .where("id", "=", c.id)
      .executeTakeFirstOrThrow();
    expect(stored.endpoint).toMatchObject({ url: env.mcp.url });
    // a person in a web session moves it
    const byPerson = await env.root({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${c.id}`,
      payload: { endpoint: moved },
    });
    expect(byPerson.statusCode, byPerson.body).toBe(200);
  });
});

describe("an agent's connectors.preview follows its effective WebFetch policy (#1519)", () => {
  /** An agent of the org owner with `definition` on top of a minimal one. */
  const agentWith = async (definition: Record<string, unknown>) => {
    const res = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents`,
      payload: {
        definition: {
          name: `preview-${randomUUID().slice(0, 8)}`,
          instructions: "Be helpful.",
          model: { provider: "model-fake", model: "fake-1" },
          ...definition,
        },
        visibility: "private",
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { agent: { id: string } }).agent.id;
  };
  /** An agent that leaves WebFetch on with no policy of its own. */
  let open: string;
  beforeAll(async () => {
    open = await agentWith({});
  });

  const setWebFetch = async (policy: "allow" | "ask" | "deny" | null) => {
    await env.db.deleteFrom("org_tool_policies").where("org_id", "=", env.orgId).execute();
    if (policy === null) return;
    await env.db
      .insertInto("org_tool_policies")
      .values({ org_id: env.orgId, tool_key: "WebFetch", policy, unattended_policy: policy })
      .execute();
  };
  /** The preview as the Platform tool runs it for an agent; the requests the server received. */
  const agentPreview = async (agentId = open) => {
    const o = op("connectors.preview");
    const before = env.mcp.requests.length;
    const ctx = ctxOf({ agentId });
    const outcome = await withOrgScope(ctx.orgId, () =>
      o.run(o.input.parse({ connector: "fake", endpoint: { url: env.mcp.url } }), ctx),
    ).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: error as { code?: string; message: string } }),
    );
    return { outcome, sent: env.mcp.requests.length - before };
  };

  afterAll(async () => {
    await setWebFetch(null);
  });

  it("is refused, with nothing sent, when the org turns WebFetch off or has it ask", async () => {
    for (const policy of ["deny", "ask"] as const) {
      await setWebFetch(policy);
      const { outcome, sent } = await agentPreview();
      expect(sent, policy).toBe(0);
      expect("error" in outcome && outcome.error.code, policy).toBe(
        "connector.preview_web_fetch_off",
      );
      if ("error" in outcome) expect(outcome.error.message).toContain("WebFetch");
    }
  });

  it("calls the endpoint's server when the org allows WebFetch", async () => {
    for (const policy of [null, "allow"] as const) {
      await setWebFetch(policy);
      const { outcome, sent } = await agentPreview();
      expect("result" in outcome, JSON.stringify(outcome)).toBe(true);
      expect(sent, String(policy)).toBeGreaterThan(0);
    }
  });

  it("is refused, with nothing sent, when the agent turns WebFetch off though the org allows it", async () => {
    await setWebFetch("allow");
    const agents = [
      await agentWith({ disabledTools: [{ kind: "builtin", name: "WebFetch" }] }),
      await agentWith({ toolPolicies: { WebFetch: "deny" } }),
      await agentWith({ toolPolicies: { WebFetch: "ask" } }),
    ];
    for (const agentId of agents) {
      const { outcome, sent } = await agentPreview(agentId);
      expect(sent).toBe(0);
      expect("error" in outcome && outcome.error.code).toBe("connector.preview_web_fetch_off");
      if ("error" in outcome) expect(outcome.error.message).toContain("this agent");
    }
  });

  it("an agent allowed at both levels previews (another builtin off changes nothing)", async () => {
    await setWebFetch("allow");
    const other = await agentWith({ disabledTools: [{ kind: "builtin", name: "WebSearch" }] });
    for (const agentId of [open, other]) {
      const { outcome, sent } = await agentPreview(agentId);
      expect("result" in outcome, JSON.stringify(outcome)).toBe(true);
      expect(sent).toBeGreaterThan(0);
    }
  });

  it("a person's preview on the web works whatever the org's WebFetch policy", async () => {
    await setWebFetch("deny");
    const before = env.mcp.requests.length;
    const res = await env.root({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors/preview`,
      payload: { connector: "fake", endpoint: { url: env.mcp.url } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(env.mcp.requests.length).toBeGreaterThan(before);
  });
});
