import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fakeDm as dm,
  type FakeChannelServer,
  fakeGroupMessage as group,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { SchedulerRegistry } from "@nestjs/schedule";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { AutomationsService } from "../../src/automations/automations.service.js";
import { AutomationFirer } from "../../src/automations/fire.js";
import { AUTOMATION_SCAN_JOB } from "../../src/automations/job-ids.js";
import { type AutomationInsert, AutomationStore } from "../../src/automations/store.js";
import type { TaskRun } from "../../src/automations/types.js";
import { EventLog } from "../../src/conversations/event-log.js";
import {
  ACTOR_NOT_DEVICE_OWNER_REASON,
  COMMAND_ASK_TEXT_MAX_CHARS,
  type ConversationEvent,
} from "../../src/conversations/events.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { Waits } from "../../src/runtime/waits.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { REVIEW_SYSTEM_PROMPT } from "../../src/sandbox/review/index.js";
import {
  admissionUnavailableText,
  DEVICE_OF_ANOTHER_ACCOUNT_TEXT,
} from "../../src/tools/builtins/sandbox/common.js";
import { PERMISSION_SUPPORT_UNVERIFIED_TEXT, ToolPipeline } from "../../src/tools/pipeline.js";
import {
  FAKE_INSTANCE_PERMISSION_SUPPORT,
  FAKE_PERMISSION_SUPPORT,
  readFakeSandboxOps,
  setFakeSandboxPermissionSupport,
} from "../fixtures/plugins/device-fake/index.js";
import { scriptRules } from "../fixtures/plugins/model-script/index.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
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
} from "../helpers/runs.js";

/**
 * Auto mode spec §5.1, §5.4: the command review in the tool pipeline. A call is reviewed after
 * argument validation and the tool policy, before the plugin hooks and `tool_call_started`; a deny
 * ends it, an ask parks the run on a `command` approval (attended) or is a deny at once
 * (unattended), and the result carries the decision. The device is the fake sandbox (real /bin/sh
 * in a temporary directory); the model is `model-fake` (`tool:<key>:<json>` calls the tool).
 */

const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);
const CHAN_MINI = fileURLToPath(new URL("../fixtures/plugins/chan-mini/index.ts", import.meta.url));
const MODEL_SCRIPT = fileURLToPath(
  new URL("../fixtures/plugins/model-script/index.ts", import.meta.url),
);
const HOOKS_PROBE = fileURLToPath(
  new URL("../fixtures/plugins/hooks-probe/src/index.ts", import.meta.url),
);
const SOURCE = "chan-mini:t1";
const PUSH = { command: "git push origin main", description: "Push the branch" };

let pgc: TestContainer;
let rd: TestContainer;
let im: FakeChannelServer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let root: string;
let owner: Req;
let ownerId: string;
let otherId: string;
let orgId: string;
let agentId: string;
let taskAgentId: string;
let connId: string;
const store = new AutomationStore();

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  im = await startFakeChannelServer({ dedupeSends: false });
  root = await mkdtemp(join(tmpdir(), "cap-review-pipeline-"));
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        extensions: [MODEL_FAKE, MODEL_SCRIPT, SANDBOX_FAKE, CHAN_MINI, HOOKS_PROBE],
        extensionConfig: { "device-fake": { root } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        channels: { scanIntervalMs: 100, leaseTtlMs: 10_000 },
      },
    ),
  );
  // the tests fire scheduled runs themselves: the worker's scan would race them
  k.app.get(SchedulerRegistry).getCronJob(AUTOMATION_SCAN_JOB).stop();
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" })).id;
  otherId = (await accounts.createLocal({ login: "other", password: PW, displayName: "X" })).id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, otherId, "member", ownerId);
  const created = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(
          ["Bash", "Write", "Edit"].map((name) => ({ kind: "builtin" as const, name })),
        ),
      },
      visibility: "org",
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  agentId = (created.json() as { agent: { id: string } }).agent.id;
  // a second agent whose model is scripted: an automation's message carries its schedule
  // header before the prompt, which `model-fake`'s `tool:` directive does not accept
  const taskAgent = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Scheduled coder",
        instructions: "Use the device.",
        model: { provider: "model-script", model: "script-1" },
        disabledTools: onlyBuiltins([
          { kind: "builtin", name: "Bash" },
          { kind: "builtin", name: "Write" },
        ]),
      },
      visibility: "org",
    },
  });
  expect(taskAgent.statusCode, taskAgent.body).toBe(201);
  taskAgentId = (taskAgent.json() as { agent: { id: string } }).agent.id;
  // the IM side: the owner's identity and a connected channel (the DM thread is made by a message)
  await sql`INSERT INTO capybara.identities (source, external_id, account_id)
    VALUES (${SOURCE}, 'u-owner', ${ownerId})`.execute(raw);
  const enabled = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/chan-mini`,
    payload: { enabled: true },
  });
  expect(enabled.statusCode, enabled.body).toBe(200);
  const channel = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/channels`,
    payload: {
      plugin: "chan-mini",
      name: "Bot",
      agentId,
      config: { platformUrl: im.url, appId: "cli_1", appSecret: "app-secret-1234567" },
    },
  });
  expect(channel.statusCode, channel.body).toBe(201);
  connId = (channel.json() as { channel: { id: string } }).channel.id;
  await waitFor(async () => im.active(connId).length === 1, 10_000, "long connection");
});

