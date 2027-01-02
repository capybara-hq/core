import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AutomationStore } from "../../src/automations/store.js";
import { BACKGROUND_POLL_JOB, BackgroundTaskPollJob } from "../../src/background/poll.job.js";
import { AnonymousGuests } from "../../src/channels/threads.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DeviceProjectsService } from "../../src/devices/device-projects.service.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { ApiError } from "../../src/errors.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { MentionableConnectorsService } from "../../src/tools/mentionable-connectors.js";
import { createFakeSandbox } from "../fixtures/plugins/device-fake/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernelUnscheduled,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * Conversations bound to devices (spec 2026-11-07-environments-design §4.1 items 1-3, §4.2
 * items 8, 9, 12): bound at create (or on the first sandbox call when unbound), sub-agents in the
 * root's device, sessions of one device sharing its files, and only the owner's
 * devices usable; and bound to one of the device's projects at create (project root design
 * §4.3). One kernel (api + worker), model-fake and the fake sandbox.
 */

const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let root: string;
let ownerId: string;
let owner: Req;
let orgId: string;
let agentId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  root = await mkdtemp(join(tmpdir(), "cap-device-bind-"));
  // the test drives the background poll itself (`pollOnce`): the worker's own tick (epoch-aligned,
  // so at every full hour whatever the period) would finish a task between a step and the poll
  // that should see it
  k = await startKernelUnscheduled(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root } },
      },
    ),
    [BACKGROUND_POLL_JOB],
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the sandbox.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: builtinsOff("Bash", "Read", "Write", "Agent"),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

const conversations = () => `/api/v1/orgs/${orgId}/conversations`;

/** A new member of the org with a session. */
async function member(): Promise<{ id: string; req: Req }> {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const id = (await accountsFor(db).createLocal({ login, password: PW, displayName: login })).id;
  await testMembers(db).add(orgId, id, "member", ownerId);
  return { id, req: await session(k, login) };
}

