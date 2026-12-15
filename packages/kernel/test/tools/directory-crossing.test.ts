import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { EnvelopeMachine as FakeMachine, type KernelReq } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createConv,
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
 * The directory crossing at conversation scope on a device with an owner (device model
 * simplification design, §5.2 "Extra writable directory", §6.2): a `Write` outside the write roots
 * asks for its nearest git root; the person's approval makes that directory writable for the
 * conversation tree until withdrawn (a `conversation_device_directories` row, audited), so later calls of
 * the same conversation writing there are not asked, another conversation is, and a protected
 * path is refused instead of asked. Driven by model-fake and a `fake-dial-in` machine whose home
 * is `/home/ann` and which holds a repository at `/srv/app`.
 */
const origin = "https://cap.example";
const HOME = "/home/ann";
const REPO = "/srv/app";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let ownerId: string;
let orgId: string;
let wsUrl: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
const open: FakeMachine[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        http: { publicUrl: origin },
        devices: { dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 } },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
  await enableExtensions(raw, orgId, "fake-dial-in");
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  wsUrl = `ws://127.0.0.1:${k.port}/device/connect`;
});

afterEach(() => {
  for (const m of open.splice(0)) m.close();
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** The machine: a repository at {@link REPO}; files are new; writes succeed. */
function answer(deviceId: string, req: KernelReq) {
  const args = req.args as { path?: string };
  switch (req.op) {
    case "create":
      return {
        roots: { ...DEFAULT_SANDBOX_ROOTS, workspace: `${HOME}/.capybara/workspace/${deviceId}` },
      };
    case "resume":
      return { state: "resumed" };
    case "stat":
      return args.path === `${REPO}/.git` ? { size: 0, isDir: true } : null;
    case "writeFile":
      return null;
    case "exec":
      return { exitCode: 0, stdout: "made\n", stderr: "", truncated: false, timedOut: false };
    default:
      return null;
  }
}

interface Setup {
  accountId: string;
  req: Req;
  deviceId: string;
  agentId: string;
  conversationId: string;
  machine: FakeMachine;
  machineId: string;
  epoch: string;
}
let s: Setup;

async function setup(): Promise<Setup> {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  const req = await session(k, login);
  const device = await withOrgScope(orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const { id: deviceId } = await k.app
        .get(DevicesService)
        .createDialIn(orgId, accountId, "fake-dial-in", "Box");
      const issued = await k.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...issued };
    }),
  );
  const machine = new FakeMachine(
    wsUrl,
    device.credential,
    (frame) => answer(device.deviceId, frame),
    { hello: false },
  );
  open.push(machine);
  await machine.opened;
  const epoch = randomUUID();
  machine.hello({
    home: HOME,
    consent: { epoch, revision: 1, outsideSandbox: false, hostServices: false },
  });
  await machine.ready;
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(device.deviceId))) !== null,
    10_000,
    "lease held",
  );
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", device.deviceId)
          .executeTakeFirst()
      )?.report != null,
    10_000,
    "report stored",
  );
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([
          { kind: "builtin", name: "Write" },
          { kind: "builtin", name: "Bash" },
        ]),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const agentId = (res.json() as { agent: { id: string } }).agent.id;
  const conversationId = await conversation(req, agentId, device.deviceId);
  return {
    accountId,
    req,
    deviceId: device.deviceId,
    agentId,
    conversationId,
    machine,
    machineId: device.machineId,
    epoch,
  };
}

/** A conversation of the agent on the device, whose person approves every crossing. */
async function conversation(req: Req, agentId: string, deviceId: string): Promise<string> {
  const conversationId = await createConv(req, orgId, agentId);
  await sql`UPDATE capybara.conversations
    SET device_id = ${deviceId}, permission_profile = 'request-approval'
    WHERE id = ${conversationId}`.execute(raw);
  return conversationId;
}

const write = (path: string, conv = s.conversationId) =>
  postMessage(
    s.req,
    orgId,
    conv,
    `tool:Write:${JSON.stringify({ file_path: path, content: "x" })}`,
  );

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

const commandAsks = (conversationId = s.conversationId) =>
  db
    .selectFrom("approvals")
    .select(["id", "status", "detail"])
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "command")
    .orderBy("created_at")
    .execute();

const nextAsk = (conversationId = s.conversationId) =>
  waitFor(
    async () => (await commandAsks(conversationId)).find((a) => a.status === "pending"),
    15_000,
    "a pending command ask",
  );

