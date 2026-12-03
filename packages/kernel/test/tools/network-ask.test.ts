import { randomUUID } from "node:crypto";
import type { NetworkBlockLayer } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from "vitest";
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
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { ESCALATION_RETRY_HINT } from "../../src/sandbox/review/permission-candidate.js";
import { NETWORK_ASK_CANCELLED_NOTE } from "../../src/tools/approvals.service.js";
import {
  addedToDeviceNote,
  addressEscalationNote,
  addressLayerNote,
  allowedOnceNote,
  deniedNote,
  expiredNote,
  skippedNote,
  tooManyNote,
  unattendedNetworkNote,
  unavailableHostNote,
} from "../../src/tools/network-asks.js";
import { ToolPipeline, type ToolStepContext } from "../../src/tools/pipeline.js";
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
import { webCaller } from "../helpers/step-context.js";

/**
 * The network ask in the tool pipeline (network ask-to-allow spec §6.2, §6.6–§6.9, §8.3, P1.7):
 * a foreground `Bash` on a dial-in device whose exec reports refused hosts. The run waits for
 * the device owner; each outcome writes the kept output plus its note and never runs the command
 * again. Model-fake drives the runs; a `fake-dial-in` machine answers the exec with
 * `network.blocked`, passing the hosts its operation scope's sandbox allowlist names.
 */
const CURL_ERR = "curl: (56) CONNECT tunnel failed, response 403";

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
        // the org allows *.example.com; anything else a device calls `device` becomes `org`
        sandbox: { limits: { egress: "allowlist", allowHosts: ["*.example.com"] } },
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

/** What the fake device refuses: host → layer it reports (hosts it was granted pass). */
interface Device {
  blocking: Map<string, NetworkBlockLayer>;
  /** Hosts the machine's own sandbox allows (its owner adds them, on the machine). */
  allowed: Set<string>;
  /** The provider's support allows running outside the sandbox (the hello says so). */
  outsideSandbox?: boolean;
  /** The provider's support reports the open public network (the hello says so). */
  openPublic?: boolean;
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
}

let s: Setup;

/** `curl <host>…`: the exec answer of the fake device. */
function answer(dev: Device) {
  return (req: KernelReq) => {
    switch (req.op) {
      case "resume":
        return "resumed";
      case "exec": {
        const args = req.args as ExecBody;
        const granted = new Set(grantedHosts(args));
        const hosts = args.command.startsWith("curl ") ? args.command.split(" ").slice(1) : [];
        const blocked = hosts.flatMap((host) => {
          const layer = dev.blocking.get(host);
          return layer === undefined || granted.has(host) || dev.allowed.has(host)
            ? []
            : [{ host, port: 443, layer }];
        });
        return {
          exitCode: blocked.length > 0 ? 56 : 0,
          stdout: blocked.length > 0 ? "" : "fetched\n",
          stderr: blocked.length > 0 ? `${CURL_ERR}\n` : "",
          truncated: false,
          timedOut: false,
          ...(blocked.length > 0 && { network: { blocked } }),
        };
      }
      default:
        return null;
    }
  };
}

/** An exec request body as the `fake-dial-in` provider relays it: its input and admitted scope. */
interface ExecBody {
  command: string;
  scope?: { network?: { kind: string; hosts?: string[] } };
}

/** The exact hosts the exec's admitted scope names in its sandbox allowlist (run grants too). */
const grantedHosts = (args: ExecBody): string[] =>
  args.scope?.network?.kind === "allowlist" ? [...(args.scope.network.hosts ?? [])] : [];

