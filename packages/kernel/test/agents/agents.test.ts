import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentsService, type AgentView } from "../../src/agents/agents.service.js";
import { type AgentDefinition, AgentDefinitionSchema } from "../../src/agents/definition.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import type { OrgsService } from "../../src/orgs/orgs.service.js";
import type { OrgRole } from "../../src/orgs/roles.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor, orgsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { enableExtensions, startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let members: MembersService;
let orgs: OrgsService;
let agents: AgentsService;

const PW = "correct horse battery";

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      ...MODEL_PLUGINS_CONFIG,
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  members = testMembers(db);
  orgs = orgsFor(db);
  // the kernel's own instance: soft delete cancels pending skill changes in its transaction, which
  // must be the kernel's (a service over another pool would run them outside it)
  agents = k.app.get(AgentsService);
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await redis.flushdb();
});

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
};

let n = 0;
/** The hash of PW, computed once: no test here signs in, scrypt is not under test. */
let pwHash: Promise<string> | undefined;
const account = async (): Promise<Account> => {
  n++;
  const input = { login: `user${n}`, password: PW, displayName: `U${n}` };
  pwHash ??= accounts.hashNewPassword(PW);
  return accounts.createLocal(input, await pwHash);
};

/** 新建组织（owner 为新账号），按 roles 加入新成员；返回组织 id 与各账号。 */
async function orgWith<R extends string>(
  roles: Record<R, OrgRole>,
): Promise<{ orgId: string; owner: Account } & Record<R, Account>> {
  const owner = await account();
  const org = await orgs.create({ name: "Acme", slug: `acme-${n}` }, owner);
  await enableExtensions(raw, org.id, "model-fake", "model-fake-b");
  const out: Record<string, Account> = {};
  for (const [key, role] of Object.entries(roles) as [R, OrgRole][]) {
    const a = await account();
    await members.add(org.id, a.id, role, owner.id);
    out[key] = a;
  }
  return { orgId: org.id, owner, ...(out as Record<R, Account>) };
}

const def = (over: Partial<AgentDefinition> = {}): AgentDefinition =>
  AgentDefinitionSchema.parse({
    name: "Helper",
    model: { provider: "model-fake", model: "fake-1" },
    ...over,
  });

/** Direct service calls use the organization scope normally bound by the HTTP guard. */
function agentsIn(orgId: string) {
  const scoped =
    <Args extends unknown[], Result>(call: (orgId: string, ...args: Args) => Result) =>
    (...args: Args) =>
      withOrgScope(orgId, () => call.call(agents, orgId, ...args));
  return {
    create: scoped(agents.create),
    update: scoped(agents.update),
    get: scoped(agents.get),
    listVisible: scoped(agents.listVisible),
    softDelete: scoped(agents.softDelete),
  };
}

describe("AgentDefinitionSchema", () => {
  it("填默认值", () => {
    expect(def()).toEqual({
      name: "Helper",
      avatarUrl: null,
      instructions: "",
      model: { provider: "model-fake", model: "fake-1" },
      fallback: null,
      modelParams: {},
      fallbackParams: {},
      disabledTools: [],
      disabledSkills: [],
      toolPolicies: {},
    });
  });
  it("refuses an empty or long name, non-scalar params and malformed disabledTools; no effort field", () => {
    const base = { model: { provider: "p", model: "m" } };
    expect(AgentDefinitionSchema.safeParse({ ...base, name: "" }).success).toBe(false);
    expect(AgentDefinitionSchema.safeParse({ ...base, name: "x".repeat(81) }).success).toBe(false);
    expect(
      AgentDefinitionSchema.safeParse({ ...base, name: "a", modelParams: { effort: ["x"] } })
        .success,
    ).toBe(false);
    expect(
      AgentDefinitionSchema.safeParse({ ...base, name: "a", fallbackParams: { x: null } }).success,
    ).toBe(false);
    expect(
      AgentDefinitionSchema.safeParse({ ...base, name: "a", disabledTools: ["x"] }).success,
    ).toBe(false);
    expect(
      AgentDefinitionSchema.safeParse({
        ...base,
        name: "a",
        disabledTools: [{ kind: "connector", connectorId: "c", tools: [] }],
      }).success,
    ).toBe(false);
    const ok = AgentDefinitionSchema.safeParse({
      ...base,
      name: "a",
      effort: "xhigh",
      modelParams: { effort: "low", "p.n": 1, "p.b": true },
    });
    expect(ok.success).toBe(true);
    // 旧的 effort 字段已删除：未知键被丢弃
    expect(ok.data).not.toHaveProperty("effort");
    expect(ok.data?.modelParams).toEqual({ effort: "low", "p.n": 1, "p.b": true });
  });
});

