import { randomUUID } from "node:crypto";
import type { ToolError } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { CloudSweep } from "../../src/erasure/cloud-sweep.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import type { ActorFacts } from "../../src/platform/actor.js";
import { availability } from "../../src/platform/availability.js";
import { nextStepFor, toToolError } from "../../src/platform/errors.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { QueueLostJobs } from "../../src/runtime/queue-lost-jobs.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { inTestOperationScope } from "./operation-scope.js";

/**
 * Task 7 of Platform phase 2: the accounts, orgs, admin and models operations against PG with the
 * real services. Operations run by `op.run(input, ctx)`, refusals by `availability()`, the card's
 * preconditions by `precheck`. `accounts.create` runs end to end in accounts-create-e2e.test.ts.
 */

const OBJECT_STORE = fakeExtensionEntry("fake-object-store");

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let ops: PlatformOperations;
let root: Req;
let rootId: string;
let memberId: string;
let orgId: string;
let org2: string;

beforeAll(async () => {
  [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, OBJECT_STORE],
        extensionConfig: {
          "fake-object-store": {
            endpoint: s3.endpoint,
            region: s3.region,
            bucket: s3.bucket,
            accessKeyId: s3.accessKey,
            secretAccessKey: s3.secretKey,
            forcePathStyle: true,
          },
        },
      },
    ),
  );
  ops = k.app.get(PlatformOperations);
  rootId = (
    await accountsFor(db).createLocal({
      login: "root",
      password: PW,
      displayName: "Root",
      superAdmin: true,
    })
  ).id;
  memberId = (await accountsFor(db).createLocal({ login: "mem", password: PW, displayName: "Mem" }))
    .id;
  root = await session(k, "root");
  orgId = await createOrgWithProviders(k, root, "Acme");
  org2 = await createOrgWithProviders(k, root, "Beta Corp");
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${orgId}, ${memberId}, 'member')`.execute(db);
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
});

const op = (id: string) => {
  const o = ops.get(id);
  if (o === null) throw new Error(`no operation ${id}`);
  return o;
};

const facts = (role: ActorFacts["role"], over: Partial<ActorFacts> = {}): ActorFacts => ({
  role,
  isSuperAdmin: false,
  personPresent: true,
  agentPrivateToActor: true,
  setting: "on",
  ...over,
});

const ctxOf = (accountId: string): OperationContext => ({
  orgId,
  actorAccountId: accountId,
  agentId: randomUUID(),
  conversationId: randomUUID(),
  runId: randomUUID(),
  signal: new AbortController().signal,
});

const run = (id: string, input: unknown, ctx: OperationContext = ctxOf(rootId)) => {
  const o = op(id);
  return inTestOperationScope(o, ctx, () => o.run(o.input.parse(input), ctx)).catch(
    (e: unknown) => {
      throw toToolError(e, (code) => nextStepFor(o.errors, code, "superAdmin"));
    },
  );
};

/** An operation's reads in the conversation's org, as the Platform tool's runner enters it. */
const inOrg = <T>(fn: () => Promise<T>) => withOrgScope(orgId, fn);
/** A super admin operation's reads in the platform scope, as the runner enters it. */
const inPlatform = <T>(fn: () => Promise<T>) => asPlatform("a super admin operation", fn);

const precheck = (id: string, input: unknown, ctx: OperationContext = ctxOf(rootId)) => {
  const o = op(id);
  const check = o.precheck;
  if (check === undefined) throw new Error(`${id} has no precheck`);
  return inTestOperationScope(o, ctx, () => check(o.input.parse(input), ctx));
};

const summarize = async (id: string, input: unknown, ctx: OperationContext = ctxOf(rootId)) => {
  const o = op(id);
  return inTestOperationScope(o, ctx, () => o.summary?.(o.input.parse(input), ctx));
};

const auditOf = async (action: string, operation: string) => {
  const rows = await db
    .selectFrom("audit_events")
    .selectAll()
    .where("action", "=", action)
    .execute();
  return rows.find((r) => (r.detail as Record<string, unknown>).operation === operation)?.detail;
};

describe("registration and who may call", () => {
  it("restricts extension usage to the private super-admin conversation's org", async () => {
    const id = "admin.extension-usage";
    const usage = op(id);
    expect(usage.confirm).toBe("read");
    const actor = facts("owner", { isSuperAdmin: true });
    expect(availability(usage, actor)).toEqual({ ok: true });
    for (const denied of [
      facts("owner"),
      { ...actor, agentPrivateToActor: false },
      { ...actor, setting: "off" as const },
    ]) {
      expect(availability(usage, denied).ok).toBe(false);
    }
    const input = { to: "2025-02-03T12:00:00Z", page: 1, size: 20 };
    for (const invalid of [{ page: true }, { size: [20] }, { page: "1e0" }]) {
      expect(usage.input.safeParse({ ...input, ...invalid }).success).toBe(false);
    }
    for (const supplied of [orgId, org2])
      expect(usage.input.safeParse({ ...input, orgId: supplied }).success).toBe(false);
    await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
      VALUES (${orgId},'same','2025-02-03T11:00:00Z','invocations',11),
      (${org2},'same','2025-02-03T11:00:00Z','invocations',22),
      (${org2},'other','2025-02-03T11:00:00Z','invocations',33)`.execute(db);
    const [one, two, res] = await Promise.all([
      run(id, input),
      run(id, input, { ...ctxOf(rootId), orgId: org2 }),
      root({
        method: "GET",
        url: `/api/v1/admin/overview/extension-usage?orgId=${orgId}&to=${input.to}&page=1&size=20`,
      }),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(one).toEqual(res.json());
    expect(one).toMatchObject({ orgId, total: 1, items: [{ orgId, invocations: 11 }] });
    expect(two).toMatchObject({
      orgId: org2,
      total: 2,
      items: [
        { orgId: org2, invocations: 33 },
        { orgId: org2, invocations: 22 },
      ],
    });
  });

  it("an org owner who is not the super admin cannot reach the admin console operations", () => {
    for (const id of ["accounts.list", "accounts.create", "orgs.set-limits", "models.set-price"]) {
      const a = availability(op(id), facts("owner"));
      expect(a.ok, id).toBe(false);
      expect(a.ok ? "" : a.reason).toContain("super admin");
    }
  });

  it("the super admin through a shared agent is refused, naming the private agent", () => {
    const a = availability(
      op("accounts.create"),
      facts("owner", { isSuperAdmin: true, agentPrivateToActor: false }),
    );
    expect(a.ok ? "" : a.reason).toContain("private agent");
    expect(availability(op("accounts.create"), facts("owner", { isSuperAdmin: true }))).toEqual({
      ok: true,
    });
  });

  it("a member reads the org and its members but cannot rename it", () => {
    expect(availability(op("orgs.current"), facts("member"))).toEqual({ ok: true });
    expect(availability(op("orgs.members"), facts("member"))).toEqual({ ok: true });
    const a = availability(op("orgs.update"), facts("member"));
    expect(a.ok ? "" : a.reason).toContain("admin");
  });

  it("platform writes are confirmed every time; reads run", () => {
    for (const id of [
      "accounts.create",
      "accounts.disable",
      "accounts.enable",
      "orgs.set-limits",
      "admin.update-settings",
      "models.set-platform-disabled",
      "models.set-price",
      "models.set-platform-purpose",
    ]) {
      expect(op(id).confirm, id).toBe("platform");
    }
    expect(op("orgs.update").confirm).toBe("org");
    expect(op("accounts.list").confirm).toBe("read");
  });

  it("opens a person-only erasure evidence handoff without recording a disposition", async () => {
    const input = { workId: randomUUID() };
    const operation = op("platform.record-erasure-evidence");
    expect(operation.personOnly).toBe(true);
    const result = await run(operation.id, input);
    expect(result).toEqual(input);
    expect(operation.handoff?.(input, result, ctxOf(rootId))).toMatchObject({
      kind: "handoff",
      target: { type: "link", url: `/admin/erasure-requests/${input.workId}` },
    });
  });
});

