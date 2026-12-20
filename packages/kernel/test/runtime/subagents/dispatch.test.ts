import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { normalizeStoredDefinition } from "../../../src/agents/definition.js";
import { ATTRIBUTION_DEFAULTS } from "../../../src/attribution/platform-attribution.js";
import { type AppendEvent, EventLog } from "../../../src/conversations/event-log.js";
import type { ConversationEvent, EventPayload } from "../../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../../src/db/kernel-schema.js";
import { createDb } from "../../../src/db/pool.js";
import { KernelConfigService } from "../../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../../src/infra/database/org-scope.js";
import { ModelPurposesService } from "../../../src/models/purposes.js";
import { BEHAVIOR_RULES } from "../../../src/runtime/context/build.js";
import { ProviderRegistry } from "../../../src/runtime/providers.js";
import { childResult, finishedEvent } from "../../../src/runtime/subagents/child.js";
import {
  type DispatchDeps,
  dispatchSubagent as dispatchSubagentForOrg,
  OrgAgentPreflight,
} from "../../../src/runtime/subagents/dispatch.js";
import { SubagentMessages } from "../../../src/runtime/subagents/messages.js";
import { SUBAGENT_PREAMBLE } from "../../../src/runtime/subagents/preamble.js";
import {
  templateSkillUnreadableText,
  templateSkillUnreadableWarning,
} from "../../../src/runtime/subagents/template-skills.js";
import { SkillInvoker } from "../../../src/skills/invoke.js";
import { AGENT_REFUSALS, agentStartedText } from "../../../src/tools/builtins/agent.js";
import {
  SEND_MESSAGE_REFUSALS,
  sentToRunningText,
} from "../../../src/tools/builtins/send-message.js";
import { hookDeniedText, type ToolStepContext } from "../../../src/tools/pipeline.js";
import { type ScriptRule, scriptRules } from "../../fixtures/plugins/model-script/index.js";
import { legacyDbFor } from "../../helpers/conversations.js";
import { truncateTables } from "../../helpers/db.js";
import { builtinsOff, onlyBuiltins } from "../../helpers/disabled-tools.js";
import { accountsFor } from "../../helpers/identity.js";
import { testMembers } from "../../helpers/members.js";
import { MODEL_FAKE } from "../../helpers/model-plugins.js";
import { captureProviderRequests } from "../../helpers/provider-capture.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../../helpers/runs.js";
import { webCaller } from "../../helpers/step-context.js";
import { commitDispatchOwing } from "../../helpers/subagents.js";

/**
 * Phase C Task 8: dispatching sub-agents as child runs on one kernel (`model-script` scripts the
 * parent and the children, `device-fake` is the shared sandbox, `hooks-probe` the policy hook).
 */

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../fixtures/plugins/${name}/index.ts`, import.meta.url));
const MODEL_SCRIPT = fixture("model-script");
const SANDBOX_FAKE = fixture("device-fake");
const HOOKS_PROBE = fixture("hooks-probe");

const CHILD = "You are a sub-agent";
const INSTRUCTIONS = "Lead the work.";

const agentCall = (input: Record<string, unknown>) => ({ name: "Agent", input });

/** The static rules: children first (their system text carries the preamble). */
const RULES: ScriptRule[] = [
  {
    when: { systemIncludes: CHILD, lastUserIncludes: "child-sbx", assistantTurns: 0 },
    reply: {
      toolCalls: [
        {
          name: "Write",
          input: { file_path: "/workspace/from-child.txt", content: "hi from child" },
        },
      ],
    },
  },
  {
    // the child's last step meets the parent's next step: the file is written by then
    when: { systemIncludes: CHILD, lastUserIncludes: "child-sbx", assistantTurns: 1 },
    reply: { text: "wrote it", barrier: { name: "sbx", count: 2, timeoutMs: 8000 } },
  },
  {
    when: { systemIncludes: CHILD, lastUserIncludes: "par-" },
    reply: { text: "parallel ok", barrier: { name: "three", count: 3, timeoutMs: 8000 } },
  },
  { when: { systemIncludes: CHILD, lastUserIncludes: "gp-task" }, reply: { text: "gp reply" } },
  { when: { systemIncludes: CHILD, lastUserIncludes: "loop-task" }, reply: { text: "looped" } },
  // parents
  {
    when: { lastUserIncludes: "SCENARIO sandbox", assistantTurns: 0 },
    reply: {
      toolCalls: [agentCall({ description: "Write a file", prompt: "child-sbx: write the file" })],
    },
  },
  {
    when: { lastUserIncludes: "SCENARIO sandbox", lastToolResultIncludes: "in the background" },
    reply: {
      toolCalls: [{ name: "Read", input: { file_path: "/workspace/from-child.txt" } }],
      barrier: { name: "sbx", count: 2, timeoutMs: 8000 },
    },
  },
  { when: { lastToolResultIncludes: "hi from child" }, reply: { text: "parent saw the file" } },
  {
    when: { lastUserIncludes: "SCENARIO general", assistantTurns: 0 },
    reply: { toolCalls: [agentCall({ description: "General task", prompt: "gp-task: do it" })] },
  },
  {
    when: { lastUserIncludes: "SCENARIO parallel", assistantTurns: 0 },
    reply: {
      toolCalls: [1, 2, 3].map((n) =>
        agentCall({ description: `Part ${n}`, prompt: `par-${n}: do part ${n}` }),
      ),
    },
  },
  {
    when: { lastUserIncludes: "SCENARIO parallel", lastToolResultIncludes: "in the background" },
    reply: { text: "all three dispatched" },
  },
  {
    when: { lastUserIncludes: "SCENARIO hook", assistantTurns: 0 },
    reply: { toolCalls: [agentCall({ description: "Hooked", prompt: "gp-task: hooked" })] },
  },
  { when: { lastToolResultIncludes: "policy hook" }, reply: { text: "hook seen" } },
  {
    when: { lastUserIncludes: "SCENARIO steps", assistantTurns: 0 },
    reply: {
      toolCalls: [
        agentCall({ description: "Loop", prompt: "loop-task: go", subagent_type: "looper" }),
      ],
    },
  },
  // the parent goes on after an immediate `Agent` result (agent map spec §4.1)
  { when: { lastToolResultIncludes: "in the background" }, reply: { text: "parent done" } },
];

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let root: string;
const capture = captureProviderRequests();

const dispatchSubagent: typeof dispatchSubagentForOrg = (deps, input) =>
  withOrgScope(input.ctx.orgId, () => dispatchSubagentForOrg(deps, input));

beforeAll(async () => {
  capture.install();
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  destroyDb = () => raw.destroy();
  root = await mkdtemp(join(tmpdir(), "cap-subagents-"));
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, MODEL_SCRIPT, SANDBOX_FAKE, HOOKS_PROBE],
        extensionConfig: { "model-script": { rules: RULES }, "device-fake": { root } },
        // these tests are about dispatch, not waking (subagents/wake.test.ts): a parent woken by
        // its children's deliveries would race their last-reply and one-run assertions
        runtime: { wakeOnBackgroundTask: false },
      },
    ),
  );
});

afterAll(async () => {
  capture.restore();
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

let owner: Req;
let ownerId: string;
let otherId: string;
let orgId: string;
let agentId: string;

beforeEach(async () => {
  await truncateTables(
    db,
    "capybara.audit_events, capybara.subagent_dispatches, capybara.approvals, capybara.tool_outputs, capybara.conversation_events, capybara.runs, capybara.conversations, capybara.agent_versions, capybara.agent_members, capybara.agents, capybara.memberships, capybara.orgs, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
  );
  capture.reset();
  scriptRules([]);
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" })).id;
  otherId = (await accounts.createLocal({ login: "other", password: PW, displayName: "X" })).id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, otherId, "member", ownerId);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Lead",
        instructions: INSTRUCTIONS,
        model: { provider: "model-script", model: "script-1" },
        disabledTools: onlyBuiltins(
          ["Agent", "Write", "Read", "Deliver"].map((name) => ({
            kind: "builtin",
            name,
          })),
        ),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

afterEach(() => {
  scriptRules([]);
});

type Ev<T extends ConversationEvent["type"]> = ConversationEvent & {
  type: T;
  payload: EventPayload<T>;
};

const ofType = <T extends ConversationEvent["type"]>(events: ConversationEvent[], type: T) =>
  events.filter((e): e is Ev<T> => e.type === type);

const toolResults = (events: ConversationEvent[]) => ofType(events, "tool_result");

async function children(parent: string): Promise<{ id: string; subagent_type: string | null }[]> {
  return db
    .selectFrom("conversations")
    .select(["id", "subagent_type"])
    .where("parent_conversation_id", "=", parent)
    .orderBy("created_at")
    .execute();
}

/**
 * Waits until a session in this database is blocked by `pid` (the test's own open transaction).
 * Scoped by blocker and database, so another file's lock wait cannot satisfy it.
 */
const blockedBy = (pid: number) =>
  waitFor(
    async () =>
      Number(
        (
          await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`.execute(
            db,
          )
        ).rows[0]?.n,
      ) >= 1,
    5_000,
    "a session blocked by the test's transaction",
  );