describe("AgentsService 版本", () => {
  it("创建后版本为 1；只改 visibility 不产生新版本；改 instructions 版本变 2，旧版本仍可读", async () => {
    const { orgId, owner } = await orgWith({});
    const { agent, warnings } = await agentsIn(orgId).create(owner.id, {
      definition: def({ instructions: "v1" }),
      visibility: "private",
    });
    expect(warnings).toEqual([]);
    expect(agent).toMatchObject({
      orgId,
      ownerAccountId: owner.id,
      visibility: "private",
      currentVersion: 1,
      memberIds: null,
    });
    expect(agent.definition.instructions).toBe("v1");

    const vis = await agentsIn(orgId).update(agent.id, owner.id, { visibility: "org" });
    expect(vis.agent.currentVersion).toBe(1);
    expect(vis.agent.visibility).toBe("org");

    const same = await agentsIn(orgId).update(agent.id, owner.id, {
      definition: def({ instructions: "v1" }),
    });
    expect(same.agent.currentVersion).toBe(1);

    const v2 = await agentsIn(orgId).update(agent.id, owner.id, {
      definition: def({ instructions: "v2" }),
    });
    expect(v2.agent.currentVersion).toBe(2);
    expect(v2.agent.definition.instructions).toBe("v2");
    expect(
      (await withOrgScope(orgId, () => agents.getVersion(agent.id, 1))).definition.instructions,
    ).toBe("v1");
    expect(
      (await withOrgScope(orgId, () => agents.getVersion(agent.id, 2))).definition.instructions,
    ).toBe("v2");
    expect(
      (await withOrgScope(orgId, () => agents.listVersions(agent.id))).map((v) => v.version),
    ).toEqual([2, 1]);
    expect(await codeOf(withOrgScope(orgId, () => agents.getVersion(agent.id, 3)))).toBe(
      "agent.not_found",
    );

    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "detail", "target"])
      .where("org_id", "=", orgId)
      .where("action", "like", "agent.%")
      .orderBy("id")
      .execute();
    expect(audits.map((a) => a.action)).toEqual([
      "agent.created",
      "agent.updated",
      "agent.updated",
      "agent.updated",
    ]);
    expect(audits[3]?.detail).toMatchObject({ fromVersion: 1, toVersion: 2 });
    expect(audits[0]?.target).toBe(agent.id);
  });

  it("兜底与主模型同一供应商 → warnings 含 fallback_same_provider（不拒绝）", async () => {
    const { orgId, owner } = await orgWith({});
    const same = await agentsIn(orgId).create(owner.id, {
      definition: def({ fallback: { provider: "model-fake", model: "fake-2" } }),
      visibility: "private",
    });
    expect(same.warnings).toEqual(["fallback_same_provider"]);
    const other = await agentsIn(orgId).create(owner.id, {
      definition: def({ fallback: { provider: "model-fake-b", model: "b-1" } }),
      visibility: "private",
    });
    expect(other.warnings).toEqual([]);
  });

  it("主模型或兜底不可解析 → agent.model_unavailable", async () => {
    const { orgId, owner } = await orgWith({});
    expect(
      await codeOf(
        agentsIn(orgId).create(owner.id, {
          definition: def({ model: { provider: "model-fake", model: "nope" } }),
          visibility: "private",
        }),
      ),
    ).toBe("agent.model_unavailable");
    expect(
      await codeOf(
        agentsIn(orgId).create(owner.id, {
          definition: def({ fallback: { provider: "missing", model: "x" } }),
          visibility: "private",
        }),
      ),
    ).toBe("agent.model_unavailable");
    const { agent } = await agentsIn(orgId).create(owner.id, {
      definition: def(),
      visibility: "private",
    });
    expect(
      await codeOf(
        agentsIn(orgId).update(agent.id, owner.id, {
          definition: def({ model: { provider: "model-fake-b", model: "b-9" } }),
        }),
      ),
    ).toBe("agent.model_unavailable");
  });

  it("模型参数：主模型与兜底各按自己的声明严格校验（Review Focus 1）", async () => {
    const { orgId, owner } = await orgWith({});
    const details = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        if (e instanceof ApiError) return { code: e.code, details: e.details };
        throw e;
      }
      throw new Error("expected ApiError");
    };
    // model-fake 不声明 effort=max（档位集合不同）；model-fake-b 声明五档
    const bad = await details(
      agentsIn(orgId).create(owner.id, {
        definition: def({
          modelParams: { effort: "max" },
          fallback: { provider: "model-fake-b", model: "b-1" },
          fallbackParams: { effort: "max" },
        }),
        visibility: "private",
      }),
    );
    expect(bad.code).toBe("validation_failed");
    expect(bad.details).toEqual([{ path: "modelParams.effort", message: expect.any(String) }]);

    // 同一个值放在兜底参数里合法：兜底只按兜底模型的声明校验
    const { agent } = await agentsIn(orgId).create(owner.id, {
      definition: def({
        fallback: { provider: "model-fake-b", model: "b-1" },
        fallbackParams: { effort: "max", "model-fake-b.mode": "fancy" },
      }),
      visibility: "private",
    });
    expect(agent.definition.fallbackParams).toEqual({
      effort: "max",
      "model-fake-b.mode": "fancy",
    });

    // 兜底参数不合法 / 未知键 → 逐键点名；update 同样校验，且不产生新版本
    const badFallback = await details(
      agentsIn(orgId).update(agent.id, owner.id, {
        definition: def({
          fallback: { provider: "model-fake-b", model: "b-1" },
          fallbackParams: { effort: "huge", "model-fake-b.nope": 1 },
        }),
      }),
    );
    expect(badFallback.code).toBe("validation_failed");
    expect(badFallback.details).toEqual([
      { path: "fallbackParams.effort", message: expect.stringContaining("must be one of") },
      { path: "fallbackParams.model-fake-b.nope", message: expect.stringContaining("unknown") },
    ]);
    // 没有兜底模型时 fallbackParams 必须为空
    const orphan = await details(
      agentsIn(orgId).update(agent.id, owner.id, {
        definition: def({ fallbackParams: { effort: "low" } }),
      }),
    );
    expect(orphan.code).toBe("validation_failed");
    expect(orphan.details).toEqual([
      { path: "fallbackParams.effort", message: expect.any(String) },
    ]);
    expect((await agentsIn(orgId).get(agent.id, owner.id)).currentVersion).toBe(1);
  });

  it("访客不能创建；memberIds 必须是组织成员", async () => {
    const { orgId, guest, owner } = await orgWith({ guest: "guest" });
    expect(
      await codeOf(agentsIn(orgId).create(guest.id, { definition: def(), visibility: "org" })),
    ).toBe("forbidden");
    const outsider = await account();
    expect(
      await codeOf(
        agentsIn(orgId).create(owner.id, {
          definition: def(),
          visibility: "members",
          memberIds: [outsider.id],
        }),
      ),
    ).toBe("member.not_found");
  });
});