async function connect(deviceId: string, credential: string, dev: Device) {
  const machine = new FakeMachine(wsUrl, credential, answer(dev), { hello: false });
  open.push(machine);
  await machine.opened;
  machine.hello({
    outsideSandbox: dev.outsideSandbox === true,
    ...(dev.openPublic === true && { openPublic: true }),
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
  return machine;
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
  const dev: Device = { blocking: new Map(), allowed: new Set(), ...over };
  const machine = await connect(device.deviceId, device.credential, dev);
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
  await sql`UPDATE capybara.conversations SET device_id = ${device.deviceId}
    WHERE id = ${conversationId}`.execute(raw);
  return { accountId, req, ...device, agentId, conversationId, dev, machine };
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
    .select(["id", "status"])
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "network")
    .execute();

/** Waits for the `n`-th network ask of the conversation to be pending; returns it. */
const nextAsk = (conversationId = s.conversationId) =>
  waitFor(async () => (await pendingAsks(conversationId))[0], 15_000, "a pending network ask");

const decide = (id: string, payload: Record<string, unknown>) =>
  s.req({ method: "POST", url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`, payload });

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

describe("the ask and its outcomes", () => {
  beforeEach(async () => {
    s = await setup();
    s.dev.blocking.set("files.example.com", "device");
  });

  it("「这次允许」: the run waits, network_blocked + approval_requested; the kept output + once note; one exec; the next exec carries the run grant", async () => {
    await post([curl(["files.example.com"]), curl(["files.example.com"])]);
    const ask = await nextAsk();
    expect(ask).toMatchObject({ requested_for: s.accountId, scopes: ["once"] });
    expect(ask.detail).toMatchObject({
      deviceId: s.deviceId,
      hosts: [{ host: "files.example.com", port: 443 }],
      command: "curl files.example.com",
      description: "Fetch",
      result: { isError: false },
    });
    await waitFor(async () => (await runStatus()) === "waiting", 10_000, "run waiting");
    const evs = await eventsOf(db, s.conversationId);
    const blocked = ofType(evs, "network_blocked");
    expect(blocked.map((e) => e.payload.hosts)).toEqual([
      [{ host: "files.example.com", port: 443, layer: "device" }],
    ]);
    expect(ofType(evs, "approval_requested")[0]?.payload.network).toEqual({
      hosts: ["files.example.com"],
    });
    expect(ofType(evs, "tool_result")).toEqual([]);
    expect(curlExecs()).toHaveLength(1);

    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [first, second] = await results();
    expect(first?.content).toContain(CURL_ERR);
    expect(first?.content).toContain("[exit code: 56]");
    expect(first?.content.endsWith(`\n\n${allowedOnceNote(["files.example.com"])}`)).toBe(true);
    expect(first?.view).toMatchObject({ kind: "command", exitCode: 56 });
    // the first command never ran again; the second ran with the run grant and passed
    const execs = curlExecs();
    expect(execs).toHaveLength(2);
    expect(grantedHosts(execs[0]?.args as ExecBody)).not.toContain("files.example.com");
    expect(grantedHosts(execs[1]?.args as ExecBody)).toContain("files.example.com");
    expect(second?.content).toContain("fetched");
    expect(second?.content).not.toContain("[network]");
    // display-only: no model request carries network_blocked or the ask's hosts
    const requests = ofType(await eventsOf(db, s.conversationId), "model_call").map((e) =>
      JSON.stringify(e.payload.request),
    );
    for (const r of requests) expect(r).not.toContain("network_blocked");
    // tool.called audited once, when the command ran
    const called = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "tool.called")
      .where("target", "=", s.conversationId)
      .execute();
    expect(called).toHaveLength(2);
  });

  it("an ask made before the org narrowed its ceiling is approved, but the next exec does not carry the host", async () => {
    await post([curl(["files.example.com"]), curl(["files.example.com"])]);
    const ask = await nextAsk();
    // meanwhile the org's ceiling becomes a hard allowlist that leaves the host out
    await sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
      deviceNetwork: { ceiling: "allowlist", excludedHosts: ["*.example.com"] },
    })}::jsonb WHERE id = ${orgId}`.execute(raw);
    onTestFinished(async () => {
      await sql`UPDATE capybara.orgs SET settings = '{}'::jsonb WHERE id = ${orgId}`.execute(raw);
    });
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    // whatever the second call became, no exec carried the host past the new ceiling
    for (const exec of curlExecs())
      expect(grantedHosts(exec.args as ExecBody)).not.toContain("files.example.com");
  });

  // a device following its org's hosts has no list of its own to add to: "this run" only
  it("no list of its own: only once is offered; always is refused, nothing is written", async () => {
    await post([curl(["files.example.com"])]);
    const ask = await nextAsk();
    expect(ask.scopes).toEqual(["once"]);
    expect(ask.detail).toMatchObject({ appliesAt: "next-command" });
    const res = await decide(ask.id, { decision: "approve", scope: "always" });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe(
      "approval.scope_not_allowed",
    );
    expect(s.machine.frames.filter((f) => f.type === "req" && f.op === "policy")).toEqual([]);
    expect((await decide(ask.id, { decision: "approve", scope: "once" })).statusCode).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content.endsWith(`\n\n${allowedOnceNote(["files.example.com"])}`)).toBe(true);
    expect(curlExecs()).toHaveLength(1);
  });

  // device-provider spec §6.3: per-operation hosts offer both; "add to this device's list" adds
  // the host (from the next command), writes no run grant and never runs the command again
  it("a list of its own: once and always; always adds the host from the next command, no rerun", async () => {
    const own = await s.req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/devices/${s.deviceId}`,
      payload: { network: { mode: "allowlist", hosts: ["api.example.com"] } },
    });
    expect(own.statusCode, own.body).toBe(200);
    await post([curl(["files.example.com"]), curl(["files.example.com"])]);
    const ask = await nextAsk();
    expect(ask.scopes).toEqual(["once", "always"]);
    expect(ask.detail).toMatchObject({ appliesAt: "next-command" });
    const res = await decide(ask.id, { decision: "approve", scope: "always" });
    expect(res.statusCode, res.body).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const device = await s.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/devices/${s.deviceId}`,
    });
    expect(
      (device.json() as { device: { sandbox: { allowedDomains: string[] } } }).device.sandbox
        .allowedDomains,
    ).toEqual(["api.example.com", "files.example.com"]);
    const [first, second] = await results();
    expect(
      first?.content.endsWith(`\n\n${addedToDeviceNote(["files.example.com"], "next-command")}`),
    ).toBe(true);
    // the asking command never ran again; the next one reached the host through the device's list
    const execs = curlExecs();
    expect(execs).toHaveLength(2);
    expect(second?.content).toContain("fetched");
    // no run grant was written for it
    expect(
      await db
        .selectFrom("approvals")
        .select("scope")
        .where("id", "=", ask.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ scope: "always" });
  });

  it("deny with a reason: the denied note with the reason; the host is not asked again in the run", async () => {
    await post([curl(["files.example.com"]), curl(["files.example.com"])]);
    const ask = await nextAsk();
    expect(
      (await decide(ask.id, { decision: "deny", reason: "Not on this machine" })).statusCode,
    ).toBe(200);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [first, second] = await results();
    expect(
      first?.content.endsWith(`\n\n${deniedNote(["files.example.com"], "Not on this machine")}`),
    ).toBe(true);
    // the second command ran, was refused again and got the denied note without an ask
    expect(curlExecs()).toHaveLength(2);
    expect(second?.content.endsWith(`\n\n${deniedNote(["files.example.com"])}`)).toBe(true);
    expect(await asks()).toHaveLength(1);
  });

  it("expired: the expired note with the timeout's hours", async () => {
    await post([curl(["files.example.com"])]);
    const ask = await nextAsk();
    // asked 24h ago (the default tools.approvalTimeoutHours): the note says how long it waited
    await sql`UPDATE capybara.approvals SET created_at = now() - interval '24 hours',
      expires_at = now() - interval '1 second' WHERE id = ${ask.id}`.execute(raw);
    await withOrgScope(orgId, () => k.app.get(Waits).expire("approval", ask.id));
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content.endsWith(`\n\n${expiredNote(["files.example.com"], 24)}`)).toBe(true);
    expect(curlExecs()).toHaveLength(1);
  });

  it("a reply skips the ask: the skipped note; the run goes on with the reply", async () => {
    await post([curl(["files.example.com"])]);
    await nextAsk();
    await waitFor(async () => (await runStatus()) === "waiting", 10_000, "run waiting");
    await postMessage(s.req, orgId, s.conversationId, "echo:never mind");
    // the waiting run resumes and takes the reply in (the person leads, spec §6.7)
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content.endsWith(`\n\n${skippedNote(["files.example.com"])}`)).toBe(true);
    expect(curlExecs()).toHaveLength(1);
  });

  it("abort: the kept output + the cancelled note", async () => {
    await post([curl(["files.example.com"])]);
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

describe("not asked", () => {
  it("org and address layers: immediate notes and network_blocked, no ask (the org layer is the kernel's)", async () => {
    s = await setup({ outsideSandbox: true });
    // the org's allowlist network ceiling is hard: a host beyond its list is the org's layer
    // (under an open ceiling the kernel's bounds alone would let the person grant it)
    await sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
      deviceNetwork: { ceiling: "allowlist" },
    })}::jsonb WHERE id = ${orgId}`.execute(raw);
    onTestFinished(async () => {
      await sql`UPDATE capybara.orgs SET settings = '{}'::jsonb WHERE id = ${orgId}`.execute(raw);
    });
    // the provider reports api.foo.com at the org's layer (the org's list does not name it)
    s.dev.blocking.set("api.foo.com", "org");
    s.dev.blocking.set("10.0.0.5", "address");
    await post([curl(["api.foo.com", "10.0.0.5"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    // the reply names who adds the host (the per-call host ceiling's refusal), and that only a
    // command run outside the sandbox reaches a private address (the provider's support allows it)
    expect(
      r?.content.endsWith(
        `\n\n${unavailableHostNote("api.foo.com", "an organization admin adds api.foo.com to the organization's device network list")}\n${addressLayerNote(["10.0.0.5"])}`,
      ),
    ).toBe(true);
    expect(await asks()).toEqual([]);
    const blocked = ofType(await eventsOf(db, s.conversationId), "network_blocked");
    expect(blocked[0]?.payload.hosts).toEqual([
      { host: "api.foo.com", port: 443, layer: "org" },
      { host: "10.0.0.5", port: 443, layer: "address" },
    ]);
    // network_blocked comes before the call's result
    const evs = await eventsOf(db, s.conversationId);
    const at = (t: string) => evs.findIndex((e) => e.type === t);
    expect(at("network_blocked")).toBeLessThan(at("tool_result"));
  });

  // one instruction about running outside the sandbox: the address note states only that a
  // command run outside the sandbox reaches the address (the allowlist network), so the denial
  // line keeps its retry part and drops the closed-address lead the note already says
  it("an address note that states only the fact: the denial line keeps just the retry part", async () => {
    s = await setup({ outsideSandbox: true });
    s.dev.blocking.set("10.0.0.5", "address");
    await post([curl(["10.0.0.5"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(
      r?.content.endsWith(
        `[exit code: 56]\n[sandbox]${ESCALATION_RETRY_HINT}\n\n${addressLayerNote(["10.0.0.5"])}`,
      ),
    ).toBe(true);
    expect(r?.content).not.toContain("The OS sandbox may have blocked");
  });

  it("an address note that says how to run outside the sandbox replaces the denial line", async () => {
    s = await setup({ outsideSandbox: true, openPublic: true });
    s.dev.blocking.set("10.0.0.5", "address");
    await post([curl(["10.0.0.5"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content.endsWith(`[exit code: 56]\n\n${addressEscalationNote(["10.0.0.5"])}`)).toBe(
      true,
    );
    expect(r?.content).not.toContain("[sandbox]");
  });

  it("a refusal with no address note keeps the whole denial line", async () => {
    s = await setup({ outsideSandbox: true });
    // an org-layer host: not asked, a note naming who adds it (no address note)
    await sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
      deviceNetwork: { ceiling: "allowlist" },
    })}::jsonb WHERE id = ${orgId}`.execute(raw);
    onTestFinished(async () => {
      await sql`UPDATE capybara.orgs SET settings = '{}'::jsonb WHERE id = ${orgId}`.execute(raw);
    });
    s.dev.blocking.set("api.foo.com", "org");
    await post([curl(["api.foo.com"])]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const [r] = await results();
    expect(r?.content).toContain(
      `[exit code: 56]\n[sandbox] The OS sandbox may have blocked this command's connection: private and local addresses are closed inside the sandbox, and so is any host the sandbox network does not allow.${ESCALATION_RETRY_HINT}\n\n[network] api.foo.com`,
    );
  });

  it("background Bash is not asked", async () => {
    s = await setup();
    s.dev.blocking.set("files.example.com", "device");
    await post([curl(["files.example.com"], { run_in_background: true })]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await asks()).toEqual([]);
    expect(ofType(await eventsOf(db, s.conversationId), "network_blocked")).toEqual([]);
  });

  it("at most 5 asks per run; then the too-many note", async () => {
    s = await setup();
    const hosts = Array.from({ length: 6 }, (_, i) => `h${i}.example.com`);
    for (const h of hosts) s.dev.blocking.set(h, "device");
    await post(hosts.map((h) => curl([h])));
    for (let i = 0; i < 5; i++) {
      const ask = await nextAsk();
      expect((await decide(ask.id, { decision: "deny" })).statusCode).toBe(200);
    }
    await waitForTerminal(db, s.conversationId, 1, 30_000);
    const rs = await results();
    expect(rs).toHaveLength(6);
    expect(rs[5]?.content.endsWith(`\n\n${tooManyNote(["h5.example.com"])}`)).toBe(true);
    expect(await asks()).toHaveLength(5);
  });
});

