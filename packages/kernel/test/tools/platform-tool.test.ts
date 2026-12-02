import { ToolError } from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiError } from "../../src/errors.js";
import { currentScope, scopeKey, withOrgScope } from "../../src/infra/database/org-scope.js";
import type { ActorFacts } from "../../src/platform/actor.js";
import { PLATFORM_UNAVAILABLE_OFF } from "../../src/platform/availability.js";
import { nextStepFor, OPERATION_ERROR_NEXT, toToolError } from "../../src/platform/errors.js";
import { defineOperation, type PlatformOperation } from "../../src/platform/operation.js";
import { configChanges } from "../../src/platform/ops/person-inputs.js";
import { personFieldParams, secretFieldsOf } from "../../src/platform/person-fields.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { paramsLine, platformTool } from "../../src/tools/builtins/platform.js";
import type {
  BuiltinCallContext,
  BuiltinTool,
  CallPolicyContext,
} from "../../src/tools/registry.js";

/**
 * The `Platform` builtin (spec §3, §5, §6) on a test registry of three operations and fake actor
 * facts: the five actions, the per-call policy, the re-check before `run` (Review Focus 3) and the
 * actionable errors for bad params and unknown operations (Review Focus 1).
 */

const ran: { id: string; input: unknown; agentId: string }[] = [];
let failWith: unknown = null;
/** What `skills.fixture-create`'s precheck does: pass, fail on a taken name, hang, or throw. */
let precheckMode: "pass" | "taken" | "hang" | "throw" | "keyed" = "pass";
let precheckSignal: AbortSignal | null = null;
/** The `errorRole` each step of `skills.fixture-create` was handed (deferred Task 3 item c). */
let seenRoles: Record<string, unknown> = {};

/** A next step that differs by role (spec §14.5 item 7). */
const DEPLOY_NEXT = {
  superAdmin: "Open the admin console, Extensions, and fill in the extension's config.",
  orgAdmin: "Ask the super admin with requests.create.",
  member: "Ask an org admin to request it.",
};

const listOp = defineOperation({
  id: "skills.list",
  description: "List the org's skills. Each entry has an id and a name.",
  input: z.object({ cursor: z.string().max(100).optional() }),
  example: {},
  authz: { orgAction: "org.read" },
  mirrors: ["GET /api/v1/orgs/:orgId/skills"],
  confirm: "read",
  run: async (input, ctx) => {
    ran.push({ id: "skills.list", input, agentId: ctx.agentId });
    return Array.from({ length: 60 }, (_, i) => ({ id: `s${i}` }));
  },
});

const personalOp = defineOperation({
  id: "requests.create",
  description: "Create a request to the org admins. They see it in their inbox.",
  input: z.object({ text: z.string().min(1).max(500) }),
  example: { text: "Please enable the todo plugin." },
  authz: { orgAction: "org.read" },
  mirrors: ["POST /api/v1/orgs/:orgId/requests"],
  confirm: "personal",
  errors: [{ code: "catalog.not_deployed", next: DEPLOY_NEXT }],
  summary: (i) => ({ zh: `提交申请：${i.text}`, en: `Create a request: ${i.text}` }),
  run: async (input, ctx) => {
    ran.push({ id: "requests.create", input, agentId: ctx.agentId });
    if (failWith !== null) throw failWith;
    return { id: "r1" };
  },
});

const neverOp = defineOperation({
  id: "conversations.delete",
  description: "Delete one of your conversations.",
  input: z.object({ conversationId: z.string().min(1).max(100) }),
  example: { conversationId: "c1" },
  authz: { orgAction: "org.read" },
  mirrors: ["DELETE /api/v1/orgs/:orgId/conversations/:id"],
  confirm: "personal",
  rememberable: false,
  summary: (i) => ({ zh: `删除 ${i.conversationId}`, en: `Delete ${i.conversationId}` }),
  run: async () => ({ deleted: true }),
});

const orgOp = defineOperation({
  id: "skills.fixture-create",
  description: "Create an org skill from a name and a body.",
  input: z.object({ name: z.string().min(1).max(64), body: z.string().max(10_000) }),
  example: { name: "weekly-report", body: "# Weekly report" },
  authz: { orgAction: "org.update" },
  mirrors: ["POST /api/v1/orgs/:orgId/skills"],
  confirm: "org",
  errors: [
    { code: "skill.name_exists", next: "Pick another name, or read it with skills.get." },
    { code: "catalog.not_deployed", next: DEPLOY_NEXT },
  ],
  precheck: async (i, c) => {
    precheckSignal = c.signal;
    seenRoles.precheck = c.errorRole;
    if (precheckMode === "throw") throw new Error("db down");
    if (precheckMode === "hang") return new Promise(() => {});
    if (precheckMode === "keyed") {
      return {
        ok: false,
        code: "catalog.not_deployed",
        message: `The extension of "${i.name}" is not running`,
        next: { superAdmin: `Fix ${i.name} in the admin console.`, member: `Ask about ${i.name}.` },
      };
    }
    if (precheckMode === "taken") {
      return {
        ok: false,
        code: "skill.name_exists",
        message: `A skill named "${i.name}" already exists in this organization`,
      };
    }
    return { ok: true };
  },
  summary: (i, c) => {
    seenRoles.summary = c.errorRole;
    return { zh: `创建组织技能 ${i.name}`, en: `Create the org skill ${i.name}` };
  },
  run: async (input, ctx) => {
    seenRoles.run = ctx.errorRole;
    ran.push({ id: "skills.fixture-create", input, agentId: ctx.agentId });
    if (failWith !== null) throw failWith;
    return { name: input.name };
  },
});