const decide = async (id: string, payload: Record<string, unknown>) => {
  return s.req({ method: "POST", url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`, payload });
};

const written = (path: string) =>
  s.machine.frames.filter(
    (f) => f.type === "req" && f.op === "writeFile" && (f.args as { path?: string }).path === path,
  );

const directories = () =>
  db
    .selectFrom("conversation_device_directories")
    .selectAll()
    .where("device_id", "=", s.deviceId)
    .execute();

/** Writes `${REPO}/src/a.txt`, approves the ask for {@link REPO} and waits for the run's end. */
async function approveRepo(): Promise<string> {
  await write(`${REPO}/src/a.txt`);
  const ask = await nextAsk();
  expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
  await waitForTerminal(db, s.conversationId, 1, 20_000);
  expect((await commandAsks())[0]?.detail).toMatchObject({
    sessionConfirmed: true,
    machineId: s.machineId,
    epoch: s.epoch,
  });
  return ask.id;
}

describe("directory crossing at conversation scope", () => {
  beforeEach(async () => {
    s = await setup();
  });

  it("proposes the git root and asks for the conversation", async () => {
    await write(`${REPO}/src/a.txt`);
    const ask = await nextAsk();
    expect(ask.detail).toMatchObject({
      machineId: s.machineId,
      epoch: s.epoch,
      ceilingRevision: 1,
      permissionScope: { writeDirectories: [REPO], hosts: [] },
      directoryScope: "conversation",
      targetPath: `${REPO}/src/a.txt`,
    });
    const requested = ofType(await eventsOf(db, s.conversationId), "approval_requested");
    expect(requested[0]?.payload.command).toMatchObject({
      directoryScope: "conversation",
      permissionScope: { writeDirectories: [REPO], hosts: [] },
    });
    // the approvals API shows the same marker
    const api = await s.req({ method: "GET", url: `/api/v1/orgs/${orgId}/approvals/${ask.id}` });
    expect(api.statusCode, api.body).toBe(200);
    expect(api.json()).toMatchObject({
      approval: {
        command: { directoryScope: "conversation", permissionScope: { writeDirectories: [REPO] } },
      },
    });
    // the git root was looked up on the machine
    expect(
      s.machine.frames.some(
        (f) =>
          f.type === "req" &&
          f.op === "stat" &&
          (f.args as { path?: string }).path === `${REPO}/.git`,
      ),
    ).toBe(true);
  });

  it("approved directory covers later calls in the same conversation; audit row written", async () => {
    const approvalId = await approveRepo();
    expect(written(`${REPO}/src/a.txt`)).toHaveLength(1);
    const [row] = await directories();
    expect(row).toMatchObject({
      root_conversation_id: s.conversationId,
      path: REPO,
      approval_id: approvalId,
      granted_by: s.accountId,
      revoked_at: null,
    });
    const audits = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "detail"])
      .where("action", "=", "device.directory_granted")
      .where("target", "=", s.deviceId)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_account_id: s.accountId,
      detail: { path: REPO, conversationId: s.conversationId, lifetime: "conversation" },
    });
    // a per-call grant is not what an owner device's directory approval writes
    const grants = await db
      .selectFrom("permission_call_grants")
      .select("id")
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(grants).toEqual([]);

    await write(`${REPO}/lib/b.txt`);
    await waitForTerminal(db, s.conversationId, 2, 20_000);
    expect((await commandAsks()).filter((a) => a.status === "pending")).toEqual([]);
    expect(await commandAsks()).toHaveLength(1);
    expect(written(`${REPO}/lib/b.txt`)).toHaveLength(1);
  });

  it("a command writing in the approved directory after a literal cd needs no ask", async () => {
    await approveRepo();
    const command = `cd ${REPO}/lib && touch out.txt`;
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:Bash:${JSON.stringify({ command, description: "Touch" })}`,
    );
    await waitForTerminal(db, s.conversationId, 2, 20_000);
    expect(await commandAsks()).toHaveLength(1);
    const results = ofType(await eventsOf(db, s.conversationId), "tool_result");
    expect(results.at(-1)?.payload.isError, results.at(-1)?.payload.content).toBe(false);
    const exec = s.machine.frames.find(
      (f) =>
        f.type === "req" && f.op === "exec" && (f.args as { command?: string }).command === command,
    );
    expect(exec).toBeDefined();
    expect((exec as KernelReq).args).toMatchObject({
      rules: { writeRoots: expect.arrayContaining([REPO]) },
    });
  });

  it("does not cover another conversation", async () => {
    await approveRepo();
    const other = await conversation(s.req, s.agentId, s.deviceId);
    await write(`${REPO}/lib/b.txt`, other);
    const ask = await nextAsk(other);
    expect(ask.detail).toMatchObject({ permissionScope: { writeDirectories: [REPO] } });
    expect(written(`${REPO}/lib/b.txt`)).toEqual([]);
  });

  it("still covers writes after 31 days and asks again after withdrawal", async () => {
    await approveRepo();
    await sql`UPDATE capybara.conversation_device_directories
      SET created_at = now() - interval '31 days'
      WHERE org_id = ${orgId} AND device_id = ${s.deviceId}`.execute(raw);
    await write(`${REPO}/lib/covered.txt`);
    await waitForTerminal(db, s.conversationId, 2, 20_000);
    expect(await commandAsks()).toHaveLength(1);
    expect(written(`${REPO}/lib/covered.txt`)).toHaveLength(1);
    await sql`UPDATE capybara.conversation_device_directories
      SET revoked_at = now()
      WHERE org_id = ${orgId} AND device_id = ${s.deviceId}`.execute(raw);
    await write(`${REPO}/lib/b.txt`);
    const ask = await nextAsk();
    expect(ask.detail).toMatchObject({ permissionScope: { writeDirectories: [REPO] } });
    expect(written(`${REPO}/lib/b.txt`)).toEqual([]);
  });

  it("never proposes a protected path", async () => {
    // a shell startup file in the home is refused, never asked
    await write(`${HOME}/.zshrc`);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [result] = ofType(await eventsOf(db, s.conversationId), "tool_result");
    expect(result?.payload.content).toContain("protected location");
    expect(await commandAsks()).toEqual([]);
    expect(written(`${HOME}/.zshrc`)).toEqual([]);
  });

  it("never proposes the home itself: a file directly in it is refused, never asked", async () => {
    await write(`${HOME}/notes.txt`);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [result] = ofType(await eventsOf(db, s.conversationId), "tool_result");
    expect(result?.payload.content).toContain("the home directory itself");
    expect(await commandAsks()).toEqual([]);
    expect(written(`${HOME}/notes.txt`)).toEqual([]);
  });
});
