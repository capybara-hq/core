import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SANDBOX_ROOTS } from "@capybara-hq/plugin-sdk";
import {
  fakeDm as dm,
  type FakeChannelServer,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ConversationEvent,
  type EventPayload,
  PermissionContextV2Schema,
} from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { RunSteps } from "../../src/runtime/run-steps.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { type Answer, EnvelopeMachine, type KernelReq } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createAgent,
  createOrgWithProviders,
  enableExtensions,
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
 * Permission activation, gate on end to end (W6 Task Q, B-20 and the cross-path smoke test): the
 * kernel as production starts it (no activation override) records a v2 permission context before
 * every agent request and answers, on each path a run reaches a device by: an anonymous IM guest
 * (no device), a member's local device whose machine speaks the fake provider protocol over the real gateway
 * route, and a member's cloud device on the device-fake provider through the managed operation
 * route.
 */

const CHAN_MINI = fileURLToPath(new URL("../fixtures/plugins/chan-mini/index.ts", import.meta.url));
const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let im: FakeChannelServer;
let sandboxRoot: string;
let owner: Req;
let ownerId: string;
let orgId: string;
let chatAgentId: string;
let bashAgentId: string;
const machines: EnvelopeMachine[] = [];
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
/** The local and cloud conversations of the scenarios below (their follow-ups continue them). */
let localConv: { conv: string; req: Req; deviceId: string } | undefined;
let cloudConv: { conv: string; req: Req; deviceId: string } | undefined;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-activation-"));
  im = await startFakeChannelServer({ dedupeSends: false });
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        extensions: [MODEL_FAKE, CHAN_MINI, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        channels: { scanIntervalMs: 100, leaseTtlMs: 10_000 },
        devices: { dialIn: { reconnectGraceSeconds: 30, leaseTtlMs: 6000 } },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await enableExtensions(raw, orgId, "fake-dial-in");
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  // two device providers are loaded: device-fake stays the org's default
  await sql`UPDATE capybara.orgs SET settings = COALESCE(settings, '{}'::jsonb)
      || jsonb_build_object('deviceDefaultProvider', 'device-fake')
    WHERE id = ${orgId}`.execute(raw);
  chatAgentId = await createAgent(owner, orgId);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  bashAgentId = (res.json() as { agent: { id: string } }).agent.id;
});

