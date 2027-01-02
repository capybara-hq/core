import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_ROOTS,
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  type OperationRules,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { AutomationStore } from "../../src/automations/store.js";
import { personFieldsCard } from "../../src/channels/cards.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { reconstructRequest } from "../../src/evals/reconstruct.js";
import { takeSnapshot, toEvents } from "../../src/evals/snapshot.js";
import { buildTrajectory } from "../../src/evals/trajectory.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { ExecutionRevoked, RunExecution } from "../../src/runtime/run-execution.js";
import { Waits } from "../../src/runtime/waits.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PrivateHostKills } from "../../src/sandbox/private-host-kills.js";
import { DevicePrivateHosts, privateHostRevokeJobId } from "../../src/sandbox/private-hosts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { ApprovalsService, NETWORK_ASK_CANCELLED_NOTE } from "../../src/tools/approvals.service.js";
import {
  deniedNote,
  expiredNote,
  privateHostsFullNote,
  privateRememberedNote,
  skippedNote,
  tooManyNote,
  unattendedNetworkNote,
} from "../../src/tools/network-asks.js";
import { ToolOutputs } from "../../src/tools/outputs.js";
import { ToolPipeline, type ToolStepContext } from "../../src/tools/pipeline.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { ToolAskReview } from "../../src/tools/tool-review.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { EnvelopeMachine as FakeMachine, type KernelReq } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { captureProviderRequests } from "../helpers/provider-capture.js";
import { expectReplayedCall } from "../helpers/replay-call.js";
import {
  createConv,
  createOrgWithProviders,
  enableExtensions,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  runsOf,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";
import { webCaller } from "../helpers/step-context.js";

/**
 * The private-host ask on a device with an owner (device model simplification design §5.2, §5.3,
 * §6.2, §6.9; core#1556 phase 1 Task 11): a foreground `Bash` whose exec report names a private
 * address it was refused (`network.asks`). The owner can allow it for the run, explicitly
 * remember it on the device or deny it. Without a covering delegation even the
 * automatic profiles ask the owner. The public internet never asks,
 * metadata never asks, and every private host reached is audited once per (operation, host).
 * Model-fake drives the runs; a `fake-dial-in` machine answers each exec from the rules its
 * operation carries (`rules.privateHosts`).
 */
const origin = "https://cap.example";
const CURL_ERR = "curl: (7) Failed to connect: the private address is not allowed";
const HOME = "/home/me";
const DB = "db.corp:5432";
const digestOf = (command: string) => createHash("sha256").update(command).digest("hex");
const digest = digestOf(`curl ${DB}`);
const METADATA = "169.254.169.254";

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

const capture = captureProviderRequests();
beforeAll(async () => {
  capture.install();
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
  capture.restore();
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** The machine: which requested hosts are private (the rest is the open internet). */
interface Device {
  stderrSize?: number;
  private: Set<string>;
  /** A misbehaving machine that reports metadata as askable (the kernel never asks it). */
  reportMetadata?: boolean;
  blocked?: string;

  /** The machine refuses every `kill` while set. */
  killFails?: boolean;
  /** The tags of every `kill` the machine got, in order. */
  kills?: string[][];
}

interface Setup {
  accountId: string;
  req: Req;
  deviceId: string;
  credential: string;
  machineId: string;
  agentId: string;
  conversationId: string;
  dev: Device;
  machine: FakeMachine;
  epoch: string;
}

let s: Setup;

/** An exec request body as the `fake-dial-in` provider relays it: its input and admitted scope. */
interface ExecBody {
  command: string;
  rules: OperationRules;
}

const allowedHosts = (args: ExecBody) => args.rules.privateHosts;

/** `curl <host>…`: a private host the rules do not carry is refused and reported as an ask. */
function answer(dev: Device, deviceId: string) {
  const running = new Set<string>();
  return (req: KernelReq) => {
    switch (req.op) {
      case "create":
        return {
          roots: { ...DEFAULT_SANDBOX_ROOTS, workspace: `${HOME}/.capybara/workspace/${deviceId}` },
        };
      case "resume":
        return { state: "resumed" };
      case "backgroundStart":
        running.add((req.args as { tag: string }).tag);
        return { startedAt: new Date().toISOString() };
      case "backgroundStatus":
        return { state: running.has((req.args as { tag: string }).tag) ? "running" : "unknown" };
      case "kill": {
        const { tags } = req.args as { tags: string[] };
        dev.kills?.push([...tags]);
        return dev.killFails
          ? { error: { kind: "error", message: "the machine could not kill now" } }
          : { killed: tags.filter((tag) => running.delete(tag)), stopped: tags };
      }
      case "exec": {
        const args = req.args as ExecBody;
        const allowed = new Set(allowedHosts(args));
        if (dev.blocked) allowed.delete(dev.blocked);
        const hosts = args.command.startsWith("curl ") ? args.command.split(" ").slice(1) : [];
        const priv = hosts.filter((h) => dev.private.has(h));
        const asks = priv.filter((h) => !allowed.has(h));
        const reached = priv.filter((h) => allowed.has(h));
        const metadata = dev.reportMetadata === true && hosts.includes(METADATA);
        const refused = asks.length > 0 || metadata;
        return {
          exitCode: refused ? 7 : 0,
          stdout: refused ? "" : "fetched\n",
          stderr: refused ? `${"x".repeat(dev.stderrSize ?? 0)}${CURL_ERR}\n` : "",
          truncated: false,
          timedOut: false,
          network: { asks: metadata ? [...asks, METADATA] : asks, privateAccess: reached },
        };
      }
      default:
        return null;
    }
  };
}

async function connect(deviceId: string, credential: string, dev: Device) {
  const machine = new FakeMachine(wsUrl, credential, answer(dev, deviceId), { hello: false });
  open.push(machine);
  await machine.opened;
  const epoch = randomUUID();
  machine.hello({
    home: HOME,
    consent: { epoch, revision: 1, outsideSandbox: false, hostServices: false },
  });
  await machine.ready;
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(deviceId))) !== null,
    10_000,
    "lease held",
  );
  // the provider stored the hello's report: the device's support is known
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirst()
      )?.report != null,
    10_000,
    "report stored",
  );
  return { machine, epoch };
}