/** Starts a conversation of the Lead agent with `text` and waits for its first terminal event. */
async function converse(
  text: string,
  n = 1,
): Promise<{ conv: string; events: ConversationEvent[] }> {
  const conv = await createConv(owner, orgId, agentId);
  await postMessage(owner, orgId, conv, text);
  await waitForTerminal(db, conv, n, 30_000);
  return { conv, events: await eventsOf(db, conv) };
}

/** Waits until the parent has `n` finished deliveries (every child has ended); its log after. */
async function delivered(conv: string, n = 1): Promise<ConversationEvent[]> {
  return waitFor(
    async () => {
      const events = await eventsOf(db, conv);
      const finished = ofType(events, "subagent_delivery").filter(
        (e) => e.payload.kind === "finished",
      );
      return finished.length >= n ? events : null;
    },
    30_000,
    `${n} finished deliveries`,
  );
}

const deliveries = (events: ConversationEvent[]) => ofType(events, "subagent_delivery");

const finalText = (events: ConversationEvent[]) =>
  ofType(events, "assistant_message")
    .at(-1)
    ?.payload.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("");

const isChildRequest = (r: ModelRequest) => r.system.some((s) => s.text.includes(CHILD));

describe("dispatch", () => {
  it("a child's Write lands in the parent conversation's sandbox", async () => {
    const { conv, events } = await converse("SCENARIO sandbox");
    // the parent went on while the child worked, and read the child's file
    expect(finalText(events)).toBe("parent saw the file");
    const read = toolResults(events).find((r) => r.payload.toolKey === "Read");
    expect(read?.payload.content).toContain("hi from child");
    const [child] = await children(conv);
    // one instance, in the root conversation's device
    const sandboxes = await db.selectFrom("device_instances").select("device_id").execute();
    const { device_id: rootEnv } = await db
      .selectFrom("conversations")
      .select("device_id")
      .where("id", "=", conv)
      .executeTakeFirstOrThrow();
    expect(sandboxes.map((s) => s.device_id)).toEqual([rootEnv]);
    expect(child).toBeDefined();
  });

  it("a general-purpose dispatch: child log, the child's first request and the parent's result", async () => {
    const { conv } = await converse("SCENARIO general");
    const events = await delivered(conv);
    expect(finalText(events)).toBe("parent done");
    const kids = await children(conv);
    expect(kids).toHaveLength(1);
    const child = kids[0] as { id: string; subagent_type: string | null };
    expect(child.subagent_type).toBe("general-purpose");

    const cev = await eventsOf(db, child.id);
    expect(cev.slice(0, 2).map((e) => e.type)).toEqual(["subagent_started", "user_message"]);
    const started = cev[0] as Ev<"subagent_started">;
    const run = await db
      .selectFrom("runs")
      .select(["id", "trigger_account_id", "agent_version"])
      .where("conversation_id", "=", conv)
      .executeTakeFirstOrThrow();
    expect(started.payload).toMatchObject({
      agentType: "general-purpose",
      template: { source: "general" },
      preamble: SUBAGENT_PREAMBLE,
      parent: { conversationId: conv, runId: run.id, step: 1 },
    });
    // the parent's turned-off tools, and the child-removed ones by key (tools default-on §4)
    expect(started.payload.definition.disabledTools).toEqual(
      builtinsOff("Agent", "Write", "Read", "Deliver"),
    );
    expect(started.payload.definition.subagentTools).toEqual({
      deny: [
        "AskUserQuestion",
        "Deliver",
        "AutomationCreate",
        "AutomationUpdate",
        "AutomationList",
        "AutomationTargets",
        "AutomationDelete",
      ],
    });
    const task = cev[1] as Ev<"user_message">;
    expect(task.payload).toMatchObject({
      content: [{ type: "text", text: "gp-task: do it" }],
      authorAccountId: ownerId,
      dispatch: { parentConversationId: conv, parentRunId: run.id },
    });

    // the child's first request: system = rules + preamble + instructions, then only the prompt
    const first = capture.sent.find(isChildRequest) as ModelRequest;
    expect(first.system.map((s) => s.text)).toEqual([
      `${BEHAVIOR_RULES}\n\n${SUBAGENT_PREAMBLE}\n\n${INSTRUCTIONS}`,
    ]);
    // then its own run context (run context spec §6): its roster name, who dispatched it for whom,
    // the day; no org, no language, no sender line
    expect(first.messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "gp-task: do it" }],
    });
    // and the run's recorded permission context (activated tree), one system line after it
    expect(first.messages).toHaveLength(3);
    expect(first.messages[2]?.role).toBe("system");
    expect(first.messages[2]?.content).toMatch(/^Permission context for new operations: /);
    expect(first.messages[1]?.role).toBe("system");
    expect(first.messages[1]?.content).toMatch(
      /^Context from the platform:\n- You are "general-purpose", dispatched by the agent "Lead" working for O\.\n- Today is \d{4}-\d{2}-\d{2} \(\w+day\), time zone UTC\.\n- When you create a git commit, end the commit message with this trailer: .*\n- When you open a pull request, end the body with this line: .*\nA later context update replaces these facts\.$/,
    );
    const ctx = cev.find((e) => e.type === "run_context") as Ev<"run_context">;
    expect(ctx.payload).toMatchObject({
      agent: { name: "general-purpose" },
      dispatchedBy: { agent: "Lead", person: "O" },
      timeZone: "UTC",
    });
    // a child at depth 1 keeps the agent tool below maxDepth (agent map spec §4.1)
    // a child also gets the message tools (agent map spec §4.2, §4.3)
    expect(first.tools?.map((t) => t.name).sort()).toEqual([
      "Agent",
      "Read",
      "SendMessage",
      "SubagentHandback",
      "Write",
    ]);
    const parentReq = capture.sent.find((r) => !isChildRequest(r)) as ModelRequest;
    expect(parentReq.tools?.map((t) => t.name)).toContain("Agent");

    // the parent's result is immediate; the reply arrives as a finished delivery
    const result = toolResults(events).find((r) => r.payload.toolKey === "Agent");
    expect(result?.payload.isError).toBe(false);
    expect(result?.payload.content).toBe(agentStartedText(child.id));
    expect(deliveries(events).map((d) => d.payload)).toEqual([
      {
        subagentId: child.id,
        childRunId: expect.any(String),
        description: "General task",
        kind: "finished",
        status: "completed",
        text: "gp reply",
        triggerAccountId: ownerId,
      },
    ]);
    // agent calls write no tool_call_started
    expect(
      ofType(events, "tool_call_started").filter((e) => e.payload.toolKey === "Agent"),
    ).toEqual([]);
    // parent log: subagent_dispatched then subagent_finished
    const dispatched = ofType(events, "subagent_dispatched");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.payload).toMatchObject({
      subagentId: child.id,
      agentType: "general-purpose",
      description: "General task",
      resumed: false,
      model: { provider: "model-script", model: "script-1" },
    });
    const finished = ofType(events, "subagent_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload).toMatchObject({
      subagentId: child.id,
      status: "completed",
      toolCalls: 0,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    // the audit row
    const rows = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "detail"])
      .where("action", "=", "subagent.dispatched")
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_account_id: ownerId, target: child.id });
    expect(rows[0]?.detail).toMatchObject({
      parentConversationId: conv,
      parentRunId: run.id,
      agentType: "general-purpose",
      source: "general",
    });
  });

  it("a general-purpose child and a tier fallback inherit the parent's switched model", async () => {
    const save = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
      payload: {
        definition: {
          name: "Lead",
          instructions: INSTRUCTIONS,
          model: { provider: "model-script", model: "script-1" },
          disabledTools: onlyBuiltins(["Agent", "Read"].map((name) => ({ kind: "builtin", name }))),
          // `fast` is unmapped here: the tier falls back to the parent's model
          subagents: {
            inline: [
              { name: "looper", description: "Loops.", instructions: "You loop.", model: "fast" },
            ],
          },
        },
      },
    });
    expect(save.statusCode, save.body).toBe(200);
    const SCRIPT_2 = { provider: "model-script", model: "script-2" };
    for (const text of ["SCENARIO general", "SCENARIO steps"]) {
      const conv = await createConv(owner, orgId, agentId);
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
        payload: { text, model: SCRIPT_2 },
      });
      expect(res.statusCode, res.body).toBe(202);
      await waitForTerminal(db, conv, 1, 30_000);
      const events = await delivered(conv);
      expect(ofType(events, "run_started")[0]?.payload.model).toEqual(SCRIPT_2);
      const dispatched = ofType(events, "subagent_dispatched")[0];
      expect(dispatched?.payload.model, text).toEqual(SCRIPT_2);
      const kid = ((await children(conv))[0] as { id: string }).id;
      const cev = await eventsOf(db, kid);
      // the child's frozen definition records the model, so a replay of the child is exact
      expect((cev[0] as Ev<"subagent_started">).payload.definition.model).toEqual(SCRIPT_2);
      expect(ofType(cev, "run_started")[0]?.payload.model).toEqual(SCRIPT_2);
      expect(ofType(cev, "model_switched")).toEqual([]);
    }
  });

  it("a general-purpose child inherits the parent's attribution: custom and off", async () => {
    const save = (attribution: Record<string, unknown>) =>
      owner({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
        payload: {
          definition: {
            name: "Lead",
            instructions: INSTRUCTIONS,
            model: { provider: "model-script", model: "script-1" },
            disabledTools: onlyBuiltins(
              ["Agent", "Write", "Read", "Deliver"].map((name) => ({ kind: "builtin", name })),
            ),
            attribution,
          },
        },
      });
    const custom = { mode: "custom", commit: "Co-Authored-By: Parent <p@x>" };
    expect((await save(custom)).statusCode).toBe(200);
    const { conv: conv1 } = await converse("SCENARIO general");
    await delivered(conv1);
    const child1 = ((await children(conv1))[0] as { id: string }).id;
    const cev1 = await eventsOf(db, child1);
    // the child's frozen definition carries the parent's setting, so its replay matches
    expect((cev1[0] as Ev<"subagent_started">).payload.definition.attribution).toEqual(custom);
    expect(ofType(cev1, "run_context")[0]?.payload.attribution).toEqual({
      commit: custom.commit,
      pr: ATTRIBUTION_DEFAULTS.pr,
      sessionUrl: null,
    });
    // and the child's request shows it
    const childReq1 = capture.sent.find(
      (r) => isChildRequest(r) && JSON.stringify(r.messages).includes("gp-task: do it"),
    );
    expect(JSON.stringify(childReq1?.messages)).toContain(custom.commit);

    // off: the child's own run context has no attribution, and its request has no instruction
    expect((await save({ mode: "off" })).statusCode).toBe(200);
    const before = capture.sent.length;
    const { conv: conv2 } = await converse("SCENARIO general");
    await delivered(conv2);
    const child2 = ((await children(conv2))[0] as { id: string }).id;
    const cev2 = await eventsOf(db, child2);
    expect((cev2[0] as Ev<"subagent_started">).payload.definition.attribution).toEqual({
      mode: "off",
    });
    const ctx2 = ofType(cev2, "run_context")[0];
    expect(ctx2?.payload).not.toHaveProperty("attribution");
    const childReq2 = capture.sent
      .slice(before)
      .find((r) => isChildRequest(r) && JSON.stringify(r.messages).includes("gp-task: do it"));
    expect(childReq2).toBeDefined();
    expect(JSON.stringify(childReq2?.messages)).not.toContain("git commit");
  });

  it("three agent calls in one response run concurrently and the parent continues once", async () => {
    const { conv } = await converse("SCENARIO parallel");
    const events = await delivered(conv, 3);
    expect(finalText(events)).toBe("all three dispatched");
    expect(await children(conv)).toHaveLength(3);
    const results = toolResults(events).filter((r) => r.payload.toolKey === "Agent");
    expect(results).toHaveLength(3);
    for (const r of results) expect(r.payload.content).toContain("(running in the background)");
    // the barrier only opens when all three requests are in flight at once
    expect(deliveries(events).map((d) => d.payload.text)).toEqual([
      "parallel ok",
      "parallel ok",
      "parallel ok",
    ]);
    // one run; the step after the dispatches made one model call
    const runs = await db
      .selectFrom("runs")
      .select("status")
      .where("conversation_id", "=", conv)
      .execute();
    expect(runs).toEqual([{ status: "completed" }]);
    expect(ofType(events, "model_call").filter((e) => e.payload.step === 2)).toHaveLength(1);
    expect(ofType(events, "subagent_finished")).toHaveLength(3);
  });

  it("a child's step reminder counts against its own maxSteps (final review m4)", async () => {
    const save = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
      payload: {
        definition: {
          name: "Lead",
          instructions: INSTRUCTIONS,
          model: { provider: "model-script", model: "script-1" },
          disabledTools: onlyBuiltins(["Agent", "Read"].map((name) => ({ kind: "builtin", name }))),
          subagents: {
            inline: [
              { name: "looper", description: "Loops.", instructions: "You loop.", maxSteps: 3 },
            ],
          },
        },
      },
    });
    expect(save.statusCode, save.body).toBe(200);
    const { conv } = await converse("SCENARIO steps");
    const events = await delivered(conv);
    expect(finalText(events)).toBe("parent done");
    const child = capture.sent.find(
      (r) => isChildRequest(r) && JSON.stringify(r.messages).includes("loop-task"),
    );
    expect(JSON.stringify(child)).toContain("step limit for this turn (step 1 of 3)");
    const [kid] = await children(conv);
    const reminders = ofType(await eventsOf(db, (kid as { id: string }).id), "reminder");
    expect(reminders.map((r) => r.payload.text).join("\n")).toContain("(step 1 of 3)");
  });

  it("posting to a child conversation is 409 conversation.read_only; reading it works", async () => {
    const { conv } = await converse("SCENARIO general");
    const child = ((await children(conv))[0] as { id: string }).id;
    const get = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/${child}` });
    expect(get.statusCode, get.body).toBe(200);
    const post = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${child}/messages`,
      payload: { text: "hello child" },
    });
    expect(post.statusCode, post.body).toBe(409);
    expect((post.json() as { error: { code: string } }).error.code).toBe("conversation.read_only");
    expect(ofType(await eventsOf(db, child), "user_message")).toHaveLength(1);
    // UI refresh B's writes refuse a child too: rename, a model switch with a message
    const base = `/api/v1/orgs/${orgId}/conversations/${child}`;
    const writes = [
      await owner({ method: "PATCH", url: base, payload: { title: "Renamed" } }),
      await owner({
        method: "POST",
        url: `${base}/messages`,
        payload: { text: "switch", model: { provider: "model-script", model: "script-2" } },
      }),
    ];
    for (const w of writes) {
      expect(w.statusCode, w.body).toBe(409);
      expect((w.json() as { error: { code: string } }).error.code).toBe("conversation.read_only");
    }
    // and its reads go through the parent's access
    const queue = await owner({ method: "GET", url: `${base}/queue` });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json()).toMatchObject({ items: [] });
    expect((await owner({ method: "GET", url: `${base}/files` })).statusCode).toBe(200);
    const row = await db
      .selectFrom("conversations")
      .select(["title", "selection"])
      .where("id", "=", child)
      .executeTakeFirstOrThrow();
    expect(row.title).not.toBe("Renamed");
    expect(row.selection).toBeNull();
    // children are not listed as conversations of their own
    const list = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations` });
    const ids = (list.json() as { conversations: { id: string }[] }).conversations.map((c) => c.id);
    expect(ids).toEqual([conv]);
  });

  it("a dispatch refused by tool.preExecute starts nothing", async () => {
    const enable = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/hooks-probe`,
      payload: { enabled: true },
    });
    expect(enable.statusCode, enable.body).toBe(200);
    const cfg = await owner({
      method: "POST",
      url: "/plugins/hooks-probe/config",
      payload: { orgId, denyTools: ["Agent"] },
    });
    expect(cfg.statusCode, cfg.body).toBe(200);
    const { conv, events } = await converse("SCENARIO hook");
    expect(finalText(events)).toBe("hook seen");
    const result = toolResults(events).find((r) => r.payload.toolKey === "Agent");
    expect(result?.payload).toMatchObject({
      content: hookDeniedText("hooks-probe", "nope"),
      isError: true,
    });
    expect(await children(conv)).toEqual([]);
    expect(ofType(events, "subagent_dispatched")).toEqual([]);
    expect(await db.selectFrom("subagent_dispatches").select("child_run_id").execute()).toEqual([]);
  });
});