afterAll(async () => {
  for (const m of machines.splice(0)) m.close();
  await k?.close();
  await im?.stop();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

type Of<T extends ConversationEvent["type"]> = ConversationEvent & {
  type: T;
  payload: EventPayload<T>;
};
const ofType = <T extends ConversationEvent["type"]>(events: ConversationEvent[], type: T) =>
  events.filter((e) => e.type === type) as Of<T>[];

/**
 * The recorded contexts of a finished conversation, checked against the activation invariant:
 * the run finished; every context is a schema-valid v2 snapshot; the first one precedes the first
 * agent request; and every agent request locates the latest context recorded before it. Returns
 * the contexts, the agent requests and the events.
 */
async function recorded(conv: string) {
  const ends = await waitForTerminal(db, conv, 1, 60_000);
  expect(ends.map((e) => e.type)).toEqual(ends.map(() => "run_finished"));
  const events = await eventsOf(db, conv);
  const contexts = ofType(events, "permission_context");
  // every agent request of the run (model_call logs agent-history requests only)
  const calls = ofType(events, "model_call");
  expect(contexts.length).toBeGreaterThan(0);
  expect(calls.length).toBeGreaterThan(0);
  for (const c of contexts) {
    expect(PermissionContextV2Schema.safeParse(c.payload).success, JSON.stringify(c.payload)).toBe(
      true,
    );
    expect(c.payload.version).toBe(2);
    expect(c.payload.rootConversationId).toBe(conv);
  }
  expect(contexts[0]?.seq ?? Infinity).toBeLessThan(calls[0]?.seq ?? 0);
  for (const call of calls) {
    const latest = contexts.filter((c) => c.seq < call.seq).at(-1);
    expect(latest, `a context before request ${call.seq}`).toBeDefined();
    expect(call.payload.request.permissionContext).toMatchObject({ version: 1 });
    expect(call.payload.request.permissionContext?.contextSeq).toBe(latest?.seq);
  }
  return { contexts, calls, events };
}

/** The text of the run's last assistant message. */
const replyOf = (events: ConversationEvent[]): string =>
  JSON.stringify(ofType(events, "assistant_message").at(-1)?.payload ?? null);

/** A new org member with a web session. */
async function member(login: string): Promise<{ id: string; req: Req }> {
  const id = (await accountsFor(db).createLocal({ login, password: PW, displayName: login })).id;
  await testMembers(db).add(orgId, id, "member", ownerId);
  return { id, req: await session(k, login) };
}

describe("the recorded permission context is on as production starts it", () => {
  it("the run steps carry the live recorder", () => {
    expect(k.app.get(RunSteps).deps.permissionContext).toBeDefined();
  });
});

describe("every path records a v2 permission context and replies", () => {
  it("an anonymous IM guest: no device, the context says so, and the bot replies", async () => {
    const en = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/chan-mini`,
      payload: { enabled: true },
    });
    expect(en.statusCode, en.body).toBe(200);
    const created = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/channels`,
      payload: {
        plugin: "chan-mini",
        name: "Bot",
        agentId: chatAgentId,
        config: { platformUrl: im.url, appId: "cli_1", appSecret: "app-secret-1234567" },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const connId = (created.json() as { channel: { id: string } }).channel.id;
    const policy = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/channels/${connId}`,
      payload: { unboundPolicy: "anonymous" },
    });
    expect(policy.statusCode, policy.body).toBe(200);
    await waitFor(async () => im.active(connId).length === 1, 20_000, "long connection");

    const before = im.sent.length;
    expect(im.push(connId, dm("guest-1", "guest", "echo:guest reply"))).toBe(1);
    const thread = await waitFor(
      async () =>
        (
          await sql<{ conversation_id: string; account_id: string | null }>`
            SELECT conversation_id, account_id FROM capybara.channel_threads
            WHERE connection_id = ${connId} AND chat_id = 'dm-guest'`.execute(raw)
        ).rows[0],
      20_000,
      "guest thread",
    );
    // a guest: no linked account
    expect(thread.account_id).toBeNull();
    const { contexts } = await recorded(thread.conversation_id);
    expect(contexts.at(-1)?.payload).toMatchObject({
      deviceId: null,
      scope: null,
      availability: { state: "unavailable", cause: "no-device" },
    });
    // the reply streams into the guest's chat: one message, then updates to the full text
    await waitFor(
      async () =>
        [...im.sent.slice(before), ...im.updated].some(
          (s) => s.target.chatId === "dm-guest" && s.message.text?.includes("guest reply"),
        ),
      20_000,
      "guest reply",
    );
  });

  it("a dial-in device: the command reaches the machine with its operation rules, the context is supported", async () => {
    const m = await member("local-member");
    const { deviceId, credential, machineId } = await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        const { id } = await k.app
          .get(DevicesService)
          .createDialIn(orgId, m.id, "fake-dial-in", "Box");
        const issued = await k.app.get(DialInMachines).issue({
          orgId,
          deviceId: id,
          accountId: m.id,
          name: "box",
          os: "linux",
          arch: "x64",
          programVersion: "0.1.0",
        });
        return { deviceId: id, credential: issued.credential, machineId: issued.machineId };
      }),
    );
    // the `fake-dial-in` machine: its provider relays every operation as `{ op, args }`
    const home = "/home/test";
    const workspace = `${home}/.capybara/workspace/${deviceId}`;
    const answer = (req: KernelReq): Answer => {
      switch (req.op) {
        case "create":
          return { roots: { ...DEFAULT_SANDBOX_ROOTS, workspace } };
        case "resume":
          return { state: "resumed" };
        case "list":
          return { entries: [], truncated: false };
        case "exec":
          return {
            exitCode: 0,
            stdout: "machine-ok\n",
            stderr: "",
            truncated: false,
            timedOut: false,
          };
        default:
          return null;
      }
    };
    const machine = new EnvelopeMachine(
      `ws://127.0.0.1:${k.port}/device/connect`,
      credential,
      answer,
      { hello: false },
    );
    machines.push(machine);
    await machine.opened;
    const epoch = randomUUID();
    machine.hello({
      home,
      consent: { epoch, revision: 1, outsideSandbox: false, hostServices: false },
    });
    await machine.ready;
    const targets = k.app.get(DeviceTargets);
    await waitFor(
      async () => {
        const row = await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirst();
        if ((row?.report as { home?: string } | null)?.home !== home) return null;
        return targets.transport(deviceId).catch(() => null);
      },
      20_000,
      "the machine's transport and home report",
    );

    const res = await m.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations`,
      payload: { agentId: bashAgentId, deviceId },
    });
    expect(res.statusCode, res.body).toBe(201);
    const conv = (res.json() as { conversation: { id: string } }).conversation.id;
    // Start on the higher profile so the next turn can switch back to Request approval.
    const grant = await m.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/devices/${deviceId}/delegations`,
      payload: {
        machineId,
        epoch,
        ceilingRevision: 1,
        expectedRevision: 0,
        conversationId: conv,
        kinds: [],
        expiresAt: Date.now() + 3600000,
      },
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const selected = await m.req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`,
      payload: { profile: "approve-for-me", expectedRevision: 0 },
    });
    expect(selected.statusCode, selected.body).toBe(200);
    const input = { description: "Say hi", command: "echo hi" };
    await postMessage(m.req, orgId, conv, `tool:Bash:${JSON.stringify(input)}`);
    const { contexts, events } = await recorded(conv);
    localConv = { conv, req: m.req, deviceId };

    // the command went to the machine as a scoped exec of this conversation
    const exec = machine.frames.find((f) => f.type === "req" && String(f.op) === "exec") as
      | KernelReq
      | undefined;
    expect(exec).toBeDefined();
    expect(exec?.args).not.toHaveProperty("scope");
    expect(exec?.args).toMatchObject({
      command: input.command,
      cwd: workspace,
      rules: { writeRoots: [workspace], privateHosts: [] },
    });
    expect(
      machine.frames.some(
        (f) => f.type === "req" && ["killAll", "killTagged"].includes(String(f.op)),
      ),
    ).toBe(false);
    const result = ofType(events, "tool_result").at(-1)?.payload;
    expect(result?.isError, JSON.stringify(result)).toBe(false);
    expect(result?.content).toContain("machine-ok");
    expect(replyOf(events)).toContain("machine-ok");
    // the request answering with the command's result runs under a supported context
    expect(contexts.at(-1)?.payload).toMatchObject({
      deviceId,
      rootConversationId: conv,
      effectiveProfile: "approve-for-me",
      availability: { state: "supported" },
      scope: { boundary: "operation", workingRoot: workspace },
    });
  });

  it("a cloud device on device-fake: the managed call runs, the context records its provider's boundary and is supported", async () => {
    const m = await member("cloud-member");
    const res = await m.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations`,
      payload: { agentId: bashAgentId },
    });
    expect(res.statusCode, res.body).toBe(201);
    const conv = (res.json() as { conversation: { id: string } }).conversation.id;
    const input = { description: "Say hi", command: "echo cloud-ok" };
    await postMessage(m.req, orgId, conv, `tool:Bash:${JSON.stringify(input)}`);
    const { contexts, events } = await recorded(conv);
    const device = await db
      .selectFrom("conversations")
      .innerJoin("devices", "devices.id", "conversations.device_id")
      .select(["devices.id", "devices.provider"])
      .where("conversations.id", "=", conv)
      .executeTakeFirstOrThrow();
    expect(device).toMatchObject({ provider: "device-fake" });
    cloudConv = { conv, req: m.req, deviceId: device.id };
    const result = ofType(events, "tool_result").at(-1)?.payload;
    expect(result?.isError, JSON.stringify(result)).toBe(false);
    expect(result?.content).toContain("cloud-ok");
    expect(replyOf(events)).toContain("cloud-ok");
    expect(contexts.at(-1)?.payload).toMatchObject({
      deviceId: device.id,
      availability: { state: "supported" },
      scope: { boundary: "instance" },
    });
  });
  it("a profile change on the dial-in device's conversation appends a new context before the next request", async () => {
    const c = localConv;
    if (!c) throw new Error("the dial-in scenario runs first");
    const before = ofType(await eventsOf(db, c.conv), "permission_context");
    const now = await c.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/${c.conv}/permissions`,
    });
    expect(now.statusCode, now.body).toBe(200);
    const body = now.json() as { revision?: number; permission?: { revision: number } };
    const res = await c.req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/conversations/${c.conv}/permissions`,
      payload: {
        profile: "request-approval",
        expectedRevision: body.revision ?? body.permission?.revision ?? 0,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    await postMessage(c.req, orgId, c.conv, "echo:after the change");
    await waitForTerminal(db, c.conv, 2, 60_000);
    const { contexts, calls, events } = await recorded(c.conv);
    // append-only: the earlier snapshots stay as they were, a new one follows them
    expect(contexts.slice(0, before.length).map((e) => e.payload)).toEqual(
      before.map((e) => e.payload),
    );
    const added = contexts.slice(before.length);
    expect(added).toHaveLength(1);
    expect(added[0]?.payload).toMatchObject({
      selectedProfile: "request-approval",
      effectiveProfile: "request-approval",
      deviceId: c.deviceId,
      availability: { state: "supported" },
      scope: { boundary: "operation" },
    });
    expect(calls.at(-1)?.payload.request.permissionContext?.contextSeq).toBe(added[0]?.seq);
    expect(replyOf(events)).toContain("after the change");
  });

  it("a cloud conversation's next request with nothing changed records no duplicate context", async () => {
    const c = cloudConv;
    if (!c) throw new Error("the cloud scenario runs first");
    const events = await eventsOf(db, c.conv);
    const contexts = ofType(events, "permission_context");
    const calls = ofType(events, "model_call");
    await postMessage(c.req, orgId, c.conv, "echo:again");
    await waitForTerminal(db, c.conv, 2, 60_000);
    const after = await recorded(c.conv);
    expect(after.contexts.map((e) => e.seq)).toEqual(contexts.map((e) => e.seq));
    expect(after.calls).toHaveLength(calls.length + 1);
    expect(after.calls.at(-1)?.payload.request.permissionContext?.contextSeq).toBe(
      contexts.at(-1)?.seq,
    );
    expect(replyOf(after.events)).toContain("again");
  });
});