afterAll(async () => {
  await k?.close();
  await im?.stop();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>;
type ApprovalRequested = Extract<ConversationEvent, { type: "approval_requested" }>;

const results = async (conv: string): Promise<ToolResult[]> =>
  (await eventsOf(db, conv)).filter((e): e is ToolResult => e.type === "tool_result");

/** Posts one tool call and waits for the run's terminal event (the call allowed or denied). */
async function call(conv: string, key: string, input: unknown, n: number): Promise<ToolResult> {
  await postMessage(owner, orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
  await waitForTerminal(db, conv, n, 30_000);
  const r = (await results(conv)).at(-1);
  expect(r?.payload.toolKey).toBe(key);
  return r as ToolResult;
}

/** The call's pending `command` approval (waits until it exists). */
async function pendingCommandAsk(conv: string) {
  return waitFor(
    async () =>
      db
        .selectFrom("approvals")
        .select(["id", "detail", "scopes", "tool_key"])
        .where("conversation_id", "=", conv)
        .where("kind", "=", "command")
        .where("status", "=", "pending")
        .executeTakeFirst(),
    30_000,
    "the command ask",
  );
}

const waitRunWaiting = (conv: string) =>
  waitFor(
    async () =>
      (
        await db
          .selectFrom("runs")
          .select("status")
          .where("conversation_id", "=", conv)
          .executeTakeFirst()
      )?.status === "waiting",
    15_000,
    "run waiting",
  );

const decide = (id: string, payload: Record<string, unknown>, req: Req = owner) =>
  req({ method: "POST", url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`, payload });

const conversationOfTaskRun = async (taskId: string): Promise<string> => {
  const r = await waitFor(
    async () =>
      db
        .selectFrom("conversations")
        .select("id")
        .where("automation_id", "=", taskId)
        .executeTakeFirst(),
    30_000,
    "the task conversation",
  );
  return r.id;
};

/**
 * Inserts an active automation with a due run, scripts the first reply of its prompt to call
 * `toolCalls`, fires the run and waits for its terminal event.
 */
async function fireScheduled(
  prompt: string,
  toolCalls: { name: string; input: Record<string, unknown> }[],
): Promise<{ terminal: ConversationEvent[]; conversationId: string }> {
  const task = await store.insertTask(db, {
    id: randomUUID(),
    orgId,
    accountId: ownerId,
    agentId: taskAgentId,
    name: prompt,
    prompt,
    trigger: { kind: "cron", expr: "*/5 * * * *", timeZone: "UTC" },
    mode: "new",
    conversationId: null,
    chat: null,
    model: null,
    effort: null,
    deviceId: null,
    status: "active",
    nextRunAt: new Date(Date.now() + 86_400_000),
    jitterSeconds: 0,
    expiresAt: null,
  } satisfies AutomationInsert);
  const run = await store.insertRun(db, {
    id: randomUUID(),
    taskId: task.id,
    orgId,
    scheduledFor: new Date(),
    trial: false,
  });
  if (!run) throw new Error("tick taken");
  scriptRules([{ when: { lastUserIncludes: prompt, assistantTurns: 0 }, reply: { toolCalls } }]);
  await k.app.get(AutomationFirer).fire(run.id);
  const conv = await conversationOfTaskRun(task.id);
  const terminal = await waitFor(
    async () => {
      const e = await eventsOf(db, conv);
      return e.some((x) => x.type === "run_finished" || x.type === "run_failed") ? e : null;
    },
    30_000,
    "the scheduled run ended",
  );
  scriptRules([]);
  return { terminal, conversationId: conv };
}

/**
 * The unattended ask turned deny: no card, no approval row in PG, the reason in the result, the run
 * finishes. The `approvals` table is checked too: the absent event alone would pass on a change
 * that wrote the row without emitting the event.
 */
async function expectUnattendedDeny(
  conversationId: string,
  terminal: ConversationEvent[],
  rule: string,
  kind: "command" | "write" = "command",
): Promise<Extract<ConversationEvent, { type: "tool_result" }>> {
  expect(terminal.filter((e) => e.type === "approval_requested")).toEqual([]);
  const rows = await db
    .selectFrom("approvals")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .execute();
  expect(rows, "the unattended deny created no approval row").toEqual([]);
  expect(terminal.some((e) => e.type === "tool_call_started")).toBe(false);
  expect(terminal.some((e) => e.type === "run_finished")).toBe(true);
  const r = terminal.find(
    (e): e is Extract<ConversationEvent, { type: "tool_result" }> => e.type === "tool_result",
  );
  expect(r, "the call's result").toBeDefined();
  expect(r?.payload.isError).toBe(true);
  expect(r?.payload.content).toContain(`This ${kind} needs approval`);
  expect(r?.payload.content).toContain("no one can approve it now");
  expect(r?.payload.review).toMatchObject({ decision: "deny", by: "rule", rule });
  return r as Extract<ConversationEvent, { type: "tool_result" }>;
}

describe("the command review in the pipeline", () => {
  it("an allowed command runs and its result records the rule's decision", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const r = await call(conv, "Bash", { command: "echo hi", description: "Greet" }, 1);
    expect(r.payload.isError).toBe(false);
    expect(r.payload.content).toContain("hi");
    expect(r.payload.review).toMatchObject({ decision: "allow", by: "rule", rule: "allow.read" });
    const rows = await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    expect(rows).toEqual([]);
  });

  it("a deny ends the call before it starts, whatever the mode and approvals", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const r = await call(conv, "Bash", { command: "rm -rf /", description: "Clean up" }, 1);
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toContain("Command blocked by review:");
    expect(r.payload.review).toMatchObject({
      decision: "deny",
      by: "rule",
      rule: "deny.root-destroy",
    });
    const events = await eventsOf(db, conv);
    expect(events.some((e) => e.type === "tool_call_started")).toBe(false);
    expect(events.some((e) => e.type === "approval_requested")).toBe(false);
    // a deny is never grantable, in auto as in sandbox mode
    const grants = await db
      .selectFrom("conversation_tool_grants")
      .select("tool_key")
      .where("conversation_id", "=", conv)
      .execute();
    expect(grants).toEqual([]);
  });

  it("an ask waits for the person; approving once runs the command and records who allowed it", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(PUSH)}`);
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    expect(ask.tool_key).toBe("Bash");
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      kind: "command",
      command: PUSH.command,
      rule: "ask.force-push",
      mode: "auto",
    });
    expect(ask.scopes).toEqual(["once", "session"]);
    const requested = (await eventsOf(db, conv)).find(
      (e): e is ApprovalRequested => e.type === "approval_requested",
    );
    expect(requested?.payload.command).toMatchObject({
      kind: "command",
      command: PUSH.command,
      rule: "ask.force-push",
    });
    // the command has not run: no tool_call_started yet
    expect((await eventsOf(db, conv)).some((e) => e.type === "tool_call_started")).toBe(false);

    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    // it ran: the fake shell's `git push` fails in a directory that is not a repository
    expect(r.payload.isError).toBe(false);
    expect(r.payload.content).toContain("[exit code: 128]");
    expect(r.payload.review).toMatchObject({
      decision: "allow",
      by: "person",
      rule: "ask.force-push",
      scope: "once",
    });
    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("org_id", "=", orgId)
      .where("action", "=", "device.command_allowed")
      .execute();
    expect(
      audits.filter((a) => (a.detail as { conversationId?: string }).conversationId === conv),
    ).toHaveLength(1);
  });

  // B-18: the root a call was judged against reaches the tool always, the workspace included
  it("an allowed call in free mode carries the workspace it was reviewed against", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const execute = vi.spyOn(k.app.get(ToolPipeline), "execute");
    try {
      const r = await call(conv, "Bash", { command: "echo carried", description: "Greet" }, 1);
      expect(r.payload.isError).toBe(false);
      const facts = await withOrgScope(orgId, () =>
        k.app.get(ConversationDevices).reviewFacts(orgId, conv),
      );
      const bash = execute.mock.calls.find(([tool]) => tool.key === "Bash");
      // device-fake's support runs a call outside the sandbox: the hints invite one
      expect(bash?.[6]).toEqual({
        workingRoot: undefined,
        against: facts?.workingRoot,
        escalation: "available",
      });
      expect(facts?.workingRoot).toBe(facts?.workspace);
    } finally {
      execute.mockRestore();
    }
  });

  it("an approved call whose working root a mode change dropped still carries the root approved", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(PUSH)}`);
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    const approvedRoot = (ask.detail as { workingRoot?: string }).workingRoot;
    expect(approvedRoot).toBeDefined();
    // the device switched modes between the ask and its approval
    const devices = k.app.get(ConversationDevices);
    const real = devices.reviewFacts.bind(devices);
    const facts = vi.spyOn(devices, "reviewFacts").mockImplementation(async (...args) => {
      const f = await real(...args);
      return f && { ...f, mode: f.mode === "auto" ? "sandbox" : "auto" };
    });
    const execute = vi.spyOn(k.app.get(ToolPipeline), "execute");
    try {
      expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
      await waitForTerminal(db, conv, 1, 30_000);
      const bash = execute.mock.calls.find(([tool]) => tool.key === "Bash");
      expect(bash?.[6]).toEqual({
        workingRoot: undefined,
        against: approvedRoot,
        escalation: "available",
      });
    } finally {
      execute.mockRestore();
      facts.mockRestore();
    }
  });

  it("the person declines the held command with a reason; the model gets P-D12's text", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(PUSH)}`);
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    expect((await decide(ask.id, { decision: "deny", reason: "not this branch" })).statusCode).toBe(
      200,
    );
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toBe(
      "The user declined to run this command: not this branch. Continue without it or ask the user.",
    );
    expect(r.payload.review).toMatchObject({
      decision: "deny",
      by: "person",
      rule: "ask.force-push",
    });
    expect((await eventsOf(db, conv)).some((e) => e.type === "tool_call_started")).toBe(false);
  });

  it("an ask's expiry and the run's stop end the call with their texts", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(PUSH)}`);
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    // make it due, then let the wait timeout do what the job would
    await db
      .updateTable("approvals")
      .set({ expires_at: sql<Date>`now() - interval '1 hour'` })
      .where("id", "=", ask.id)
      .execute();
    await withOrgScope(orgId, () => k.app.get(Waits).expire("approval", ask.id));
    await waitForTerminal(db, conv, 1, 30_000);
    const expired = (await results(conv)).at(-1) as ToolResult;
    expect(expired.payload.isError).toBe(true);
    expect(expired.payload.content).toContain("Approval timed out after");
    expect(expired.payload.review).toMatchObject({ decision: "deny", by: "person" });

    const conv2 = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv2, `tool:Bash:${JSON.stringify(PUSH)}`);
    await pendingCommandAsk(conv2);
    await waitRunWaiting(conv2);
    const aborted = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv2}/abort`,
      payload: {},
    });
    expect([200, 202]).toContain(aborted.statusCode);
    await waitForTerminal(db, conv2, 1, 30_000);
    const stopped = (await results(conv2)).at(-1) as ToolResult;
    expect(stopped.payload.isError).toBe(true);
    expect(stopped.payload.content).toBe("The run was stopped while waiting for approval.");
  });

  it("本会话允许同类 covers the rule for the conversation, never another rule", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(PUSH)}`);
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    expect((await decide(ask.id, { decision: "approve", scope: "session" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const grants = await db
      .selectFrom("conversation_tool_grants")
      .select(["tool_key", "spec_hash"])
      .where("conversation_id", "=", conv)
      .execute();
    expect(grants).toEqual([{ tool_key: "command:ask.force-push", spec_hash: "command" }]);

    // the same rule again: no second ask, the call runs
    const again = await call(
      conv,
      "Bash",
      { command: "git push --force origin main", description: "Force push" },
      2,
    );
    expect(again.payload.isError).toBe(false);
    expect(again.payload.review).toMatchObject({
      decision: "allow",
      by: "rule",
      rule: "ask.force-push",
    });
    const rows = await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    expect(rows).toHaveLength(1);

    // a different rule asks again
    await postMessage(
      owner,
      orgId,
      conv,
      `tool:Bash:${JSON.stringify({ command: "git push origin :feature", description: "Drop" })}`,
    );
    const other = await waitFor(
      async () =>
        db
          .selectFrom("approvals")
          .select(["id", "detail"])
          .where("conversation_id", "=", conv)
          .where("status", "=", "pending")
          .executeTakeFirst(),
      30_000,
      "the second rule's ask",
    );
    expect(other.detail as Record<string, unknown>).toMatchObject({ rule: "ask.remote-destroy" });
    expect((await decide(other.id, { decision: "deny" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 3, 30_000);

    // a deny rule is never granted, whatever the conversation allows: no card, a deny text
    const denied = await call(conv, "Bash", { command: "rm -rf /", description: "Clean" }, 4);
    expect(denied.payload.isError).toBe(true);
    expect(denied.payload.content).toContain("Command blocked by review:");
    expect(denied.payload.review).toMatchObject({ decision: "deny", by: "rule" });
  });

  it("a classifier ask keeps the consent rule it is about and offers only once for sudo", async () => {
    // a mapped `review` purpose whose answer is ask: Approve for me sends the sudo consent to the
    // review model, whose ask still names the rule (sudo is never remembered for the session)
    await db
      .insertInto("model_purpose_mappings")
      .values({
        org_id: null,
        purpose: "review",
        provider: "model-script",
        model: "script-2",
        params: "{}",
      })
      .execute();
    scriptRules([
      {
        when: { systemIncludes: REVIEW_SYSTEM_PROMPT },
        reply: { text: JSON.stringify({ decision: "ask", reason: "Needs a person's decision." }) },
      },
    ]);
    try {
      const conv = await createConv(owner, orgId, agentId);
      const sudo = { command: "sudo -n true", description: "Run it" };
      await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(sudo)}`);
      const ask = await pendingCommandAsk(conv);
      expect(ask.detail as Record<string, unknown>).toMatchObject({
        rule: "ask.sudo",
        reason: "Needs a person's decision.",
      });
      expect(ask.scopes).toEqual(["once"]);
      await waitRunWaiting(conv);
      const refused = await decide(ask.id, { decision: "approve", scope: "session" });
      expect(refused.statusCode).toBe(409);
      expect((refused.json() as { error: { code: string } }).error.code).toBe(
        "approval.scope_not_allowed",
      );
      expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
      await waitForTerminal(db, conv, 1, 30_000);
    } finally {
      scriptRules([]);
      await db.deleteFrom("model_purpose_mappings").where("purpose", "=", "review").execute();
    }
  });

  it("an unsure line asks the person (Approve for me, no review model); approved, it runs under the base scope", async () => {
    const conv = await createConv(owner, orgId, agentId);
    // a session grant keyed to the `unsure.*` catch-all can no longer be created; an old row must
    // never suppress the ask (it would whitelist every parser-unreadable command)
    await db
      .insertInto("conversation_tool_grants")
      .values({
        conversation_id: conv,
        tool_key: "command:unsure.uncovered",
        spec_hash: "command",
        connector_id: null,
      })
      .execute();
    const inline = {
      command: `python3 -c "import os; os.system('git push --force origin main')"`,
      description: "Run it",
    };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(inline)}`);
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    // the catch-all is no grantable class: `once` only
    expect(ask.scopes).toEqual(["once"]);
    expect(ask.detail as Record<string, unknown>).not.toHaveProperty("permissionScope");
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const exec = await db
      .selectFrom("sandbox_operation_intents")
      .select(["scope", "permission_grant_id"])
      .where("conversation_id", "=", conv)
      .where("method", "=", "exec")
      .executeTakeFirstOrThrow();
    expect(exec.permission_grant_id).toBeNull();
    expect((exec.scope as { filesystem: unknown }).filesystem).toEqual({
      kind: "scoped",
      projectRoot: null,
      writeRoots: ["/workspace"],
    });
  });

  it("a command over the ask ceiling is refused with an actionable error and never runs", async () => {
    const conv = await createConv(owner, orgId, agentId);
    // `git push --force` would be an ask; at 40,000 characters it is too long to show for approval
    const huge = { command: `${PUSH.command}${" ".repeat(40_000)}`, description: "Push" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(huge)}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toContain("too long to review");
    expect(r.payload.content).toContain("Split it into shorter commands");
    expect(r.payload.review).toMatchObject({ decision: "deny", rule: null });
    const evs = await eventsOf(db, conv);
    expect(evs.some((e) => e.type === "tool_call_started")).toBe(false);
    expect(evs.some((e) => e.type === "approval_requested")).toBe(false);
    const rows = await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    expect(rows).toEqual([]);
  });

  it("a long command's approval holds the full text; the ask event is clamped and the record hashes it", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const long = `${PUSH.command}${" ".repeat(3_500)}`;
    await postMessage(
      owner,
      orgId,
      conv,
      `tool:Bash:${JSON.stringify({ command: long, description: "Push" })}`,
    );
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    const detail = ask.detail as { kind: string; command: string; rule: string };
    // the approval binds the whole command: the person approves exactly what runs
    expect(detail.command).toBe(long);
    expect(detail.rule).toBe("ask.force-push");
    // the timeline event stays clamped (display only)
    const requested = (await eventsOf(db, conv)).find(
      (e): e is ApprovalRequested => e.type === "approval_requested",
    );
    expect(requested?.payload.command?.command).toHaveLength(COMMAND_ASK_TEXT_MAX_CHARS);
    expect(requested?.payload.command?.command.endsWith("…")).toBe(true);
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError).toBe(false);
    expect(r.payload.review).toMatchObject({
      decision: "allow",
      by: "person",
      rule: "ask.force-push",
      scope: "once",
      commandHash: createHash("sha256").update(long).digest("hex"),
    });
  });

  it("an unattended run asks no one: the ask is a deny at once, with no approval and no grant", async () => {
    const task = await store.insertTask(db, {
      id: randomUUID(),
      orgId,
      accountId: ownerId,
      agentId: taskAgentId,
      name: "Push",
      prompt: "Push the branch",
      trigger: { kind: "cron", expr: "*/5 * * * *", timeZone: "UTC" },
      mode: "new",
      conversationId: null,
      chat: null,
      model: null,
      effort: null,
      deviceId: null,
      status: "active",
      nextRunAt: new Date(Date.now() + 86_400_000),
      jitterSeconds: 0,
      expiresAt: null,
    } satisfies AutomationInsert);
    const run = await store.insertRun(db, {
      id: randomUUID(),
      taskId: task.id,
      orgId,
      scheduledFor: new Date(),
      trial: false,
    });
    if (!run) throw new Error("tick taken");
    // the scripted model calls the held command when the task's message arrives
    scriptRules([
      {
        // only the first answer calls the tool: after the result the model says "done"
        when: { lastUserIncludes: "Push the branch", assistantTurns: 0 },
        reply: { toolCalls: [{ name: "Bash", input: PUSH }] },
      },
    ]);
    await k.app.get(AutomationFirer).fire(run.id);
    const conv = await conversationOfTaskRun(task.id);
    const terminal = await waitFor(
      async () => {
        const e = await eventsOf(db, conv);
        return e.some((x) => x.type === "run_finished" || x.type === "run_failed") ? e : null;
      },
      30_000,
      "the scheduled run ended",
    );
    scriptRules([]);
    expect(terminal.filter((e) => e.type === "approval_requested")).toEqual([]);
    // no event and no row: the unattended branch never calls requestCommand
    const approvals = await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    expect(approvals).toEqual([]);
    const r = terminal.find((e): e is ToolResult => e.type === "tool_result");
    expect(r?.payload.isError).toBe(true);
    expect(r?.payload.content).toContain("This command needs approval");
    expect(r?.payload.content).toContain("no one can approve it now");
    expect(r?.payload.review).toMatchObject({ decision: "deny", by: "rule" });
    expect(terminal.some((e) => e.type === "tool_call_started")).toBe(false);
    const taskRun = (await store.updateRun(db, run.id, {})) as TaskRun;
    // the held review class is recorded on the task run, never as a grant (P-D3)
    expect(taskRun.missingGrants).toEqual(["review:command"]);
    const automations = k.app.get(AutomationsService);
    // the task run shows it; the creator's inbox attention does not (nothing to approve)
    const attention = await withOrgScope(orgId, () => automations.attentionFor(orgId, ownerId));
    expect(attention.filter((a) => a.taskId === task.id)).toEqual([]);
    // and no one can add it as a grant
    await expect(
      withOrgScope(orgId, () =>
        automations.addGrants(orgId, ownerId, task.id, [{ toolKey: "review:command" }], {
          fromSession: true,
        }),
      ),
    ).rejects.toThrow(/command review holds always needs a person's approval/);
  });

  it("an automation hitting sudo gets no approval and no wait: the ask is a deny, the run continues", async () => {
    const { terminal, conversationId } = await fireScheduled("Update the system packages", [
      { name: "Bash", input: { command: "sudo apt-get update", description: "Update packages" } },
    ]);
    await expectUnattendedDeny(conversationId, terminal, "ask.sudo");
  });

  it("an automation writing outside the workspace is denied at once with ask.outside-write", async () => {
    const { terminal, conversationId } = await fireScheduled("Write the shared config", [
      {
        name: "Write",
        input: { file_path: "/etc/capybara-t15/note.txt", content: "x" },
      },
    ]);
    await expectUnattendedDeny(conversationId, terminal, "ask.outside-write", "write");
    const taskRun = await db
      .selectFrom("automation_runs as tr")
      .innerJoin("runs as r", "r.automation_run_id", "tr.id")
      .select("tr.missing_grants")
      .where("r.conversation_id", "=", conversationId)
      .executeTakeFirstOrThrow();
    expect(taskRun.missing_grants).toEqual(["review:write"]);
  });

  it("an IM run by the device owner is attended: the ask waits for the card", async () => {
    const messageId = `m-${randomUUID().slice(0, 8)}`;
    im.push(connId, dm(messageId, "u-owner", `tool:Bash:${JSON.stringify(PUSH)}`));
    const thread = await waitFor(
      async () =>
        db
          .selectFrom("channel_threads")
          .select("conversation_id")
          .where("connection_id", "=", connId)
          .where("thread_key", "=", "dm:u-owner")
          .where("archived_at", "is", null)
          .executeTakeFirst(),
      15_000,
      "the IM thread's conversation",
    );
    const ask = await pendingCommandAsk(thread.conversation_id);
    expect(ask.detail as Record<string, unknown>).toMatchObject({ rule: "ask.force-push" });
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
  });

  it("file writes: outside the workspace asks (once), Capybara's own files are denied", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(
      owner,
      orgId,
      conv,
      `tool:Write:${JSON.stringify({ file_path: "/etc/capybara-t7/note.txt", content: "x" })}`,
    );
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    expect(ask.tool_key).toBe("Write");
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      kind: "write",
      command: "Write",
      path: "/etc/capybara-t7/note.txt",
      rule: "ask.outside-write",
    });
    // the ask is about the proposed directory: a grant belongs to this one call, never the session
    expect(ask.scopes).toEqual(["once"]);
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      permissionScope: {
        writeDirectories: ["/etc/capybara-t7"],
        hosts: [],
      },
    });
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const written = (await results(conv)).at(-1) as ToolResult;
    expect(written.payload.isError).toBe(false);
    expect(written.payload.content).toContain("Created /etc/capybara-t7/note.txt");
    expect(written.payload.review).toMatchObject({
      decision: "allow",
      by: "person",
      rule: "ask.outside-write",
    });

    // Capybara's own device files: denied by the review, never a card
    const denied = await call(
      conv,
      "Write",
      { file_path: "~/.capybara-device/config.json", content: "{}" },
      2,
    );
    expect(denied.payload.isError).toBe(true);
    expect(denied.payload.content).toContain("This write is blocked by review:");
    expect(denied.payload.review).toMatchObject({
      decision: "deny",
      by: "rule",
      rule: "deny.tooling-edit",
    });
  });

  it("a plugin policy hook still runs after the review and its deny wins", async () => {
    const enabled = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/hooks-probe`,
      payload: { enabled: true },
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    const configured = await owner({
      method: "POST",
      url: `/plugins/hooks-probe/config`,
      payload: { orgId, denyTools: ["Bash"] },
    });
    expect(configured.statusCode, configured.body).toBe(200);
    const conv = await createConv(owner, orgId, agentId);
    const r = await call(conv, "Bash", { command: "echo hi", description: "Greet" }, 1);
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toContain('Tool call blocked by the "hooks-probe" policy hook');
    // the review ran first (an allowed command), then the hook denied it before execution
    const counts = await owner({
      method: "GET",
      url: `/plugins/hooks-probe/counts?orgId=${orgId}`,
    });
    expect((counts.json() as { counts: Record<string, number> }).counts["tool.preExecute"]).toBe(1);

    // a deny by review: the hook never sees the call
    const before =
      (counts.json() as { counts: Record<string, number> }).counts["tool.preExecute"] ?? 0;
    const denied = await call(conv, "Bash", { command: "rm -rf /", description: "Clean" }, 2);
    expect(denied.payload.review).toMatchObject({ decision: "deny", by: "rule" });
    const after = await owner({
      method: "GET",
      url: `/plugins/hooks-probe/counts?orgId=${orgId}`,
    });
    expect((after.json() as { counts: Record<string, number> }).counts["tool.preExecute"]).toBe(
      before,
    );
    await owner({
      method: "POST",
      url: `/plugins/hooks-probe/config`,
      payload: { orgId },
    });
  });
});