/** A conversation of `req` with the coder agent (optionally in `deviceId`); its view. */
async function newConversation(
  req: Req,
  deviceId?: string,
  devicePolicy?: "none",
): Promise<{ id: string; deviceId: string | null }> {
  const res = await req({
    method: "POST",
    url: conversations(),
    payload: { agentId, devicePolicy, ...(deviceId !== undefined && { deviceId }) },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { conversation: { id: string; deviceId: string | null } }).conversation;
}

async function newDevice(req: Req, name: string): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/devices`,
    payload: { name },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { device: { id: string } }).device.id;
}

async function boundTo(convId: string): Promise<string | null> {
  const r = await db
    .selectFrom("conversations")
    .select("device_id")
    .where("id", "=", convId)
    .executeTakeFirstOrThrow();
  return r.device_id;
}

async function defaultOf(accountId: string): Promise<string | undefined> {
  const r = await db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .where("owner_account_id", "=", accountId)
    .where("is_default", "=", true)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return r?.id;
}

type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>;

/** Has the model call `key` with `input` (the conversation's `n`th run); returns its result. */
async function call(
  req: Req,
  convId: string,
  key: string,
  input: unknown,
  n: number,
): Promise<ToolResult["payload"]> {
  await postMessage(req, orgId, convId, `tool:${key}:${JSON.stringify(input)}`);
  await waitForTerminal(db, convId, n, 30_000);
  const results = (await eventsOf(db, convId)).filter(
    (e): e is ToolResult => e.type === "tool_result",
  );
  const last = results.at(-1);
  if (!last) throw new Error("no tool result");
  return last.payload;
}

const text = (p: ToolResult["payload"]): string =>
  typeof p.content === "string" ? p.content : JSON.stringify(p.content);

// Each test drives one to three agent runs end to end (queue, model, sandbox) and waits for them
// with 30 s conditions; the 5 s default test timeout cut those waits short on a loaded machine.
describe("conversations bound to devices", () => {
  it("explicit none prevents provisioning and dispatch", async () => {
    const m = await member();
    const conv = await newConversation(m.req, undefined, "none");
    expect(conv).toMatchObject({ deviceId: null, devicePolicy: "none" });
    expect(await defaultOf(m.id)).toBeUndefined();
    const denied = await call(m.req, conv.id, "Bash", { description: "Read", command: "pwd" }, 1);
    expect(denied).toMatchObject({
      isError: true,
      deviceRefusal: { reason: "device_policy_none", action: "start_new_chat_with_device" },
    });
    expect(await defaultOf(m.id)).toBeUndefined();
    const platform = await call(
      m.req,
      conv.id,
      "Platform",
      { action: "call", operation: "devices.list", params: {} },
      2,
    );
    expect(platform.deviceRefusal).toEqual({
      reason: "device_policy_none",
      action: "start_new_chat_with_device",
    });
    expect(await defaultOf(m.id)).toBeUndefined();
    expect(await boundTo(conv.id)).toBeNull();
  });

  it("keeps none follow-ups out of offline send windows and device dispatch", async () => {
    const m = await member();
    const ordinary = await newConversation(m.req);
    expect(ordinary.deviceId).toBeTruthy();
    expect(await defaultOf(m.id)).toBe(ordinary.deviceId);
    const relay = k.app.get(DialInRelay);
    const online = vi.spyOn(relay, "online").mockResolvedValue(false);
    const request = vi.spyOn(relay, "request");
    const notify = vi.spyOn(relay, "notify");
    try {
      const conv = await newConversation(m.req, undefined, "none");
      await postMessage(m.req, orgId, conv.id, "hello");
      await waitForTerminal(db, conv.id, 1, 30_000);
      const denied = await call(m.req, conv.id, "Bash", { description: "Read", command: "pwd" }, 2);
      expect(denied.deviceRefusal?.reason).toBe("device_policy_none");
      const detail = await m.req({ method: "GET", url: `${conversations()}/${conv.id}` });
      expect(detail.statusCode, detail.body).toBe(200);
      const view = detail.json().conversation;
      expect(view).toMatchObject({ devicePolicy: "none", deviceId: null });
      expect(view.localSendWaits).toBeUndefined();
      expect(view.localSendResuming).toBeUndefined();
      expect(
        await db
          .selectFrom("local_send_windows")
          .select("message_id")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conv.id)
          .execute(),
      ).toEqual([]);
      expect(online).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    } finally {
      online.mockRestore();
      request.mockRestore();
      notify.mockRestore();
    }
  });

  it("returns structured refusals before automation dispatch, even before a confirmation card", async () => {
    const m = await member();
    const conv = await newConversation(m.req, undefined, "none");
    const result = await call(
      m.req,
      conv.id,
      "Platform",
      { action: "call", operation: "automations.run", params: { automationId: randomUUID() } },
      1,
    );
    expect(result.deviceRefusal).toEqual({
      reason: "device_policy_none",
      action: "start_new_chat_with_device",
    });
    expect(await defaultOf(m.id)).toBeUndefined();
  });

  it("rejects legacy device writes to none and preserves the original selected identity across clear", async () => {
    const m = await member();
    const original = await newDevice(m.req, "Chosen");
    const other = await newDevice(m.req, "Other");
    const none = await newConversation(m.req, undefined, "none");
    const selected = await newConversation(m.req, original);
    const bind = (id: string, device_id: string | null) =>
      db.updateTable("conversations").set({ device_id }).where("id", "=", id).execute();
    await expect(bind(none.id, other)).rejects.toMatchObject({ code: "23514" });
    await bind(selected.id, null);
    await expect(bind(selected.id, other)).rejects.toMatchObject({ code: "23514" });
    await bind(selected.id, original);
    await expect(bind(selected.id, other)).rejects.toMatchObject({ code: "23514" });
    expect(await boundTo(selected.id)).toBe(original);
    const legacy = await newConversation(m.req);
    await bind(legacy.id, other);
    expect(await boundTo(legacy.id)).toBe(other);
  });

  it("a new conversation is bound to the owner's default device", async () => {
    const m = await member();
    const conv = await newConversation(m.req);
    expect(conv).toMatchObject({ devicePolicy: "auto" });
    expect(conv.deviceId).not.toBeNull();
    expect(conv.deviceId).toBe(await defaultOf(m.id));
    // a chosen device of the person's own
    const mine = await newDevice(m.req, "Repo");
    expect((await newConversation(m.req, mine)).deviceId).toBe(mine);
  });

  it("an older writer can clear the selected binding without enabling fallback", async () => {
    const m = await member();
    const conv = await newConversation(m.req, await newDevice(m.req, "Repo"));
    expect(conv).toMatchObject({ devicePolicy: "selected" });
    await db
      .updateTable("conversations")
      .set({ device_id: null })
      .where("id", "=", conv.id)
      .execute();
    await expect(
      withOrgScope(orgId, () => k.app.get(ConversationDevices).forTool(orgId, conv.id)),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect(await boundTo(conv.id)).toBeNull();
    expect(await defaultOf(m.id)).toBeUndefined();
  });

  it("unbound conversation binds the owner's default on first sandbox call", async () => {
    const m = await member();
    const conv = await newConversation(m.req);
    // as if created before devices existed
    await db
      .updateTable("conversations")
      .set({ device_id: null })
      .where("id", "=", conv.id)
      .execute();
    const r = await call(
      m.req,
      conv.id,
      "Bash",
      { description: "Write", command: "echo hi > /workspace/u.txt" },
      1,
    );
    expect(r.isError, text(r)).toBe(false);
    expect(await boundTo(conv.id)).toBe(await defaultOf(m.id));
  });

  it("two conversations share one device's files", async () => {
    const m = await member();
    const env = await newDevice(m.req, "Shared");
    const a = await newConversation(m.req, env);
    const b = await newConversation(m.req, env);
    const w = await call(
      m.req,
      a.id,
      "Bash",
      { description: "Write", command: "echo from-a > /workspace/x" },
      1,
    );
    expect(w.isError, text(w)).toBe(false);
    const r = await call(m.req, b.id, "Read", { file_path: "/workspace/x" }, 1);
    expect(r.isError, text(r)).toBe(false);
    expect(text(r)).toContain("from-a");
    // a conversation in another device of the same person does not see it
    const c = await newConversation(m.req);
    const other = await call(m.req, c.id, "Read", { file_path: "/workspace/x" }, 1);
    expect(other.isError).toBe(true);
  });

  it("two first sandbox calls racing on an unbound conversation bind one device", async () => {
    const m = await member();
    const conv = await newConversation(m.req);
    const first = conv.deviceId as string;
    // as if created before devices existed, by a person without a default device yet
    await db
      .updateTable("conversations")
      .set({ device_id: null })
      .where("id", "=", conv.id)
      .execute();
    await db.deleteFrom("devices").where("id", "=", first).execute();
    expect(await defaultOf(m.id)).toBeUndefined();

    const envs = k.app.get(ConversationDevices);
    const [a, b] = await withOrgScope(orgId, () =>
      Promise.all([envs.forTool(orgId, conv.id), envs.forTool(orgId, conv.id)]),
    );
    expect(a).toBe(b);
    expect(await boundTo(conv.id)).toBe(a);
    expect(await defaultOf(m.id)).toBe(a);
    const live = await db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("owner_account_id", "=", m.id)
      .where("deleted_at", "is", null)
      .execute();
    expect(live.map((r) => r.id)).toEqual([a]);
  });

  it("sub-agent uses the root's device", async () => {
    const m = await member();
    const conv = await newConversation(m.req);
    await call(
      m.req,
      conv.id,
      "Bash",
      { description: "Write", command: "echo from-root > /workspace/root.txt" },
      1,
    );
    const childPrompt = `tool:Bash:${JSON.stringify({ description: "Read", command: "cat /workspace/root.txt" })}`;
    await call(
      m.req,
      conv.id,
      "Agent",
      { description: "Check", prompt: childPrompt, subagent_type: "general-purpose" },
      2,
    );
    const dispatched = (await eventsOf(db, conv.id)).find(
      (e) => e.type === "subagent_dispatched",
    ) as Extract<ConversationEvent, { type: "subagent_dispatched" }> | undefined;
    const child = dispatched?.payload.subagentId as string;
    expect(child).toBeTruthy();
    const childResult = (await waitFor(
      async () => (await eventsOf(db, child)).find((e) => e.type === "tool_result"),
      30_000,
      "the child's tool result",
    )) as ToolResult;
    expect(text(childResult.payload)).toContain("from-root");
    // the child itself stays unbound: it works in its root's device
    expect(await boundTo(child)).toBeNull();
    expect(await boundTo(conv.id)).toBe(await defaultOf(m.id));
  });

  it("create with another person's deviceId is not_found", async () => {
    const a = await member();
    const b = await member();
    const theirs = await newDevice(b.req, "Private");
    const before = await db.selectFrom("conversations").select("id").execute();
    for (const message of [undefined, { text: "hi", clientMessageId: randomUUID() }]) {
      const res = await a.req({
        method: "POST",
        url: conversations(),
        payload: { agentId, deviceId: theirs, ...(message !== undefined && { message }) },
      });
      expect(res.statusCode, res.body).toBe(404);
      expect((res.json() as { error: { code: string } }).error.code).toBe("device.not_found");
    }
    // nothing was created
    expect((await db.selectFrom("conversations").select("id").execute()).length).toBe(
      before.length,
    );
    // a deleted device of one's own is not_found too
    const gone = await newDevice(a.req, "Gone");
    const del = await a.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${gone}`,
    });
    expect(del.statusCode, del.body).toBe(202);
    const res = await a.req({
      method: "POST",
      url: conversations(),
      payload: { agentId, deviceId: gone },
    });
    expect(res.statusCode).toBe(404);
  });

  it("create with one's own device of another org is not_found", async () => {
    const m = await member();
    const otherOrg = await createOrgWithProviders(k, owner, `Other ${randomUUID().slice(0, 6)}`);
    await testMembers(db).add(otherOrg, m.id, "member", ownerId);
    const res = await m.req({
      method: "POST",
      url: `/api/v1/orgs/${otherOrg}/devices`,
      payload: { name: "Elsewhere" },
    });
    expect(res.statusCode, res.body).toBe(201);
    const elsewhere = (res.json() as { device: { id: string } }).device.id;
    const create = await m.req({
      method: "POST",
      url: conversations(),
      payload: { agentId, deviceId: elsewhere },
    });
    expect(create.statusCode, create.body).toBe(404);
    expect((create.json() as { error: { code: string } }).error.code).toBe("device.not_found");
  });

  it("a conversation whose device was deleted fails its sandbox tools", async () => {
    const m = await member();
    const env = await newDevice(m.req, "Doomed");
    const conv = await newConversation(m.req, env);
    const del = await m.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${env}`,
    });
    expect(del.statusCode, del.body).toBe(202);
    const r = await call(m.req, conv.id, "Bash", { description: "Try", command: "true" }, 1);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("device was deleted");
    // still bound to it: no silent switch to another device
    expect(await boundTo(conv.id)).toBe(env);
  });

  it("background task status follows the device instance", async () => {
    const m = await member();
    const env = await newDevice(m.req, "Tasks");
    const a = await newConversation(m.req, env);
    const b = await newConversation(m.req, env);
    const started = await call(
      m.req,
      a.id,
      "Bash",
      { description: "Wait", command: "sleep 60", run_in_background: true },
      1,
    );
    expect(started.isError, text(started)).toBe(false);
    const task = await db
      .selectFrom("background_tasks")
      .select(["id", "device_id", "sandbox_conversation_id", "sandbox_created_at", "status"])
      .where("conversation_id", "=", a.id)
      .executeTakeFirstOrThrow();
    expect(task.device_id).toBe(env);
    expect(task.sandbox_conversation_id).toBe(a.id);
    const instance = await db
      .selectFrom("device_instances")
      .select("created_at")
      .where("device_id", "=", env)
      .executeTakeFirstOrThrow();
    expect(new Date(task.sandbox_created_at as Date).getTime()).toBe(instance.created_at.getTime());
    // another conversation using the instance: the task keeps running
    const seen = await call(
      m.req,
      b.id,
      "Bash",
      { description: "Look", command: "ls /workspace/.capybara/tasks" },
      1,
    );
    expect(text(seen)).toContain(task.id);
    const poll = k.app.get(BackgroundTaskPollJob);
    expect(await poll.pollOnce()).toBe(0);
    // the device's instance is suspended: the task ends lost with it
    expect(
      await k.app.get(SandboxService).suspendIdle(new Date(Date.now() + 24 * 3600_000)),
    ).toBeGreaterThan(0);
    expect(await poll.pollOnce()).toBe(1);
    const after = await db
      .selectFrom("background_tasks")
      .select(["status", "lost_reason"])
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ status: "lost", lost_reason: "sandbox_suspended" });
  });

  it("a new IM thread uses the IM default only while it is the person's own and usable", async () => {
    const a = await member();
    const b = await member();
    const convs = k.app.get(ConversationsService);
    const createConversation = (im: boolean) =>
      withOrgScope(orgId, () =>
        convs.create(orgId, a.id, agentId, { im }, { source: im ? "channel_dm" : "web" }),
      );
    const imDefault = async (deviceId: string) =>
      db
        .insertInto("device_defaults")
        .values({ org_id: orgId, account_id: a.id, device_id: deviceId })
        .onConflict((oc) =>
          oc.columns(["org_id", "account_id"]).doUpdateSet({ device_id: deviceId }),
        )
        .execute();
    const chosen = await newDevice(a.req, "IM work");
    await imDefault(chosen);
    expect((await createConversation(true)).deviceId).toBe(chosen);
    // the web ignores the IM default
    expect((await createConversation(false)).deviceId).toBe(await defaultOf(a.id));
    // a row naming someone else's device (no DB guard) is never used
    await imDefault(await newDevice(b.req, "Not yours"));
    expect((await createConversation(true)).deviceId).toBe(await defaultOf(a.id));
    // nor a deleted one
    await imDefault(chosen);
    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", chosen)
      .execute();
    expect((await createConversation(true)).deviceId).toBe(await defaultOf(a.id));
  });

  it("anonymous IM conversation has no sandbox", async () => {
    const guest = await withOrgScope(orgId, () => k.app.get(AnonymousGuests).ensure(orgId));
    const convs = k.app.get(ConversationsService);
    const conv = await withOrgScope(orgId, () =>
      convs.create(orgId, guest, agentId, { im: true }, { source: "channel_dm" }),
    );
    expect(conv.deviceId).toBeNull();
    await withOrgScope(orgId, () =>
      convs.postUserMessage(orgId, conv.id, guest, {
        text: `tool:Bash:${JSON.stringify({ description: "Try", command: "true" })}`,
        clientMessageId: randomUUID(),
      }),
    );
    await waitForTerminal(db, conv.id, 1, 30_000);
    const r = (await eventsOf(db, conv.id)).find((e) => e.type === "tool_result") as ToolResult;
    expect(r.payload.isError).toBe(true);
    expect(text(r.payload)).toContain("anonymous IM senders");
    // the guest got no device
    expect(await defaultOf(guest)).toBeUndefined();
    expect(await boundTo(conv.id)).toBeNull();
  });
});

/** An in-process provider that serves projects (`list` / `scan`), unlike the fake sandbox. */
const PROJECTS_PROVIDER = "@projects-test";

/** A device of {@link PROJECTS_PROVIDER} owned by `accountId`, with `projects` stored for it. */
async function localDevice(
  accountId: string,
  opts: { projects?: { name: string; path: string }[] } = {},
): Promise<string> {
  const providers = k.app.get(DeviceProviders);
  if (!providers.forDevice(PROJECTS_PROVIDER))
    providers.register({
      plugin: PROJECTS_PROVIDER,
      version: "0.0.0",
      impl: {
        ...createFakeSandbox(join(root, "projects")),
        list: async () => ({ entries: [], truncated: false }),
        scan: async () => [],
      },
    });
  const id = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      provider: PROJECTS_PROVIDER,
      name: `box-${id.slice(0, 8)}`,
    })
    .execute();
  for (const p of opts.projects ?? []) {
    await db
      .insertInto("device_projects")
      .values({ device_id: id, name: p.name, path: p.path, created_by: accountId })
      .execute();
  }
  return id;
}

const CORE = { name: "core", path: "/Users/o/src/core" };
const PLUGINS = { name: "plugins", path: "/Users/o/src/plugins" };

/** The conversations `accountId` owns in the org (to show a refusal created nothing). */
async function countOf(accountId: string): Promise<number> {
  const row = await db
    .selectFrom("conversations")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function bindingOf(id: string) {
  return db
    .selectFrom("conversations")
    .select(["device_id", "project_name", "project_path"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

const createWith = (req: Req, payload: Record<string, unknown>) =>
  req({ method: "POST", url: conversations(), payload });

const firstMessage = () => ({ text: "hello", clientMessageId: randomUUID() });

/** Both create paths: empty, and with a first message. */
const BOTH = [undefined, "message"] as const;

/** The error code and message of a refused create. */
const errorOf = (res: { json(): unknown }) =>
  (res.json() as { error: { code: string; message: string } }).error;

describe("binding a conversation to a project", () => {
  it("stores the name and the path of the device's project (empty create and first send)", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE, PLUGINS] });
    const empty = await createWith(m.req, { agentId, deviceId: device, project: "core" });
    expect(empty.statusCode, empty.body).toBe(201);
    const emptyId = (empty.json() as { conversation: { id: string } }).conversation.id;
    expect(await bindingOf(emptyId)).toEqual({
      device_id: device,
      project_name: "core",
      project_path: CORE.path,
    });
    // the view carries the binding (the conversation header shows it)
    expect((empty.json() as { conversation: { project: unknown } }).conversation.project).toEqual(
      CORE,
    );
    const read = await m.req({ method: "GET", url: `${conversations()}/${emptyId}` });
    expect(read.statusCode, read.body).toBe(200);
    expect((read.json() as { conversation: { project: unknown } }).conversation.project).toEqual(
      CORE,
    );

    const sent = await createWith(m.req, {
      agentId,
      deviceId: device,
      project: "plugins",
      message: firstMessage(),
    });
    expect(sent.statusCode, sent.body).toBe(201);
    const sentId = (sent.json() as { conversation: { id: string } }).conversation.id;
    expect((sent.json() as { conversation: { project: unknown } }).conversation.project).toEqual(
      PLUGINS,
    );
    expect(await bindingOf(sentId)).toEqual({
      device_id: device,
      project_name: "plugins",
      project_path: PLUGINS.path,
    });
  });

  it("a retried first send returns the existing conversation and its binding unchanged", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE, PLUGINS] });
    const message = firstMessage();
    const first = await createWith(m.req, { agentId, deviceId: device, project: "core", message });
    expect(first.statusCode, first.body).toBe(201);
    const id = (first.json() as { conversation: { id: string } }).conversation.id;
    // An identical retry keeps the original path. Changing the requested project conflicts.
    await db
      .updateTable("device_projects")
      .set({ path: "/Users/o/elsewhere" })
      .where("device_id", "=", device)
      .where("name", "=", "core")
      .execute();
    const conflict = await createWith(m.req, {
      agentId,
      deviceId: device,
      project: "plugins",
      message,
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    const retry = await createWith(m.req, { agentId, deviceId: device, project: "core", message });
    expect(retry.statusCode, retry.body).toBe(200);
    expect((retry.json() as { conversation: { id: string } }).conversation.id).toBe(id);
    expect(await bindingOf(id)).toEqual({
      device_id: device,
      project_name: "core",
      project_path: CORE.path,
    });
    expect(await countOf(m.id)).toBe(1);
  });

  it("a concurrent first send refused its binding answers the conversation the first created", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    const convs = k.app.get(ConversationsService);
    const projects = k.app.get(DeviceProjectsService);
    const message = { text: "hello", clientMessageId: randomUUID() };
    const send = () =>
      withOrgScope(orgId, () =>
        convs.createWithMessage(
          orgId,
          m.id,
          agentId,
          message,
          { deviceId: device, project: "core" },
          { source: "web" },
        ),
      );
    const original = projects.resolveForBinding.bind(projects);
    let first: Awaited<ReturnType<typeof send>> | undefined;
    // The second send passes its retry check, then the first send commits while the second
    // resolves its binding, and the second's binding is refused (the project just went away).
    projects.resolveForBinding = async () => {
      projects.resolveForBinding = original;
      first = await send();
      throw new ApiError("device.project_not_found", "gone");
    };
    let second: Awaited<ReturnType<typeof send>>;
    try {
      second = await send();
    } finally {
      projects.resolveForBinding = original;
    }
    expect(first?.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.conversation.id).toBe(first?.conversation.id);
    expect(await countOf(m.id)).toBe(1);
  });

  it("the view carries the latest project_root state, however long the log after it", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    const res = await createWith(m.req, { agentId, deviceId: device, project: "core" });
    expect(res.statusCode, res.body).toBe(201);
    const view = (res.json() as { conversation: { id: string; projectState: unknown } })
      .conversation;
    // before the first run start: no snapshot yet
    expect(view.projectState).toBeNull();
    const read = async () => {
      const r = await m.req({ method: "GET", url: `${conversations()}/${view.id}` });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as { conversation: { projectState: unknown } }).conversation.projectState;
    };
    const log = k.app.get(EventLog);
    const snapshot = (payload: Record<string, unknown>) =>
      withOrgScope(orgId, () =>
        log.append(view.id, [
          {
            type: "project_root",
            payload: { project: "core", root: CORE.path, skills: [], ...payload },
          },
        ] as never),
      );
    await snapshot({ agentsMd: "# Core" });
    // many events after the snapshot: the state does not depend on a window of the log
    for (let i = 0; i < 5; i++) {
      await withOrgScope(orgId, () =>
        log.append(view.id, [
          {
            type: "user_message",
            payload: { content: [{ type: "text", text: `m${i}` }], authorAccountId: m.id },
          },
        ] as never),
      );
    }
    expect(await read()).toEqual({ loaded: true, agentsMd: true });
    await snapshot({});
    expect(await read()).toEqual({ loaded: true, agentsMd: false });
    await snapshot({ unavailable: { reason: "gone", message: "The project's root is gone." } });
    expect(await read()).toEqual({ unavailable: "gone" });
    // a rename answers with the same state
    const renamed = await m.req({
      method: "PATCH",
      url: `${conversations()}/${view.id}`,
      payload: { title: "Renamed" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(
      (renamed.json() as { conversation: { projectState: unknown } }).conversation.projectState,
    ).toEqual({ unavailable: "gone" });
  });

  it("a conversation without a project stays in free mode", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    for (const message of BOTH) {
      const res = await createWith(m.req, {
        agentId,
        deviceId: device,
        ...(message !== undefined && { message: firstMessage() }),
      });
      expect(res.statusCode, res.body).toBe(201);
      const id = (res.json() as { conversation: { id: string } }).conversation.id;
      expect(
        (res.json() as { conversation: { project: unknown } }).conversation.project,
      ).toBeNull();
      expect(await bindingOf(id)).toEqual({
        device_id: device,
        project_name: null,
        project_path: null,
      });
    }
  });

  it("refuses a name the device does not have, and creates nothing", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    for (const message of BOTH) {
      const res = await createWith(m.req, {
        agentId,
        deviceId: device,
        project: "website",
        ...(message !== undefined && { message: firstMessage() }),
      });
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res).code).toBe("device.project_not_found");
      expect(errorOf(res).message).toContain('"website"');
    }
    expect(await countOf(m.id)).toBe(0);
  });

  it("refuses a project a later reported home puts above the home, and creates nothing", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [{ name: "srv", path: "/srv" }] });
    // the device's provider reports a home under the stored path after it was added
    await db
      .updateTable("devices")
      .set({
        report: JSON.stringify({
          revision: "r1",
          description: { en: "A test device." },
          home: "/srv/me",
          limits: [],
          reset: false,
        }),
      })
      .where("id", "=", device)
      .execute();
    for (const message of BOTH) {
      const res = await createWith(m.req, {
        agentId,
        deviceId: device,
        project: "srv",
        ...(message !== undefined && { message: firstMessage() }),
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(errorOf(res).code).toBe("device.project_path_too_broad");
    }
    expect(await countOf(m.id)).toBe(0);
  });

  it("refuses a device that offers no projects, and creates nothing", async () => {
    const m = await member();
    // no deviceId: the default device, a cloud device on the fake sandbox (no list / scan)
    const cloud = await createWith(m.req, { agentId, project: "core" });
    expect(cloud.statusCode, cloud.body).toBe(409);
    expect(errorOf(cloud).code).toBe("device.projects_unsupported");
    expect(await countOf(m.id)).toBe(0);
  });

  it("only the device's owner may bind one of its projects", async () => {
    const a = await member();
    const b = await member();
    const theirs = await localDevice(b.id, { projects: [CORE] });
    for (const message of BOTH) {
      const res = await createWith(a.req, {
        agentId,
        deviceId: theirs,
        project: "core",
        ...(message !== undefined && { message: firstMessage() }),
      });
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res).code).toBe("device.not_found");
    }
    expect(await countOf(a.id)).toBe(0);
  });

  it("refuses a malformed project name at the route", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    const res = await createWith(m.req, { agentId, deviceId: device, project: "a/b" });
    expect(res.statusCode, res.body).toBe(400);
    expect(await countOf(m.id)).toBe(0);
  });
});

describe("project skills before a conversation's first run (design 2026-11-28)", () => {
  const SNAPSHOT = {
    project: "core",
    root: CORE.path,
    skills: [{ name: "fix-issue", description: "Fix an issue.", digest: "b".repeat(64) }],
  };

  /** A conversation of `accountId` bound to `device`'s `core`, its log holding `payload`. */
  async function earlier(accountId: string, device: string, payload: unknown): Promise<string> {
    const id = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id,
        org_id: orgId,
        agent_id: agentId,
        account_id: accountId,
        device_id: device,
        project_name: CORE.name,
        project_path: CORE.path,
        source: "web",
      })
      .execute();
    await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(id, [{ type: "project_root", payload: payload as never }]),
    );
    return id;
  }

  const listed = async (req: Req, query: string) => {
    const res = await req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}/invocable-skills?${query}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { skills: { name: string; source: string }[] }).skills
      .filter((s) => s.source === "project")
      .map((s) => s.name);
  };

  it("the new conversation's menu lists the picked project's last known skills, the caller's only", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    const pick = `deviceId=${device}&project=core`;
    // nothing known yet
    expect(await listed(m.req, pick)).toEqual([]);
    await earlier(m.id, device, SNAPSHOT);
    expect(await listed(m.req, pick)).toEqual(["project:fix-issue"]);
    // a project the device does not have, or no pick at all: none
    expect(await listed(m.req, `deviceId=${device}&project=plugins`)).toEqual([]);
    expect(await listed(m.req, "")).toEqual([]);
    // another person naming the same device and project learns nothing of it
    const other = await member();
    expect(await listed(other.req, pick)).toEqual([]);
  });

  it("rejects a stale project skill binding instead of listing the replacement", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    await earlier(m.id, device, SNAPSHOT);
    const pin = createHash("sha256")
      .update(JSON.stringify([device, "core", CORE.path]))
      .digest("hex");
    const query = `deviceId=${device}&project=core&projectBinding=${pin}`;
    expect(await listed(m.req, query)).toEqual(["project:fix-issue"]);
    await db
      .updateTable("device_projects")
      .set({ path: `${CORE.path}-new` })
      .where("device_id", "=", device)
      .execute();
    const result = await m.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}/invocable-skills?${query}`,
    });
    expect(result.statusCode, result.body).toBe(409);
  });

  it("a newer unavailable snapshot is skipped for the last usable one", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    await earlier(m.id, device, SNAPSHOT);
    await earlier(m.id, device, {
      project: "core",
      root: CORE.path,
      skills: [],
      unavailable: { reason: "gone", message: "The project's root no longer exists." },
    });
    expect(await listed(m.req, `deviceId=${device}&project=core`)).toEqual(["project:fix-issue"]);
  });

  it("a bound conversation whose runs recorded no project_root lists the last known skills", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    await earlier(m.id, device, SNAPSHOT);
    const res = await m.req({
      method: "POST",
      url: conversations(),
      payload: { agentId, deviceId: device, project: "core" },
    });
    expect(res.statusCode, res.body).toBe(201);
    const conv = (res.json() as { conversation: { id: string } }).conversation.id;
    expect(await listed(m.req, `conversationId=${conv}`)).toEqual(["project:fix-issue"]);
    // its own snapshot wins once a run recorded one, even an unavailable one
    await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "project_root",
          payload: {
            project: "core",
            root: CORE.path,
            skills: [],
            unavailable: { reason: "gone", message: "The project's root no longer exists." },
          },
        },
      ]),
    );
    expect(await listed(m.req, `conversationId=${conv}`)).toEqual([]);
  });

  it("a first message /project:<name> is the stub of the last known snapshot; with none it is refused", async () => {
    const m = await member();
    const device = await localDevice(m.id, { projects: [CORE] });
    const send = () =>
      withOrgScope(orgId, () =>
        k.app
          .get(ConversationsService)
          .createWithMessage(
            orgId,
            m.id,
            agentId,
            { text: "1063", clientMessageId: randomUUID(), skill: { name: "project:fix-issue" } },
            { deviceId: device, project: "core" },
            { source: "web" },
          ),
      );
    await expect(send()).rejects.toMatchObject({
      code: "skill.not_invocable",
      details: [{ reason: "not_found" }],
    });
    expect(await countOf(m.id)).toBe(0);
    await earlier(m.id, device, SNAPSHOT);
    const before = await countOf(m.id);
    const created = await send();
    expect(await countOf(m.id)).toBe(before + 1);
    const message = created.events.find((e) => e.type === "user_message");
    if (message?.type !== "user_message") throw new Error("no user_message");
    expect(message.payload.skill).toMatchObject({ name: "project:fix-issue", source: "project" });
    const text = message.payload.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(text).toContain('call Skill with the name "project:fix-issue"');
    expect(text).toContain(`${CORE.path}/.agents/skills/fix-issue`);
    expect(text).toContain(`last recorded for this project has the digest ${"b".repeat(64)}`);
    expect(text.endsWith("\n\n1063")).toBe(true);
  });
});

