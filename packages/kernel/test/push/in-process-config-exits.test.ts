import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { LoginSourcesService } from "../../src/identity/login-sources.js";
import { SsoFlow } from "../../src/identity/sso.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { SetupChecksService } from "../../src/setup/setup-checks.service.js";
import { pushConfigProbe } from "../fixtures/plugins/push-config-probe/index.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitForTerminal,
} from "../helpers/runs.js";

// Every exit that hands an in-process push provider its deployment config hides the credential
// its reviewed push endpoint uses (the kernel's broker reads it): ctx.config, an org tool call,
// the org setup check gate, platform and org effective configs, and an org copy's merged config.

const PROBE = fileURLToPath(
  new URL("../fixtures/plugins/push-config-probe/index.ts", import.meta.url),
);
const NAME = "push-config-probe";
const SECRET = "probe-secret-value-0123";
const IDP_SECRET = "idp-client-secret-0123";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let owner: Req;
let orgId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  const base = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensionConfig: { [NAME]: { credential: SECRET, label: "probe", clientSecret: IDP_SECRET } },
      http: { port: 0, publicUrl: "https://cap.example" },
    },
  );
  k = await startKernel({ ...base, extensions: [...base.extensions, PROBE] }, { env: {} });
  await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "owner" });
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  const r = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/${NAME}`,
    payload: { enabled: true },
  });
  expect(r.statusCode, r.body).toBe(200);
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const instance = () => {
  const inst = k.app.get(ExtensionRegistry).current(NAME);
  if (!inst) throw new Error("Expected the push provider to run");
  return inst;
};
const hidden = (config: unknown) => {
  expect(JSON.stringify(config)).not.toContain(SECRET);
  expect(config).toMatchObject({ label: "probe" });
};

describe("config exits of an in-process push provider", () => {
  it("the kernel holds the credential; ctx.config does not", () => {
    expect(instance().config).toMatchObject({ credential: SECRET });
    hidden(instance().extensionConfig);
  });

  it("an org tool call carries the config without the credential", async () => {
    const agent = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: {
          name: "Helper",
          instructions: "Be helpful.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: onlyBuiltins([{ kind: "plugin", plugin: NAME, name: "config" }]),
        },
        visibility: "org",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);
    const conv = await createConv(
      owner,
      orgId,
      (agent.json() as { agent: { id: string } }).agent.id,
    );
    const sent = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: { text: `tool:plugin__${NAME}__config:{}` },
    });
    expect(sent.statusCode).toBe(202);
    await waitForTerminal(db, conv, 1, 20_000);
    const result = (await eventsOf(db, conv)).find(
      (e): e is Extract<ConversationEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.payload.isError).toBe(false);
    const echoed = JSON.parse(String(result?.payload.content)) as { call: unknown; ctx: unknown };
    hidden(echoed.call);
    hidden(echoed.ctx);
  });

  it("the org setup check gate passes the config without the credential", async () => {
    const service = k.app.get(SetupChecksService) as unknown as {
      pluginGate(orgId: string, plugin: string): Promise<{ config: unknown } | { state: unknown }>;
    };
    // as the setup check service calls it: in the org's scope
    const gate = await withOrgScope(orgId, () => service.pluginGate(orgId, NAME));
    expect(gate).toHaveProperty("config");
    hidden((gate as { config: unknown }).config);
  });

  it("the deployment setup check gate passes the config without the credential", () => {
    const service = k.app.get(SetupChecksService) as unknown as {
      deploymentGate(plugin: string): { config: unknown } | { state: unknown };
    };
    const gate = service.deploymentGate(NAME);
    expect(gate).toHaveProperty("config");
    hidden((gate as { config: unknown }).config);
  });

  it("platform and org effective configs (views, routes, hooks, providers) omit the credential", async () => {
    const effective = k.app.get(EffectiveConfigs);
    const platform = effective.platform(NAME);
    expect(platform.ok).toBe(true);
    hidden(platform.ok ? platform.config : undefined);
    const org = await withOrgScope(orgId, () => effective.get(orgId, NAME));
    expect(org.ok).toBe(true);
    hidden(org.ok ? org.config : undefined);
  });

  it("an identity source's config holds its own secret but not the push credential", async () => {
    const actor = (
      await accountsFor(db).createLocal({ login: "root", password: PW, displayName: "root" })
    ).id;
    await k.app.get(LoginSourcesService).update(NAME, { enabled: true }, actor);
    // a sign-in start hands the identity source its deployment config (sso.ts)
    const target = await k.app.get(SsoFlow).start(NAME, undefined, "binding-0123456789");
    expect(target).toContain("idp.example");
    const seen = pushConfigProbe().authorizeConfig;
    hidden(seen);
    expect(seen).toMatchObject({ clientSecret: IDP_SECRET });
  });

  it("an org copy's merged config is shown without the credential", () => {
    hidden(instance().extensionView({ credential: SECRET, label: "probe", apps: ["x"] }));
  });
});