describe("AgentsService 可见性", () => {
  type Viewer = "owner" | "member" | "guest" | "listed" | "unlisted" | "other";
  const VIS = ["private", "org", "members"] as const;
  const EXPECTED: Record<(typeof VIS)[number], Record<Viewer, boolean>> = {
    private: {
      owner: true,
      member: false,
      guest: false,
      listed: false,
      unlisted: false,
      other: false,
    },
    org: { owner: true, member: true, guest: true, listed: true, unlisted: true, other: false },
    members: {
      owner: true,
      member: false,
      guest: false,
      listed: true,
      unlisted: false,
      other: false,
    },
  };
  const cases = VIS.flatMap((vis) =>
    (Object.keys(EXPECTED[vis]) as Viewer[]).map((v) => [vis, v, EXPECTED[vis][v]] as const),
  );

  it.each(cases)("visibility=%s，viewer=%s → 可见 %s", async (vis, viewer, visible) => {
    const o = await orgWith({
      author: "member",
      member: "member",
      guest: "guest",
      listed: "guest",
      unlisted: "member",
    });
    const other = await orgWith({ m: "member" });
    const { agent } = await agentsIn(o.orgId).create(o.author.id, {
      definition: def(),
      visibility: vis,
      ...(vis === "members" && { memberIds: [o.listed.id] }),
    });
    const viewers: Record<Viewer, Account> = {
      owner: o.author,
      member: o.member,
      guest: o.guest,
      listed: o.listed,
      unlisted: o.unlisted,
      other: other.m,
    };
    const who = viewers[viewer].id;
    if (visible) {
      expect((await agentsIn(o.orgId).get(agent.id, who)).id).toBe(agent.id);
    } else {
      expect(await codeOf(agentsIn(o.orgId).get(agent.id, who))).toBe("agent.not_found");
    }
    const listed = (await agentsIn(o.orgId).listVisible(who)).map((a: AgentView) => a.id);
    expect(listed.includes(agent.id)).toBe(visible);
  });

  it("members 可见性回显 memberIds；其他可见性为 null", async () => {
    const o = await orgWith({ a: "member" });
    const { agent } = await agentsIn(o.orgId).create(o.owner.id, {
      definition: def(),
      visibility: "members",
      memberIds: [o.a.id],
    });
    expect(agent.memberIds).toEqual([o.a.id]);
    const up = await agentsIn(o.orgId).update(agent.id, o.owner.id, { visibility: "org" });
    expect(up.agent.memberIds).toBeNull();
  });

  it("服务令牌视角（viewer = null）只看到 visibility=org 的 agent", async () => {
    const o = await orgWith({});
    const pub = await agentsIn(o.orgId).create(o.owner.id, {
      definition: def(),
      visibility: "org",
    });
    await agentsIn(o.orgId).create(o.owner.id, { definition: def(), visibility: "private" });
    expect((await agentsIn(o.orgId).listVisible(null)).map((a) => a.id)).toEqual([pub.agent.id]);
  });

  it("软删除后不可见", async () => {
    const o = await orgWith({});
    const { agent } = await agentsIn(o.orgId).create(o.owner.id, {
      definition: def(),
      visibility: "org",
    });
    await agentsIn(o.orgId).softDelete(agent.id, o.owner.id);
    expect(await codeOf(agentsIn(o.orgId).get(agent.id, o.owner.id))).toBe("agent.not_found");
    expect(await agentsIn(o.orgId).listVisible(o.owner.id)).toEqual([]);
    expect(await codeOf(agentsIn(o.orgId).softDelete(agent.id, o.owner.id))).toBe(
      "agent.not_found",
    );
  });
});