it("checks placement on first-send retries with and without stored hashes", async () => {
  const m = await member();
  const deviceId = await newDevice(m.req, "Choice");
  for (const pick of [{}, { deviceId }, { devicePolicy: "none" }]) {
    const payload = { agentId, message: firstMessage(), ...pick };
    const created = await createWith(m.req, payload);
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json().conversation;
    for (const legacy of [false, true]) {
      if (legacy)
        await db
          .updateTable("conversations")
          .set({ create_request_hash: null })
          .where("id", "=", id)
          .execute();
      expect((await createWith(m.req, payload)).statusCode).toBe(200);
      for (const changed of [{ deviceId: randomUUID() }, { devicePolicy: "none" }, {}]) {
        if (JSON.stringify(changed) === JSON.stringify(pick)) continue;
        const r = await createWith(m.req, { agentId, message: payload.message, ...changed });
        const omitted = Object.keys(changed).length === 0;
        expect(r.statusCode, r.body).toBe(legacy && omitted ? 200 : 409);
      }
    }
  }
});

it("rejects a queued project skill before reading it in none", async () => {
  const m = await member();
  const conv = await newConversation(m.req, undefined, "none");
  await expect(
    withOrgScope(orgId, () =>
      k.app.get(ConversationsService).prepareQueuedSkill(orgId, conv as never, m.id, {
        text: "fix",
        skill: { name: "project:fix" },
      }),
    ),
  ).rejects.toMatchObject({ details: [expect.objectContaining({ reason: "device_policy_none" })] });
});

