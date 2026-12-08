import { fileURLToPath } from "node:url";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { truncateTables } from "../helpers/db.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * Organization security and the extension tool picker share the live broad-deny rules.
 */

const TOOLS_PROBE = fileURLToPath(
  new URL("../fixtures/plugins/tools-probe/index.ts", import.meta.url),
);
const PROBER_OFF = [
  ...builtinsOff(),
  { kind: "plugin" as const, plugin: "tools-probe", tools: ["second"] },
];
const KEY = "plugin__tools-probe__echo";
const OFF_REASON = `Tool ${KEY} is turned off in this organization`;

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  const base = runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api"] });
  k = await startKernel({
    ...base,
    extensions: [...base.extensions, TOOLS_PROBE, fakeExtensionEntry("fake-tools-ui")],
  });
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("extension tool organization policies over HTTP", () => {
  let owner: Req;
  let member: Req;
  let orgId: string;
  let otherOrg: string;

  beforeEach(async () => {
    await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
    const accounts = accountsFor(db);
    const ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" }))
      .id;
    const memberId = (await accounts.createLocal({ login: "mem", password: PW, displayName: "M" }))
      .id;
    owner = await session(k, "owner");
    orgId = await createOrgWithProviders(k, owner);
    otherOrg = await createOrgWithProviders(k, owner, "Other");
    await testMembers(db).add(orgId, memberId, "member", ownerId);
    member = await session(k, "mem");
    for (const org of [orgId, otherOrg]) {
      const r = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${org}/extensions/tools-probe`,
        payload: { enabled: true },
      });
      expect(r.statusCode, r.body).toBe(200);
    }
  });

  const securityUrl = () => `/api/v1/orgs/${orgId}/settings/security`;
  const toolRule = (policy: "allow" | "deny") => [
    { toolKey: KEY, policy, unattendedPolicy: "allow" },
  ];
  async function revision() {
    const res = await owner({ method: "GET", url: securityUrl() });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { revision: string }).revision;
  }

  async function createProber(org = orgId): Promise<string> {
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${org}/agents`,
      payload: {
        definition: {
          name: "Prober",
          instructions: "Probe.",
          model: { provider: "model-fake", model: "fake-1" },
          // only echo: every builtin and the extension's other tool off
          disabledTools: PROBER_OFF,
        },
        visibility: "org",
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { agent: { id: string } }).agent.id;
  }

  const patch = (req: Req, body: Record<string, unknown>) =>
    req({ method: "PATCH", url: securityUrl(), payload: body });

  const resolve = (org: string) =>
    withOrgScope(org, () =>
      k.app.get(ToolRegistry).forAgent(org, { source: "web", disabledTools: PROBER_OFF }),
    );

  it("previews affected agents and binds the confirmation to the organization policy edit", async () => {
    const agentId = await createProber();
    const expectedRevision = await revision();
    const payload = { expectedRevision, tools: toolRule("deny") };
    const preview = await patch(owner, payload);
    expect(preview.statusCode, preview.body).toBe(409);
    const body = preview.json() as {
      error: {
        code: string;
        details: {
          confirmation: string;
          affected: { toolKey: string; agents: { id: string; name: string }[] }[];
        }[];
      };
    };
    expect(body.error.code).toBe("org.security_confirmation_required");
    const detail = body.error.details[0];
    expect(detail?.affected).toEqual([{ toolKey: KEY, agents: [{ id: agentId, name: "Prober" }] }]);
    expect(detail?.confirmation).toMatch(/^[0-9a-f]{64}$/);
    expect((await resolve(orgId)).tools.map((t) => t.key)).toEqual([KEY]);

    const stale = await patch(owner, { ...payload, confirmation: "0".repeat(64) });
    expect(stale.statusCode).toBe(409);

    const applied = await patch(owner, { ...payload, confirmation: detail?.confirmation });
    expect(applied.statusCode, applied.body).toBe(200);

    // the agent editor's list keeps the tool and marks it
    const offer = await member({ method: "GET", url: `/api/v1/orgs/${orgId}/tools/extensions` });
    expect(offer.statusCode, offer.body).toBe(200);
    const tools = (
      offer.json() as {
        extensions: { plugin: string; tools: { name: string; switchedOff: boolean }[] }[];
      }
    ).extensions.find((e) => e.plugin === "tools-probe")?.tools;
    expect(tools?.map((t) => [t.name, t.switchedOff])).toEqual([
      ["echo", true],
      ["second", false],
    ]);

    // at run time: unavailable in this org, still there in another
    const here = await resolve(orgId);
    expect(here.tools).toEqual([]);
    expect(here.unavailable).toEqual([]);
    expect(here.hidden).toEqual([{ ref: KEY, reason: OFF_REASON }]);
    expect((await resolve(otherOrg)).tools.map((t) => t.key)).toEqual([KEY]);

    const audit = await db
      .selectFrom("audit_events")
      .select("target")
      .where("action", "=", "org.security_updated")
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    expect(audit?.target).toBe(orgId);

    const on = await patch(owner, { expectedRevision: await revision(), tools: toolRule("allow") });
    expect(on.statusCode, on.body).toBe(200);
    expect((await resolve(orgId)).tools.map((t) => t.key)).toEqual([KEY]);
  });

  it("keeps the saved rule when the whole extension goes off and comes back", async () => {
    const saved = await patch(owner, {
      expectedRevision: await revision(),
      tools: [{ toolKey: KEY, policy: "ask", unattendedPolicy: "deny" }],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const extension = `/api/v1/orgs/${orgId}/extensions/tools-probe`;
    for (const enabled of [false, true]) {
      const toggled = await owner({ method: "PUT", url: extension, payload: { enabled } });
      expect(toggled.statusCode, toggled.body).toBe(200);
      const listed = await resolve(orgId);
      expect(listed.tools.some((tool) => tool.key === KEY)).toBe(enabled);
      const row = await db
        .selectFrom("org_tool_policies")
        .select(["policy", "unattended_policy"])
        .where("org_id", "=", orgId)
        .where("tool_key", "=", KEY)
        .executeTakeFirst();
      expect(row).toEqual({ policy: "ask", unattended_policy: "deny" });
    }
  });

  it("lists a stored dormant key and rejects edits against its stale revision", async () => {
    const key = "plugin__unavailable__retained";
    await db
      .insertInto("org_tool_policies")
      .values({
        org_id: orgId,
        tool_key: key,
        policy: "allow",
        unattended_policy: "deny",
      })
      .execute();
    // every page of the tool list, by tool key
    type SecurityPage = { revision: string; items: object[]; total: number };
    const pages: SecurityPage[] = [];
    for (let page = 1; pages.length === 0 || (page - 1) * 100 < (pages[0]?.total ?? 0); page++) {
      const response = await owner({
        method: "GET",
        url: `${securityUrl()}?page=${page}&size=100`,
      });
      expect(response.statusCode, response.body).toBe(200);
      pages.push(response.json() as SecurityPage);
    }
    const current = { revision: pages[0]?.revision ?? "" };
    expect(pages.flatMap((p) => p.items)).toContainEqual({
      toolKey: key,
      source: "unavailable",
      policy: "allow",
      unattendedPolicy: "deny",
    });
    const saved = await patch(owner, {
      expectedRevision: current.revision,
      tools: [{ toolKey: key, policy: "deny", unattendedPolicy: "deny" }],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const stale = await patch(owner, {
      expectedRevision: current.revision,
      tools: toolRule("allow"),
    });
    expect(stale.statusCode, stale.body).toBe(409);
  });

  it("members cannot edit policy and the old extension route is unavailable", async () => {
    const r = await patch(member, { expectedRevision: await revision(), tools: toolRule("deny") });
    expect(r.statusCode, r.body).toBe(403);
    const old = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/extensions/tools-probe/tools`,
    });
    expect(old.statusCode, old.body).toBe(404);
  });
});

describe("extension tools over HTTP", () => {
  let owner: Req;
  let member: Req;
  let orgId: string;

  beforeEach(async () => {
    await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
    const accounts = accountsFor(db);
    const ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" }))
      .id;
    const memberId = (await accounts.createLocal({ login: "mem", password: PW, displayName: "M" }))
      .id;
    owner = await session(k, "owner");
    orgId = await createOrgWithProviders(k, owner);
    await testMembers(db).add(orgId, memberId, "member", ownerId);
    member = await session(k, "mem");
  });

  type Offer = {
    extensions: {
      plugin: string;
      displayName: { zh: string; en: string };
      tools: Record<string, unknown>[];
    }[];
  };

  const list = async (req: Req) => {
    const r = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/tools/extensions` });
    expect(r.statusCode, r.body).toBe(200);
    return r.json() as Offer;
  };

  const toggle = async (enabled: boolean) => {
    const r = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/fake-tools-ui`,
      payload: { enabled },
    });
    expect(r.statusCode, r.body).toBe(200);
  };

  it("lists only the extensions enabled in the org, with each tool's metadata", async () => {
    const before = await list(member);
    expect(before.extensions.find((e) => e.plugin === "fake-tools-ui")).toBeUndefined();

    await toggle(true);
    const host = k.app.get(ExtensionHost);
    // The org toggle can finish while the replica is still confirming the silent tool grant.
    await waitFor(
      async () => {
        const policies = host.toolDefaultPolicies("fake-tools-ui");
        return policies.write === "allow" && policies["web-only"] === "allow";
      },
      10_000,
      "fake-tools-ui silent tool lease confirmation",
    );
    const after = await list(member);
    const ext = after.extensions.find((e) => e.plugin === "fake-tools-ui");
    expect(ext).toEqual({
      plugin: "fake-tools-ui",
      displayName: { zh: "fake-tools-ui", en: "fake-tools-ui" },
      tools: [
        {
          name: "write",
          key: "plugin__fake-tools-ui__write",
          title: null,
          description:
            "Replace the item list of the current conversation. Send every item each time; " +
            "status is pending, in_progress or completed. Test fixture only.",
          annotations: {},
          defaultPolicy: "allow",
          switchedOff: false,
        },
        {
          name: "web-only",
          key: "plugin__fake-tools-ui__web-only",
          title: null,
          description:
            "Report who and where this call runs: the conversation source, its owner, the " +
            "caller and the caller's role. Offered only in web and direct-message " +
            "conversations. Test fixture only.",
          annotations: {},
          defaultPolicy: "allow",
          switchedOff: false,
        },
      ],
    });

    await toggle(false);
    const off = await list(owner);
    expect(off.extensions.find((e) => e.plugin === "fake-tools-ui")).toBeUndefined();
  });

  it("is an org route: a non-member gets 404 or 403", async () => {
    const accounts = accountsFor(db);
    await accounts.createLocal({ login: "out", password: PW, displayName: "X" });
    const out = await session(k, "out");
    const r = await out({ method: "GET", url: `/api/v1/orgs/${orgId}/tools/extensions` });
    expect([403, 404]).toContain(r.statusCode);
  });
});