async function setup(over: Partial<Device> = {}, tools = ["Bash"]): Promise<Setup> {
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
  const dev: Device = { private: new Set([DB, "10.0.0.7"]), ...over };
  const { machine, epoch } = await connect(device.deviceId, device.credential, dev);
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(tools.map((name) => ({ kind: "builtin", name }))),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const agentId = (res.json() as { agent: { id: string } }).agent.id;
  const conversationId = await createConv(req, orgId, agentId);
  await sql`UPDATE capybara.conversations
    SET device_id = ${device.deviceId}, permission_profile = 'request-approval'
    WHERE id = ${conversationId}`.execute(raw);
  return { accountId, req, ...device, agentId, conversationId, dev, machine, epoch };
}

const curl = (hosts: string[], extra: Record<string, unknown> = {}) => ({
  name: "Bash",
  input: { command: `curl ${hosts.join(" ")}`, description: "Fetch", ...extra },
});

/** Posts `tool:` / `tools:` calls of Bash. */
async function post(calls: ReturnType<typeof curl>[], conv = s.conversationId) {
  const text =
    calls.length === 1
      ? `tool:Bash:${JSON.stringify(calls[0]?.input)}`
      : `tools:${JSON.stringify(calls)}`;
  await postMessage(s.req, orgId, conv, text);
}

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

/** The pending network asks of the conversation. */
const pendingAsks = (conversationId = s.conversationId) =>
  db
    .selectFrom("approvals")
    .select(["id", "status", "scopes", "detail", "requested_for"])
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "network")
    .where("status", "=", "pending")
    .execute();

const asks = (conversationId = s.conversationId) =>
  db
    .selectFrom("approvals")
    .select(["id", "status", "scope", "decided_by", "detail"])
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "network")
    .execute();

/** Waits for the next pending network ask of the conversation; returns it. */
const nextAsk = (conversationId = s.conversationId) =>
  waitFor(async () => (await pendingAsks(conversationId))[0], 15_000, "a pending network ask");

