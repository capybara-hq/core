import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceProviderSelection } from "../../src/devices/device-provider-selection.js";
import type { AccountsService } from "../../src/identity/accounts.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import { Credentials } from "../../src/tools/credentials.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { enableExtensions, startKernel, type TestKernel } from "../helpers/runs.js";

// `GET /api/v1/orgs/:orgId/readiness` (acceptance round 2, finding 2): whether the org can run
// (extension state first, then the model lists of the providers past that gate, as the agent form
// reads them), and the agents visible to the caller.

const NEEDS_CONFIG = fileURLToPath(
  new URL("../fixtures/plugins/model-needs-config/index.ts", import.meta.url),
);
/** A provider whose required key is overridable: the platform leaves it for each org to fill. */
const ORG_KEY = fileURLToPath(
  new URL("../fixtures/plugins/model-org-key/index.ts", import.meta.url),
);
const DEVICE = fileURLToPath(new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url));
const CONNECTOR = fileURLToPath(
  new URL("../fixtures/plugins/mem-connector/index.ts", import.meta.url),
);
const NO_OPTIONAL_STEPS = {
  members: false,
  sandbox: false,
  connectors: false,
  channels: false,
  skills: false,
  connections: false,
  device: false,
};
const EMPTY_CHECKLIST = { optional: NO_OPTIONAL_STEPS, checklistDismissed: false };
const errCode = (res: { json(): unknown }) =>
  (res.json() as { error: { code: string } }).error.code;
const PW = "correct horse battery";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let members: MembersService;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  members = testMembers(db);
});
afterEach(async () => {
  // Each test closes its kernel first. CASCADE also clears bootstrapped catalog and install rows.
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
});
afterAll(async () => {
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

async function boot(
  extensions: string[],
  extensionConfig: Record<string, unknown> = {},
  bootstrap?: Awaited<ReturnType<typeof bootstrapFixture>>,
) {
  await redis.flushdb();
  return startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      extensions,
      extensionPermissions: { autoApprove: true },
      extensionConfig,
    }),
    {
      env: {},
      logger: createLogger("error", { write: () => {} }),
      ...(bootstrap
        ? { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest }
        : {}),
    },
  );
}

type Req = ReturnType<typeof asUser>;

async function session(k: TestKernel, login: string): Promise<Req> {
  const req = asUser(k.http, cookieJar());
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return req;
}

async function ownerOrg(k: TestKernel) {
  const owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  const req = await session(k, "owner");
  return { owner, req, orgId: await createOrg(req, "Acme") };
}

async function createOrg(req: Req, name: string) {
  const res = await req({ method: "POST", url: "/api/v1/orgs", payload: { name } });
  expect(res.statusCode).toBe(201);
  return (res.json() as { org: { id: string } }).org.id;
}