/** Returns every person shape the admin, audit, schedule and request outputs carry (K1). */
const peopleOp = defineOperation({
  id: "admin.fixture-people",
  description: "Read rows that name people.",
  input: z.object({}),
  example: {},
  authz: { orgAction: "org.read" },
  mirrors: [],
  confirm: "read",
  run: async () => ({
    agents: [
      { id: "a1", ownerName: "Ada", ownerAvatarUrl: "/api/v1/accounts/u1/avatar?v=abc" },
      { id: "a2", ownerName: "Bob", ownerAvatarUrl: null },
    ],
    connector: { createdByName: "Ada", createdByAvatarUrl: "/api/v1/accounts/u1/avatar?v=abc" },
    request: { requestedByName: "Ada", requestedByAvatarUrl: null },
    audit: [{ actor: { id: "u1", name: "Ada", avatarUrl: "/api/v1/accounts/u1/avatar?v=a" } }],
    members: [{ account: { id: "u2", name: "Bob", avatarUrl: null } }],
    schedule: { pausedBy: { id: "u1", name: "Ada", avatarUrl: "/api/v1/accounts/u1/avatar" } },
    agent: { id: "a3", avatarUrl: "/api/v1/orgs/o1/agents/a3/avatar?v=1" },
    at: new Date("2026-11-20T00:00:00.000Z"),
  }),
});

/** The class depends on the target (finding 1): personal on "mine", org otherwise; throws on "boom". */
let targetClassCtx: unknown[] = [];
const targetedOp = defineOperation({
  id: "agents.update",
  description: "Change an agent.",
  input: z.object({ agentId: z.string().max(100) }),
  example: { agentId: "mine" },
  authz: { orgAction: "org.read" },
  mirrors: [],
  confirm: "personal",
  confirmFor: async (i, c) => {
    targetClassCtx.push(c);
    if (i.agentId === "boom") throw new Error("no such agent");
    return i.agentId === "mine" ? "personal" : "org";
  },
  summary: async (i, c) => {
    if (i.agentId === "boom") throw new Error("no such agent");
    return {
      zh: `修改智能体「${i.agentId}@${c.orgId}」`,
      en: `Update agent "${i.agentId}@${c.orgId}"`,
    };
  },
  run: async () => ({ ok: true }),
});

const ADMIN: ActorFacts = {
  role: "admin",
  isSuperAdmin: false,
  personPresent: true,
  agentPrivateToActor: true,
  setting: "on",
};

let facts: ActorFacts;
let factsCalls: unknown[];
let setting: "on" | "read-only" | "off";
let tool: BuiltinTool;

beforeEach(() => {
  ran.length = 0;
  failWith = null;
  precheckMode = "pass";
  precheckSignal = null;
  seenRoles = {};
  facts = ADMIN;
  factsCalls = [];
  setting = "on";
  const ops = new PlatformOperations();
  targetClassCtx = [];
  ops.register([listOp, personalOp, orgOp, targetedOp, neverOp, peopleOp] as PlatformOperation[]);
  tool = platformTool({
    ops,
    actor: {
      facts: async (ctx) => {
        factsCalls.push(ctx);
        return facts;
      },
    },
    docs: {
      topics: () => [
        { id: "plugin-format", title: "The plugin format" },
        { id: "extension-points/channel", title: "channel@1" },
      ],
      read: (id) => (id === "plugin-format" ? "# The plugin format\n\nA tgz." : null),
    },
    setting: async () => setting,
    precheckTimeoutMs: 50,
  });
});

const ctx: BuiltinCallContext = {
  orgId: "org-1",
  accountId: "acc-1",
  agentId: "agent-1",
  conversationId: "conv-1",
  rootConversationId: "conv-1",
  callId: "call-1",
  runId: "run-1",
  signal: new AbortController().signal,
};
const policyCtx: CallPolicyContext = {
  orgId: "org-1",
  accountId: "acc-1",
  agentId: "agent-1",
  conversationId: "conv-1",
  runId: "run-1",
};

it("scopes deployment operations after authorization and preserves the org for actor checks", async () => {
  const ops = new PlatformOperations();
  const seen: string[] = [];
  const observe = () => {
    seen.push(scopeKey(currentScope()));
  };
  ops.register([
    defineOperation({
      id: "extensions.scope-test",
      description: "Check the deployment scope.",
      input: z.object({}),
      example: {},
      authz: { superAdmin: true },
      mirrors: [],
      confirm: "platform",
      precheck: async () => {
        observe();
        return { ok: true };
      },
      summary: () => {
        observe();
        return { zh: "范围", en: "Scope" };
      },
      run: async () => {
        observe();
        return {};
      },
    }),
  ]);
  const scopedTool = platformTool({
    ops,
    actor: {
      facts: async () => {
        observe();
        return facts;
      },
    },
    docs: { topics: () => [], read: () => null },
    setting: async () => "on",
  });
  const input = { action: "call", operation: "extensions.scope-test", params: {} };
  await withOrgScope(ctx.orgId, async () => {
    expect((await scopedTool.callPolicy?.(input, policyCtx))?.policy).toBe("deny");
    expect(seen).toEqual(["org:org-1"]);
    seen.length = 0;
    facts = { ...ADMIN, isSuperAdmin: true };
    expect((await scopedTool.callPolicy?.(input, policyCtx))?.policy).toBe("ask");
    await scopedTool.run(input, ctx);
    expect(seen).toEqual(["org:org-1", "platform", "platform", "org:org-1", "platform"]);
    expect(scopeKey(currentScope())).toBe("org:org-1");
  });
});