it("blocks bound task edits, grants and automatic acceptance before approval", async () => {
  const m = await member();
  const conv = await newConversation(m.req, undefined, "none");
  const deviceId = await newDevice(m.req, "Bound");
  const t = await new AutomationStore().insertTask(db, {
    id: randomUUID(),
    orgId,
    accountId: m.id,
    agentId,
    name: "Bound",
    prompt: "Unchanged",
    trigger: { kind: "cron", expr: "0 9 * * *", timeZone: "UTC" },
    mode: "new",
    conversationId: null,
    chat: null,
    model: null,
    effort: null,
    deviceId,
    status: "active",
    nextRunAt: new Date(Date.now() + 86400000),
    jitterSeconds: 0,
    expiresAt: null,
  });
  const calls = [
    { key: "AutomationUpdate", input: { id: t.id, prompt: "Changed", approvedTools: ["Bash"] } },
    {
      key: "Platform",
      input: {
        action: "call",
        operation: "automations.grants-add",
        params: { automationId: t.id, grants: [{ toolKey: "Bash" }] },
      },
    },
    {
      key: "Platform",
      input: {
        action: "call",
        operation: "automations.acceptance-set",
        params: { rules: [{ source: "events", mode: "auto" }] },
      },
    },
  ];
  for (const [i, c] of calls.entries()) {
    const result = await call(m.req, conv.id, c.key, c.input, i + 1);
    expect(result.deviceRefusal).toEqual({
      reason: "device_policy_none",
      action: "start_new_chat_with_device",
    });
  }
  expect((await eventsOf(db, conv.id)).filter((e) => e.type === "approval_requested")).toEqual([]);
  expect(await new AutomationStore().listGrants(db, t.id)).toEqual([]);
  expect((await new AutomationStore().getTask(db, orgId, t.id))?.prompt).toBe("Unchanged");
});