describe("AgentsService 修改权限（锁内复核）", () => {
  it("非负责人的 member 改别人的 agent → forbidden；admin 可以", async () => {
    const o = await orgWith({ author: "member", m: "member", adm: "admin" });
    const { agent } = await agentsIn(o.orgId).create(o.author.id, {
      definition: def(),
      visibility: "org",
    });
    expect(
      await codeOf(agentsIn(o.orgId).update(agent.id, o.m.id, { visibility: "private" })),
    ).toBe("forbidden");
    expect(await codeOf(agentsIn(o.orgId).softDelete(agent.id, o.m.id))).toBe("forbidden");
    const r = await agentsIn(o.orgId).update(agent.id, o.adm.id, {
      definition: def({ name: "Renamed" }),
    });
    expect(r.agent.currentVersion).toBe(2);
    expect(r.agent.definition.name).toBe("Renamed");
  });

  it("负责人被移出组织后再改 → forbidden", async () => {
    const o = await orgWith({ author: "member" });
    const { agent } = await agentsIn(o.orgId).create(o.author.id, {
      definition: def(),
      visibility: "org",
    });
    await members.remove(o.orgId, o.author.id, o.owner.id);
    expect(
      await codeOf(agentsIn(o.orgId).update(agent.id, o.author.id, { visibility: "private" })),
    ).toBe("forbidden");
  });

  it("负责人被降为访客后不能再改；其他组织的 agent → agent.not_found", async () => {
    const o = await orgWith({ author: "member" });
    const other = await orgWith({});
    const { agent } = await agentsIn(o.orgId).create(o.author.id, {
      definition: def(),
      visibility: "org",
    });
    await members.changeRole(o.orgId, o.author.id, "guest", o.owner.id);
    expect(
      await codeOf(agentsIn(o.orgId).update(agent.id, o.author.id, { visibility: "private" })),
    ).toBe("forbidden");
    expect(
      await codeOf(agentsIn(other.orgId).update(agent.id, other.owner.id, { visibility: "org" })),
    ).toBe("agent.not_found");
  });
});