/** Runs the tool and parses its JSON text result. */
async function run(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await tool.run(input, ctx);
  if (!("content" in res) || typeof res.content === "string") throw new Error("no content");
  const block = res.content[0];
  if (block?.type !== "text") throw new Error("no text block");
  return JSON.parse(block.text) as Record<string, unknown>;
}

async function text(input: Record<string, unknown>): Promise<string> {
  const res = await tool.run(input, ctx);
  if (!("content" in res) || typeof res.content === "string") throw new Error("no content");
  const block = res.content[0];
  if (block?.type !== "text") throw new Error("no text block");
  return block.text;
}

async function toolError(input: Record<string, unknown>): Promise<string> {
  try {
    await tool.run(input, ctx);
  } catch (e) {
    expect(e).toBeInstanceOf(ToolError);
    return (e as ToolError).message;
  }
  throw new Error("expected a ToolError");
}

const policy = (input: Record<string, unknown>) => tool.callPolicy?.(input, policyCtx);

describe("the Platform tool definition", () => {
  it("is named Platform, allowed by default, with its key arguments and fixed description", () => {
    expect(tool.spec.name).toBe("Platform");
    expect(tool.defaultPolicy).toBe("allow");
    expect(tool.spec.keyArgs).toEqual(["operation", "query", "domain"]);
    expect(tool.spec.description).toBe(
      'Discover and use the platform\'s own operations (agents, skills, templates, plugins, connectors, extensions, conversations, devices, models, evals, channels, requests, approvals and the inbox, org settings, and for admins accounts, orgs and the admin console) and its documentation, as the person you are working for. Start with action "browse", which lists every domain; "describe" gives an operation\'s input schema and an example. Writes may need approval, depending on the conversation\'s permission profile. Use "read" for how-to documentation (plugin format, skills, extension points).',
    );
  });

  it("offers the registered domain ids as the enum of domain", () => {
    const props = tool.spec.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.domain?.enum).toEqual(new PlatformOperations().domains().map((d) => d.id));
    expect(props.domain?.enum).toContain("marketplaces");
    expect(props.domain?.enum).not.toContain("marketplace");
  });

  it("is unavailable when the org turned it off", async () => {
    expect(await tool.unavailable?.({ orgId: "org-1" })).toBeNull();
    setting = "read-only";
    expect(await tool.unavailable?.({ orgId: "org-1" })).toBeNull();
    setting = "off";
    expect(await tool.unavailable?.({ orgId: "org-1" })).toBe(PLATFORM_UNAVAILABLE_OFF);
    expect(PLATFORM_UNAVAILABLE_OFF).toBe(
      "The org turned the Platform tool off; an org admin can switch it on in the organization settings.",
    );
  });
});