it("replays an implicit first send after migration selects the default computer", async () => {
  const m = await member();
  const payload = { agentId, message: firstMessage() };
  const created = await createWith(m.req, payload);
  expect(created.statusCode, created.body).toBe(201);
  const { id, deviceId } = created.json().conversation;
  expect(deviceId).toBeTruthy();
  expect(deviceId).toBe(await defaultOf(m.id));
  await waitForTerminal(db, id, 1, 30_000);
  const migration = await readFile(
    new URL("../../src/migrations/0329_conversation_device_policy.sql", import.meta.url),
    "utf8",
  );
  await db.transaction().execute(async (t) => {
    await sql`SET LOCAL search_path TO capybara, public`.execute(t);
    await sql`ALTER TABLE conversations ALTER COLUMN device_policy DROP NOT NULL`.execute(t);
    await sql`UPDATE conversations SET device_policy=NULL, create_request_hash=NULL WHERE id=${id}`.execute(
      t,
    );
    await sql.raw(migration).execute(t);
  });
  expect(
    await db
      .selectFrom("conversations")
      .select(["device_policy", "device_id"])
      .where("id", "=", id)
      .executeTakeFirst(),
  ).toEqual({ device_policy: "selected", device_id: deviceId });
  for (const changed of [
    { devicePolicy: "none" },
    { devicePolicy: "auto" },
    { deviceId: randomUUID() },
    { project: "other" },
  ]) {
    const r = await createWith(m.req, { ...payload, ...changed });
    expect.soft(r.statusCode, r.body).toBe(409);
  }
  for (const same of [payload, { ...payload, deviceId }]) {
    const r = await createWith(m.req, same);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().conversation.id).toBe(id);
  }
});

