import { randomUUID } from "node:crypto";
import {
  OPERATION_RULES_MAX_APPROVALS,
  type SignedApproval,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { AutomationStore } from "../../src/automations/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { RunExecution } from "../../src/runtime/run-execution.js";
import { Waits } from "../../src/runtime/waits.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PrivateHostKills } from "../../src/sandbox/private-host-kills.js";
import { DevicePrivateHosts } from "../../src/sandbox/private-hosts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { NETWORK_ASK_CANCELLED_NOTE } from "../../src/tools/approvals.service.js";
import {
  deniedNote,
  expiredNote,
  privateRememberedNote,
  skippedNote,
  tooManyNote,
  unattendedNetworkNote,
} from "../../src/tools/network-asks.js";
import { ToolPipeline, type ToolStepContext } from "../../src/tools/pipeline.js";
import { ToolAskReview } from "../../src/tools/tool-review.js";
import { legacyDbFor } from "../helpers/conversations.js";
import {
  approvalSigningRequests,
  pinTestDeviceKey,
  signNarrowDelegation,
} from "../helpers/device-signing.js";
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
import { webCaller } from "../helpers/step-context.js";

/**
 * The private-host ask on a device with an owner (device model simplification design §5.2, §5.3,
 * §6.2, §6.9; core#1556 phase 1 Task 11): a foreground `Bash` whose exec report names a private
 * address it was refused (`network.asks`). The run waits for the device's owner, who allows it on
 * the device by signing (remembered until revoked) or denies it. Without a delegation even the
 * automatic profiles ask the person to sign. The public internet never asks,
 * metadata never asks, and every private host reached is audited once per (operation, host).
 * Model-fake drives the runs; a `fake-dial-in` machine answers each exec from the rules its
 * operation carries (`scope.rules.privateHosts`).
 */
const origin = "https://cap.example";
const CURL_ERR = "curl: (7) Failed to connect: the private address is not allowed";
const DB = "db.corp:5432";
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

/** The machine: which requested hosts are private (the rest is the open internet). */
interface Device {
  private: Set<string>;
  /** A misbehaving machine that reports metadata as askable (the kernel never asks it). */
  reportMetadata?: boolean;

  /** The machine refuses every `killTagged` while set. */
  killFails?: boolean;
  /** The tags of every `killTagged` the machine got, in order. */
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
  signing: Awaited<ReturnType<typeof pinTestDeviceKey>>;
}

let s: Setup;

/** An exec request body as the `fake-dial-in` provider relays it: its input and admitted scope. */
const invalidSignature = "A".repeat(96);
interface ExecBody {
  command: string;
  scope?: { rules?: { privateHosts?: string[]; approvals?: SignedApproval[] } };
}

/** The private hosts the exec's operation rules let it reach. */
const allowedHosts = (args: ExecBody): string[] => [...(args.scope?.rules?.privateHosts ?? [])];

/** `curl <host>…`: a private host the rules do not carry is refused and reported as an ask. */
function answer(dev: Device) {
  return (req: KernelReq) => {
    switch (req.op) {
      case "resume":
        return "resumed";
      case "signed":
        return { applied: true };
      case "killTagged": {
        dev.kills?.push([...((req.args as { tags?: string[] }).tags ?? [])]);
        return dev.killFails === true
          ? { error: { kind: "error", message: "the machine could not kill now" } }
          : {};
      }
      case "exec": {
        const args = req.args as ExecBody;
        const allowed = new Set(allowedHosts(args));
        for (const proof of args.scope?.rules?.approvals ?? [])
          if (proof.signature.signature === invalidSignature)
            allowed.delete(proof.statement.subject);
        const hosts = args.command.startsWith("curl ") ? args.command.split(" ").slice(1) : [];
        const priv = hosts.filter((h) => dev.private.has(h));
        const asks = priv.filter((h) => !allowed.has(h));
        const reached = priv.filter((h) => allowed.has(h));
        const metadata = dev.reportMetadata === true && hosts.includes(METADATA);
        const refused = asks.length > 0 || metadata;
        return {
          exitCode: refused ? 7 : 0,
          stdout: refused ? "" : "fetched\n",
          stderr: refused ? `${CURL_ERR}\n` : "",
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
  const machine = new FakeMachine(wsUrl, credential, answer(dev), { hello: false });
  open.push(machine);
  await machine.opened;
  machine.hello({ outsideSandbox: false, openPublic: true });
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
  return machine;
}

async function setup(
  over: Partial<Device> = {},
  tools = ["Bash"],
  profile = "request-approval",
): Promise<Setup> {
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
  const machine = await connect(device.deviceId, device.credential, dev);
  const signing = await pinTestDeviceKey(db, {
    orgId,
    accountId,
    deviceId: device.deviceId,
    origin,
  });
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
    SET device_id = ${device.deviceId}, permission_profile = ${profile}
    WHERE id = ${conversationId}`.execute(raw);
  return { accountId, req, ...device, agentId, conversationId, dev, machine, signing };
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

async function signAsk(id: string) {
  const row = await db
    .selectFrom("approvals")
    .select("detail")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  for (const signingRequest of approvalSigningRequests(row.detail)) {
    const response = await s.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/signing-requests/${signingRequest.id}/assertion`,
      payload: await s.signing.sign(signingRequest.statement),
    });
    expect(response.statusCode, response.body).toBe(204);
  }
}

const decide = async (id: string, payload: Record<string, unknown>) => {
  if (payload.decision === "approve" && payload.scope === "always") await signAsk(id);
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

describe("the private-host ask and its outcomes", () => {
  beforeEach(async () => {
    s = await setup();
  });

  it("asks on first private access", async () => {
    await post([curl([DB])]);
    const ask = await nextAsk();
    expect(ask).toMatchObject({ requested_for: s.accountId, scopes: ["always"] });
    expect(ask.detail).toMatchObject({
      class: "private",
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
    // "Allow on this device" or "Deny": no run grant option
    const once = await decide(ask.id, { decision: "approve", scope: "once" });
    expect(once.statusCode).toBe(409);
    // the public internet is open: a public host never asks
    expect(curlExecs()).toHaveLength(1);
  });

  async function storeRejectedProof() {
    const proof = await s.signing.privateHost(DB);
    await db
      .insertInto("device_private_hosts")
      .values({
        id: randomUUID(),
        org_id: orgId,
        device_id: s.deviceId,
        granted_by: s.accountId,
        host: DB,
        signature: JSON.stringify({
          ...proof,
          signature: { ...proof.signature, signature: invalidSignature },
        }),
      })
      .execute();
    return statementDigestId(proof.statement);
  }

  const submitRecovery = (id: string) =>
    s.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`,
      payload: { decision: "approve", scope: "always" },
    });

  it("a signed recovery cannot restore a revoked host", async () => {
    await storeRejectedProof();
    await post([curl([DB])]);
    const ask = await nextAsk();
    await signAsk(ask.id);
    const { id: hostId } = await db
      .selectFrom("device_private_hosts")
      .select("id")
      .where("device_id", "=", s.deviceId)
      .where("host", "=", DB)
      .executeTakeFirstOrThrow();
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
    const response = await submitRecovery(ask.id);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.body).toContain("changed. Approve again");
    expect((await remembered()).filter((row) => !row.revoked_at)).toEqual([]);
  });

  it("a signed recovery cannot replace a different row holding the same proof", async () => {
    await storeRejectedProof();
    await post([curl([DB])]);
    const ask = await nextAsk();
    await signAsk(ask.id);
    const replacementId = randomUUID();
    await db
      .updateTable("device_private_hosts")
      .set({ id: replacementId })
      .where("device_id", "=", s.deviceId)
      .where("host", "=", DB)
      .executeTakeFirstOrThrow();
    const response = await submitRecovery(ask.id);
    expect(response.statusCode, response.body).toBe(409);
    expect(await remembered()).toMatchObject([{ approval_id: null, revoked_at: null }]);
  });

  it("only one of two concurrent recoveries can replace the same proof", async () => {
    await storeRejectedProof();
    const other = await createConv(s.req, orgId, s.agentId);
    await sql`UPDATE capybara.conversations
      SET device_id = ${s.deviceId}, permission_profile = 'request-approval'
      WHERE id = ${other}`.execute(raw);
    await post([curl([DB])]);
    const first = await nextAsk();
    await post([curl([DB])], other);
    const second = await nextAsk(other);
    await signAsk(first.id);
    await signAsk(second.id);
    const ids = [first.id, second.id];
    const decisions = await Promise.all(ids.map(submitRecovery));
    expect(decisions.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(decisions.find((r) => r.statusCode === 409)?.body).toContain("changed. Approve again");
    const winner = ids[decisions.findIndex((r) => r.statusCode === 200)];
    expect(await remembered()).toMatchObject([{ approval_id: winner, revoked_at: null }]);
    expect(await auditsOf("device.private_host_granted")).toHaveLength(1);
  });

  it("replaces a rejected proof so the next command reaches the host", async () => {
    const digest = await storeRejectedProof();
    await post([curl([DB]), curl([DB])]);
    const ask = await nextAsk();
    const api = await s.req({ method: "GET", url: `/api/v1/orgs/${orgId}/approvals/${ask.id}` });
    expect(api.json().approval.detail).toMatchObject({ replacingHosts: [DB] });
    expect(api.json().approval.detail).not.toHaveProperty("predecessors");
    expect(approvalSigningRequests(ask.detail)[0]?.statement.text?.en).toContain(
      "Replace the invalid remembered approval",
    );
    expect((await decide(ask.id, { decision: "approve", scope: "always" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20000);
    const proofs = curlExecs().map((f) =>
      (f.args as ExecBody).scope?.rules?.approvals?.find((a) => a.statement.subject === DB),
    );
    const ops = await db
      .selectFrom("device_signed_ops")
      .select("payload")
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(ops.map((o) => o.payload)).toContainEqual({ type: "revocations", digests: [digest] });
    expect(proofs[0]?.signature.signature).toBe(invalidSignature);
    expect(proofs[1]?.signature.signature).toBeTruthy();
    expect(proofs[1]?.signature.signature).not.toBe(invalidSignature);
    expect((await results())[1]?.content).toContain("fetched");
  });

  it("asks again and names a remembered host the machine blocked", async () => {
    await storeRejectedProof();
    await post([curl([DB])]);
    const ask = await nextAsk();
    expect(allowedHosts(curlExecs()[0]?.args as ExecBody)).toContain(DB);
    expect(ask.detail).toMatchObject({ class: "private", hosts: [{ host: DB, port: 5432 }] });
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20000);
    const text = (await results())[0]?.content;
    expect(text).toContain(DB);
    expect(text).toContain("remove and re-approve it on the device page");
  });

  it("person's approval is remembered for the device", async () => {
    await post([curl([DB]), curl([DB])]);
    const ask = await nextAsk();
    expect((await decide(ask.id, { decision: "approve", scope: "always" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [first, second] = await results();
    expect(first?.content).toContain(CURL_ERR);
    expect(first?.content.endsWith(`\n\n${privateRememberedNote([DB])}`)).toBe(true);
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

/** Selects Full access for the conversation through the route, with the device's consent. */
async function fullAccess(conv: string): Promise<void> {
  await signNarrowDelegation(s.req, orgId, s.deviceId, conv, s.signing);
  const url = `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`;
  const view = (await s.req({ method: "GET", url })).json() as {
    revision: number;
    scopeRevision: string | null;
  };
  const res = await s.req({
    method: "PATCH",
    url,
    payload: {
      profile: "full-access",
      expectedRevision: view.revision,
      ...(view.scopeRevision !== null && { consentScopeRevision: view.scopeRevision }),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
}

describe("private addresses without a covering delegation", () => {
  it("Approve for me asks the person to sign", async () => {
    s = await setup({}, ["Bash"], "approve-for-me");
    const review = vi.spyOn(k.app.get(ToolAskReview), "review");
    try {
      await post([curl([DB])]);
      const ask = await nextAsk();
      expect(approvalSigningRequests(ask.detail)).toHaveLength(1);
      expect(review).not.toHaveBeenCalled();
      expect(await remembered()).toEqual([]);
      expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    } finally {
      review.mockRestore();
    }
  });

  it("Full access asks the person to sign", async () => {
    s = await setup();
    await post([curl(["example.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    await fullAccess(s.conversationId);
    await post([curl([DB])]);
    const ask = await nextAsk();
    expect(approvalSigningRequests(ask.detail)).toHaveLength(1);
    expect(await remembered()).toEqual([]);
    expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
  });
});

describe("not asked", () => {
  it("metadata never asks", async () => {
    // a machine that reports a metadata address as askable: the kernel never asks about it
    s = await setup({ reportMetadata: true });
    await post([curl([METADATA, "example.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    expect(ofType(await eventsOf(db, s.conversationId), "network_blocked")).toEqual([]);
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
            signature: await s.signing.privateHost(host),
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
    const rows = await Promise.all(
      Array.from({ length: OPERATION_RULES_MAX_APPROVALS + 1 }, async (_, i) => {
        const host = `10.1.0.${i + 1}`;
        return {
          id: randomUUID(),
          org_id: orgId,
          device_id: s.deviceId,
          host,
          granted_by: s.accountId,
          signature: JSON.stringify(await s.signing.privateHost(host)),
        };
      }),
    );
    await db.insertInto("device_private_hosts").values(rows).execute();
    await post([curl([DB])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    const content = (await results()).at(-1)?.content ?? "";
    expect(content).toContain("This computer has no space for another remembered approval.");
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
    // a first command starts the device: its instance is what a kill is sent to
    await post([curl(["example.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const hostId = await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app
          .get(PermissionAuthorityLock)
          .acquire({ orgId, deviceId: s.deviceId }, { kind: "write", level: "device" });
        return (
          await k.app.get(DevicePrivateHosts).rememberLocked({
            orgId,
            deviceId: s.deviceId,
            host: DB,
            approvalId: null,
            grantedBy: s.accountId,
          })
        ).id;
      }),
    );
    const owed = async () =>
      (
        await db
          .selectFrom("device_private_hosts")
          .select(["revoked_at", "kill_tags", "kill_acked_at"])
          .where("id", "=", hostId)
          .executeTakeFirstOrThrow()
      ).kill_acked_at === null;
    // revoked with nothing running: the owed job acknowledges at once
    expect(
      await withOrgScope(orgId, () =>
        k.app
          .get(DevicePrivateHosts)
          .revoke({ orgId, deviceId: s.deviceId, hostId, actorAccountId: s.accountId }),
      ),
    ).toBe(true);
    await waitFor(async () => !(await owed()), 15_000, "the empty kill acknowledged");

    // a kill the machine keeps refusing, owed long enough ago that its job ran out
    s.dev.killFails = true;
    await sql`UPDATE capybara.device_private_hosts
      SET kill_tags = '{op-held-1}', kill_acked_at = NULL, revoked_at = now() - interval '11 minutes'
      WHERE id = ${hostId}`.execute(raw);
    const sweep = k.app.get(PrivateHostKills);
    expect(await sweep.runOnce()).toBe(1);
    const reowed = await db
      .selectFrom("outbox")
      .select("job_id")
      .where("job_id", "like", `device-private-host-revoke-${hostId}-w%`)
      .execute();
    expect(reowed).toHaveLength(1);
    // the job is retried while the machine refuses; the row stays owed
    await waitFor(
      async () => kills.filter((t) => t.includes("op-held-1")).length >= 2,
      30_000,
      "the kill retried",
    );
    expect(await owed()).toBe(true);
    // a late acknowledgement clears it; the sweep owes it no more
    s.dev.killFails = false;
    await waitFor(async () => !(await owed()), 30_000, "the kill acknowledged");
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
      (await decide(ask?.id as string, { decision: "approve", scope: "always" })).statusCode,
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