const decide = async (id: string, payload: Record<string, unknown>) => {
  return s.req({ method: "POST", url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`, payload });
};

/** The exec frames of the fake machine that ran a `curl`. */
const curlExecs = (m = s.machine) =>
  m.frames.filter(
    (f) => f.type === "req" && f.op === "exec" && (f.args as ExecBody).command.startsWith("curl"),
  ) as KernelReq[];

const results = async (conversationId = s.conversationId) =>
  ofType(await eventsOf(db, conversationId), "tool_result").map((e) => e.payload);

const runStatus = async (conversationId = s.conversationId) =>
  (
    await db
      .selectFrom("runs")
      .select("status")
      .where("conversation_id", "=", conversationId)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow()
  ).status;

const remembered = () =>
  db
    .selectFrom("device_private_hosts")
    .select(["host", "granted_by", "approval_id", "revoked_at"])
    .where("device_id", "=", s.deviceId)
    .execute();

const auditsOf = (action: string) =>
  db
    .selectFrom("audit_events")
    .select(["actor_account_id", "detail"])
    .where("action", "=", action)
    .where("target", "=", s.deviceId)
    .execute();

async function rememberHost() {
  return withOrgScope(orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      await k.app
        .get(PermissionAuthorityLock)
        .acquire({ orgId, deviceId: s.deviceId }, { kind: "write", level: "device" });
      return k.app.get(DevicePrivateHosts).rememberLocked({
        orgId,
        deviceId: s.deviceId,
        host: DB,
        approvalId: null,
        grantedBy: s.accountId,
      });
    }),
  );
}

async function revoke(hostId: string) {
  expect(
    await withOrgScope(orgId, () =>
      k.app.get(DevicePrivateHosts).revoke({
        orgId,
        deviceId: s.deviceId,
        hostId,
        actorAccountId: s.accountId,
      }),
    ),
  ).toBe(true);
}

describe("the private-host ask and its outcomes", () => {
  beforeEach(async () => {
    s = await setup();
  });

  it.each([20000, 32000])(
    "recovers the exact %i character network spill before a pending ask",
    async (size) => {
      s.dev.stderrSize = size;
      const outputs = k.app.get(ToolOutputs);
      const save = outputs.save.bind(outputs);
      let id: string | undefined;
      const spy = vi.spyOn(outputs, "save").mockImplementationOnce(async (args) => {
        id = (await save(args)).id;
        throw new ExecutionRevoked();
      });
      try {
        await post([curl([DB])]);
        await waitForTerminal(db, s.conversationId, 1, 20000);
        expect(curlExecs()).toHaveLength(1);
        expect(id).toBeTruthy();
        expect(await results()).toMatchObject([
          { outputId: id, content: expect.stringContaining("[sandbox]") },
        ]);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([1999, 2000, 2001, 2016])(
    "preserves every unit of a %i-unit private command",
    async (length) => {
      const prefix = `curl ${DB} `;
      const suffix = length === 2016 ? "😀 ; rm -rf /tmp/x" : "…";
      const command = prefix.padEnd(length - suffix.length, "x") + suffix;
      await post([curl([DB], { command })]);
      const ask = await nextAsk();
      const digest = digestOf(command);
      expect(ask.detail).toMatchObject({ command, complete: true, reason: null, digest });
      const url = `/api/v1/orgs/${orgId}/approvals/${ask.id}`;
      const read = await s.req({ method: "GET", url });
      expect(read.headers["cache-control"]).toContain("no-store");
      expect(read.json().approval.detail).toMatchObject({
        command,
        digest,
        complete: true,
        reason: null,
      });
      const response = await decide(ask.id, { decision: "approve", scope: "once", digest });
      expect(response.statusCode).toBe(200);
      expect(response.json().approval.detail).not.toHaveProperty("command");
      await waitForTerminal(db, s.conversationId, 1, 20_000);
      expect(curlExecs()).toHaveLength(1);
      expect((await results())[0]?.content).toContain(CURL_ERR);
      expect((await s.req({ method: "GET", url })).json().approval.detail).not.toHaveProperty(
        "command",
      );
    },
  );

  it("keeps private commands out of summaries, tokens, other accounts and channel cards", async () => {
    const command = `curl ${DB} PRIVATE_SUFFIX`;
    await post([curl([DB], { command, description: "PRIVATE_DESCRIPTION" })]);
    const ask = await nextAsk();
    const base = `/api/v1/orgs/${orgId}`;
    const url = `${base}/approvals/${ask.id}`;
    const { token } = await apiTokensFor(db).createPersonal(s.accountId, { name: "cli" });
    for (const response of [
      await s.req({ method: "GET", url: `${base}/approvals` }),
      await s.req({ method: "GET", url: `${base}/inbox` }),
      await k.http.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } }),
    ]) {
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(ask.id);
      expect(response.body).not.toMatch(/PRIVATE_SUFFIX|PRIVATE_DESCRIPTION/);
    }
    const approvals = k.app.get(ApprovalsService);
    for (const view of [
      await withOrgScope(orgId, () => approvals.describe(ask.id)),
      await withOrgScope(orgId, () => approvals.get(orgId, ask.id, s.accountId)),
    ]) {
      expect(view?.detail).not.toHaveProperty("command");
      expect(view?.detail).not.toHaveProperty("description");
    }
    const admin = await session(k, "owner");
    const other = await setup();
    for (const req of [admin, other.req])
      expect((await req({ method: "GET", url })).statusCode).toBe(404);
    await sql`UPDATE capybara.runs SET trigger_account_id = ${other.accountId} WHERE conversation_id = ${s.conversationId}`.execute(
      raw,
    );
    expect((await other.req({ method: "GET", url })).statusCode).toBe(404);
    expect((await s.req({ method: "GET", url })).body).not.toContain("PRIVATE_SUFFIX");
    expect(
      (await decide(ask.id, { decision: "approve", digest: digestOf(command) })).statusCode,
    ).toBe(403);
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
  });

  it("rejects changed, missing or legacy evidence before any remembered write and still accepts denial", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    const original = ask.detail as Record<string, unknown>;
    const { digest: _digest, complete: _complete, reason: _reason, ...legacy } = original;
    const write = vi.spyOn(k.app.get(DevicePrivateHosts), "rememberLocked");
    try {
      for (const [detail, submitted] of [
        [original, undefined],
        [original, digestOf("different")],
        [{ ...original, command: "changed" }, digest],
        [{ ...original, digest: digestOf("changed") }, digestOf("changed")],
        [{ ...original, complete: false }, digest],
        [{ ...original, kind: "unknown" }, digest],
        [{ ...original, reason: "too_large" }, digest],
        [{ ...original, digest: undefined }, digest],
        [legacy, digest],
      ] as const) {
        await sql`UPDATE capybara.approvals SET detail = ${JSON.stringify(detail)}::jsonb WHERE id = ${ask.id}`.execute(
          raw,
        );
        for (const scope of ["once", "always"]) {
          expect(
            (await decide(ask.id, { decision: "approve", scope, digest: submitted })).statusCode,
          ).toBe(409);
        }
        if (detail !== original) {
          const response = await s.req({
            method: "GET",
            url: `/api/v1/orgs/${orgId}/approvals/${ask.id}`,
          });
          expect(response.json().approval).toMatchObject({
            scopes: [],
            detail: { complete: false },
          });
        }
        expect(write).not.toHaveBeenCalled();
        expect(await remembered()).toEqual([]);
      }
      expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    } finally {
      write.mockRestore();
    }
  });

  it("asks on first private access", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    expect(ask).toMatchObject({ requested_for: s.accountId, scopes: ["once", "always"] });
    expect(ask.detail).toMatchObject({
      class: "private",
      machineId: s.machineId,
      epoch: s.epoch,
      ceilingRevision: 1,
      deviceId: s.deviceId,
      hosts: [{ host: DB, port: 5432 }],
      command: `curl ${DB}`,
      appliesAt: "next-command",
    });
    await waitFor(async () => (await runStatus()) === "waiting", 10_000, "run waiting");
    const evs = await eventsOf(db, s.conversationId);
    expect(ofType(evs, "network_blocked").map((e) => e.payload.hosts)).toEqual([
      [{ host: DB, port: 5432, layer: "private" }],
    ]);
    expect(ofType(evs, "approval_requested")[0]?.payload.network).toEqual({
      hosts: [DB],
      class: "private",
    });
    // the approvals API shows the class in the ask's network detail
    const api = await s.req({ method: "GET", url: `/api/v1/orgs/${orgId}/approvals/${ask.id}` });
    expect(api.statusCode, api.body).toBe(200);
    expect(api.json()).toMatchObject({
      approval: {
        kind: "network",
        detail: { class: "private", hosts: [{ host: DB, port: 5432 }], appliesAt: "next-command" },
      },
    });
    expect(ofType(evs, "tool_result")).toEqual([]);
    const invalid = await decide(ask.id, { decision: "approve", digest, scope: "session" });
    expect(invalid.statusCode).toBe(409);
    expect(curlExecs()).toHaveLength(1);
  });

  it.each(["transfer", "soft deletion", "re-enrollment"])(
    "only the original recipient can deny after device %s and resume the run",
    async (change) => {
      await post([curl([DB])]);
      const ask = await nextAsk();
      await waitFor(async () => (await runStatus()) === "waiting", 10_000, "run waiting");
      if (change === "transfer") {
        await sql`UPDATE capybara.devices SET owner_account_id = ${ownerId} WHERE id = ${s.deviceId}`.execute(
          raw,
        );
      } else if (change === "soft deletion") {
        await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${s.deviceId}`.execute(
          raw,
        );
      } else {
        await sql`UPDATE capybara.device_machines SET revoked_at = now() WHERE id = ${s.machineId}`.execute(
          raw,
        );
        await sql`INSERT INTO capybara.device_machines
          (id, org_id, device_id, account_id, credential_hash, os, arch, name, consent, consent_revision)
          SELECT ${randomUUID()}, org_id, device_id, account_id, ${randomUUID()}, os, arch, name, consent, consent_revision
          FROM capybara.device_machines WHERE id = ${s.machineId}`.execute(raw);
      }
      const base = `/api/v1/orgs/${orgId}`;
      const url = `${base}/approvals/${ask.id}`;
      const inbox = await s.req({ method: "GET", url: `${base}/inbox` });
      expect(inbox.json().items).toContainEqual(
        expect.objectContaining({ id: ask.id, type: "tool_approval" }),
      );
      const read = await s.req({ method: "GET", url });
      expect(read.json().approval).toMatchObject({ status: "pending", scopes: [] });
      expect(read.json().approval.detail).not.toHaveProperty("command");
      const link = await withOrgScope(orgId, () =>
        personFieldsCard(
          { db, approvals: k.app.get(ApprovalsService), registry: k.app.get(ToolRegistry) },
          ask.id,
          origin,
          "en",
        ),
      );
      expect(link).toMatchObject({
        purpose: "review",
        url: `${origin}/chat/${s.conversationId}?approval=${ask.id}`,
      });
      for (const req of [await session(k, "owner"), (await setup()).req]) {
        expect((await req({ method: "GET", url })).statusCode).toBe(404);
        for (const decision of ["approve", "deny"]) {
          expect(
            (await req({ method: "POST", url: `${url}/decision`, payload: { decision, digest } }))
              .statusCode,
          ).toBe(404);
        }
      }
      for (const scope of ["once", "always"]) {
        const response = await decide(ask.id, { decision: "approve", scope, digest });
        expect(response.statusCode, response.body).toBe(change === "re-enrollment" ? 409 : 403);
      }
      const denied = await decide(ask.id, { decision: "deny" });
      expect(denied.statusCode, denied.body).toBe(200);
      expect(await waitForTerminal(db, s.conversationId)).toMatchObject([{ type: "run_finished" }]);
      expect((await results())[0]?.content).toContain(deniedNote([DB]));
      expect(await asks()).toMatchObject([
        { status: "denied", scope: null, decided_by: s.accountId },
      ]);
      expect((await asks())[0]?.detail).not.toHaveProperty("grantedHosts");
      expect(await remembered()).toEqual([]);
      expect(await auditsOf("device.network_allowed")).toEqual([]);
      expect(curlExecs()).toHaveLength(1);
    },
  );

  it("validates the digest format only for a positive decision", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    for (const value of [
      "",
      digest.slice(1),
      `${digest}0`,
      digest.toUpperCase(),
      "g".repeat(64),
      null,
    ]) {
      const response = await decide(ask.id, {
        decision: "approve",
        scope: "always",
        digest: value,
      });
      expect(response.statusCode, response.body).toBe(400);
    }
    expect((await decide(ask.id, { decision: "deny", digest: "stale" })).statusCode).toBe(200);
    expect(await remembered()).toEqual([]);
  });

  it("the owner's personal token cannot grant or deny", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    const { token } = await apiTokensFor(db).createPersonal(s.accountId, { name: "cli" });
    for (const payload of [
      { decision: "approve", scope: "once" },
      { decision: "approve", scope: "always" },
      { decision: "deny" },
    ]) {
      const response = await k.http.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
        headers: { authorization: `Bearer ${token}`, "x-capybara-csrf": "1" },
        payload,
      });
      expect(response.statusCode, response.body).toBe(403);
      expect(response.body).toContain("auth.session_required");
    }
    expect(await pendingAsks()).toMatchObject([{ id: ask.id }]);
    expect(await remembered()).toEqual([]);
  });

  it("the owner can allow just this run without remembering the host", async () => {
    await post([curl([DB]), curl([DB])]);
    const ask = await nextAsk();
    const response = await decide(ask.id, { decision: "approve", digest, scope: "once" });
    expect(response.statusCode, response.body).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect((await asks())[0]).toMatchObject({
      decided_by: s.accountId,
      scope: "once",
      detail: { sessionConfirmed: true, grantedHosts: [DB] },
    });
    expect(await remembered()).toEqual([]);
    expect((await results())[1]?.content).toContain("fetched");
    await post([curl([DB])]);
    const next = await nextAsk();
    expect(next.id).not.toBe(ask.id);
    expect(allowedHosts(curlExecs()[2]?.args as ExecBody)).not.toContain(DB);
  });

  async function blockedHost() {
    const host = await rememberHost();
    s.dev.blocked = DB;
    await post([curl([DB])]);
    const ask = await nextAsk();
    expect(allowedHosts(curlExecs()[0]?.args as ExecBody)).toContain(DB);
    return { host, ask };
  }

  const allow = (id: string) => decide(id, { decision: "approve", digest, scope: "always" });

  it("rejects a changed destination between the initial read and the approval row lock", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    const locks = k.app.get(PermissionAuthorityLock);
    const acquire = locks.acquire.bind(locks);
    const change = vi.spyOn(locks, "acquire").mockImplementationOnce(async (subject, intent) => {
      await acquire(subject, intent);
      // A separate transaction commits a different destination with the same command digest.
      await sql`UPDATE capybara.approvals SET detail = jsonb_set(detail, '{hosts}',
        '[{"host":"10.0.0.7","port":5432}]'::jsonb) WHERE id = ${ask.id}`.execute(raw);
    });
    try {
      const response = await allow(ask.id);
      expect(response.statusCode, response.body).toBe(409);
      expect((await pendingAsks())[0]?.detail).toMatchObject({
        hosts: [{ host: "10.0.0.7", port: 5432 }],
        digest,
      });
      expect(await remembered()).toEqual([]);
    } finally {
      change.mockRestore();
    }
  });

  it("a changed machine ceiling invalidates the pending decision and rolls back the grant", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    s.machine.event({
      type: "consent",
      consent: { epoch: s.epoch, revision: 2, outsideSandbox: true, hostServices: false },
    });
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("device_machines")
            .select("consent_revision")
            .where("id", "=", s.machineId)
            .executeTakeFirst()
        )?.consent_revision === 2,
      10_000,
      "new machine ceiling",
    );
    const response = await allow(ask.id);
    expect(response.statusCode, response.body).toBe(409);
    expect(await remembered()).toEqual([]);
    expect(await auditsOf("device.private_host_granted")).toEqual([]);
  });

  it("an old owner decision cannot restore a revoked host", async () => {
    const { host, ask } = await blockedHost();
    await revoke(host.id);
    const response = await allow(ask.id);
    expect(response.statusCode, response.body).toBe(409);
    expect((await remembered()).filter((row) => !row.revoked_at)).toEqual([]);
  });

  it("a pending decision cannot replace a new grant for the same host", async () => {
    const { host, ask } = await blockedHost();
    await revoke(host.id);
    const replacement = await rememberHost();
    expect(replacement.id).not.toBe(host.id);
    const response = await allow(ask.id);
    expect(response.statusCode, response.body).toBe(409);
    const live = await db
      .selectFrom("device_private_hosts")
      .select(["id", "approval_id"])
      .where("device_id", "=", s.deviceId)
      .where("revoked_at", "is", null)
      .execute();
    expect(live).toEqual([{ id: replacement.id, approval_id: null }]);
  });

  it("only the fresh concurrent decision can grant access after withdrawal", async () => {
    const other = await createConv(s.req, orgId, s.agentId);
    await sql`UPDATE capybara.conversations
      SET device_id = ${s.deviceId}, permission_profile = 'request-approval'
      WHERE id = ${other}`.execute(raw);
    const { host, ask: stale } = await blockedHost();
    await revoke(host.id);
    delete s.dev.blocked;
    await post([curl([DB])], other);
    const fresh = await nextAsk(other);
    const decisions = await Promise.all([allow(stale.id), allow(fresh.id)]);
    expect(decisions.map((r) => r.statusCode)).toEqual([409, 200]);
    expect((await remembered()).filter((row) => !row.revoked_at)).toMatchObject([
      { approval_id: fresh.id },
    ]);
    const grants = await auditsOf("device.private_host_granted");
    expect(grants).toHaveLength(2);
    expect(grants.map((row) => row.detail)).toContainEqual(
      expect.objectContaining({ approvalId: fresh.id }),
    );
  });

  it("the owner can revoke a blocked grant and explicitly approve a fresh one", async () => {
    const { host, ask } = await blockedHost();
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    await revoke(host.id);
    delete s.dev.blocked;
    await post([curl([DB]), curl([DB])]);
    const fresh = await nextAsk();
    expect((await allow(fresh.id)).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 2, 20_000);
    expect(curlExecs().map((f) => allowedHosts(f.args as ExecBody).includes(DB))).toEqual([
      true,
      false,
      true,
    ]);
    expect(await remembered()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ approval_id: null, revoked_at: expect.any(Date) }),
        expect.objectContaining({ approval_id: fresh.id, revoked_at: null }),
      ]),
    );
    expect((await results()).at(-1)?.content).toContain("fetched");
  });

  it("asks again and names a remembered host the machine blocked", async () => {
    const { ask } = await blockedHost();
    expect(ask.detail).toMatchObject({ class: "private", hosts: [{ host: DB, port: 5432 }] });
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const text = (await results())[0]?.content;
    expect(text).toContain(DB);
    expect(text).toContain("remove and re-approve it on the device page");
  });

  it("person's approval is remembered for the device and replays without drift", async () => {
    capture.reset();
    await post([curl([DB]), curl([DB])]);
    const ask = await nextAsk();
    expect(
      (await decide(ask.id, { decision: "approve", digest, scope: "always" })).statusCode,
    ).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [first, second] = await results();
    expect(first?.content).toContain(CURL_ERR);
    expect(first?.content.endsWith(`\n\n${privateRememberedNote([DB])}`)).toBe(true);
    const run = (await runsOf(db, s.conversationId)).at(-1);
    if (!run) throw new Error("Missing approved run");
    const snap = await takeSnapshot(db, orgId, s.conversationId, run.id, 4_194_304);
    const events = toEvents(snap);
    const calls = events.filter((e) => e.type === "model_call");
    expect(calls).toHaveLength(capture.sent.length);
    for (const [i, call] of calls.entries()) {
      const { provider, model } = call.payload;
      const resolved = await withOrgScope(orgId, () =>
        k.app.get(ProviderRegistry).resolve(orgId, { provider, model }),
      );
      const out = reconstructRequest(snap, call.seq, {
        model: resolved.info,
        mediaBudgetBytes: k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
      });
      expectReplayedCall(call, out, capture.sent[i]);
    }
    const last = JSON.stringify(capture.sent.at(-1));
    expect(last).toContain(privateRememberedNote([DB]));
    expect(last).not.toContain("network_blocked");
    expect(last).not.toContain('"layer"');
    expect(last).not.toContain('"hosts"');
    expect(buildTrajectory(events)[0]?.steps[0]?.toolCalls[0]).toMatchObject({
      networkBlocked: [{ host: DB, port: 5432, layer: "private" }],
      approval: { approvalId: ask.id, decision: "approved", scope: "always" },
    });
    // the asking command never ran again; the next one carried the host in its rules
    const execs = curlExecs();
    expect(execs).toHaveLength(2);
    expect(allowedHosts(execs[0]?.args as ExecBody)).not.toContain(DB);
    expect(allowedHosts(execs[1]?.args as ExecBody)).toContain(DB);
    expect(second?.content).toContain("fetched");
    expect(await remembered()).toEqual([
      { host: DB, granted_by: s.accountId, approval_id: ask.id, revoked_at: null },
    ]);
    expect(await auditsOf("device.private_host_granted")).toMatchObject([
      { actor_account_id: s.accountId, detail: { host: DB, approvalId: ask.id } },
    ]);
    // remembered for the device: another conversation's command reaches it with no ask
    const other = await createConv(s.req, orgId, s.agentId);
    await sql`UPDATE capybara.conversations
      SET device_id = ${s.deviceId}, permission_profile = 'request-approval'
      WHERE id = ${other}`.execute(raw);
    await post([curl([DB])], other);
    await waitForTerminal(db, other, 1, 20_000);
    expect((await results(other))[0]?.content).toContain("fetched");
    expect(await asks(other)).toEqual([]);
  });

  it("deny with a reason: the denied note with the reason; the host is not asked again in the run", async () => {
    await post([curl([DB]), curl([DB])]);
    const ask = await nextAsk();
    expect((await decide(ask.id, { decision: "deny", reason: "Not from here" })).statusCode).toBe(
      200,
    );
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [first, second] = await results();
    expect(first?.content.endsWith(`\n\n${deniedNote([DB], "Not from here")}`)).toBe(true);
    expect(curlExecs()).toHaveLength(2);
    expect(second?.content.endsWith(`\n\n${deniedNote([DB])}`)).toBe(true);
    expect(await asks()).toHaveLength(1);
    expect(await remembered()).toEqual([]);
  });

  it("hides the command and scopes after expiry before the timeout job settles the row", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    const read = async () =>
      (await s.req({ method: "GET", url: `/api/v1/orgs/${orgId}/approvals/${ask.id}` })).json()
        .approval;
    expect(await read()).toMatchObject({
      scopes: ["once", "always"],
      detail: { digest, command: `curl ${DB}` },
    });
    await sql`UPDATE capybara.approvals SET created_at=now()-interval '11 minutes',
      expires_at=now()-interval '1 second' WHERE id=${ask.id}`.execute(raw);
    const expired = await read();
    expect(expired).toMatchObject({ status: "pending", scopes: [] });
    expect(expired.detail).not.toHaveProperty("command");
    expect(expired.detail).not.toHaveProperty("digest");
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(409);
  });

  it("expired: the expired note with the timeout's hours", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    await sql`UPDATE capybara.approvals SET created_at = now() - interval '24 hours',
      expires_at = now() - interval '1 second' WHERE id = ${ask.id}`.execute(raw);
    await withOrgScope(orgId, () => k.app.get(Waits).expire("approval", ask.id));
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content.endsWith(`\n\n${expiredNote([DB], 24)}`)).toBe(true);
  });

  it("a reply skips the ask: the skipped note; the run goes on with the reply", async () => {
    await post([curl([DB])]);
    await nextAsk();
    await waitFor(async () => (await runStatus()) === "waiting", 10_000, "run waiting");
    await postMessage(s.req, orgId, s.conversationId, "echo:never mind");
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content.endsWith(`\n\n${skippedNote([DB])}`)).toBe(true);
  });

  it("abort: the kept output + the cancelled note", async () => {
    await post([curl([DB])]);
    await nextAsk();
    await waitFor(async () => (await runStatus()) === "waiting", 10_000, "run waiting");
    const res = await s.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${s.conversationId}/abort`,
    });
    expect(res.statusCode, res.body).toBe(202);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content).toContain(CURL_ERR);
    expect(r?.content.endsWith(`\n\n${NETWORK_ASK_CANCELLED_NOTE}`)).toBe(true);
  });
});

/** Give automatic profiles and unattended runs authority for a different private host. */
async function delegate(target: {
  taskId: string;
  taskUpdatedAt: string;
  expectedTaskRevision: number;
}) {
  const response = await s.req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/devices/${s.deviceId}/delegations`,
    payload: {
      ...target,
      machineId: s.machineId,
      epoch: s.epoch,
      ceilingRevision: 1,
      expectedRevision: 0,
      kinds: ["private-host"],
      hosts: ["10.0.0.7"],
    },
  });
  expect(response.statusCode, response.body).toBe(201);
}