it("carries none into connector discovery before first-send creation", async () => {
  const m = await member();
  const spy = vi.spyOn(k.app.get(MentionableConnectorsService), "resolveForMessage");
  try {
    await createWith(m.req, {
      agentId,
      devicePolicy: "none",
      message: {
        ...firstMessage(),
        text: "\ufffc hello",
        tokens: [{ type: "connector", connectorId: randomUUID() }],
      },
    });
    expect(spy.mock.calls[0]?.[2]).toMatchObject({ noComputer: true });
  } finally {
    spy.mockRestore();
  }
});

it("denies an automatic directed default before the admin approval card", async () => {
  const conv = await newConversation(owner, undefined, "none");
  const result = await call(
    owner,
    conv.id,
    "Platform",
    {
      action: "call",
      operation: "org-settings.update",
      params: { automations: { directedDefault: "auto" }, locale: "zh" },
    },
    1,
  );
  expect(result.deviceRefusal).toEqual({
    reason: "device_policy_none",
    action: "start_new_chat_with_device",
  });
  expect((await eventsOf(db, conv.id)).filter((e) => e.type === "approval_requested")).toEqual([]);
});

it("checks the directed default under the org lock without partially applying a patch", async () => {
  const conv = await newConversation(owner, undefined, "none");
  const op = k.app.get(PlatformOperations).get("org-settings.update");
  if (!op) throw new Error("Missing org-settings.update");
  const update = (patch: unknown) =>
    withOrgScope(orgId, () =>
      op.run(op.input.parse(patch), {
        orgId,
        actorAccountId: ownerId,
        agentId,
        conversationId: conv.id,
        runId: randomUUID(),
        signal: new AbortController().signal,
      }),
    );
  for (const directedDefault of ["off", "confirm"]) {
    await expect(update({ automations: { directedDefault }, locale: "en" })).resolves.toMatchObject(
      { settings: { automations: { directedDefault }, locale: "en" } },
    );
  }
  await expect(
    update({ automations: { directedDefault: "auto" }, locale: "zh" }),
  ).rejects.toMatchObject({ details: [expect.objectContaining({ reason: "device_policy_none" })] });
  await expect(update({ toolSearch: "off" })).resolves.toMatchObject({
    settings: { locale: "en", automations: { directedDefault: "confirm" } },
  });
  const web = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/settings`,
    payload: { automations: { directedDefault: "auto" } },
  });
  expect(web.statusCode, web.body).toBe(200);
});