/**
 * Gate-on runs of accounts that own no device here (activation plan B-20 and the non-owner trigger
 * ruling): an anonymous guest's channel run records `unavailable / no-device` and replies; a run
 * another member triggers in a conversation bound to its owner's device (a wake attributed to that
 * member, say) records `unavailable / actor-device-access` and runs without that device, which is
 * never used by another account.
 */
describe("runs of accounts that own no device here", () => {
  const bashBy = (who: string) =>
    JSON.stringify({ command: `echo from-${who}`, description: "Say who" });
  const contextsOf = async (conv: string, runId?: string) =>
    (await eventsOf(db, conv)).filter(
      (e): e is Extract<ConversationEvent, { type: "permission_context" }> =>
        e.type === "permission_context" && (runId === undefined || e.runId === runId),
    );

  it("an anonymous guest's channel run records an unavailable / no-device context and replies (B-20)", async () => {
    const chat = "grp-guest";
    const guest = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/channels`,
      payload: {
        plugin: "chan-mini",
        name: "Guests",
        agentId,
        unboundPolicy: "anonymous",
        config: { platformUrl: im.url, appId: "cli_guest", appSecret: "app-secret-1234567" },
      },
    });
    expect(guest.statusCode, guest.body).toBe(201);
    const guestConn = (guest.json() as { channel: { id: string } }).channel.id;
    await waitFor(async () => im.active(guestConn).length === 1, 10_000, "guest long connection");
    im.push(guestConn, group("g1", "u-guest", "echo:hello guest", { chatId: chat }));
    const conv = await waitFor(
      async () =>
        (
          await db
            .selectFrom("channel_threads")
            .select("conversation_id")
            .where("connection_id", "=", guestConn)
            .where("chat_id", "=", chat)
            .where("archived_at", "is", null)
            .executeTakeFirst()
        )?.conversation_id,
      10_000,
      "the guest conversation",
    );
    await waitForTerminal(db, conv, 1, 30_000);
    expect((await eventsOf(db, conv)).some((e) => e.type === "run_failed")).toBe(false);
    await waitFor(
      async () => im.sent.find((s) => s.appId === "cli_guest" && s.target.chatId === chat),
      20_000,
      "the guest reply",
    );
    const [context] = await contextsOf(conv);
    expect(context?.payload).toMatchObject({
      version: 2,
      deviceId: null,
      scope: null,
      availability: { state: "unavailable", cause: "no-device" },
    });
  });

  it("a run another member triggers in the owner's conversation runs without the owner's device", async () => {
    // the owner's conversation on their device, used once by the owner
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Bash:${bashBy("owner")}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const bound = await db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", conv)
      .executeTakeFirstOrThrow();
    expect(bound.account_id).toBe(ownerId);
    expect(bound.device_id).not.toBeNull();
    expect(JSON.stringify(await readFakeSandboxOps(root))).toContain(ownerId);

    // a member's already-authorized message (as a wake or a shared thread attributes a run to
    // another member; the HTTP entrance itself checks ownership)
    await withOrgScope(orgId, async () => {
      await k.app.get(EventLog).append(conv, [
        {
          type: "user_message",
          payload: {
            content: [{ type: "text", text: `tool:Bash:${bashBy("member")}` }],
            authorAccountId: otherId,
          },
        },
      ]);
      await k.app.get(RunQueue).ensureRun(conv);
    });
    await waitForTerminal(db, conv, 2, 30_000);
    const run = await db
      .selectFrom("runs")
      .select(["id", "status", "trigger_account_id"])
      .where("conversation_id", "=", conv)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    expect(run.trigger_account_id).toBe(otherId);
    // the run is not refused for its actor: it finishes
    expect(run.status).toBe("completed");
    const [context] = await contextsOf(conv, run.id);
    expect(context?.payload).toMatchObject({
      deviceId: null,
      selectedProfile: null,
      effectiveProfile: null,
      scope: null,
      availability: {
        state: "unavailable",
        cause: "actor-device-access",
        reason: ACTOR_NOT_DEVICE_OWNER_REASON,
      },
    });
    // the device tool is refused; the owner's device never ran anything for the member
    const result = (await eventsOf(db, conv)).findLast(
      (e) => e.type === "tool_result" && e.runId === run.id,
    ) as Extract<ConversationEvent, { type: "tool_result" }> | undefined;
    expect(result?.payload.isError).toBe(true);
    expect(result?.payload.content).toBe(DEVICE_OF_ANOTHER_ACCOUNT_TEXT);
    // refused before any review: no review model, no command review record of an allow
    expect(result?.payload.review).toMatchObject({ decision: "deny", by: "rule", rule: null });
    const ops = JSON.stringify(await readFakeSandboxOps(root));
    expect(ops).not.toContain(otherId);
    expect(ops).not.toContain("from-member");
  });

  it("another member's run never reads, stops or launches background tasks on the owner's device", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const launched = await call(
      conv,
      "Bash",
      { command: "sleep 300", description: "Wait", run_in_background: true },
      1,
    );
    const taskId = /Started background task (bt_[A-Za-z0-9_-]+)/.exec(
      launched.payload.content,
    )?.[1] as string;
    expect(taskId, launched.payload.content).toBeDefined();
    const opsBefore = (await readFakeSandboxOps(root)).length;
    const tasksBefore = await db
      .selectFrom("background_tasks")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    let n = 1;
    const asMember = async (key: string, input: unknown) => {
      await withOrgScope(orgId, async () => {
        await k.app.get(EventLog).append(conv, [
          {
            type: "user_message",
            payload: {
              content: [{ type: "text", text: `tool:${key}:${JSON.stringify(input)}` }],
              authorAccountId: otherId,
            },
          },
        ]);
        await k.app.get(RunQueue).ensureRun(conv);
      });
      await waitForTerminal(db, conv, ++n, 30_000);
      return (await results(conv)).at(-1) as ToolResult;
    };
    for (const [key, input] of [
      ["TaskOutput", { task_id: taskId, block: false }],
      ["TaskStop", { task_id: taskId }],
      ["Bash", { command: "sleep 301", description: "Wait", run_in_background: true }],
    ] as const) {
      const r = await asMember(key, input);
      expect(r.payload.toolKey).toBe(key);
      expect(r.payload.isError, key).toBe(true);
      expect(r.payload.content, key).toBe(DEVICE_OF_ANOTHER_ACCOUNT_TEXT);
    }
    // nothing reached the device and no reservation was written; the owner's task still runs
    expect((await readFakeSandboxOps(root)).slice(opsBefore)).toEqual([]);
    expect(
      await db
        .selectFrom("background_tasks")
        .select("id")
        .where("conversation_id", "=", conv)
        .execute(),
    ).toEqual(tasksBefore);
    const task = await db
      .selectFrom("background_tasks")
      .select("status")
      .where("id", "=", taskId)
      .executeTakeFirstOrThrow();
    expect(task.status).toBe("running");
    await call(conv, "TaskStop", { task_id: taskId }, ++n);
  });
});

/**
 * The permission review on the activated tree (permission operation contract, policy order):
 * explicit denies and mandatory asks first; Full access skips discretionary review; the restricted
 * profiles keep the sensitive-command consent (its approval adds no reach: the call runs under
 * the base scope), then a call that needs more reach asks about the displayed directory or host
 * proposal, whose approval issues the call's grant.
 */
describe("the permission review order", () => {
  const SUDO = { command: "sudo -n true", description: "Check sudo" };
  const setProfile = async (conv: string, profile: "request-approval" | "full-access") => {
    const current = await db
      .selectFrom("conversations")
      .select(["permission_revision", "device_id"])
      .where("id", "=", conv)
      .executeTakeFirstOrThrow();
    const consent =
      profile === "full-access"
        ? (
            await withOrgScope(orgId, () =>
              k.app.get(PermissionFacts).scope(orgId, current.device_id as string, null, null),
            )
          ).scopeRevision
        : undefined;
    await withOrgScope(orgId, () =>
      k.app.get(PermissionProfilesService).set(orgId, conv, ownerId, {
        profile,
        ...(consent ? { consentScopeRevision: consent } : {}),
        expectedRevision: current.permission_revision,
      }),
    );
  };
  const intentsOf = (conv: string) =>
    db
      .selectFrom("sandbox_operation_intents")
      .select(["method", "scope", "permission_grant_id"])
      .where("conversation_id", "=", conv)
      .execute();
  const grantsOf = (conv: string) =>
    db
      .selectFrom("permission_call_grants")
      .selectAll()
      .where("conversation_id", "=", conv)
      .execute();

  it("Request approval: sudo asks the person with its rule; approved, it runs under the base scope", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await call(conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    await setProfile(conv, "request-approval");
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(SUDO)}`);
    const ask = await pendingCommandAsk(conv);
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("runs")
            .select("status")
            .where("conversation_id", "=", conv)
            .where("status", "=", "waiting")
            .executeTakeFirst()
        )?.status,
      15_000,
      "run waiting",
    );
    expect(ask.detail as Record<string, unknown>).toMatchObject({ rule: "ask.sudo" });
    expect(ask.detail as Record<string, unknown>).not.toHaveProperty("permissionScope");
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 2, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.content).not.toContain(
      "outside the scope this conversation has on the device",
    );
    expect(r.payload.review).toMatchObject({ decision: "allow", by: "person", rule: "ask.sudo" });
    expect((await eventsOf(db, conv)).filter((e) => e.type === "tool_call_started")).toHaveLength(
      2,
    );
    // no expansion: no grant, and the command ran under the base scope
    expect(await grantsOf(conv)).toEqual([]);
    const exec = (await intentsOf(conv)).filter((i) => i.method === "exec").at(-1);
    expect(exec?.permission_grant_id).toBeNull();
    expect((exec?.scope as { filesystem: unknown } | undefined)?.filesystem).toEqual({
      kind: "scoped",
      projectRoot: null,
      writeRoots: ["/workspace"],
    });
  });

  it("Approve for me: sudo goes to the review model, which allows it without asking anyone", async () => {
    await db
      .insertInto("model_purpose_mappings")
      .values({
        org_id: null,
        purpose: "review",
        provider: "model-script",
        model: "script-2",
        params: "{}",
      })
      .execute();
    scriptRules([
      {
        when: { systemIncludes: REVIEW_SYSTEM_PROMPT },
        reply: { text: JSON.stringify({ decision: "allow", reason: "The person asked for it." }) },
      },
    ]);
    try {
      const conv = await createConv(owner, orgId, agentId);
      const r = await call(conv, "Bash", SUDO, 1);
      expect(r.payload.review).toMatchObject({ decision: "allow", by: "classifier" });
      const asks = await db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", conv)
        .execute();
      expect(asks).toEqual([]);
      expect(await grantsOf(conv)).toEqual([]);
    } finally {
      scriptRules([]);
      await db.deleteFrom("model_purpose_mappings").where("purpose", "=", "review").execute();
    }
  });

  it("Full access: sudo runs without an ask or a review, recorded as a sensitive crossing", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await call(conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    await setProfile(conv, "full-access");
    const r = await call(conv, "Bash", SUDO, 2);
    expect(r.payload.review).toMatchObject({
      decision: "allow",
      decisionSource: "full-access",
      crossing: "sensitive",
    });
    const asks = await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    expect(asks).toEqual([]);
  });

  it("an outside Write asks with the directory proposal; approved, the grant lets it write", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const target = "/etc/capybara-grant/note.txt";
    await postMessage(
      owner,
      orgId,
      conv,
      `tool:Write:${JSON.stringify({ file_path: target, content: "granted" })}`,
    );
    const ask = await pendingCommandAsk(conv);
    await waitRunWaiting(conv);
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      kind: "write",
      targetPath: target,
      permissionScope: {
        writeDirectories: ["/etc/capybara-grant"],
        hosts: [],
      },
    });
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError, r.payload.content).toBe(false);
    expect(r.payload.content).toContain(`Created ${target}`);
    const [grant] = await grantsOf(conv);
    expect(grant).toMatchObject({ source: "human" });
    const write = (await intentsOf(conv)).find((i) => i.method === "writeFile");
    expect(write?.permission_grant_id).toBe((grant as { id: string }).id);
  });
});