async function setProfile(profile: "approve-for-me" | "full-access") {
  const url = `/api/v1/orgs/${orgId}/conversations/${s.conversationId}/permissions`;
  const view = (await s.req({ method: "GET", url })).json() as {
    revision: number;
    scopeRevision: string | null;
  };
  const res = await s.req({
    method: "PATCH",
    url,
    payload: {
      profile,
      expectedRevision: view.revision,
      deviceGrant: {
        machineId: s.machineId,
        epoch: s.epoch,
        ceilingRevision: 1,
        expectedRevision: 0,
        scope: { kinds: ["private-host"], hosts: ["10.0.0.7"] },
      },
      ...(profile === "full-access" &&
        view.scopeRevision !== null && { consentScopeRevision: view.scopeRevision }),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
}

describe("private addresses without a covering delegation", () => {
  it("Approve for me asks the owner beyond the delegated host", async () => {
    s = await setup();
    await setProfile("approve-for-me");
    const review = vi.spyOn(k.app.get(ToolAskReview), "review");
    try {
      await post([curl([DB])]);
      const ask = await nextAsk();
      expect(ask.detail).toMatchObject({
        machineId: s.machineId,
        epoch: s.epoch,
        hosts: [{ host: DB }],
      });
      expect(allowedHosts(curlExecs().at(-1)?.args as ExecBody)).toEqual(["10.0.0.7"]);
      expect(review).not.toHaveBeenCalled();
      expect(await remembered()).toEqual([]);
      expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    } finally {
      review.mockRestore();
    }
  });

  it("Full access asks the owner beyond the delegated host", async () => {
    s = await setup();
    await post([curl(["example.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    await setProfile("full-access");
    await post([curl([DB])]);
    const ask = await nextAsk();
    expect(ask.detail).toMatchObject({
      machineId: s.machineId,
      epoch: s.epoch,
      hosts: [{ host: DB }],
    });
    expect(allowedHosts(curlExecs().at(-1)?.args as ExecBody)).toEqual(["10.0.0.7"]);
    expect(await remembered()).toEqual([]);
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
  });
});

describe("not asked", () => {
  it("metadata never asks", async () => {
    // Protocol 9 rejects the entire invalid report before it can create an ask.
    s = await setup({ reportMetadata: true });
    await post([curl([METADATA, "example.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    expect(ofType(await eventsOf(db, s.conversationId), "network_blocked")).toEqual([]);
    expect((await results())[0]?.isError).toBe(true);
    // a public host alone never asks either: the internet is open
    await post([curl(["example.com"])]);
    await waitForTerminal(db, s.conversationId, 2, 20_000);
    expect((await results()).at(-1)?.content).toContain("fetched");
    expect(await asks()).toEqual([]);
  });

  it("accessed audit once per operation and host", async () => {
    s = await setup();
    // the owner allowed both hosts on the device earlier
    await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app
          .get(PermissionAuthorityLock)
          .acquire({ orgId, deviceId: s.deviceId }, { kind: "write", level: "device" });
        for (const host of [DB, "10.0.0.7"])
          await k.app.get(DevicePrivateHosts).rememberLocked({
            orgId,
            deviceId: s.deviceId,
            host,
            approvalId: null,
            grantedBy: s.accountId,
          });
      }),
    );
    // one command reaching both hosts (one of them twice), then another reaching one
    await post([curl([DB, "10.0.0.7", DB]), curl(["10.0.0.7"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    const rows = (await auditsOf("device.private_host_accessed")).map(
      (r) => r.detail as { host: string; callId: string },
    );
    expect(rows.map((r) => r.host).sort()).toEqual(["10.0.0.7", "10.0.0.7", DB]);
    // one row per (operation, host): the first call's two hosts, the second call's one
    expect(new Set(rows.map((r) => `${r.callId} ${r.host}`)).size).toBe(3);
  });

  it("granted_by other than the device owner is refused", async () => {
    s = await setup();
    const err = await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app
          .get(PermissionAuthorityLock)
          .acquire({ orgId, deviceId: s.deviceId }, { kind: "write", level: "device" });
        return k.app
          .get(DevicePrivateHosts)
          .rememberLocked({
            orgId,
            deviceId: s.deviceId,
            host: DB,
            approvalId: null,
            grantedBy: ownerId,
          })
          .then(
            () => null,
            (e: unknown) => e,
          );
      }),
    );
    expect(err).toMatchObject({ code: "forbidden" });
    expect(await remembered()).toEqual([]);
  });

  it("background Bash is not asked", async () => {
    s = await setup();
    await post([curl([DB], { run_in_background: true })]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    expect(ofType(await eventsOf(db, s.conversationId), "network_blocked")).toEqual([]);
  });

  it("a device whose remembered private addresses fill the rules is not asked: revoke some", async () => {
    s = await setup();
    const rows = Array.from({ length: OPERATION_RULES_MAX_PRIVATE_HOSTS }, (_, i) => ({
      id: randomUUID(),
      org_id: orgId,
      device_id: s.deviceId,
      host: `10.1.${Math.floor(i / 254)}.${(i % 254) + 1}`,
      granted_by: s.accountId,
    }));
    await db.insertInto("device_private_hosts").values(rows).execute();
    await post([curl([DB])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    const content = (await results()).at(-1)?.content ?? "";
    expect(content).toContain(privateHostsFullNote([DB]));
  });

  it("at most 5 asks per run; then the too-many note", async () => {
    const hosts = Array.from({ length: 6 }, (_, i) => `10.0.0.${i + 10}`);
    s = await setup({ private: new Set(hosts) });
    await post(hosts.map((h) => curl([h])));
    for (let i = 0; i < 5; i++) {
      const ask = await nextAsk();
      expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    }
    await waitForTerminal(db, s.conversationId, 1, 30_000);
    const rs = await results();
    expect(rs).toHaveLength(6);
    expect(rs[5]?.content.endsWith(`\n\n${tooManyNote(["10.0.0.15"])}`)).toBe(true);
    expect(await asks()).toHaveLength(5);
  });
});

describe("the owed kill of a revoked host", () => {
  it("a failing kill stays owed: retried, owed again by the sweep, cleared by a late acknowledgement", async () => {
    const kills: string[][] = [];
    s = await setup({ kills });
    // Start the device before testing revocation with nothing running.
    await post([curl(["example.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const killState = (hostId: string) =>
      db
        .selectFrom("device_private_hosts")
        .select(["kill_tags", "kill_acked_at"])
        .where("id", "=", hostId)
        .executeTakeFirstOrThrow();

    const empty = await rememberHost();
    await revoke(empty.id);
    await waitFor(
      async () => (await killState(empty.id)).kill_acked_at !== null,
      15_000,
      "the empty kill acknowledged",
    );

    // A retry must resolve a real operation tag to its original instance and enrollment.
    const { id: hostId } = await rememberHost();
    await post([curl([DB], { run_in_background: true })]);
    await waitForTerminal(db, s.conversationId, 2, 20_000);
    const background = s.machine.frames.find(
      (f): f is KernelReq => f.type === "req" && f.op === "backgroundStart",
    );
    if (!background) throw new Error("Expected a background command on the machine");
    expect(background.args).toMatchObject({ rules: { privateHosts: [DB] } });
    const { tag } = background.args as { tag: string };
    s.dev.killFails = true;
    await revoke(hostId);
    expect(await killState(hostId)).toEqual({ kill_tags: [tag], kill_acked_at: null });
    // A separate operation revoke can send the same tag. Check the original job's own retries.
    const maintenance = k.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
    const jobId = privateHostRevokeJobId(hostId);
    await waitFor(
      async () => ((await maintenance.getJob(jobId))?.attemptsMade ?? 0) >= 2,
      30_000,
      "the kill retried",
    );
    expect(kills.filter((t) => t.includes(tag)).length).toBeGreaterThanOrEqual(2);
    expect(await killState(hostId)).toEqual({ kill_tags: [tag], kill_acked_at: null });

    await sql`UPDATE capybara.device_private_hosts
      SET revoked_at = now() - interval '11 minutes'
      WHERE id = ${hostId}`.execute(raw);
    const sweep = k.app.get(PrivateHostKills);
    // Inspect the sweep's row before commit, while the relay cannot deliver and delete it.
    await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        expect(await sweep.runOnce()).toBe(1);
        const reowed = await k.app
          .get(KernelDb)
          .selectFrom("outbox")
          .select(["queue", "job_name", "data", "org_id"])
          .where("job_id", "like", `${jobId}-w%`)
          .execute();
        expect(reowed).toEqual([
          {
            queue: MAINTENANCE_QUEUE_NAME,
            job_name: "device-private-host-revoke",
            data: { orgId, deviceId: s.deviceId, hostId },
            org_id: orgId,
          },
        ]);
      }),
    );
    expect((await killState(hostId)).kill_acked_at).toBeNull();
    // A late acknowledgement clears it. The sweep owes it no more.
    s.dev.killFails = false;
    await waitFor(
      async () => (await killState(hostId)).kill_acked_at !== null,
      30_000,
      "the kill acknowledged",
    );
    expect(await sweep.runOnce()).toBe(0);
  });
});

describe("sub-agents and unattended runs", () => {
  it("a sub-agent's ask surfaces in the root (subagent_waiting); deciding resumes the child", async () => {
    s = await setup({}, ["Agent", "Bash"]);
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:Agent:${JSON.stringify({
        description: "Fetch",
        prompt: `tool:Bash:${JSON.stringify(curl([DB]).input)}`,
        subagent_type: "general-purpose",
      })}`,
    );
    const waiting = (await waitFor(
      async () =>
        ofType(await eventsOf(db, s.conversationId), "subagent_waiting").find(
          (e) => e.payload.kind === "approval",
        ),
      30_000,
      "subagent_waiting in the root",
    )) as Extract<ConversationEvent, { type: "subagent_waiting" }>;
    const child = waiting.payload.subagentId;
    const [ask] = await pendingAsks(child);
    expect(ask?.requested_for).toBe(s.accountId);
    expect(waiting.payload).toMatchObject({ approvalId: ask?.id, requestedFor: s.accountId });
    expect(
      (await decide(ask?.id as string, { decision: "approve", digest, scope: "always" }))
        .statusCode,
    ).toBe(200);
    await waitFor(async () => (await results(child)).length > 0, 30_000, "the child's result");
    const [r] = await results(child);
    expect(r?.content.endsWith(`\n\n${privateRememberedNote([DB])}`)).toBe(true);
  });

  it("unattended, fail: no ask, the §8.3 note, missing_grants recorded", async () => {
    s = await setup();
    const store = new AutomationStore();
    const taskId = randomUUID();
    const taskRunId = randomUUID();
    const runId = randomUUID();
    await store.insertTask(db, {
      id: taskId,
      orgId,
      accountId: s.accountId,
      agentId: s.agentId,
      name: "Nightly",
      prompt: "Fetch.",
      trigger: { kind: "cron", expr: "0 9 * * *", timeZone: "UTC" },
      mode: "conversation",
      conversationId: s.conversationId,
      chat: null,
      model: null,
      effort: null,
      deviceId: s.deviceId,
      status: "active",
      nextRunAt: null,
      jitterSeconds: 0,
      expiresAt: null,
    });
    const task = await db
      .selectFrom("automations")
      .select(["updated_at", "device_grant_revision"])
      .where("id", "=", taskId)
      .executeTakeFirstOrThrow();
    await delegate({
      taskId,
      taskUpdatedAt: task.updated_at.toISOString(),
      expectedTaskRevision: task.device_grant_revision,
    });
    await store.insertRun(db, {
      id: taskRunId,
      taskId,
      orgId,
      scheduledFor: new Date(),
      trial: false,
      status: "running",
    });
    await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version,
        trigger_account_id, trigger_seq, automation_run_id)
      VALUES (${runId}, ${s.conversationId}, 'running', 1, ${s.accountId}, 0, ${taskRunId})`.execute(
      raw,
    );
    const call = curl([DB, "example.com"]);
    await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(s.conversationId, [
        {
          type: "assistant_message",
          runId,
          idemKey: assistantIdemKey(runId, 1),
          payload: {
            step: 1,
            stopReason: "tool_use",
            content: [{ type: "tool_call", id: "call-1", name: "Bash", input: call.input }],
          },
        } as never,
      ]),
    );
    const agent: AgentDefinition = {
      name: "Coder",
      instructions: "x",
      model: { provider: "model-fake", model: "fake-1" },
      disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
    } as AgentDefinition;
    const claim = await withOrgScope(orgId, () =>
      k.app.get(RunExecution).claim(s.conversationId, runId, randomUUID()),
    );
    if (!claim) throw new Error("the run could not be claimed");
    const step = {
      orgId,
      conversationId: s.conversationId,
      runId,
      step: 1,
      agentId: s.agentId,
      agentVersion: 1,
      agent,
      accountId: s.accountId,
      ...webCaller(s.accountId),
      signal: new AbortController().signal,
      unattended: { taskId, taskRunId, trial: false, unattendedAsk: "fail" },
    } satisfies ToolStepContext;
    const out = await withOrgScope(orgId, () =>
      k.app.get(RunExecution).withClaim(
        claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(step),
      ),
    );
    expect(out).toEqual({ kind: "done" });
    expect(allowedHosts(curlExecs()[0]?.args as ExecBody)).toEqual(["10.0.0.7"]);
    const [r] = await results();
    expect(r?.content.endsWith(`\n\n${unattendedNetworkNote([DB])}`)).toBe(true);
    expect(await asks()).toEqual([]);
    const row = await db
      .selectFrom("automation_runs")
      .select("missing_grants")
      .where("id", "=", taskRunId)
      .executeTakeFirstOrThrow();
    expect(row.missing_grants).toEqual([`network:${DB}`]);
  });
});