describe("browse, search, describe, read", () => {
  it("browse without a domain returns every domain and the method", async () => {
    const out = await run({ action: "browse" });
    const domains = out.domains as { id: string; description: string; operations: number }[];
    expect(domains.map((d) => d.id)).toEqual([
      "platform",
      "skills",
      "agents",
      "agent-templates",
      "plugins",
      "marketplaces",
      "requests",
      "connectors",
      "extensions",
      "conversations",
      "files",
      "orgs",
      "login-sources",
      "accounts",
      "admin",
      "models",
      "evals",
      "inbox",
      "approvals",
      "channels",
      "org-security",
      "org-settings",
      "devices",
      "automations",
      "setup",
      "themes",
      "ui",
    ]);
    expect(domains.find((d) => d.id === "skills")?.operations).toBe(2);
    expect(out.method).toContain("describe");
    expect(out.method).toContain("Read before you write");
  });

  it("browse a domain lists its operations, read / write, and why one is unavailable", async () => {
    facts = { ...ADMIN, role: "member" };
    const out = await run({ action: "browse", domain: "skills" });
    expect(out.operations).toEqual([
      {
        id: "skills.fixture-create",
        description: "Create an org skill from a name and a body.",
        kind: "write",
        params: "name, body",
        available: false,
        reason: expect.stringContaining("admin"),
      },
      {
        id: "skills.list",
        description: "List the org's skills.",
        kind: "read",
        params: "cursor?",
        available: true,
      },
    ]);
    // the facts come from the runtime context, never from the model's input
    expect(factsCalls).toEqual([policyCtx]);
  });

  it("params names the input keys: required first, ? for optional, a union's keys merged", () => {
    const op = (input: z.ZodType) => ({ ...listOp, input }) as PlatformOperation;
    expect(paramsLine(op(z.object({})))).toBe("");
    expect(paramsLine(op(z.object({ a: z.string().optional(), b: z.string() })))).toBe("b, a?");
    const union = z.discriminatedUnion("enabled", [
      z.object({ tool: z.string(), enabled: z.literal(true) }),
      z.object({ tool: z.string(), enabled: z.literal(false), confirm: z.string().optional() }),
    ]);
    expect(paramsLine(op(union))).toBe("tool, enabled, confirm?");
  });

  it("browse an unknown domain names the domains", async () => {
    expect(await toolError({ action: "browse", domain: "nope" })).toMatch(
      /Unknown domain "nope".*skills.*browse/,
    );
  });

  it("search finds operations by a word of their id", async () => {
    const out = await run({ action: "search", query: "requests" });
    expect((out.operations as { id: string }[]).map((o) => o.id)).toEqual(["requests.create"]);
    expect(await toolError({ action: "search" })).toContain('"query"');
  });

  it("describe returns the input schema, the example, the class and the availability", async () => {
    const out = await run({ action: "describe", operation: "skills.fixture-create" });
    expect(out).toMatchObject({
      id: "skills.fixture-create",
      description: orgOp.description,
      kind: "write",
      confirm: "org",
      example: orgOp.example,
      available: true,
      related: ["skills.list"],
      errors: [
        { code: "skill.name_exists", next: "Pick another name, or read it with skills.get." },
        { code: "catalog.not_deployed", next: DEPLOY_NEXT.orgAdmin },
      ],
    });
    expect(out.inputSchema).toEqual(
      z.toJSONSchema(orgOp.input, { io: "input", unrepresentable: "any" }),
    );
  });

  it("an unknown operation is a tool error naming browse", async () => {
    for (const action of ["describe", "call"]) {
      expect(await toolError({ action, operation: "skills.nope" })).toMatch(
        /Unknown operation "skills.nope".*browse/,
      );
    }
    expect(await toolError({ action: "describe" })).toContain('"operation"');
  });

  it("read without a topic lists the topics; with one returns it; an unknown one says how to list", async () => {
    const out = await run({ action: "read" });
    expect(out.topics).toEqual([
      { id: "plugin-format", title: "The plugin format" },
      { id: "extension-points/channel", title: "channel@1" },
    ]);
    expect(await text({ action: "read", topic: "plugin-format" })).toContain("A tgz.");
    expect(await toolError({ action: "read", topic: "nope" })).toMatch(
      /Unknown topic "nope".*read without a topic/,
    );
  });
});