const readiness = async (req: Req, orgId: string) => {
  const res = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/readiness` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as {
    modelProvider: string;
    orgFixableProviders: { provider: string; reason: string; needsOrgConfig: boolean }[];
    unusableProviders: Record<string, unknown>[];
    agents: number;
    optional: typeof NO_OPTIONAL_STEPS;
    checklistDismissed: boolean;
  };
};

describe("org readiness", () => {
  it("reads optional checklist steps in the caller's organization and accounts for personal setup", async () => {
    const root = await mkdtemp(join(tmpdir(), "capybara-readiness-"));
    const k = await boot([MODEL_FAKE, DEVICE, CONNECTOR], {
      "model-fake": { models: [{ id: "fake-1" }] },
      "device-fake": { root },
    });
    try {
      const { owner, req, orgId } = await ownerOrg(k);
      const otherOrg = await createOrg(req, "Beta");
      expect(await readiness(req, orgId)).toMatchObject(EMPTY_CHECKLIST);
      await enableExtensions(raw, orgId, "model-fake", "mem-connector");
      const agent = await req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/agents`,
        payload: {
          visibility: "org",
          definition: {
            name: "Helper",
            instructions: "Be helpful.",
            model: { provider: "model-fake", model: "fake-1" },
          },
        },
      });
      expect(agent.statusCode, agent.body).toBe(201);
      const agentId = (agent.json() as { agent: { id: string } }).agent.id;
      const inviteId = randomUUID();
      await db
        .insertInto("invitations")
        .values({
          id: inviteId,
          org_id: orgId,
          token_hash: randomUUID(),
          role: "member",
          created_by: owner.id,
          expires_at: new Date(0),
        })
        .execute();
      const connectorId = randomUUID();
      await db
        .insertInto("connectors")
        .values({
          id: connectorId,
          org_id: orgId,
          slug: "demo",
          name: "Demo",
          connector: "mem",
          auth: JSON.stringify({ type: "oauth_code", ownership: "personal", client: "manual" }),
          created_by: owner.id,
        })
        .execute();
      await db
        .insertInto("devices")
        .values({
          id: randomUUID(),
          org_id: orgId,
          owner_kind: "personal",
          owner_account_id: owner.id,
          provider: "device-fake",
        })
        .execute();
      expect(await readiness(req, orgId)).toMatchObject(EMPTY_CHECKLIST);
      await db
        .updateTable("invitations")
        .set({ expires_at: new Date("2100-01-01") })
        .where("id", "=", inviteId)
        .execute();
      expect((await readiness(req, orgId)).optional.members).toBe(true);
      await db
        .updateTable("invitations")
        .set({ revoked_at: new Date() })
        .where("id", "=", inviteId)
        .execute();
      expect((await readiness(req, orgId)).optional.members).toBe(false);

      const peer = await accounts.createLocal({ login: "peer", displayName: "Peer", password: PW });
      await members.add(orgId, peer.id, "member", owner.id);
      await enableExtensions(raw, orgId, "device-fake");
      const creds = k.app.get(Credentials);
      await withOrgScope(orgId, async () => {
        await creds.setOAuthClient(orgId, connectorId, {
          clientId: "test",
          authMethod: "none",
          tokenEndpoint: "https://example.com/token",
        });
        await creds.setOAuthTokens(
          orgId,
          connectorId,
          { kind: "user", accountId: owner.id },
          {
            access_token: "test",
            expires_at: null,
            token_type: "Bearer",
          },
        );
      });
      await db
        .insertInto("channel_connections")
        .values({
          id: randomUUID(),
          org_id: orgId,
          plugin: "test-channel",
          name: "Demo",
          agent_id: agentId,
          config: JSON.stringify({}),
          created_by: owner.id,
        })
        .execute();
      const skillId = randomUUID();
      await db
        .insertInto("skills")
        .values({
          id: skillId,
          org_id: orgId,
          scope: "org",
          agent_id: null,
          name: "demo-skill",
          description: "Demo",
          current_version: 1,
          created_by: owner.id,
        })
        .execute();
      await db
        .insertInto("skill_versions")
        .values({
          skill_id: skillId,
          version: 1,
          manifest: JSON.stringify({ name: "demo-skill", description: "Demo", files: [] }),
          object_prefix: `skills/${skillId}/`,
          created_by: owner.id,
        })
        .execute();
      await db
        .insertInto("devices")
        .values({
          id: randomUUID(),
          org_id: orgId,
          owner_kind: "personal",
          owner_account_id: owner.id,
          provider: "device-local",
        })
        .execute();

      expect((await readiness(req, orgId)).optional).toEqual({
        members: true,
        sandbox: true,
        connectors: true,
        channels: true,
        skills: true,
        connections: true,
        device: true,
      });
      expect(await readiness(req, otherOrg)).toMatchObject(EMPTY_CHECKLIST);
      const peerReq = await session(k, "peer");
      expect((await readiness(peerReq, orgId)).optional).toEqual({
        ...NO_OPTIONAL_STEPS,
        skills: true,
      });
    } finally {
      await k.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires a device for a dial-in provider and counts an on-demand provider without one", async () => {
    const root = await mkdtemp(join(tmpdir(), "capybara-readiness-sandbox-"));
    const local = "device-local";
    const bootstrap = await bootstrapFixture([
      { bytes: await fakeDialInPkg({ name: local }), required: false },
    ]);
    try {
      const k = await boot([DEVICE], { "device-fake": { root } }, bootstrap);
      try {
        // Startup awaits bootstrap. Check that the optional pin was installed before opting in.
        const install = await db
          .selectFrom("extension_installs")
          .select(["catalog_item_id", "desired_state"])
          .where("name", "=", local)
          .executeTakeFirst();
        expect(install).toEqual({ catalog_item_id: expect.any(String), desired_state: "enabled" });
        const { owner, req, orgId } = await ownerOrg(k);
        const otherOrg = await createOrg(req, "Beta");
        await enableExtensions(raw, orgId, local);
        await enableExtensions(raw, otherOrg, local);
        const providers = k.app.get(DeviceProviderSelection);
        const serving = await withOrgScope(orgId, () => providers.onInOrg(orgId));
        expect(serving.map((provider) => provider.plugin)).toContain(local);
        expect((await readiness(req, orgId)).optional.sandbox).toBe(false);

        const peer = await accounts.createLocal({
          login: "peer",
          displayName: "Peer",
          password: PW,
        });
        await members.add(orgId, peer.id, "member", owner.id);
        const id = randomUUID();
        await db
          .insertInto("devices")
          .values({
            id,
            org_id: orgId,
            owner_kind: "personal",
            owner_account_id: peer.id,
            provider: local,
          })
          .execute();
        expect((await readiness(req, orgId)).optional.sandbox).toBe(true);
        expect((await readiness(req, otherOrg)).optional.sandbox).toBe(false);

        await accounts.createLocal({
          login: "provider-pause-admin",
          password: PW,
          displayName: "Provider admin",
          superAdmin: true,
        });
        const admin = await session(k, "provider-pause-admin");
        const policy = `/api/v1/admin/capability-availability/device-provider/${local}`;
        const setEnabled = (enabled: boolean) =>
          admin({ method: "PUT", url: policy, payload: { enabled } });
        expect((await setEnabled(false)).statusCode).toBe(200);
        try {
          expect(await readiness(req, orgId)).toMatchObject({ optional: { sandbox: true } });
          expect(await readiness(req, otherOrg)).toMatchObject({
            optional: { sandbox: false },
            sandboxPaused: true,
          });
        } finally {
          await setEnabled(true);
        }

        await db
          .updateTable("devices")
          .set({ deleted_at: new Date() })
          .where("id", "=", id)
          .execute();
        expect((await readiness(req, orgId)).optional.sandbox).toBe(false);
        await enableExtensions(raw, otherOrg, "device-fake");
        expect((await readiness(req, otherOrg)).optional.sandbox).toBe(true);
      } finally {
        await k.close();
      }
    } finally {
      await bootstrap.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("counts an agent skill only while it is live and has its current version", async () => {
    const k = await boot([MODEL_FAKE], { "model-fake": { models: [{ id: "fake-1" }] } });
    try {
      const { owner, req, orgId } = await ownerOrg(k);
      const otherOrg = await createOrg(req, "Beta");
      await enableExtensions(raw, orgId, "model-fake");
      const agent = await req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/agents`,
        payload: {
          visibility: "org",
          definition: {
            name: "Helper",
            instructions: "Be helpful.",
            model: { provider: "model-fake", model: "fake-1" },
          },
        },
      });
      expect(agent.statusCode, agent.body).toBe(201);
      const agentId = (agent.json() as { agent: { id: string } }).agent.id;
      const skillId = randomUUID();
      await db
        .insertInto("skills")
        .values({
          id: skillId,
          org_id: orgId,
          scope: "agent",
          agent_id: agentId,
          name: "agent-skill",
          description: "An agent's own skill",
          current_version: 1,
          created_by: owner.id,
        })
        .execute();
      expect((await readiness(req, orgId)).optional.skills).toBe(false);

      await db
        .insertInto("skill_versions")
        .values({
          skill_id: skillId,
          version: 1,
          manifest: JSON.stringify({ name: "agent-skill", description: "Demo", files: [] }),
          object_prefix: `skills/${skillId}/`,
          created_by: owner.id,
        })
        .execute();
      expect((await readiness(req, orgId)).optional.skills).toBe(true);
      expect((await readiness(req, otherOrg)).optional.skills).toBe(false);

      await db
        .updateTable("skills")
        .set({ deleted_at: new Date() })
        .where("id", "=", skillId)
        .execute();
      expect((await readiness(req, orgId)).optional.skills).toBe(false);
    } finally {
      await k.close();
    }
  });

  it("counts a platform skill only while it is effective and excludes builtin skills", async () => {
    const k = await boot([]);
    const builtinItem = randomUUID();
    const optionalItem = randomUUID();
    const builtinSkill = randomUUID();
    const optionalSkill = randomUUID();
    try {
      const { req, orgId } = await ownerOrg(k);
      for (const { itemId, skillId, name, builtin } of [
        { itemId: builtinItem, skillId: builtinSkill, name: "builtin-demo", builtin: true },
        { itemId: optionalItem, skillId: optionalSkill, name: "optional-demo", builtin: false },
      ]) {
        await db
          .insertInto("catalog_items")
          .values({
            id: itemId,
            name,
            package_name: `@test/${name}`,
            publisher: "Test",
            description: name,
            latest_version: "1.0.0",
            builtin,
          })
          .execute();
        await db
          .insertInto("platform_skills")
          .values({
            id: skillId,
            name,
            plugin_name: name,
            catalog_item_id: itemId,
            description: name,
            current_version: 1,
            scope_mode: builtin ? "follow" : "own",
          })
          .execute();
        await db
          .insertInto("platform_skill_versions")
          .values({
            skill_id: skillId,
            version: 1,
            manifest: JSON.stringify({ name, description: name, files: [] }),
            object_prefix: `platform/skills/${skillId}/`,
          })
          .execute();
        expect((await readiness(req, orgId)).optional.skills).toBe(false);
      }
      await db
        .insertInto("component_org_switches")
        .values({
          kind: "skill",
          component_id: optionalSkill,
          org_id: orgId,
          enabled: true,
        })
        .execute();
      expect((await readiness(req, orgId)).optional.skills).toBe(true);
      await db
        .updateTable("catalog_items")
        .set({ disabled: true })
        .where("id", "=", optionalItem)
        .execute();
      expect((await readiness(req, orgId)).optional.skills).toBe(false);
    } finally {
      await db
        .deleteFrom("component_org_switches")
        .where("kind", "=", "skill")
        .where("component_id", "=", optionalSkill)
        .execute();
      await db
        .deleteFrom("platform_skills")
        .where("id", "in", [builtinSkill, optionalSkill])
        .execute();
      await db.deleteFrom("catalog_items").where("id", "in", [builtinItem, optionalItem]).execute();
      await k.close();
    }
  });

  it("dismisses the checklist idempotently for one account in one organization", async () => {
    const k = await boot([]);
    try {
      const { owner, req, orgId } = await ownerOrg(k);
      const otherOrg = await createOrg(req, "Beta");
      const peer = await accounts.createLocal({ login: "peer", displayName: "Peer", password: PW });
      await members.add(orgId, peer.id, "guest", owner.id);
      const other = await session(k, "peer");
      const url = `/api/v1/orgs/${orgId}/readiness`;
      const dismiss = (caller: Req, id = orgId) =>
        caller({ method: "POST", url: `/api/v1/orgs/${id}/readiness/dismiss` });
      const unauthenticated = await k.http.inject({
        method: "POST",
        url: `${url}/dismiss`,
        headers: { "x-capybara-csrf": "1" },
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(errCode(unauthenticated)).toBe("auth.required");
      const outsider = await dismiss(other, otherOrg);
      expect(outsider.statusCode).toBe(404);
      expect(errCode(outsider)).toBe("org.not_found");
      const { token } = await apiTokensFor(db).createService(orgId, {
        name: "ci",
        role: "admin",
        createdBy: owner.id,
      });
      const headers = { authorization: `Bearer ${token}` };
      const service = await k.http.inject({ method: "POST", url: `${url}/dismiss`, headers });
      expect(service.statusCode).toBe(403);
      expect(errCode(service)).toBe("forbidden");
      expect((await dismiss(req)).statusCode).toBe(204);
      expect((await dismiss(req)).statusCode).toBe(204);
      expect((await readiness(await session(k, "owner"), orgId)).checklistDismissed).toBe(true);
      expect((await readiness(req, otherOrg)).checklistDismissed).toBe(false);
      expect((await readiness(other, orgId)).checklistDismissed).toBe(false);
      const readAsService = await k.http.inject({ method: "GET", url, headers });
      expect(readAsService.statusCode).toBe(200);
      expect(readAsService.json()).toMatchObject(EMPTY_CHECKLIST);
    } finally {
      await k.close();
    }
  });

  it("no provider, or one pending deployment configuration: none, only the super admin can help; unauthenticated is 401", async () => {
    const k = await boot([NEEDS_CONFIG]);
    try {
      const { req, orgId } = await ownerOrg(k);
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "none",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      const anon = await k.http.inject({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/readiness`,
        headers: { "x-capybara-csrf": "1" },
      });
      expect(anon.statusCode).toBe(401);
    } finally {
      await k.close();
    }
  });

  it("a provider the org enabled whose list fails gives no models; ready once one lists a chat model; agents count what each role sees", async () => {
    // model-needs-config is configured here, so it loads; its listModels throws (vendor down)
    const k = await boot([MODEL_FAKE, NEEDS_CONFIG], {
      "model-fake": { models: [{ id: "fake-1" }] },
      "model-needs-config": { apiKey: "k" },
    });
    try {
      const { owner, req, orgId } = await ownerOrg(k);
      // loaded and configured but not enabled in the org: a model provider is on only where an
      // org enabled it; the answer names the providers an org admin can switch on
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "org_fixable",
        orgFixableProviders: [
          { provider: "model-fake", reason: "not_enabled", needsOrgConfig: false },
          { provider: "model-needs-config", reason: "not_enabled", needsOrgConfig: false },
        ],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      await enableExtensions(raw, orgId, "model-needs-config");
      // on with a valid config, but the agent form would offer nothing: not ready
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "no_models",
        orgFixableProviders: [
          { provider: "model-fake", reason: "not_enabled", needsOrgConfig: false },
        ],
        unusableProviders: [
          {
            provider: "model-needs-config",
            displayName: null,
            orgCanFix: false,
            reason: "list_failed",
            errorKind: "unknown",
          },
        ],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      await enableExtensions(raw, orgId, "model-fake");
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "ready",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      const definition = {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
      };
      for (const visibility of ["org", "private"]) {
        const res = await req({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/agents`,
          payload: { definition, visibility },
        });
        expect(res.statusCode).toBe(201);
      }
      expect(await readiness(req, orgId)).toMatchObject({ modelProvider: "ready", agents: 2 });
      for (const [login, role] of [
        ["mia", "member"],
        ["gus", "guest"],
      ] as const) {
        const a = await accounts.createLocal({ login, password: PW, displayName: login });
        await members.add(orgId, a.id, role, owner.id);
        const r = await session(k, login);
        const list = await r({ method: "GET", url: `/api/v1/orgs/${orgId}/agents` });
        const visible = (list.json() as { agents: unknown[] }).agents.length;
        expect(await readiness(r, orgId)).toMatchObject({
          modelProvider: "ready",
          agents: visible,
        });
        expect(visible).toBe(1);
      }
    } finally {
      await k.close();
    }
  });

  it("names only the providers the org's extension list shows: not one named to other orgs, not a disabled one", async () => {
    const k = await boot([MODEL_FAKE, NEEDS_CONFIG], {
      "model-fake": { models: [{ id: "fake-1" }] },
      "model-needs-config": { apiKey: "k" },
    });
    try {
      const { req, orgId } = await ownerOrg(k);
      const item = async (plugin: string, values: { scope?: "named"; disabled?: boolean }) => {
        const id = randomUUID();
        await db
          .insertInto("catalog_items")
          .values({
            id,
            name: plugin,
            package_name: `@acme/plugin-${plugin}`,
            publisher: "Acme",
            description: "Test",
            latest_version: "1.0.0",
            ...values,
          })
          .execute();
        await db.insertInto("extension_catalog_sources").values({ plugin, item_id: id }).execute();
      };
      // named to no org but others (an empty list here), and disabled by the super admin
      await item("model-fake", { scope: "named" });
      await item("model-needs-config", { disabled: true });
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "none",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      const list = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
      const plugins = (list.json() as { extensions: { plugin: string }[] }).extensions.map(
        (e) => e.plugin,
      );
      expect(plugins).not.toContain("model-fake");
      expect(plugins).not.toContain("model-needs-config");
    } finally {
      await db.deleteFrom("extension_catalog_sources").execute();
      await db.deleteFrom("catalog_items").execute();
      await k.close();
    }
  });
  it("a provider the org switched off: org_fixable, and ready again once an org admin switches it on", async () => {
    const k = await boot([MODEL_FAKE], { "model-fake": { models: [{ id: "fake-1" }] } });
    try {
      const { req, orgId } = await ownerOrg(k);
      const url = `/api/v1/orgs/${orgId}/extensions/model-fake`;
      const on = async () => {
        const res = await req({ method: "PUT", url, payload: { enabled: true } });
        expect(res.statusCode, res.body).toBe(200);
      };
      await on();
      expect(await readiness(req, orgId)).toMatchObject({ modelProvider: "ready" });
      let off = await req({ method: "PUT", url, payload: { enabled: false } });
      if (off.statusCode === 200 && "confirm" in off.json()) {
        const { confirm } = off.json() as { confirm: string };
        off = await req({ method: "PUT", url, payload: { enabled: false, confirm } });
      }
      expect(off.statusCode, off.body).toBe(200);
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "org_fixable",
        orgFixableProviders: [
          { provider: "model-fake", reason: "not_enabled", needsOrgConfig: false },
        ],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      await on();
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "ready",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
    } finally {
      await k.close();
    }
  });

  it("a provider on in the org that waits for the org's own key: org_fixable (needs_config) until the org fills it", async () => {
    // the platform installed model-org-key without its (overridable, required) key
    const k = await boot([ORG_KEY]);
    try {
      const { req, orgId } = await ownerOrg(k);
      // off and keyless: switching it on is the org admin's, the key follows on the same page
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "org_fixable",
        // the platform left the key empty: the org brings its own (#1226)
        orgFixableProviders: [
          { provider: "model-org-key", reason: "not_enabled", needsOrgConfig: true },
        ],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      await enableExtensions(raw, orgId, "model-org-key");
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "org_fixable",
        orgFixableProviders: [
          { provider: "model-org-key", reason: "needs_config", needsOrgConfig: true },
        ],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      const res = await req({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/model-org-key/overrides`,
        payload: { values: { apiKey: "org-key-1234" } },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "ready",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
    } finally {
      await k.close();
    }
  });
  it("a provider whose key the vendor rejects: no_models (list_failed, auth), the org can fix it with its own key; the agent form lists nothing", async () => {
    // the platform's key is set but rejected; the key is overridable, so the org may hold its own
    const k = await boot([ORG_KEY], { "model-org-key": { apiKey: "bad-platform-key" } });
    try {
      const { req, orgId } = await ownerOrg(k);
      await enableExtensions(raw, orgId, "model-org-key");
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "no_models",
        orgFixableProviders: [],
        unusableProviders: [
          {
            provider: "model-org-key",
            displayName: null,
            orgCanFix: true,
            reason: "list_failed",
            errorKind: "auth",
          },
        ],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
      // the same answer while the failure marker skips the vendor
      expect((await readiness(req, orgId)).unusableProviders).toMatchObject([
        { reason: "list_failed", errorKind: "auth" },
      ]);
      // the agent form's source agrees: no model to pick
      const models = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/models?kind=chat` });
      expect(models.statusCode).toBe(200);
      expect((models.json() as { providers: unknown[] }).providers).toEqual([]);
      const res = await req({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/model-org-key/overrides`,
        payload: { values: { apiKey: "org-key-1234" } },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(await readiness(req, orgId)).toEqual({
        modelProvider: "ready",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
        ...EMPTY_CHECKLIST,
      });
    } finally {
      await k.close();
    }
  });

  it("a provider that lists no chat model on in the org: no_models (no_chat_models), the org can fix it only when it switched the chat models off", async () => {
    const k = await boot([MODEL_FAKE], {
      "model-fake": {
        models: [{ id: "fake-1" }, { id: "picture-1", kind: "image_generation" }],
      },
    });
    try {
      const { req, orgId } = await ownerOrg(k);
      await enableExtensions(raw, orgId, "model-fake");
      expect(await readiness(req, orgId)).toMatchObject({ modelProvider: "ready" });
      // the org switched its only chat model off: an org admin can switch it on again
      const orgOff = await req({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/models/model-fake/disabled`,
        payload: { disable: ["fake-1"], enable: [] },
      });
      expect(orgOff.statusCode, orgOff.body).toBe(200);
      const r = await readiness(req, orgId);
      expect(r).toMatchObject({ modelProvider: "no_models", orgFixableProviders: [], agents: 0 });
      expect(r.unusableProviders).toHaveLength(1);
      expect(r.unusableProviders[0]).toMatchObject({
        provider: "model-fake",
        orgCanFix: true,
        reason: "no_chat_models",
      });
      expect(r.unusableProviders[0]).not.toHaveProperty("errorKind");
      // the platform switched it off too: only the super admin can help
      await accounts.createLocal({
        login: "ent",
        password: PW,
        displayName: "E",
        superAdmin: true,
      });
      const ent = await session(k, "ent");
      const off = await ent({
        method: "PATCH",
        url: "/api/v1/admin/models/model-fake/disabled",
        payload: { disable: ["fake-1"], enable: [] },
      });
      expect(off.statusCode, off.body).toBe(200);
      expect((await readiness(req, orgId)).unusableProviders).toMatchObject([
        { provider: "model-fake", orgCanFix: false, reason: "no_chat_models" },
      ]);
    } finally {
      await db.deleteFrom("model_disabled").execute();
      await k.close();
    }
  });
});