/**
 * A device's first managed call is reviewed with its facts established: a cloud device is started
 * and probed before the review reads its permission support. A device whose support is still not
 * verified keeps the conservative command review, but never offers an approval admission would
 * refuse: a call that needs more reach fails with an actionable text.
 */
describe("the first managed call of a device", () => {
  /** A new cloud device of the owner on device-fake, bound to `conv`, never started. */
  const freshDevice = async (conv: string): Promise<string> => {
    const deviceId = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: ownerId,
        provider: "device-fake",
        name: `Fresh ${deviceId.slice(0, 8)}`,
      })
      .execute();
    await db
      .updateTable("conversations")
      .set({ device_id: deviceId })
      .where("id", "=", conv)
      .execute();
    return deviceId;
  };
  const asksOf = (conv: string) =>
    db.selectFrom("approvals").select("id").where("conversation_id", "=", conv).execute();

  it("a fresh cloud device's first call is reviewed as supported: Full access runs sudo with no ask", async () => {
    // an instance-boundary provider: its first support allows no crossing the consent did not
    // cover (one that did would ask the person to confirm Full again)
    await setFakeSandboxPermissionSupport(root, FAKE_INSTANCE_PERMISSION_SUPPORT);
    onTestFinished(() => setFakeSandboxPermissionSupport(root, null));
    const conv = await createConv(owner, orgId, agentId);
    const deviceId = await freshDevice(conv);
    const consent = (
      await withOrgScope(orgId, () => k.app.get(PermissionFacts).scope(orgId, deviceId, null, null))
    ).scopeRevision;
    await withOrgScope(orgId, () =>
      k.app.get(PermissionProfilesService).set(orgId, conv, ownerId, {
        profile: "full-access",
        ...(consent ? { consentScopeRevision: consent } : {}),
        expectedRevision: 0,
      }),
    );
    const r = await call(conv, "Bash", { command: "sudo -n true", description: "Check sudo" }, 1);
    expect(r.payload.review).toMatchObject({ decision: "allow", decisionSource: "full-access" });
    expect(await asksOf(conv)).toEqual([]);
  });

  it("a fresh cloud device's first outside Write asks with the proposal; approved, the grant lets it write", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await freshDevice(conv);
    const target = "/etc/capybara-first/note.txt";
    await postMessage(
      owner,
      orgId,
      conv,
      `tool:Write:${JSON.stringify({ file_path: target, content: "first" })}`,
    );
    const ask = await pendingCommandAsk(conv);
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      permissionScope: { writeDirectories: ["/etc/capybara-first"] },
    });
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError, r.payload.content).toBe(false);
    expect(r.payload.content).toContain(`Created ${target}`);
  });

  it("a device whose permission support stays unverified refuses an outside Write with no ask", async () => {
    // the provider reports no usable support: the device stays unprobed after it starts
    await setFakeSandboxPermissionSupport(root, { version: 99 } as never);
    try {
      const conv = await createConv(owner, orgId, agentId);
      await freshDevice(conv);
      const r = await call(
        conv,
        "Write",
        { file_path: "/etc/capybara-unverified/note.txt", content: "x" },
        1,
      );
      expect(r.payload.isError).toBe(true);
      expect(r.payload.content).toBe(PERMISSION_SUPPORT_UNVERIFIED_TEXT);
      expect(await asksOf(conv)).toEqual([]);
    } finally {
      await setFakeSandboxPermissionSupport(root, null);
    }
  });

  it("a device program that cannot enforce the org project reach refuses device work, nothing runs", async () => {
    // the connection reports the owner's machine reach and no reach enforcement, under an org
    // ceiling narrower than that: the program must be updated before device work
    await setFakeSandboxPermissionSupport(root, {
      ...FAKE_PERMISSION_SUPPORT,
      projectReach: { owner: "machine", enforces: false },
    });
    onTestFinished(() => setFakeSandboxPermissionSupport(root, null));
    const settings = await db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("orgs")
      .set({
        settings: JSON.stringify({
          ...(settings.settings as Record<string, unknown>),
          projectReach: "workspace",
        }),
      })
      .where("id", "=", orgId)
      .execute();
    onTestFinished(async () => {
      await db
        .updateTable("orgs")
        .set({ settings: JSON.stringify(settings.settings ?? {}) })
        .where("id", "=", orgId)
        .execute();
    });
    const conv = await createConv(owner, orgId, agentId);
    await freshDevice(conv);
    const execs = async () => (await readFakeSandboxOps(root)).filter((o) => o[0] === "exec");
    const before = (await execs()).length;
    const r = await call(conv, "Bash", { command: "echo reach", description: "Echo" }, 1);
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toBe(
      admissionUnavailableText({ kind: "device-update", projectReach: "workspace" }),
    );
    expect(await asksOf(conv)).toEqual([]);
    expect((await execs()).length).toBe(before);
  });

  it("a device that cannot run scoped work refuses an outside Write with its cause, no ask", async () => {
    const cause = { kind: "provider-outdated" as const, plugin: "device-fake", version: "0.0.1" };
    const authority = k.app.get(SandboxOperationAuthority);
    const real = authority.previewCall.bind(authority);
    const preview = vi.spyOn(authority, "previewCall").mockImplementation(async (...args) => ({
      ...(await real(...args)),
      availability: { state: "unsupported", reason: "outdated", cause },
    }));
    try {
      const conv = await createConv(owner, orgId, agentId);
      await freshDevice(conv);
      const r = await call(
        conv,
        "Write",
        { file_path: "/etc/capybara-outdated/note.txt", content: "x" },
        1,
      );
      expect(r.payload.isError).toBe(true);
      expect(r.payload.content).toBe(admissionUnavailableText(cause));
      expect(await asksOf(conv)).toEqual([]);
    } finally {
      preview.mockRestore();
    }
  });
});