describe("cloud credentials", () => {
  it("lists retained versions for a super admin only, as the HTTP route does, with no handoff yet", async () => {
    const operation = op("devices.list-cloud-credentials");
    expect(operation.confirm).toBe("read");
    expect(availability(operation, facts("owner", { isSuperAdmin: true }))).toEqual({ ok: true });
    expect(availability(operation, facts("owner")).ok).toBe(false);
    const empty = await inPlatform(() => run(operation.id, {}));
    expect(empty).toEqual({ items: [], more: false });
    // The worker's every-minute device-cloud-recovery sweep deletes unreferenced versions, and the
    // row below has no pin: hold the release so the two reads see the same rows.
    const release = vi.spyOn(k.app.get(CloudSweep), "release").mockResolvedValue();
    onTestFinished(() => release.mockRestore());
    const route = randomUUID(),
      version = randomUUID();
    await sql`INSERT INTO capybara.device_cleanup_routes VALUES
 (${route},'device-e2b',gen_random_uuid(),gen_random_uuid(),${Buffer.alloc(32, 3)},'platform')`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_cleanup_credentials(version_id,route_version,master_key_id,ciphertext)
 VALUES (${version},${route},'m',${Buffer.from([1])})`.execute(db);
    const [result, res] = await Promise.all([
      inPlatform(() => run(operation.id, {})),
      root({ method: "GET", url: "/api/v1/admin/devices/cloud-credentials" }),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(result).toEqual(res.json());
    expect(result).toMatchObject({
      items: [{ id: version, route, provider: "device-e2b", head: true, retiredAt: null }],
      more: false,
    });
    expect(JSON.stringify(result)).not.toContain("fingerprint");
    // No handoff until the web page exists: never a dead link.
    expect(operation.handoff).toBeUndefined();
    const retire = await root({
      method: "POST",
      url: `/api/v1/admin/devices/cloud-credentials/${version}/retire`,
      payload: {},
    });
    expect(retire.statusCode, retire.body).toBe(200);
    expect(retire.json()).toEqual({ retired: true, proven: false });
    const missing = await root({
      method: "POST",
      url: `/api/v1/admin/devices/cloud-credentials/${randomUUID()}/retire`,
      payload: {},
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "device.credential_not_found" } });
  });
});

describe("accounts", () => {
  it("lists compact rows with the login and reads one account with its orgs", async () => {
    const list = (await run("accounts.list", {})) as {
      items: { id: string; name: string; state: string; login: string | null }[];
      page: number;
      size: number;
      total: number;
      totalCapped: boolean;
    };
    expect(list.items).toContainEqual(
      expect.objectContaining({ id: rootId, name: "Root", state: "active", login: "root" }),
    );
    expect(list).toMatchObject({ page: 1, size: 20, total: list.items.length, totalCapped: false });
    // page numbers: the second page of a short list is empty; old cursor fields are refused
    expect(((await run("accounts.list", { page: 2 })) as { items: unknown[] }).items).toEqual([]);
    expect(op("accounts.list").input.safeParse({ after: rootId }).success).toBe(false);
    expect(op("accounts.list").input.safeParse({ size: 30 }).success).toBe(false);
    const got = (await run("accounts.get", { accountId: memberId })) as {
      account: { login: string; mustChangePassword: boolean };
      orgs: { id: string; role: string }[];
    };
    expect(got.account).toMatchObject({ login: "mem", mustChangePassword: false });
    expect(got.orgs).toEqual([expect.objectContaining({ id: orgId, role: "member" })]);
    const missing = (await run("accounts.get", { accountId: "nope" }).catch(
      (e: unknown) => e,
    )) as ToolError;
    expect(missing.message).toContain("accounts.list");
  });

  it("accounts.create outside an approved call creates nothing and says where to do it", async () => {
    const e = (await run("accounts.create", { login: "nocall", displayName: "No call" }).catch(
      (x: unknown) => x,
    )) as ToolError;
    expect(e.message).toContain("account.create_needs_approval");
    expect(e.message).toContain("private agent");
    expect(
      await db
        .selectFrom("identities")
        .select("account_id")
        .where("external_id", "=", "nocall")
        .execute(),
    ).toEqual([]);
  });

  it("the precheck refuses disabling yourself and enabling an active account, before the card", async () => {
    expect(await precheck("accounts.disable", { accountId: rootId })).toMatchObject({
      ok: false,
      code: "account.self",
    });
    expect(await precheck("accounts.enable", { accountId: memberId })).toMatchObject({
      ok: false,
      code: "account.no_change",
    });
    expect(await precheck("accounts.disable", { accountId: "nope" })).toMatchObject({
      ok: false,
      code: "account.not_found",
    });
  });

  it("disables and enables an account; the summary names it and the audit says via agent", async () => {
    const mem = await session(k, "mem");
    expect(await precheck("accounts.disable", { accountId: memberId })).toEqual({ ok: true });
    expect(await summarize("accounts.disable", { accountId: memberId })).toEqual({
      zh: "停用账号「Mem (mem)」",
      en: 'Disable account "Mem (mem)"',
    });
    const off = (await run("accounts.disable", { accountId: memberId })) as {
      account: { status: string };
    };
    expect(off.account.status).toBe("disabled");
    expect((await mem({ method: "GET", url: "/api/v1/me" })).statusCode).not.toBe(200);
    expect(await auditOf("account.updated", "accounts.disable")).toMatchObject({
      status: "disabled",
      via: "agent",
      operation: "accounts.disable",
    });
    const on = (await run("accounts.enable", { accountId: memberId })) as {
      account: { status: string };
    };
    expect(on.account.status).toBe("active");
  });
});

describe("orgs", () => {
  it("lists every org with member counts and reads one with its limits", async () => {
    const list = (await run("orgs.list", {})) as {
      items: { id: string; name: string; memberCount: number }[];
      limitDefaults: { runConcurrency: number };
    };
    expect(list.items.map((o) => o.name).sort()).toEqual(["Acme", "Beta Corp"]);
    expect(list.items.find((o) => o.id === orgId)?.memberCount).toBe(2);
    expect(list.limitDefaults.runConcurrency).toBeGreaterThan(0);
    expect(list).toMatchObject({ page: 1, size: 20, total: 2, totalCapped: false });
    const beta = (await run("orgs.list", { q: "beta" })) as { items: { name: string }[] };
    expect(beta.items.map((o) => o.name)).toEqual(["Beta Corp"]);
    expect(op("orgs.list").input.safeParse({ cursor: "50" }).success).toBe(false);
    const got = (await run("orgs.get", { orgId: org2 })) as {
      org: { name: string };
      limits: { runConcurrency: number | null };
    };
    expect(got).toMatchObject({ org: { name: "Beta Corp" }, limits: { runConcurrency: null } });
  });

  it("sets an org's limits through the deployment settings; null goes back to the default", async () => {
    expect(await precheck("orgs.set-limits", { orgId: "nope", runConcurrency: 3 })).toMatchObject({
      ok: false,
      code: "org.not_found",
    });
    expect(
      await summarize("orgs.set-limits", { orgId: org2, runConcurrency: 3, sandbox: null }),
    ).toEqual({
      zh: "修改组织「Beta Corp」的限额：runConcurrency=3，sandbox=default",
      en: 'Set the limits of org "Beta Corp": runConcurrency=3, sandbox=default',
    });
    const out = (await run("orgs.set-limits", { orgId: org2, runConcurrency: 3 })) as {
      limits: { runConcurrency: number | null };
    };
    expect(out.limits.runConcurrency).toBe(3);
    expect(await auditOf("deployment.settings.updated", "orgs.set-limits")).toMatchObject({
      runConcurrencyOverrides: { [org2]: 3 },
      via: "agent",
    });
    await run("orgs.set-limits", { orgId: org2, runConcurrency: null });
    const back = (await run("orgs.get", { orgId: org2 })) as {
      limits: { runConcurrency: number | null };
    };
    expect(back.limits.runConcurrency).toBeNull();
  });

  it("reads this org and its members, and renames it (slug taken refused before the card)", async () => {
    expect(await run("orgs.current", {})).toMatchObject({ org: { name: "Acme" }, role: "owner" });
    const members = (await run("orgs.members", {}, ctxOf(memberId))) as {
      items: { id: string; state: string }[];
    };
    expect(members.items).toContainEqual(
      expect.objectContaining({ id: memberId, state: "member" }),
    );
    expect(members).toMatchObject({ page: 1, size: 20, total: members.items.length });
    const found = (await run("orgs.members", { q: "mem" }, ctxOf(memberId))) as {
      items: { id: string }[];
    };
    expect(found.items.map((m) => m.id)).toContain(memberId);
    expect(op("orgs.members").input.safeParse({ cursor: "50" }).success).toBe(false);
    const beta = (await run("orgs.get", { orgId: org2 })) as { org: { slug: string } };
    expect(await precheck("orgs.update", { slug: beta.org.slug })).toMatchObject({
      ok: false,
      code: "org.slug_taken",
    });
    const out = (await run("orgs.update", { name: "Acme Research" })) as { org: { name: string } };
    expect(out.org.name).toBe("Acme Research");
    expect(await auditOf("org.updated", "orgs.update")).toMatchObject({
      after: { name: "Acme Research" },
      via: "agent",
    });
  });

  it("orgs.audit pages this org's audit log like GET /orgs/:orgId/audit (org admins only)", async () => {
    const o = op("orgs.audit");
    expect(o.confirm).toBe("read");
    expect(o.description).toContain("Pass the returned asOf");
    expect(availability(o, facts("member")).ok).toBe(false);
    expect(availability(o, facts("admin"))).toEqual({ ok: true });
    // another org's event is never listed
    await sql`INSERT INTO capybara.audit_events (org_id, action, target)
      VALUES (${org2}, 'org.updated', 'beta-only')`.execute(db);
    type Page = {
      items: {
        id: string;
        action: string;
        target: string | null;
        targetLabel: string | null;
        viaAgent: boolean;
      }[];
      total: number;
      asOf: string;
    };
    const all = (await inOrg(() => run("orgs.audit", { page: 1, size: 100 }))) as Page;
    // the rename through orgs.update above, by the agent
    expect(all.items).toContainEqual(
      expect.objectContaining({ action: "org.updated", target: orgId, viaAgent: true }),
    );
    expect(all.items.map((e) => e.target)).not.toContain("beta-only");
    // never the detail (its before / after); the target reads as the org's current name
    expect(JSON.stringify(all)).not.toMatch(/"after"|"before"|"detail"/);
    expect(all.items.find((e) => e.action === "org.updated")).toMatchObject({
      targetLabel: "Acme Research",
    });
    const one = (await inOrg(() =>
      run("orgs.audit", { page: 1, size: 20, action: "org.updated" }),
    )) as Page;
    expect(one.items[0]).toEqual(all.items.find((e) => e.action === "org.updated"));
    // the same answer as the route
    const http = await root({ method: "GET", url: `/api/v1/orgs/${orgId}/audit?size=100` });
    expect(http.json()).toEqual(all);
    // the actor options, as the route's
    const actors = await inOrg(() => run("orgs.audit-actors", {}));
    const httpActors = await root({ method: "GET", url: `/api/v1/orgs/${orgId}/audit/actors` });
    expect(httpActors.json()).toEqual(actors);
  });
});

describe("admin and models", () => {
  it("reads the overview and settings, and changes a deployment setting", async () => {
    // the same numbers as GET /admin/overview, nothing else
    const overview = await run("admin.overview", {});
    expect(Object.keys(overview as object).sort()).toEqual([
      "accounts",
      "attentionTotal",
      "orgs",
      "partial",
    ]);
    expect(overview).toMatchObject({ orgs: 2, accounts: 2 });
    expect((await root({ method: "GET", url: "/api/v1/admin/overview" })).json()).toEqual(overview);
    expect(await run("admin.settings", {})).toMatchObject({ orgCreation: "anyone" });
    const out = await run("admin.update-settings", { orgCreation: "super_admin" });
    expect(out).toMatchObject({ orgCreation: "super_admin" });
    expect(await auditOf("deployment.settings.updated", "admin.update-settings")).toMatchObject({
      orgCreation: "super_admin",
      via: "agent",
    });
    await run("admin.update-settings", { orgCreation: "anyone" });
  });

  it("admin.health answers what GET /admin/overview/health does", async () => {
    const out = (await run("admin.health", {})) as Record<string, unknown>;
    const res = (
      await root({ method: "GET", url: "/api/v1/admin/overview/health" })
    ).json() as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(Object.keys(res).sort());
    // live numbers may move between the two reads; the stable parts are equal
    expect(out.kernel).toEqual(res.kernel);
    expect(out.unavailable).toEqual([]);
    expect(out.roles).toMatchObject({ api: 1, worker: 1 });
    expect((out.queues as { name: string }[]).map((q) => q.name)).toEqual(
      (res.queues as { name: string }[]).map((q) => q.name),
    );
  });

  it("admin.usage answers what GET /admin/overview/usage does, from the route's schema", async () => {
    const out = await run("admin.usage", { tz: "Asia/Shanghai" });
    const res = await root({
      method: "GET",
      url: "/api/v1/admin/overview/usage?tz=Asia%2FShanghai",
    });
    expect(res.statusCode, res.body).toBe(200);
    // the first read cached the week: the route serves the same answer
    expect(out).toEqual(res.json());
    expect((out as { days: unknown[] }).days).toHaveLength(7);
    expect(op("admin.usage").description).toContain("estimate");
    expect(op("admin.usage").description).toContain("eval replay runs included");
  });

  it("admin.attention reads compact rows with more and unavailable, never an error text", async () => {
    const o = op("admin.attention");
    expect(o.confirm).toBe("read");
    expect(availability(o, facts("owner")).ok).toBe(false);
    const spy = vi.spyOn(k.app.get(ProviderRegistry), "listWithStatus").mockResolvedValue([
      {
        provider: "model-x",
        plugin: "model-x",
        status: "error",
        error: "upstream said sk-SECRET-123 is invalid",
        models: [],
      },
    ]);
    try {
      const out = (await run("admin.attention", {})) as {
        items: Record<string, unknown>[];
        more: Record<string, number>;
        unavailable: string[];
      };
      expect(Object.keys(out).sort()).toEqual(["items", "more", "unavailable"]);
      expect(out.more).toEqual({ extensions: 0, updates: 0, providers: 0, outbox: 0, queue: 0 });
      expect(out.unavailable).toEqual([]);
      const row = out.items.find((r) => r.kind === "provider");
      expect(row).toEqual({
        kind: "provider",
        id: "model-x",
        name: "model-x",
        state: "error",
        reason: "list_failed",
        next: expect.stringContaining("/admin/plugins/extensions/model-x"),
      });
      for (const r of out.items) {
        expect(Object.keys(r).sort()).toEqual(["id", "kind", "name", "next", "reason", "state"]);
      }
      expect(JSON.stringify(out)).not.toContain("sk-SECRET");
      // a source that fails is named, its rows absent
      spy.mockRejectedValue(new Error("boom sk-SECRET-123"));
      const failed = (await run("admin.attention", {})) as typeof out;
      expect(failed.unavailable).toEqual(["providers"]);
      expect(failed.items.some((r) => r.kind === "provider")).toBe(false);
      expect(JSON.stringify(failed)).not.toContain("sk-SECRET");
    } finally {
      spy.mockRestore();
    }
  });

  it("admin.attention lists the run queue's lost jobs as one queue row with its next step", async () => {
    const spy = vi
      .spyOn(k.app.get(QueueLostJobs), "summary")
      .mockResolvedValue({ count: 2, lastAt: "2026-11-12T08:00:00.000Z" });
    try {
      const out = (await run("admin.attention", {})) as { items: Record<string, unknown>[] };
      expect(out.items.filter((r) => r.kind === "queue")).toEqual([
        {
          kind: "queue",
          id: "queue_lost_jobs",
          name: "The queue lost background jobs",
          state: "lost_jobs",
          reason: expect.stringContaining("2 queued run job(s)"),
          next: expect.stringContaining("Redis lost data"),
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("admin.audit pages the platform-level audit log like GET /admin/audit, without detail", async () => {
    const o = op("admin.audit");
    expect(o.confirm).toBe("read");
    expect(o.description).toContain("Pass the returned asOf");
    expect(availability(o, facts("owner")).ok).toBe(false);
    // another org's events are never read through an agent
    expect(o.input.safeParse({ orgId }).success).toBe(false);
    expect(op("admin.audit-actors").input.safeParse({ orgId }).success).toBe(false);
    type Page = { items: { id: string; action: string; viaAgent: boolean }[]; asOf: string };
    const all = (await inPlatform(() => run("admin.audit", { page: 1, size: 100 }))) as Page;
    // the deployment settings change through admin.update-settings above, by the agent
    expect(all.items).toContainEqual(
      expect.objectContaining({ action: "deployment.settings.updated", viaAgent: true }),
    );
    expect(JSON.stringify(all)).not.toContain('"detail"');
    const two = (await inPlatform(() =>
      run("admin.audit", { page: 2, size: 20, asOf: all.asOf }),
    )) as Page;
    expect(two.items).toEqual(all.items.slice(20, 40));
    // the same answer as the route
    const http = await root({ method: "GET", url: "/api/v1/admin/audit?size=100" });
    expect(http.json()).toEqual(all);
    const actors = await inPlatform(() => run("admin.audit-actors", {}));
    expect((await root({ method: "GET", url: "/api/v1/admin/audit/actors" })).json()).toEqual(
      actors,
    );
  });

  it("admin.update-settings sets promptSuggestions both ways; null clears it", async () => {
    expect(await run("admin.settings", {})).toMatchObject({ promptSuggestions: "on" });
    for (const promptSuggestions of ["off", "on", null]) {
      expect(await precheck("admin.update-settings", { promptSuggestions })).toEqual({ ok: true });
    }
    expect(await run("admin.update-settings", { promptSuggestions: "off" })).toMatchObject({
      promptSuggestions: "off",
    });
    expect(await run("admin.update-settings", { promptSuggestions: "on" })).toMatchObject({
      promptSuggestions: "on",
    });
    await run("admin.update-settings", { promptSuggestions: "off" });
    expect(await run("admin.update-settings", { promptSuggestions: null })).toMatchObject({
      promptSuggestions: "on",
    });
  });

  it("hands retention activation to the person without changing settings", async () => {
    const operation = op("admin.update-settings");
    const input = { retention: { auditDays: 31 } };
    expect(operation.input.safeParse({ ...input, confirmRetentionShortening: true }).success).toBe(
      false,
    );
    const result = await run(operation.id, input);
    expect(result).toMatchObject({ applied: false, code: "retention.confirmation_required" });
    expect(operation.handoff?.(input, result, ctxOf(rootId))).toMatchObject({
      target: { type: "link", url: "/admin/settings" },
    });
  });

  it("admin.update-settings directs security ceiling widenings to the web before confirmation", async () => {
    const id = "admin.update-settings";
    const narrowed = {
      devicesAllowedProfiles: { value: ["request-approval"] },
    };
    await run(id, narrowed);
    try {
      for (const patch of [
        { devicesAllowedProfiles: { value: ["request-approval", "approve-for-me"] } },
      ]) {
        expect(await precheck(id, patch)).toMatchObject({
          ok: false,
          code: "deployment.security_widen_not_allowed",
          message: expect.stringContaining("/admin/settings"),
        });
      }
    } finally {
      const restored = await root({
        method: "PUT",
        url: "/api/v1/admin/settings",
        payload: {
          devicesAllowedProfiles: { value: null },
        },
      });
      expect(restored.statusCode, restored.body).toBe(200);
    }
  });

  it("admin.update-settings refuses retired controls and directs network widening to an interactive super admin", async () => {
    const id = "admin.update-settings";
    const read = () => run("admin.settings", {});
    for (const key of ["devicesAutoMode", "devicesOutsideSandbox", "devicesProjectReach"]) {
      expect(await read()).not.toHaveProperty(key);
      expect(op(id).input.safeParse({ [key]: {}, devicesNetwork: { hosts: [] } }).success).toBe(
        false,
      );
    }
    expect(
      op(id).input.safeParse({ devicesNetwork: { mode: "open", default: "open" } }).success,
    ).toBe(false);
    const interactive = (devicesNetwork: Record<string, unknown>) =>
      root({ method: "PUT", url: "/api/v1/admin/settings", payload: { devicesNetwork } });
    expect((await interactive({ hosts: ["*.example.com"] })).statusCode).toBe(200);
    const narrow = { devicesNetwork: { hosts: ["a.example.com"] } };
    expect(await precheck(id, narrow)).toEqual({ ok: true });
    expect(await run(id, narrow)).toMatchObject(narrow);
    for (const devicesNetwork of [
      { mode: "open" },
      { hosts: ["*.example.com"] },
      { hosts: ["b.example.com"] },
    ]) {
      expect(await precheck(id, { devicesNetwork })).toMatchObject({
        ok: false,
        code: "deployment.network_not_allowed",
        message: expect.stringContaining("/admin/settings"),
      });
      await expect(run(id, { devicesNetwork })).rejects.toThrow(/admin\/settings/);
    }
    const made = await root({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "ops" },
    });
    expect(made.statusCode, made.body).toBe(201);
    const token = (made.json() as { token: string }).token;
    const viaToken = await k.http.inject({
      method: "PUT",
      url: "/api/v1/admin/settings",
      headers: { authorization: `Bearer ${token}` },
      payload: { devicesNetwork: { mode: "open" } },
    });
    expect(viaToken.statusCode).toBe(400);
    expect(viaToken.json().error.code).toBe("deployment.network_not_allowed");

    expect(await read()).toMatchObject(narrow);
    expect((await interactive({ mode: "open" })).statusCode).toBe(200);
    expect(await run(id, { devicesNetwork: { mode: "allowlist", hosts: [] } })).toMatchObject({
      devicesNetwork: { mode: "allowlist", hosts: [] },
    });
  });

  it("admin.update-settings: theme.not_available says the default must be on in every org", () => {
    const next = op("admin.update-settings").errors?.find(
      (e) => e.code === "theme.not_available",
    )?.next;
    expect(next).toMatch(/on in every organization/);
    expect(next).toMatch(/details list orgs/);
  });

  it("admin.update-settings: deployment.setting_readonly names the startup config, not a sandbox setting", () => {
    const next = op("admin.update-settings").errors?.find(
      (e) => e.code === "deployment.setting_readonly",
    )?.next;
    expect(next).toMatch(/startup config/);
    expect(next).toMatch(/admin\.settings shows the field's source/);
    expect(next).not.toMatch(/sandbox/);
  });

  it("lists the providers, then one provider's models; disables one platform-wide", async () => {
    const providers = (await run("models.platform-list", {})) as {
      items: { id: string; state: string; models: number }[];
    };
    expect(providers.items).toContainEqual(
      expect.objectContaining({ id: "model-fake", state: "ok" }),
    );
    const models = (await run("models.platform-list", { provider: "model-fake" })) as {
      items: { id: string; disabled: boolean }[];
    };
    expect(models.items).toContainEqual(expect.objectContaining({ id: "fake-1", disabled: false }));
    expect(
      await precheck("models.set-platform-disabled", { provider: "nope", disable: ["x"] }),
    ).toMatchObject({ ok: false, code: "model.provider_not_found" });
    await run("models.set-platform-disabled", { provider: "model-fake", disable: ["fake-1"] });
    expect(await auditOf("model.disabled_set", "models.set-platform-disabled")).toMatchObject({
      disabled: ["fake-1"],
      via: "agent",
    });
    await run("models.set-platform-disabled", { provider: "model-fake", enable: ["fake-1"] });
  });

  it("sets and reads a model price", async () => {
    const price = {
      provider: "model-fake",
      model: "fake-1",
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheReadPerMTok: null,
      cacheWritePerMTok: null,
      cacheWritePerMTokByTtl: { 300: 0, 3600: 6 },
    };
    expect(await run("models.set-price", price)).toMatchObject({ price, currency: "USD" });
    const list = (await run("models.prices", {})) as { items: unknown[] };
    expect(list.items).toContainEqual(price);
    expect(await auditOf("model_price.updated", "models.set-price")).toMatchObject({
      via: "agent",
    });
  });

  it("sets the platform default of a purpose; an unknown purpose is refused before the card", async () => {
    expect(
      await precheck("models.set-platform-purpose", { purpose: "nope", target: null }),
    ).toMatchObject({ ok: false, code: "model.purpose_unknown" });
    const target = { model: { provider: "model-fake", model: "fake-1" } };
    expect(await precheck("models.set-platform-purpose", { purpose: "title", target })).toEqual({
      ok: true,
    });
    await run("models.set-platform-purpose", { purpose: "title", target });
    const list = (await run("models.platform-purposes", {})) as {
      items: { id: string; default: string | null }[];
    };
    expect(list.items).toContainEqual(
      expect.objectContaining({ id: "title", default: "model-fake/fake-1" }),
    );
    expect(await auditOf("model.purpose_mapped", "models.set-platform-purpose")).toMatchObject({
      via: "agent",
    });
  });
});