describe("sub-agents and unattended runs", () => {
  it("a sub-agent's ask surfaces in the root (subagent_waiting); deciding resumes the child", async () => {
    s = await setup({}, ["Agent", "Bash"]);
    s.dev.blocking.set("files.example.com", "device");
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:Agent:${JSON.stringify({
        description: "Fetch",
        prompt: `tool:Bash:${JSON.stringify(curl(["files.example.com"]).input)}`,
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
    expect((await decide(ask?.id as string, { decision: "approve" })).statusCode).toBe(200);
    await waitFor(async () => (await results(child)).length > 0, 30_000, "the child's result");
    const [r] = await results(child);
    expect(r?.content.endsWith(`\n\n${allowedOnceNote(["files.example.com"])}`)).toBe(true);
  });

  it("unattended, fail: no ask, the §8.3 note, missing_grants recorded (device and org layers)", async () => {
    s = await setup();
    // the org's allowlist network ceiling is hard: a host beyond its list is the org's layer
    // (under an open ceiling the kernel's bounds alone would let the person grant it)
    await sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
      deviceNetwork: { ceiling: "allowlist" },
    })}::jsonb WHERE id = ${orgId}`.execute(raw);
    onTestFinished(async () => {
      await sql`UPDATE capybara.orgs SET settings = '{}'::jsonb WHERE id = ${orgId}`.execute(raw);
    });
    s.dev.blocking.set("files.example.com", "device");
    // the provider reports api.foo.com at the org's layer (the org's list does not name it)
    s.dev.blocking.set("api.foo.com", "org");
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
    const call = curl(["files.example.com", "api.foo.com"]);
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
    // a tool step runs under its run's execution claim (managed operations revalidate it)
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
      unattended: {
        taskId,
        taskRunId,
        trial: false,
        unattendedAsk: "fail",
      },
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
    expect(
      r?.content.endsWith(
        `\n\n${unattendedNetworkNote(["files.example.com"])}\n${unavailableHostNote("api.foo.com", "an organization admin adds api.foo.com to the organization's device network list")}`,
      ),
    ).toBe(true);
    expect(await asks()).toEqual([]);
    const row = await db
      .selectFrom("automation_runs")
      .select("missing_grants")
      .where("id", "=", taskRunId)
      .executeTakeFirstOrThrow();
    expect([...(row.missing_grants as string[])].sort()).toEqual([
      "network:api.foo.com",
      "network:files.example.com",
    ]);
  });
});