describe("dispatch idempotency under the parent run lock", () => {
  /** A `running` parent run of a new conversation, and the tool step context of its step 1. */
  async function parentRun(lead = agentId) {
    const conv = await createConv(owner, orgId, lead);
    const runId = randomUUID();
    await db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conv,
        status: "running",
        agent_version: 1,
        trigger_account_id: ownerId,
        trigger_seq: 0,
      })
      .execute();
    const v = await db
      .selectFrom("agent_versions")
      .select("definition")
      .where("agent_id", "=", lead)
      .where("version", "=", 1)
      .executeTakeFirstOrThrow();
    const ctx = {
      orgId,
      conversationId: conv,
      runId,
      step: 1,
      agentId: lead,
      agentVersion: 1,
      agent: normalizeStoredDefinition(v.definition),
      accountId: ownerId,
      ...webCaller(ownerId),
      signal: new AbortController().signal,
    };
    return { conv, runId, ctx };
  }

  /** The run job ids the dispatch transactions owed (none runs: the children are not executed). */
  const owed: string[] = [];
  const deps = (): DispatchDeps => ({
    db,
    // the kernel's event log: the dispatch's writes run in the kernel's transaction
    eventLog: k.app.get(EventLog),
    purposes: k.app.get(ModelPurposesService),
    registry: k.app.get(ProviderRegistry),
    invoker: k.app.get(SkillInvoker),
    config: { get: () => k.app.get(KernelConfigService).get() },
    // the child runs are not executed here
    owe: async () => true,
    log: { error: () => {}, warn: () => {} },
    // the dispatch's writes in the kernel's own transaction (the same database)
    preflight: k.app.get(OrgAgentPreflight),
    commitDispatch: commitDispatchOwing(k.app, k.app.get(EventLog), async (_data, jobId) => {
      owed.push(jobId);
      return true;
    }),
  });
  const dispatchIn = (args: Parameters<typeof dispatchSubagent>[1]) =>
    withOrgScope(orgId, () => dispatchSubagent(deps(), args));
  const input = { description: "Task", prompt: "gp-task: twice" };

  it("the same call dispatched twice, in turn and at once: one child, the same childRunId", async () => {
    owed.length = 0;
    const { conv, ctx } = await parentRun();
    const first = await dispatchIn({ ctx, callId: "c1", input });
    const again = await dispatchIn({ ctx, callId: "c1", input });
    expect(first.kind).toBe("dispatched");
    expect(again).toEqual(first);
    const both = await Promise.all([
      dispatchIn({ ctx, callId: "c2", input }),
      dispatchIn({ ctx, callId: "c2", input }),
    ]);
    expect(both[0].kind).toBe("dispatched");
    expect(both[1]).toEqual(both[0]);
    expect(await children(conv)).toHaveLength(2);
    const rows = await db
      .selectFrom("subagent_dispatches")
      .select(["parent_call_id", "child_run_id"])
      .where("parent_conversation_id", "=", conv)
      .orderBy("parent_call_id")
      .execute();
    expect(rows.map((r) => r.parent_call_id)).toEqual(["c1", "c2"]);
    expect(ofType(await eventsOf(db, conv), "subagent_dispatched")).toHaveLength(2);
    // each child's run job is owed once, with its dispatch (transactional outbox spec §6); a call
    // found already dispatched owes nothing again: its child's job was owed with the first holder
    expect(owed).toHaveLength(2);
    expect(new Set(owed).size).toBe(2);
  });

  it("a template skill that cannot be read at dispatch (no object storage) becomes a load-it message and a warning; the dispatch goes on, a stopped run's does not", async () => {
    const { ctx } = await parentRun();
    const skillId = randomUUID();
    await db
      .insertInto("skills")
      .values({
        id: skillId,
        org_id: orgId,
        scope: "org",
        name: "beta-notes",
        description: "Use for beta notes.",
        current_version: 1,
        created_by: ownerId,
      })
      .execute();
    await db
      .insertInto("skill_versions")
      .values({
        skill_id: skillId,
        version: 1,
        manifest: JSON.stringify({
          name: "beta-notes",
          description: "Use for beta notes.",
          files: [{ path: "SKILL.md", size: 10, sha256: "0".repeat(64) }],
        }),
        object_prefix: `skills/${skillId}/`,
        created_by: ownerId,
      })
      .execute();
    try {
      const agent = {
        ...ctx.agent,
        subagents: {
          inline: [
            { name: "noter", description: "Notes.", instructions: "Note.", skills: [skillId] },
          ],
        },
      };
      const input = { description: "Notes", prompt: "take notes", subagent_type: "noter" };
      // a stopped parent run reads no skill and dispatches nothing
      const stopped = new AbortController();
      stopped.abort();
      const before = (await children(ctx.conversationId)).length;
      expect(
        await dispatchIn({
          ctx: { ...ctx, agent, signal: stopped.signal },
          callId: "c-stopped",
          input,
        }),
      ).toEqual({ kind: "refused", content: AGENT_REFUSALS.notAvailableHere });
      expect(await children(ctx.conversationId)).toHaveLength(before);
      const out = await dispatchIn({
        ctx: { ...ctx, agent },
        callId: "c-skill",
        input,
      });
      expect(out.kind).toBe("dispatched");
      const child = (out as { childConversationId: string }).childConversationId;
      const events = await eventsOf(db, child);
      const started = ofType(events, "subagent_started")[0];
      expect(started?.payload.preamble).toBe(SUBAGENT_PREAMBLE);
      expect(started?.payload.warnings).toEqual([templateSkillUnreadableWarning("beta-notes")]);
      const messages = ofType(events, "user_message");
      expect(messages.map((m) => m.payload.content)).toEqual([
        [{ type: "text", text: "take notes" }],
        [{ type: "text", text: templateSkillUnreadableText("beta-notes") }],
      ]);
      // no record: nothing was rendered from the version; the display-only marker names the skill
      expect(messages[1]?.payload.skill).toBeUndefined();
      expect(messages[1]?.payload.templateSkillNotice).toEqual({ name: "beta-notes" });
      expect(messages[1]?.payload.dispatch).toBeUndefined();
    } finally {
      // the other cases keep their catalogs
      await db
        .updateTable("skills")
        .set({ deleted_at: new Date() })
        .where("id", "=", skillId)
        .execute();
    }
  });

  it("a call dispatched before background Agent (no tool_result yet) is paired once, under its logged key", async () => {
    const { conv, runId, ctx } = await parentRun();
    // a foreground-era dispatch of the rc `agent` call: row and child, but no result in the log
    const childConv = randomUUID();
    const childRun = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id: childConv,
        org_id: orgId,
        agent_id: agentId,
        account_id: ownerId,
        kind: "subagent",
        source: "subagent",
        parent_conversation_id: conv,
        subagent_type: "general-purpose",
        subagent_depth: 1,
      })
      .execute();
    await db
      .insertInto("runs")
      .values({
        id: childRun,
        conversation_id: childConv,
        status: "completed",
        agent_version: 1,
        trigger_account_id: ownerId,
        trigger_seq: 0,
        budget_run_id: runId,
      })
      .execute();
    await db
      .insertInto("subagent_dispatches")
      .values({
        parent_run_id: runId,
        parent_call_id: "old-1",
        parent_conversation_id: conv,
        step: 1,
        child_conversation_id: childConv,
        child_run_id: childRun,
        resumed: false,
        budget_run_id: runId,
      })
      .execute();
    const call = { toolKey: "agent", authorization: { policy: "allow" }, startedAt: Date.now() };
    const out = await dispatchIn({ ctx, callId: "old-1", input, call });
    expect(out).toEqual({
      kind: "dispatched",
      childRunId: childRun,
      childConversationId: childConv,
      content: agentStartedText(childConv),
    });
    const again = await dispatchIn({ ctx, callId: "old-1", input, call });
    expect(again).toEqual(out);
    const results = toolResults(await eventsOf(db, conv));
    expect(results.map((r) => r.payload)).toEqual([
      {
        step: 1,
        callId: "old-1",
        toolKey: "agent",
        content: agentStartedText(childConv),
        isError: false,
      },
    ]);
    // nothing new was dispatched
    expect(await children(conv)).toHaveLength(1);
  });

  it("an rc child that ended under the foreground wait, finished but never delivered, gives its report as the call's result", async () => {
    const { conv, runId, ctx } = await parentRun();
    const childConv = randomUUID();
    const childRun = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id: childConv,
        org_id: orgId,
        agent_id: agentId,
        account_id: ownerId,
        kind: "subagent",
        source: "subagent",
        parent_conversation_id: conv,
        subagent_type: "general-purpose",
        subagent_depth: 1,
      })
      .execute();
    await db
      .insertInto("runs")
      .values({
        id: childRun,
        conversation_id: childConv,
        status: "completed",
        agent_version: 1,
        trigger_account_id: ownerId,
        trigger_seq: 1,
        budget_run_id: runId,
      })
      .execute();
    const row = {
      parentRunId: runId,
      parentCallId: "old-2",
      parentConversationId: conv,
      childConversationId: childConv,
      childRunId: childRun,
    };
    await db
      .insertInto("subagent_dispatches")
      .values({
        parent_run_id: runId,
        parent_call_id: "old-2",
        parent_conversation_id: conv,
        step: 1,
        child_conversation_id: childConv,
        child_run_id: childRun,
        resumed: false,
        budget_run_id: runId,
      })
      .execute();
    // the child's log as the rc wrote it, and the rc finisher's subagent_finished in the parent
    const log = k.app.get(EventLog);
    const r = await withOrgScope(orgId, async () => {
      await log.append(childConv, [
        {
          type: "user_message",
          payload: { content: [{ type: "text", text: "task" }], authorAccountId: ownerId },
        },
        {
          type: "run_started",
          runId: childRun,
          payload: {
            agentVersion: 1,
            model: { provider: "model-script", model: "script-1" },
            triggerAccountId: ownerId,
          },
        },
        {
          type: "assistant_message",
          runId: childRun,
          payload: {
            step: 1,
            content: [{ type: "text", text: "the rc child's report" }],
            stopReason: "end_turn",
          },
        },
        {
          type: "run_finished",
          runId: childRun,
          payload: { reason: "completed", consumedUpToSeq: 1 },
        },
      ] as AppendEvent[]);
      const res = await childResult(log, row);
      if (!res) throw new Error("no child result");
      await log.append(conv, [finishedEvent(row, res.finished)]);
      return res;
    });
    const call = { toolKey: "agent", authorization: { policy: "allow" }, startedAt: Date.now() };
    const out = await dispatchIn({ ctx, callId: "old-2", input, call });
    expect(out).toMatchObject({ kind: "dispatched", childRunId: childRun, content: r.content });
    expect(r.content).toContain("the rc child's report");
    expect(await dispatchIn({ ctx, callId: "old-2", input, call })).toEqual(out);
    const events = await eventsOf(db, conv);
    expect(toolResults(events).map((e) => e.payload.content)).toEqual([r.content]);
    expect(ofType(events, "subagent_finished")).toHaveLength(1);
    expect(ofType(events, "subagent_delivery")).toEqual([]);
  });

  it("a second holder of a call that already has its result writes no subagent_finished for an undelivered child", async () => {
    const { conv, runId, ctx } = await parentRun();
    const childConv = randomUUID();
    const childRun = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id: childConv,
        org_id: orgId,
        agent_id: agentId,
        account_id: ownerId,
        kind: "subagent",
        source: "subagent",
        parent_conversation_id: conv,
        subagent_type: "general-purpose",
        subagent_depth: 1,
      })
      .execute();
    await db
      .insertInto("runs")
      .values({
        id: childRun,
        conversation_id: childConv,
        status: "completed",
        agent_version: 1,
        trigger_account_id: ownerId,
        trigger_seq: 1,
        budget_run_id: runId,
      })
      .execute();
    await db
      .insertInto("subagent_dispatches")
      .values({
        parent_run_id: runId,
        parent_call_id: "bg-1",
        parent_conversation_id: conv,
        step: 1,
        child_conversation_id: childConv,
        child_run_id: childRun,
        resumed: false,
        budget_run_id: runId,
      })
      .execute();
    const log = k.app.get(EventLog);
    // a background dispatch: the call's immediate result is logged
    await withOrgScope(orgId, async () => {
      await log.append(conv, [
        {
          type: "tool_result",
          runId,
          idemKey: `tool_result:${runId}:bg-1`,
          payload: {
            step: 1,
            callId: "bg-1",
            toolKey: "Agent",
            content: agentStartedText(childConv),
            isError: false,
          },
        },
      ] as AppendEvent[]);
      // the child ended, its delivery not written yet (lost or in flight)
      await log.append(childConv, [
        {
          type: "user_message",
          payload: { content: [{ type: "text", text: "task" }], authorAccountId: ownerId },
        },
        {
          type: "run_started",
          runId: childRun,
          payload: {
            agentVersion: 1,
            model: { provider: "model-script", model: "script-1" },
            triggerAccountId: ownerId,
          },
        },
        {
          type: "assistant_message",
          runId: childRun,
          payload: {
            step: 1,
            content: [{ type: "text", text: "the background report" }],
            stopReason: "end_turn",
          },
        },
        {
          type: "run_finished",
          runId: childRun,
          payload: { reason: "completed", consumedUpToSeq: 1 },
        },
      ] as AppendEvent[]);
    });
    const call = { toolKey: "Agent", authorization: { policy: "allow" }, startedAt: Date.now() };
    const out = await dispatchIn({ ctx, callId: "bg-1", input, call });
    expect(out).toMatchObject({ kind: "dispatched", content: agentStartedText(childConv) });
    const events = await eventsOf(db, conv);
    expect(toolResults(events).map((e) => e.payload.content)).toEqual([
      agentStartedText(childConv),
    ]);
    // the undelivered sweep still sees the run as undelivered
    expect(ofType(events, "subagent_finished")).toEqual([]);
  });

  it("the dispatch locks the parent conversation before the parent run (final review m2)", async () => {
    const { conv, runId, ctx } = await parentRun();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    // a stop path holds the conversation row (conversation -> run, run-finish.ts)
    let blockerPid!: number;
    const stop = db.transaction().execute(async (t) => {
      await t
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", conv)
        .forUpdate()
        .executeTakeFirst();
      blockerPid = Number(
        (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(t)).rows[0]?.pid,
      );
      locked();
      await held;
    });
    await holding;
    const dispatch = dispatchIn({ ctx, callId: "c1", input });
    await blockedBy(blockerPid);
    // while the dispatch waits for the conversation row it holds no lock on the run row
    const free = await db.transaction().execute(async (t) =>
      sql`select id from capybara.runs where id = ${runId} for update nowait`.execute(t).then(
        () => true,
        (err: { code?: string }) => {
          if (err.code !== "55P03") throw err;
          return false;
        },
      ),
    );
    release();
    await stop;
    expect(free).toBe(true);
    expect((await dispatch).kind).toBe("dispatched");
  });

  it("an org agent dispatch holds both agent rows FOR SHARE before the parent conversation (lock order level 8)", async () => {
    const create = async (definition: Record<string, unknown>) => {
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/agents`,
        payload: { definition, visibility: "org" },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { agent: { id: string } }).agent.id;
    };
    const model = { provider: "model-script", model: "script-1" };
    const analyst = await create({
      name: "Analyst",
      instructions: "Answer data questions.",
      model,
      subagents: { dispatchable: true },
    });
    const lead = await create({
      name: "Lead with analyst",
      instructions: INSTRUCTIONS,
      model,
      disabledTools: onlyBuiltins([{ kind: "builtin", name: "Agent" }]),
      subagents: {
        agents: [{ agentId: analyst, as: "analyst", description: "Answers data questions." }],
      },
    });
    const { conv, ctx } = await parentRun(lead);
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    // a stop path holds the parent conversation row
    let blockerPid!: number;
    const stop = db.transaction().execute(async (t) => {
      await t
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", conv)
        .forUpdate()
        .executeTakeFirst();
      blockerPid = Number(
        (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(t)).rows[0]?.pid,
      );
      locked();
      await held;
    });
    await holding;
    const dispatch = dispatchIn({
      ctx,
      callId: "c1",
      input: { ...input, subagent_type: "analyst" },
    });
    await blockedBy(blockerPid);
    // while the dispatch waits for the conversation row it already holds both agent rows: an
    // agent save (FOR NO KEY UPDATE) cannot take either
    const free = async (id: string) =>
      db.transaction().execute(async (t) =>
        sql`select id from capybara.agents where id = ${id} for no key update nowait`
          .execute(t)
          .then(
            () => true,
            (err: { code?: string }) => {
              if (err.code !== "55P03") throw err;
              return false;
            },
          ),
      );
    const leadFree = await free(lead);
    const analystFree = await free(analyst);
    release();
    await stop;
    expect({ leadFree, analystFree }).toEqual({ leadFree: false, analystFree: false });
    expect((await dispatch).kind).toBe("dispatched");
  });

  it("a parent run that is no longer running dispatches nothing", async () => {
    const { conv, runId, ctx } = await parentRun();
    await db.updateTable("runs").set({ status: "aborted" }).where("id", "=", runId).execute();
    const out = await dispatchIn({ ctx, callId: "c1", input });
    expect(out).toEqual({ kind: "refused", content: AGENT_REFUSALS.notAvailableHere });
    expect(await children(conv)).toEqual([]);
  });

  // Follow-ups (phase C `resume`) are `SendMessage`s now (agent map spec §4.2, §5.1, §6): the
  // gates and the roster are checked at every message, and an idle child starts again narrowed.

  const send = (ctx: ToolStepContext, callId: string, to: string, text: string) =>
    withOrgScope(orgId, () => k.app.get(SubagentMessages).toChild(ctx, callId, to, text));

  /** Marks the child run of `out` finished, so a message starts it again. */
  const settle = async (out: { kind: string; childRunId?: string }) => {
    if (out.kind !== "dispatched" || out.childRunId === undefined) throw new Error("refused");
    await db
      .updateTable("runs")
      .set({ status: "completed" })
      .where("id", "=", out.childRunId)
      .execute();
  };
  /** Waits until the child conversation has `n` runs and none is active. */
  const childIdle = (childId: string, n: number) =>
    waitFor(
      async () => {
        const rows = await db
          .selectFrom("runs")
          .select("status")
          .where("conversation_id", "=", childId)
          .execute();
        return (
          rows.length === n &&
          rows.every((r) => !["queued", "running", "waiting"].includes(r.status))
        );
      },
      30_000,
      `${n} settled runs of ${childId}`,
    );
  const lastMessage = async (childId: string) =>
    ofType(await eventsOf(db, childId), "user_message").at(-1)?.payload.dispatch;

  it("a message to a child that is appending its usage waits for it without a lock cycle (review I1)", async () => {
    const { conv, runId, ctx } = await parentRun();
    const first = await dispatchIn({ ctx, callId: "c1", input });
    if (first.kind !== "dispatched") throw new Error("not dispatched");
    const [child] = await children(conv);
    const childId = (child as { id: string }).id;
    // the child's run started and is in appendCounted: its conversation row, then the parent run
    await db
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", first.childRunId)
      .execute();
    let locked!: () => void;
    let releaseAppend!: () => void;
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    // the append holds the child's conversation row until the message is blocked on it
    const held = new Promise<void>((r) => {
      releaseAppend = r;
    });
    let blockerPid!: number;
    const append = db.transaction().execute(async (t) => {
      await t
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", childId)
        .forUpdate()
        .executeTakeFirst();
      blockerPid = Number(
        (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(t)).rows[0]?.pid,
      );
      locked();
      await held;
      await t
        .updateTable("runs")
        .set({ subagent_tokens_used: sql<string>`subagent_tokens_used + 1` })
        .where("id", "=", runId)
        .execute();
    });
    await holding;
    // the message holds no lock of the parent's while it waits for the child's row
    const sending = send(ctx, "s1", childId, "more");
    await blockedBy(blockerPid);
    releaseAppend();
    const [out] = await Promise.all([sending, append]);
    expect(out).toEqual({
      content: sentToRunningText({ id: childId, description: "Task" }),
      isError: false,
    });
    expect((await lastMessage(childId))?.kind).toBe("message");
    await settle(first);
  });

  it("a follow-up turns off what the parent's current version turned off since (final review I1)", async () => {
    const { conv, ctx } = await parentRun();
    const gone = randomUUID();
    const kept = randomUUID();
    const v1 = {
      ...ctx.agent,
      // a general-purpose child takes the parent's turned-off skills
      disabledSkills: [{ kind: "skill" as const, skillId: "s-kept" }],
    };
    const first = await dispatchIn({
      ctx: { ...ctx, agent: v1 },
      callId: "c1",
      input,
    });
    await settle(first);
    const [child] = await children(conv);
    const childId = (child as { id: string }).id;
    const v2 = {
      ...ctx.agent,
      disabledTools: [
        ...ctx.agent.disabledTools,
        { kind: "connector" as const, connectorId: gone, tools: "all" as const },
        { kind: "connector" as const, connectorId: kept, tools: ["other"] },
      ],
      disabledSkills: [{ kind: "skill" as const, skillId: "s-gone" }],
    };
    const again = await send({ ...ctx, agent: v2 }, "s1", childId, "more");
    expect(again).toMatchObject({ isError: false, logged: true });
    expect(await lastMessage(childId)).toMatchObject({
      kind: "message",
      narrowed: {
        disabledTools: [
          ...ctx.agent.disabledTools,
          { kind: "connector", connectorId: gone, tools: "all" },
          { kind: "connector", connectorId: kept, tools: ["other"] },
        ],
        disabledSkills: [
          { kind: "skill", skillId: "s-gone" },
          { kind: "skill", skillId: "s-kept" },
        ],
      },
    });
    await childIdle(childId, 2);
  });

  it("a follow-up runs with the tools the parent's current version still has, after its earlier history (final review I1)", async () => {
    const { conv, ctx } = await parentRun();
    const first = await dispatchIn({ ctx, callId: "c1", input });
    await settle(first);
    const [child] = await children(conv);
    const childId = (child as { id: string }).id;
    const v2 = {
      ...ctx.agent,
      disabledTools: [...ctx.agent.disabledTools, { kind: "builtin" as const, name: "Write" }],
    };
    capture.reset();
    expect((await send({ ...ctx, agent: v2 }, "s1", childId, "what word?")).isError).toBe(false);
    await childIdle(childId, 2);
    const followUp = capture.sent.find(
      (r) => isChildRequest(r) && JSON.stringify(r.messages).includes("what word?"),
    ) as ModelRequest;
    const names = followUp.tools?.map((t) => t.name) ?? [];
    expect(names).toContain("Read");
    expect(names).not.toContain("Write");
    // the same conversation: the earlier task is in its history
    expect(JSON.stringify(followUp.messages)).toContain(input.prompt);
    const rows = await db
      .selectFrom("subagent_dispatches")
      .select(["resumed", "child_conversation_id"])
      .where("parent_conversation_id", "=", conv)
      .orderBy("created_at")
      .execute();
    expect(rows).toEqual([
      { resumed: false, child_conversation_id: childId },
      { resumed: true, child_conversation_id: childId },
    ]);
  });

  it("a follow-up to a type the roster no longer offers is refused (final review I1)", async () => {
    const { conv, ctx } = await parentRun();
    const inline = { name: "rev", description: "Reviews", instructions: "Review it." };
    const v1 = { ...ctx.agent, subagents: { inline: [inline] } };
    const first = await dispatchIn({
      ctx: { ...ctx, agent: v1 },
      callId: "c1",
      input: { ...input, subagent_type: "rev" },
    });
    await settle(first);
    const general = await dispatchIn({
      ctx: { ...ctx, agent: v1 },
      callId: "c2",
      input,
    });
    await settle(general);
    const [rev, gp] = (await children(conv)).map((c) => c.id) as [string, string];
    const v2 = { ...ctx.agent, subagents: { general: false } };
    expect(await send({ ...ctx, agent: v2 }, "s1", rev, "more")).toEqual({
      content: SEND_MESSAGE_REFUSALS.notAvailable(rev, "rev"),
      isError: true,
    });
    expect(await send({ ...ctx, agent: v2 }, "s2", gp, "more")).toEqual({
      content: SEND_MESSAGE_REFUSALS.notAvailable(gp, "general-purpose"),
      isError: true,
    });
    expect(ofType(await eventsOf(db, rev), "user_message")).toHaveLength(1);
    // an inline template edited (not removed) keeps the type: the follow-up runs
    const v3 = { ...ctx.agent, subagents: { inline: [{ ...inline, instructions: "Changed." }] } };
    const ok = await send({ ...ctx, agent: v3 }, "s3", rev, "more");
    expect(ok.isError).toBe(false);
    await childIdle(rev, 2);
  });

  it("refuses foreign and forged targets and writes nothing", async () => {
    // P1 with its child C1; P2 (same owner) with its child C2; C3 belongs to another person
    const p1 = await parentRun();
    const p2 = await parentRun();
    await settle(await dispatchIn({ ctx: p1.ctx, callId: "c1", input }));
    await settle(await dispatchIn({ ctx: p2.ctx, callId: "c1", input }));
    const c1 = ((await children(p1.conv))[0] as { id: string }).id;
    const c2 = ((await children(p2.conv))[0] as { id: string }).id;
    const otherConv = randomUUID();
    const c3 = randomUUID();
    await db
      .insertInto("conversations")
      .values([
        { id: otherConv, org_id: orgId, agent_id: agentId, account_id: otherId, source: "web" },
        {
          id: c3,
          org_id: orgId,
          agent_id: agentId,
          account_id: otherId,
          kind: "subagent",
          source: "subagent",
          parent_conversation_id: otherConv,
          subagent_type: "general-purpose",
        },
      ])
      .execute();
    const targets = [{ id: c1, description: "Task" }];
    for (const [i, to] of [c2, "not-an-id", c3].entries()) {
      expect(await send(p1.ctx, `s${i}`, to, "what word?")).toEqual({
        content: SEND_MESSAGE_REFUSALS.unknownTarget(to, targets, { hasParent: false, more: 0 }),
        isError: true,
      });
    }
    expect(ofType(await eventsOf(db, c2), "user_message")).toHaveLength(1);
    expect(ofType(await eventsOf(db, c3), "user_message")).toHaveLength(0);
    expect(
      await db.selectFrom("runs").select("id").where("conversation_id", "=", c3).execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom("subagent_dispatches").select("child_run_id").execute(),
    ).toHaveLength(2);
  });
});