describe("call", () => {
  it("never shows the model a person's avatar: names stay, an agent's avatar stays", async () => {
    const out = await run({ action: "call", operation: "admin.fixture-people" });
    expect(JSON.stringify(out)).not.toMatch(
      /"(avatarUrl|\w+AvatarUrl)":(null|"\/api\/v1\/accounts)/,
    );
    expect(out).toEqual({
      agents: [
        { id: "a1", ownerName: "Ada" },
        { id: "a2", ownerName: "Bob" },
      ],
      connector: { createdByName: "Ada" },
      request: { requestedByName: "Ada" },
      audit: [{ actor: { id: "u1", name: "Ada" } }],
      members: [{ account: { id: "u2", name: "Bob" } }],
      schedule: { pausedBy: { id: "u1", name: "Ada" } },
      agent: { id: "a3", avatarUrl: "/api/v1/orgs/o1/agents/a3/avatar?v=1" },
      at: "2026-11-20T00:00:00.000Z",
    });
  });

  it("runs a read operation and caps a list at 50 entries", async () => {
    const out = await run({ action: "call", operation: "skills.list" });
    expect((out.items as unknown[]).length).toBe(50);
    expect(out).toMatchObject({
      total: 60,
      truncated: true,
      hint: "Narrow the query or pass params.cursor where the operation pages.",
    });
    expect(ran).toEqual([{ id: "skills.list", input: {}, agentId: "agent-1" }]);
  });

  it("invalid params are a tool error naming describe, and nothing runs (Review Focus 1)", async () => {
    const msg = await toolError({
      action: "call",
      operation: "skills.fixture-create",
      params: { name: 3 },
    });
    expect(msg).toContain("Invalid params for skills.fixture-create");
    expect(msg).toContain("describe");
    expect(ran).toEqual([]);
  });

  it("re-checks availability with fresh facts right before running (Review Focus 3)", async () => {
    const input = { action: "call", operation: "skills.fixture-create", params: orgOp.example };
    expect((await policy(input))?.policy).toBe("ask");
    // removed from the org between the confirmation and the run
    facts = { ...ADMIN, role: null };
    const msg = await toolError(input);
    expect(msg).toContain("skills.fixture-create is unavailable");
    expect(msg).toContain("not a member");
    expect(ran).toEqual([]);
  });

  it("an ApiError from an operation keeps its code and gives the operation's next step", async () => {
    failWith = new ApiError("skill.name_exists", "A skill with this name already exists");
    const msg = await toolError({
      action: "call",
      operation: "skills.fixture-create",
      params: orgOp.example,
    });
    expect(msg).toBe(
      "skill.name_exists: A skill with this name already exists. Pick another name, or read it with skills.get.",
    );
    // a code the operation does not declare gets the generic step
    failWith = new ApiError("forbidden", "No");
    expect(
      await toolError({
        action: "call",
        operation: "skills.fixture-create",
        params: orgOp.example,
      }),
    ).toBe(`forbidden: No. ${OPERATION_ERROR_NEXT}`);
  });

  it("a role-keyed next step goes to its role: the super admin's path never to a member", async () => {
    failWith = new ApiError("catalog.not_deployed", "The extension is not loaded");
    const call = { action: "call", operation: "requests.create", params: { text: "hi" } };
    facts = { ...ADMIN, isSuperAdmin: true };
    expect(await toolError(call)).toBe(
      `catalog.not_deployed: The extension is not loaded. ${DEPLOY_NEXT.superAdmin}`,
    );
    facts = { ...ADMIN };
    expect(await toolError(call)).toContain(DEPLOY_NEXT.orgAdmin);
    facts = { ...ADMIN, role: "member" };
    const member = await toolError(call);
    expect(member).toContain(DEPLOY_NEXT.member);
    expect(member).not.toContain("admin console");
  });

  it("a precheck that passes, then a service refusal after the approval, names the next step (Review Focus 2)", async () => {
    const input = { action: "call", operation: "skills.fixture-create", params: orgOp.example };
    expect((await policy(input))?.policy).toBe("ask");
    // the name was taken while the card waited
    failWith = new ApiError("skill.name_exists", "A skill with this name already exists");
    expect(await toolError(input)).toBe(
      "skill.name_exists: A skill with this name already exists. Pick another name, or read it with skills.get.",
    );
  });

  it("an unexpected error is rethrown for the pipeline to log", async () => {
    failWith = new Error("boom");
    await expect(
      tool.run({ action: "call", operation: "skills.fixture-create", params: orgOp.example }, ctx),
    ).rejects.toThrow("boom");
  });
});

describe("callPolicy", () => {
  it("is null for every action but call (the tool's default allow)", async () => {
    for (const action of ["browse", "search", "describe", "read"]) {
      expect(await policy({ action, operation: "skills.fixture-create" })).toBeNull();
    }
  });

  it("an org operation asks, is never remembered and carries the kernel's summary", async () => {
    expect(
      await policy({ action: "call", operation: "skills.fixture-create", params: orgOp.example }),
    ).toEqual({
      key: "Platform:skills.fixture-create",
      policy: "ask",
      remember: false,
      summary: { zh: "创建组织技能 weekly-report", en: "Create the org skill weekly-report" },
    });
  });

  it("a personal operation asks and may be remembered; a read runs", async () => {
    expect(
      await policy({ action: "call", operation: "requests.create", params: { text: "hi" } }),
    ).toEqual({
      key: "Platform:requests.create",
      policy: "ask",
      remember: true,
      summary: { zh: "提交申请：hi", en: "Create a request: hi" },
    });
    expect(await policy({ action: "call", operation: "skills.list" })).toEqual({
      key: "Platform:skills.list",
      policy: "allow",
      remember: false,
    });
  });

  it("a personal operation with rememberable false asks every time and is never remembered", async () => {
    expect(
      await policy({
        action: "call",
        operation: "conversations.delete",
        params: { conversationId: "c1" },
      }),
    ).toEqual({
      key: "Platform:conversations.delete",
      policy: "ask",
      remember: false,
      summary: { zh: "删除 c1", en: "Delete c1" },
    });
  });

  it("an unavailable operation is denied with its reason", async () => {
    facts = { ...ADMIN, role: "member" };
    const p = await policy({
      action: "call",
      operation: "skills.fixture-create",
      params: orgOp.example,
    });
    expect(p).toMatchObject({
      key: "Platform:skills.fixture-create",
      policy: "deny",
      remember: false,
    });
    expect(p?.denyReason).toContain("skills.fixture-create is unavailable");
    expect(p?.denyReason).toContain("admin");
  });

  it("an unknown operation or invalid params are denied with an actionable reason, never thrown", async () => {
    const unknown = await policy({ action: "call", operation: "skills.nope" });
    expect(unknown).toMatchObject({ key: "Platform:skills.nope", policy: "deny" });
    expect(unknown?.denyReason).toContain("browse");
    const bad = await policy({ action: "call", operation: "Not An Id!" });
    expect(bad).toMatchObject({ key: "Platform:unknown", policy: "deny" });
    const missing = await policy({ action: "call" });
    expect(missing).toMatchObject({ key: "Platform:unknown", policy: "deny" });
    expect(missing?.denyReason).toContain('"operation"');
    const invalid = await policy({
      action: "call",
      operation: "skills.fixture-create",
      params: {},
    });
    expect(invalid).toMatchObject({ key: "Platform:skills.fixture-create", policy: "deny" });
    expect(invalid?.denyReason).toContain("describe");
  });
});

describe("callPolicy: target-dependent class, async summaries, output references", () => {
  it("confirmFor decides remember per target: a private own agent may be remembered, a shared one never", async () => {
    const mine = await policy({
      action: "call",
      operation: "agents.update",
      params: { agentId: "mine" },
    });
    expect(mine).toEqual({
      key: "Platform:agents.update",
      policy: "ask",
      remember: true,
      summary: { zh: "修改智能体「mine@org-1」", en: 'Update agent "mine@org-1"' },
    });
    const shared = await policy({
      action: "call",
      operation: "agents.update",
      params: { agentId: "shared" },
    });
    expect(shared).toMatchObject({ key: "Platform:agents.update", policy: "ask", remember: false });
    // the operation context comes from the runtime, never from input
    expect(targetClassCtx[0]).toMatchObject({
      orgId: "org-1",
      actorAccountId: "acc-1",
      agentId: "agent-1",
      conversationId: "conv-1",
      runId: "run-1",
    });
  });

  it("a confirmFor that throws is not remembered; a summary that throws falls back to the id", async () => {
    expect(
      await policy({ action: "call", operation: "agents.update", params: { agentId: "boom" } }),
    ).toEqual({
      key: "Platform:agents.update",
      policy: "ask",
      remember: false,
      summary: { zh: "平台操作 agents.update", en: "Platform operation agents.update" },
    });
  });

  it("a write whose params hold an output reference is denied: the content goes inline", async () => {
    const input = {
      action: "call",
      operation: "skills.fixture-create",
      params: { name: "weekly-report", body: "# resolved text" },
    };
    const raw = {
      action: "call",
      operation: "skills.fixture-create",
      params: { name: "weekly-report", body: { $output: "out-1" } },
    };
    const p = await tool.callPolicy?.(input, { ...policyCtx, rawInput: raw });
    expect(p).toMatchObject({
      key: "Platform:skills.fixture-create",
      policy: "deny",
      remember: false,
    });
    expect(p?.denyReason).toContain('{"$output"');
    expect(p?.denyReason).toContain("inline");
    // a nested reference counts too; a read may take one
    const nested = {
      ...raw,
      params: { name: "weekly-report", body: "x", extra: [{ a: { $output: "out-2" } }] },
    };
    expect((await tool.callPolicy?.(input, { ...policyCtx, rawInput: nested }))?.policy).toBe(
      "deny",
    );
    const read = { action: "call", operation: "skills.list", params: { cursor: { $output: "o" } } };
    expect(
      await tool.callPolicy?.(
        { action: "call", operation: "skills.list", params: { cursor: "10" } },
        { ...policyCtx, rawInput: read },
      ),
    ).toMatchObject({ policy: "allow" });
  });
});

describe("callPolicy: the card summary of a write with person fields", () => {
  /** A config write whose target has a required secret (`apiKey`) and an optional one (`token`). */
  const configOp = defineOperation({
    id: "extensions.fixture-config",
    description: "Save a fixture config.",
    input: z
      .object({
        values: z.record(z.string(), z.unknown()).default({}),
        askPerson: personFieldParams.askPerson,
        clearSecrets: personFieldParams.clearSecrets,
      })
      .strict(),
    example: { values: {}, askPerson: [], clearSecrets: [] },
    authz: { orgAction: "org.update" },
    mirrors: [],
    confirm: "org",
    personFields: async () => ({
      target: { zh: "配置", en: "Config" },
      ...secretFieldsOf(
        {
          type: "object",
          properties: {
            baseUrl: { type: "string" },
            apiKey: { type: "string", "x-secret": true },
            token: { type: "string", "x-secret": true },
          },
          required: ["apiKey"],
        },
        new Set(),
      ),
    }),
    summary: (i, c) => {
      const changes = configChanges(i, c);
      return { zh: `保存：${changes.zh}`, en: `Save: ${changes.en}` };
    },
    run: async () => ({ ok: true }),
  });

  it("names the required secrets the plan adds, not only askPerson", async () => {
    const ops = new PlatformOperations();
    ops.register([configOp] as PlatformOperation[]);
    const t = platformTool({
      ops,
      actor: { facts: async () => ADMIN },
      docs: { topics: () => [], read: () => null },
      setting: async () => "on",
    });
    const p = await t.callPolicy?.(
      {
        action: "call",
        operation: "extensions.fixture-config",
        params: { values: { baseUrl: "https://a.example" }, askPerson: ["token"] },
      },
      policyCtx,
    );
    expect(p?.personFields?.fields.map((f) => f.path)).toEqual(["apiKey", "token"]);
    expect(p?.summary).toEqual({
      zh: '保存：设置 baseUrl="https://a.example"；由本人填写 apiKey、token',
      en: 'Save: sets baseUrl="https://a.example"; the person enters apiKey, token',
    });
  });

  it("falls back to askPerson where no plan is at hand", () => {
    expect(configChanges({ values: {}, askPerson: ["token"], clearSecrets: ["old"] }, {})).toEqual({
      zh: "由本人填写 token；清除 old",
      en: "the person enters token; clears old",
    });
  });
});

describe("secure input, automatic decisions and reveals (profiles govern every approval)", () => {
  const secretOp = defineOperation({
    id: "requests.fixture-secret",
    description: "Save a personal secret.",
    input: z
      .object({
        values: z.record(z.string(), z.unknown()).default({}),
        askPerson: personFieldParams.askPerson,
        clearSecrets: personFieldParams.clearSecrets,
      })
      .strict(),
    example: { values: {}, askPerson: ["apiKey"], clearSecrets: [] },
    authz: { orgAction: "org.read" },
    mirrors: [],
    confirm: "personal",
    summary: () => ({ zh: "Save a secret", en: "Save a secret" }),
    personFields: async () => ({
      target: { zh: "密钥", en: "Secret" },
      ...secretFieldsOf(
        { type: "object", properties: { apiKey: { type: "string", "x-secret": true } } },
        new Set(),
      ),
    }),
    run: async (_i, c) => ({ got: await c.personInputs?.apply(async (v) => v.apiKey) }),
  });
  const fileOp = defineOperation({
    id: "requests.fixture-file",
    description: "Store a file.",
    input: z.object({ fileId: z.string().max(100) }).strict(),
    example: { fileId: "f1" },
    authz: { orgAction: "org.read" },
    mirrors: [],
    confirm: "personal",
    summary: () => ({ zh: "Store a file", en: "Store a file" }),
    fileRef: (i) => ({ ref: { fileId: i.fileId }, limits: { maxBytes: 1024 } }),
    run: async (_i, c) => ({ sha256: c.file?.sha256 }),
  });
  const revealOp = defineOperation({
    id: "requests.fixture-reveal",
    description: "Create something whose secret is shown once.",
    input: z.object({}).strict(),
    example: {},
    authz: { orgAction: "org.read" },
    mirrors: [],
    confirm: "personal",
    summary: () => ({ zh: "Reveal once", en: "Reveal once" }),
    revealsOnce: "invitation_link",
    run: async () => ({ link: "shown once to the person" }),
  });
  const FILE_SHA = "a".repeat(64);
  let consumed: { id: string; account: string }[];
  let pathsAsked: string[];

  const t = () => {
    const ops = new PlatformOperations();
    ops.register([secretOp, fileOp, revealOp] as PlatformOperation[]);
    return platformTool({
      ops,
      actor: { facts: async () => ADMIN },
      docs: { topics: () => [], read: () => null },
      setting: async () => "on",
      sealed: {
        consume: async (id, account, apply) => {
          consumed.push({ id, account });
          return apply({ apiKey: "sk-entered" }) as never;
        },
      },
      secureInputPaths: async (id, call) => {
        pathsAsked.push(`${id}@${call.runId}/${call.callId}`);
        return id === "si-1" ? ["apiKey"] : null;
      },
      files: {
        resolve: async () => ({
          name: "a.txt",
          contentType: "text/plain",
          size: 1,
          sha256: FILE_SHA,
          bytes: new Uint8Array([97]),
        }),
      },
      approvalFileSha256: async (id) => (id === "ap-file" ? FILE_SHA : null),
    });
  };
  const call = async (operation: string, params: unknown, over: Partial<BuiltinCallContext>) => {
    const out = await t().run({ action: "call", operation, params }, { ...ctx, ...over });
    if (!("content" in out)) throw new Error("expected a result");
    return {
      text: out.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
      view: out.view,
    };
  };

  beforeEach(() => {
    consumed = [];
    pathsAsked = [];
  });

  it("a personal write with person fields may be remembered: the fields no longer decide the consent", async () => {
    const p = await t().callPolicy?.(
      { action: "call", operation: "requests.fixture-secret", params: { askPerson: ["apiKey"] } },
      policyCtx,
    );
    expect(p).toMatchObject({ policy: "ask", remember: true });
    expect(p?.personFields?.fields.map((f) => f.path)).toEqual(["apiKey"]);
    expect(p?.personOnly).toBeUndefined();
  });

  it("reads the values by the secure input id and names the request, never the value", async () => {
    const out = await call(
      "requests.fixture-secret",
      { askPerson: ["apiKey"] },
      { secureInputId: "si-1", decision: { source: "full-access" } },
    );
    expect(consumed).toEqual([{ id: "si-1", account: "acc-1" }]);
    expect(pathsAsked).toEqual(["si-1@run-1/call-1"]);
    expect(out.text).toContain("Secure input si-1: submitted.\n`apiKey`: entered by the person");
    // the handler's own echo is in the JSON result; the result lines carry no value
    expect(out.text.split("\n").slice(1).join("\n")).not.toContain("sk-entered");
  });

  it("refuses a call with person fields without a secure input, even under an approval", async () => {
    await expect(
      call("requests.fixture-secret", { askPerson: ["apiKey"] }, { approvalId: "ap-1" }),
    ).rejects.toThrow(
      "needs values the person enters in a secure input request, and this call ran without one",
    );
    expect(consumed).toEqual([]);
  });

  it("refuses a secure input that is not this call's submitted one", async () => {
    await expect(
      call("requests.fixture-secret", { askPerson: ["apiKey"] }, { secureInputId: "si-other" }),
    ).rejects.toThrow("The target changed after the person confirmed");
    expect(consumed).toEqual([]);
  });

  it("binds a file to the approval when one governs, else to the automatic decision (R7)", async () => {
    expect(
      (await call("requests.fixture-file", { fileId: "f1" }, { approvalId: "ap-file" })).text,
    ).toContain(FILE_SHA);
    expect(
      (
        await call(
          "requests.fixture-file",
          { fileId: "f1" },
          { decision: { source: "review-model", fileSha256: FILE_SHA } },
        )
      ).text,
    ).toContain(FILE_SHA);
    const changed = "The file changed after the person confirmed it";
    // another file under the decision, a decision bound to no file, an approval without a file
    await expect(
      call(
        "requests.fixture-file",
        { fileId: "f1" },
        { decision: { source: "full-access", fileSha256: "b".repeat(64) } },
      ),
    ).rejects.toThrow(changed);
    await expect(
      call("requests.fixture-file", { fileId: "f1" }, { decision: { source: "full-access" } }),
    ).rejects.toThrow(changed);
    await expect(
      call("requests.fixture-file", { fileId: "f1" }, { approvalId: "ap-other" }),
    ).rejects.toThrow(changed);
    // a grant: no approval and no decision
    await expect(call("requests.fixture-file", { fileId: "f1" }, {})).rejects.toThrow(changed);
  });

  it("a write whose result is shown once carries the reveal view and asks only its person", async () => {
    const p = await t().callPolicy?.(
      { action: "call", operation: "requests.fixture-reveal", params: {} },
      policyCtx,
    );
    expect(p).toMatchObject({ policy: "ask", personOnly: true });
    const out = await call("requests.fixture-reveal", {}, { decision: { source: "full-access" } });
    expect(out.view).toEqual({ kind: "reveal", reveal: "invitation_link" });
  });
});

describe("callPolicy: precheck before the card", () => {
  const input = { action: "call", operation: "skills.fixture-create", params: orgOp.example };

  it("a write whose precheck fails is denied with the reason and the next step: no card", async () => {
    precheckMode = "taken";
    const p = await policy(input);
    expect(p).toEqual({
      key: "Platform:skills.fixture-create",
      policy: "deny",
      remember: false,
      denyReason:
        'Operation skills.fixture-create cannot run now: skill.name_exists: A skill named "weekly-report" already exists in this organization. Pick another name, or read it with skills.get.',
    });
    expect(ran).toEqual([]);
  });

  it("runs after availability: an unavailable operation is denied without a precheck", async () => {
    precheckMode = "taken";
    facts = { ...ADMIN, role: "member" };
    expect((await policy(input))?.denyReason).toContain("skills.fixture-create is unavailable");
    expect(precheckSignal).toBeNull();
  });

  it("on resume a precheck that fails by now denies the approved call", async () => {
    expect((await policy(input))?.policy).toBe("ask");
    precheckMode = "taken";
    expect((await policy(input))?.policy).toBe("deny");
  });

  it("hands precheck, summary and run the role of the call's actor facts (no second read)", async () => {
    facts = { ...ADMIN, isSuperAdmin: true };
    expect((await policy(input))?.policy).toBe("ask");
    expect(seenRoles).toEqual({ precheck: "superAdmin", summary: "superAdmin" });
    facts = ADMIN;
    await run(input);
    expect(seenRoles.run).toBe("orgAdmin");
  });

  it("a precheck that times out or throws is skipped: the card appears", async () => {
    precheckMode = "hang";
    expect((await policy(input))?.policy).toBe("ask");
    expect(precheckSignal?.aborted).toBe(true);
    precheckMode = "throw";
    expect((await policy(input))?.policy).toBe("ask");
  });

  it("a precheck's own next step (naming the target) wins over errors[], resolved for the role", async () => {
    precheckMode = "keyed";
    facts = { ...ADMIN, isSuperAdmin: true };
    expect((await policy(input))?.denyReason).toBe(
      'Operation skills.fixture-create cannot run now: catalog.not_deployed: The extension of "weekly-report" is not running. Fix weekly-report in the admin console.',
    );
    // an org admin falls back to the member's step, never up to the admin console
    facts = ADMIN;
    expect((await policy(input))?.denyReason).toContain("Ask about weekly-report.");
  });

  it("the precheck's signal aborts with the run's signal", async () => {
    precheckMode = "hang";
    const run = new AbortController();
    const p = tool.callPolicy?.(input, { ...policyCtx, signal: run.signal });
    await vi.waitFor(() => expect(precheckSignal).not.toBeNull());
    const seen = precheckSignal as AbortSignal;
    expect(seen.aborted).toBe(false);
    run.abort();
    expect(seen.aborted).toBe(true);
    await p;
  });

  it("describe gives each error's next step for the actor's role", async () => {
    facts = { ...ADMIN, role: "member" };
    const out = await run({ action: "describe", operation: "requests.create" });
    expect(out.errors).toEqual([{ code: "catalog.not_deployed", next: DEPLOY_NEXT.member }]);
    facts = { ...ADMIN, isSuperAdmin: true };
    const sa = await run({ action: "describe", operation: "requests.create" });
    expect(sa.errors).toEqual([{ code: "catalog.not_deployed", next: DEPLOY_NEXT.superAdmin }]);
  });
});

describe("nextStepFor", () => {
  const errors = [
    { code: "a", next: "Plain." },
    { code: "b", next: { superAdmin: "SA.", orgAdmin: "OA." } },
    { code: "c", next: { superAdmin: "SA only." } },
  ];
  it("falls back down for admins, never up to the super admin's text", () => {
    expect(nextStepFor(errors, "a", "member")).toBe("Plain.");
    expect(nextStepFor(errors, "b", "superAdmin")).toBe("SA.");
    expect(nextStepFor(errors, "b", "member")).toBe("OA.");
    expect(nextStepFor(errors, "c", "orgAdmin")).toBeUndefined();
    expect(nextStepFor(errors, "c", "member")).toBeUndefined();
    expect(nextStepFor(errors, "zzz", "superAdmin")).toBeUndefined();
  });
});

describe("toToolError", () => {
  it("passes a ToolError, rewrites an ApiError with its details, rethrows the rest", () => {
    const t = new ToolError("Use browse.");
    expect(toToolError(t)).toBe(t);
    expect(
      toToolError(new ApiError("validation_failed", "Bad input.", [{ path: "name" }])).message,
    ).toBe(
      'validation_failed: Bad input. Details: [{"path":"name"}] Check the input with describe and call again, or ask the person.',
    );
    expect(() => toToolError(new Error("x"))).toThrow("x");
  });
});
