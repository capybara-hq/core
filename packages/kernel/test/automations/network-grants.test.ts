import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS, type ExecRequest } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { AutomationsService } from "../../src/automations/automations.service.js";
import { networkGrantRefusal } from "../../src/automations/grant-rules.js";
import { AutomationStore } from "../../src/automations/store.js";
import type { UnattendedRun } from "../../src/automations/unattended.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { type ExpectedEnrollment, readEnrollment } from "../../src/devices/owner-consent.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { RunExecution } from "../../src/runtime/run-execution.js";
import { NetworkGrants, type NetworkRunState } from "../../src/sandbox/network-grants.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { CommandReviewService } from "../../src/sandbox/review/review.service.js";
import {
  planNetworkAsk,
  taskGrantIgnoredNote,
  unattendedNetworkNote,
} from "../../src/tools/network-asks.js";
import { ToolPipeline } from "../../src/tools/pipeline.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { EnvelopeMachine as FakeMachine, type KernelReq } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createConv,
  createOrgWithProviders,
  enableExtensions,
  eventsOf,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { webCaller } from "../helpers/step-context.js";

/**
 * Automation network grants (network ask-to-allow spec §8.1, §8.3; plan P2.4, P-D7): the
 * rule for a `network:<host>` grant, adding grants on the route, the difference between historical
 * task grants and execution authority, the missing domains and the inbox item, and the
 * distinct scopes of a remembered private host and an explicit task delegation.
 */

const OPEN = { network: { kind: "allowlist" as const, hosts: ["*.example.com"] } };
/** A private address the fake machine refuses until a rule carries it. */
const origin = "https://cap.example";
const DB = "db.corp:5432";

describe("networkGrantRefusal", () => {
  const cases: [string, string | null][] = [
    ["files.example.com", null],
    ["*.example.com", "not_grantable"],
    ["10.0.0.5", "not_grantable"],
    ["printer.local", "not_grantable"],
    ["Files.Example.com", "not_grantable"],
    ["api.foo.com", "needs_admin"],
  ];
  it.each(cases)("%s → %s", (host, code) => {
    expect(networkGrantRefusal(host, { limits: OPEN })?.code ?? null).toBe(code);
  });

  it("an empty allowlist refuses every host; the open network admits every valid one", () => {
    expect(
      networkGrantRefusal("a.example.com", {
        limits: { network: { kind: "allowlist", hosts: [] } },
      })?.code,
    ).toBe("needs_admin");
    expect(
      networkGrantRefusal("a.foo.com", { limits: { network: { kind: "open-public", hosts: [] } } }),
    ).toBeNull();
  });
});

describe("planNetworkAsk with task grants", () => {
  const run = (taskGranted: string[]): NetworkRunState => ({
    granted: new Set(),
    refused: new Set(),
    asks: 0,
    pending: false,
    taskGranted: new Set(taskGranted),
  });
  const unattended: UnattendedRun = {
    taskId: "t",
    taskRunId: "tr",
    trial: false,
    unattendedAsk: "fail",
  };

  it("a task-granted host the device still refused: the ignored note, no ask, no missing grant", () => {
    const plan = planNetworkAsk(
      [
        { host: "files.example.com", port: 443, layer: "device" },
        { host: "other.example.com", port: 443, layer: "device" },
      ],
      run(["files.example.com"]),
      { offer: () => ({ scopes: ["once"], appliesAt: "next-command" }), unattended },
    );
    expect(plan.ask).toEqual([]);
    expect(plan.missingGrants).toEqual(["network:other.example.com"]);
    expect(plan.notes).toEqual([
      taskGrantIgnoredNote(["files.example.com"]),
      unattendedNetworkNote(["other.example.com"]),
    ]);
  });
});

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

/** The fake device: the requested hosts it treats as private (the rest is the open internet). */
interface Device {
  private: Set<string>;
}

interface Setup {
  accountId: string;
  req: Req;
  deviceId: string;
  agentId: string;
  conversationId: string;
  machine: FakeMachine;
  respond: (req: KernelReq) => void;
  enrollment: ExpectedEnrollment;
}

function answer(dev: Device, workspace: string) {
  return (req: KernelReq) => {
    switch (req.op) {
      case "create":
        return {
          roots: {
            ...DEFAULT_SANDBOX_ROOTS,
            workspace,
          },
        };
      case "resume":
        return { state: "resumed" };
      case "exec": {
        const args = req.args as ExecRequest;
        const allowed = new Set(args.rules.privateHosts);
        const hosts = args.command.startsWith("curl ") ? args.command.split(" ").slice(1) : [];
        const priv = hosts.filter((h) => dev.private.has(h));
        const asks = priv.filter((h) => !allowed.has(h));
        return {
          exitCode: asks.length > 0 ? 7 : 0,
          stdout: asks.length > 0 ? "" : "fetched\n",
          stderr: asks.length > 0 ? "curl: (7) refused\n" : "",
          truncated: false,
          timedOut: false,
          network: { asks, privateAccess: priv.filter((h) => allowed.has(h)) },
        };
      }
      default:
        return null;
    }
  };
}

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
        devices: {
          network: { mode: "allowlist", hosts: ["*.example.com", "api.foo.com"] },
          dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 },
        },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
  await enableExtensions(raw, orgId, "fake-dial-in");
  await sql`UPDATE capybara.orgs SET settings = settings || '{"deviceNetwork":{"hosts":["*.example.com"]}}'::jsonb WHERE id = ${orgId}`.execute(
    raw,
  );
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

async function setup(workspace?: string, holdExec = false): Promise<Setup> {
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
  const dev: Device = { private: new Set([DB, "10.0.0.9"]) };
  const consent = { epoch: randomUUID(), revision: 1, outsideSandbox: false, hostServices: false };
  const reply = answer(dev, workspace ?? `/home/me/.capybara/workspace/${device.deviceId}`);
  const machine = new FakeMachine(
    wsUrl,
    device.credential,
    (req) => (holdExec && req.op === "exec" ? undefined : reply(req)),
    {
      hello: false,
    },
  );
  open.push(machine);
  await machine.opened;
  machine.hello({ home: "/home/me", consent });
  await machine.ready;
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(device.deviceId))) !== null,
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
        disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const agentId = (res.json() as { agent: { id: string } }).agent.id;
  const conversationId = await createConv(req, orgId, agentId);
  await sql`UPDATE capybara.conversations SET device_policy='auto',device_id = ${device.deviceId}
    WHERE id = ${conversationId}`.execute(raw);
  const enrollment = {
    machineId: device.machineId,
    epoch: consent.epoch,
    ceilingRevision: consent.revision,
  };
  expect(await readEnrollment(db, { orgId, accountId, deviceId: device.deviceId })).toEqual({
    machineId: device.machineId,
    ceiling: consent,
  });
  return {
    accountId,
    req,
    deviceId: device.deviceId,
    agentId,
    conversationId,
    machine,
    respond: (req) => machine.respond(req.id, reply(req)),
    enrollment,
  };
}

const base = () => `/api/v1/orgs/${orgId}/automations`;
const codeOf = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

/** A `new` task on the setup's device, through the route. */
async function createTask(s: Setup, grants: string[] = []): Promise<string> {
  const res = await s.req({
    method: "POST",
    url: base(),
    payload: {
      agentId: s.agentId,
      name: "Nightly",
      prompt: "Fetch.",
      trigger: { kind: "cron", expr: "0 9 * * *" },
      mode: "new",
      deviceId: s.deviceId,
      ...(grants.length > 0 && { grants: grants.map((toolKey) => ({ toolKey })) }),
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { task: { id: string } }).task.id;
}

/** A task run of `taskId` and a kernel run in the setup's conversation that serves it. */
async function taskRun(s: Setup, taskId: string, trial: boolean) {
  const taskRunId = randomUUID();
  const runId = randomUUID();
  await new AutomationStore().insertRun(db, {
    id: taskRunId,
    taskId,
    orgId,
    scheduledFor: new Date(),
    trial,
    status: "running",
  });
  await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version,
      trigger_account_id, trigger_seq, automation_run_id)
    VALUES (${runId}, ${s.conversationId}, 'running', 1, ${s.accountId}, 0, ${taskRunId})`.execute(
    raw,
  );
  return { taskRunId, runId };
}

/** Runs one `curl <hosts>` tool step of `runId` through the pipeline. */
async function curlStep(
  s: Setup,
  run: { taskRunId: string; runId: string },
  taskId: string,
  hosts: string[],
  trial: boolean,
  unattendedAsk: "fail" | "wait" = "fail",
  command = `curl ${hosts.join(" ")}`,
) {
  return withOrgScope(orgId, async () => {
    const input = { command, description: "Fetch" };
    await k.app.get(EventLog).append(s.conversationId, [
      {
        type: "assistant_message",
        runId: run.runId,
        idemKey: assistantIdemKey(run.runId, 1),
        payload: {
          step: 1,
          stopReason: "tool_use",
          content: [{ type: "tool_call", id: `call-${run.runId}`, name: "Bash", input }],
        },
      } as never,
    ]);
    const agent = {
      name: "Coder",
      instructions: "x",
      model: { provider: "model-fake", model: "fake-1" },
      disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
    } as AgentDefinition;
    // a tool step runs under its run's execution claim (managed operations revalidate it)
    const claim = await k.app.get(RunExecution).claim(s.conversationId, run.runId, randomUUID());
    if (!claim) throw new Error("the run could not be claimed");
    return k.app.get(RunExecution).withClaim(
      claim,
      () => true,
      () =>
        k.app.get(ToolPipeline).runStep({
          orgId,
          conversationId: s.conversationId,
          runId: run.runId,
          step: 1,
          agentId: s.agentId,
          agentVersion: 1,
          agent,
          accountId: s.accountId,
          ...webCaller(s.accountId),
          signal: new AbortController().signal,
          unattended: {
            taskId,
            taskRunId: run.taskRunId,
            trial,
            unattendedAsk,
          },
        }),
    );
  });
}

const curlExecs = (m: FakeMachine) =>
  m.frames.flatMap((f) => {
    if (f.type !== "req" || f.op !== "exec") return [];
    const request = f.args as ExecRequest;
    return request.command.startsWith("curl") ? [request] : [];
  });

const results = async (conversationId: string) =>
  (await eventsOf(db, conversationId))
    .filter(
      (e): e is Extract<ConversationEvent, { type: "tool_result" }> => e.type === "tool_result",
    )
    .map((e) => e.payload);

const networkAsks = (conversationId: string) =>
  db
    .selectFrom("approvals")
    .select(["id", "status", "detail"])
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "network")
    .execute();

async function delegateTask(s: Setup, taskId: string, hosts: string[] = []) {
  const task = await db
    .selectFrom("automations")
    .select(["updated_at", "device_grant_revision"])
    .where("id", "=", taskId)
    .executeTakeFirstOrThrow();
  const url = `/api/v1/orgs/${orgId}/devices/${s.deviceId}/delegations`;
  const payload = {
    ...s.enrollment,
    expectedRevision: 0,
    taskId,
    taskUpdatedAt: task.updated_at.toISOString(),
    expectedTaskRevision: task.device_grant_revision,
    kinds: hosts.length ? ["private-host"] : [],
    hosts,
  };
  const result = await s.req({ method: "POST", url, payload });
  expect(result.statusCode, result.body).toBe(201);
  const { delegation } = result.json() as { delegation: { id: string; revision: number } };
  return { url, payload, delegation };
}

const grantKeys = async (s: Setup, taskId: string) => {
  const res = await s.req({ method: "GET", url: `${base()}/${taskId}/grants` });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { items: { toolKey: string; specHash: string; stale: boolean }[] }).items;
};

describe("adding network grants", () => {
  it("create and add take network:<host> by the rule; the grant is stored as P-D7 says", async () => {
    const s = await setup();
    const taskId = await createTask(s, ["network:files.example.com"]);
    let res = await s.req({
      method: "POST",
      url: `${base()}/${taskId}/grants`,
      payload: { grants: [{ toolKey: "network:API.Example.com" }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await grantKeys(s, taskId)).toEqual([
      { toolKey: "network:api.example.com", specHash: "network", connectorId: null, stale: false },
      {
        toolKey: "network:files.example.com",
        specHash: "network",
        connectorId: null,
        stale: false,
      },
    ]);

    for (const [key, text] of [
      ["network:*.example.com", "exact domain"],
      ["network:10.0.0.5", "exact domain"],
      ["network:api.foo.com", "only an organization admin"],
      ["network:outside.example.org", "only a super admin"],
    ] as const) {
      res = await s.req({
        method: "POST",
        url: `${base()}/${taskId}/grants`,
        payload: { grants: [{ toolKey: key }] },
      });
      expect(res.statusCode, key).toBe(400);
      expect(codeOf(res)).toBe("automation.grant_not_allowed");
      expect(res.body).toContain(text);
    }

    // removing works by the full key
    res = await s.req({
      method: "DELETE",
      url: `${base()}/${taskId}/grants/${encodeURIComponent("network:api.example.com")}`,
    });
    expect(res.statusCode).toBe(204);
    expect((await grantKeys(s, taskId)).map((g) => g.toolKey)).toEqual([
      "network:files.example.com",
    ]);
  });
});

describe("who may approve domains", () => {
  const refusal = "Network domains are approved on the task page by a person.";

  it("a personal access token cannot add or create tool or network grants", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    const pat = await apiTokensFor(db).createPersonal(s.accountId, { name: "cli" });
    const viaPat = (url: string, payload: unknown) =>
      k.http.inject({
        method: "POST",
        url,
        headers: { authorization: `Bearer ${pat.token}`, "x-capybara-csrf": "1" },
        payload: payload as Record<string, unknown>,
      });
    const grants = [{ toolKey: "AskUserQuestion" }];
    const add = await viaPat(`${base()}/${taskId}/grants`, { grants });
    expect(codeOf(add)).toBe("auth.session_required");
    const create = await viaPat(base(), {
      agentId: s.agentId,
      name: "Nightly",
      prompt: "Ask.",
      trigger: { kind: "cron", expr: "0 9 * * *" },
      mode: "new",
      deviceId: s.deviceId,
      grants,
    });
    expect(codeOf(create)).toBe("auth.session_required");
    let res = await viaPat(`${base()}/${taskId}/grants`, {
      grants: [{ toolKey: "network:files.example.com" }],
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(codeOf(res)).toBe("automation.grant_not_allowed");
    expect(res.body).toContain(refusal);
    res = await viaPat(base(), {
      agentId: s.agentId,
      name: "Nightly",
      prompt: "Fetch.",
      trigger: { kind: "cron", expr: "0 9 * * *" },
      mode: "new",
      deviceId: s.deviceId,
      grants: [{ toolKey: "network:files.example.com" }],
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain(refusal);
    expect(await grantKeys(s, taskId)).toEqual([]);
  });

  it("the Platform operations cannot add or create tool or network grants", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    const ops = k.app.get(PlatformOperations);
    const ctx = {
      orgId,
      actorAccountId: s.accountId,
      agentId: s.agentId,
      conversationId: s.conversationId,
      runId: randomUUID(),
      signal: new AbortController().signal,
    };
    const call = (id: string, input: unknown) => {
      const o = ops.get(id);
      if (o === null) throw new Error(`no operation ${id}`);
      return withOrgScope(ctx.orgId, () => o.run(o.input.parse(input), ctx));
    };
    await expect(
      call("automations.grants-add", {
        automationId: taskId,
        grants: [{ toolKey: "network:files.example.com" }],
      }),
    ).rejects.toThrow(refusal);
    await expect(
      call("automations.create", {
        agentId: s.agentId,
        name: "Nightly",
        prompt: "Fetch.",
        trigger: { kind: "cron", expr: "0 9 * * *" },
        mode: "new",
        deviceId: s.deviceId,
        grants: [{ toolKey: "network:files.example.com" }],
      }),
    ).rejects.toThrow(refusal);
    expect(await grantKeys(s, taskId)).toEqual([]);
  });
});

describe("unattended runs", () => {
  it("a delayed edit cannot restore a withdrawn task delegation", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    const { url, payload, delegation } = await delegateTask(s, taskId, [DB]);
    const expectedRevision = delegation.revision;
    const revoked = await s.req({
      method: "DELETE",
      url: `${url}/${delegation.id}`,
      payload: { expectedRevision },
    });
    expect(revoked.statusCode, revoked.body).toBe(204);
    const stale = await s.req({ method: "POST", url, payload: { ...payload, expectedRevision } });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(
      await db
        .selectFrom("device_delegations")
        .select("id")
        .where("task_id", "=", taskId)
        .where("revoked_at", "is", null)
        .execute(),
    ).toEqual([]);
  });

  it.each(["/workspace", "/home/me/.capybara/workspace/another-device"])(
    "refuses the first command when the machine returns %s as its workspace",
    async (workspace) => {
      const s = await setup(workspace);
      const taskId = await createTask(s);
      await delegateTask(s, taskId, [DB]);
      const run = await taskRun(s, taskId, false);
      expect(await curlStep(s, run, taskId, [DB], false)).toEqual({ kind: "done" });
      expect(s.machine.frames.some((f) => f.type === "req" && f.op === "create")).toBe(true);
      expect(curlExecs(s.machine)).toEqual([]);
      const [result] = await results(s.conversationId);
      expect(result?.content).toContain("The reported workspace does not match this device");
    },
  );

  it("records a command hold when task approval still requires review", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    await delegateTask(s, taskId, [DB]);
    const run = await taskRun(s, taskId, false);
    const review = vi.spyOn(k.app.get(CommandReviewService), "review").mockResolvedValueOnce({
      decision: "ask",
      by: "rule",
      rule: "ask.shell-config",
      reason: "Editing shell configuration needs approval.",
      approver: "task",
    });
    try {
      // the write after the cd is what proposes /home/me/reports (a cd alone writes nothing)
      await curlStep(
        s,
        run,
        taskId,
        [DB],
        false,
        "fail",
        `curl ${DB} && cd /home/me/reports && touch out.txt`,
      );
      expect(review).toHaveBeenCalledWith(expect.objectContaining({ taskApproval: true }));
      expect(curlExecs(s.machine)).toEqual([]);
      const row = await db
        .selectFrom("automation_runs")
        .select("missing_grants")
        .where("id", "=", run.taskRunId)
        .executeTakeFirstOrThrow();
      expect(row.missing_grants).toEqual(["review:command"]);
    } finally {
      review.mockRestore();
    }
  });

  it("the first command commits the owner's workspace and uses the explicit task host grant without asking", async () => {
    const s = await setup(undefined, true);
    const taskId = await createTask(s);
    const { delegation } = await delegateTask(s, taskId, [DB]);
    const run = await taskRun(s, taskId, false);
    // Completion releases live dependencies. Inspect the grant while the machine holds the command.
    const step = curlStep(s, run, taskId, [DB, "files.example.com"], false);
    const frame = await Promise.race([
      s.machine.next((f) => f.type === "req" && f.op === "exec"),
      step.then(() => {
        throw new Error("Command finished without reaching the machine");
      }),
    ]);
    if (frame.type !== "req") throw new Error("Expected command request");
    const dependency = db
      .selectFrom("device_work_bindings as b")
      .innerJoin("device_work_dependencies as d", "d.binding_id", "b.id")
      .select("d.authority_id")
      .where("b.task_id", "=", taskId)
      .where("b.tag", "=", (frame.args as ExecRequest).tag)
      .where("d.authority_kind", "=", "delegation");
    const live = await dependency.executeTakeFirst().finally(() => s.respond(frame));
    expect(await step).toEqual({ kind: "done" });
    expect(live?.authority_id).toBe(delegation.id);
    expect(await dependency.executeTakeFirst()).toBeUndefined();
    const ops = s.machine.frames.flatMap((f) =>
      f.type === "req" && (f.op === "create" || f.op === "exec") ? [f.op] : [],
    );
    expect(ops).toEqual(["create", "exec"]);
    const instance = await db
      .selectFrom("device_instances")
      .select("permission_roots")
      .where("device_id", "=", s.deviceId)
      .executeTakeFirstOrThrow();
    expect(instance.permission_roots?.workspace).toBe(`/home/me/.capybara/workspace/${s.deviceId}`);
    const [request] = curlExecs(s.machine);
    if (!request) throw new Error("Missing delegated command");
    expect(request.rules.privateHosts).toEqual([DB]);
    expect(request).not.toHaveProperty("deadline");
    const [r] = await results(s.conversationId);
    expect(r?.content).toContain("fetched");
    expect(await networkAsks(s.conversationId)).toEqual([]);
    const row = await db
      .selectFrom("automation_runs")
      .select("missing_grants")
      .where("id", "=", run.taskRunId)
      .executeTakeFirstOrThrow();
    expect(row.missing_grants).toEqual([]);
  });

  it("without a remembered host: missing network:<host> and an inbox item, no ask", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    await delegateTask(s, taskId);
    const run = await taskRun(s, taskId, false);
    await curlStep(s, run, taskId, [DB, "files.example.com"], false);
    const [exec] = curlExecs(s.machine);
    if (!exec) throw new Error("Missing unattended command");
    expect(exec.rules.privateHosts).not.toContain(DB);
    const [r] = await results(s.conversationId);
    expect(r?.content.endsWith(`\n\n${unattendedNetworkNote([DB])}`)).toBe(true);
    expect(await networkAsks(s.conversationId)).toEqual([]);
    await sql`UPDATE capybara.automation_runs SET status = 'completed', fired_at = now()
      WHERE id = ${run.taskRunId}`.execute(raw);
    const svc = k.app.get(AutomationsService);
    const [item] = await withOrgScope(orgId, () => svc.attentionFor(orgId, s.accountId));
    expect(item).toMatchObject({ taskId, reason: "missing_grants", missing: [`network:${DB}`] });
  });
});

describe("NetworkGrants with task grants", () => {
  it("public run and task grants remain visible without granting execution rights", async () => {
    const s = await setup();
    const taskId = await createTask(s, ["network:files.example.com"]);
    const run = await taskRun(s, taskId, false);
    const grants = k.app.get(NetworkGrants);
    const forExec = (input: Parameters<NetworkGrants["forExec"]>[0]) =>
      withOrgScope(input.orgId, () => grants.forExec(input));
    // a once-approved ask of the same run about the same device
    await sql`INSERT INTO capybara.approvals (id, org_id, conversation_id, run_id, call_id,
        tool_key, requested_for, status, scope, decided_by, decided_at, expires_at, spec_hash,
        attempt, kind, detail)
      VALUES (${randomUUID()}, ${orgId}, ${s.conversationId}, ${run.runId}, 'c1', 'Bash',
        ${s.accountId}, 'approved', 'once', ${s.accountId}, now(), now() + interval '1 day',
        'network', 1, 'network', ${JSON.stringify({
          deviceId: s.deviceId,
          hosts: [{ host: "img.example.com", port: 443 }],
          command: "curl",
          description: null,
          result: { content: "", isError: false },
          grantedHosts: ["img.example.com"],
        })})`.execute(raw);
    const state = await withOrgScope(orgId, () => grants.runState(run.runId, s.deviceId));
    expect(state.taskGranted).toEqual(new Set(["files.example.com"]));
    expect(state.granted).toEqual(new Set(["img.example.com"]));
    expect(await forExec({ orgId, runId: run.runId, deviceId: s.deviceId })).toBeUndefined();

    // another member's device: the creator's approvals are not theirs to give
    const other = await setup();
    expect(await forExec({ orgId, runId: run.runId, deviceId: other.deviceId })).toBeUndefined();
    // another org
    expect(
      await forExec({ orgId: randomUUID(), runId: run.runId, deviceId: s.deviceId }),
    ).toBeUndefined();
    // a trial run is attended: its grants are the asks decided in it
    await sql`UPDATE capybara.runs SET status = 'completed' WHERE id = ${run.runId}`.execute(raw);
    const trial = await taskRun(s, taskId, true);
    expect(await forExec({ orgId, runId: trial.runId, deviceId: s.deviceId })).toBeUndefined();
  });
});

describe("trial runs", () => {
  it("the creator's session remembers only the chosen private host on the device", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    const run = await taskRun(s, taskId, true);
    const out = await curlStep(s, run, taskId, [DB, "10.0.0.9"], true);
    expect(out.kind).toBe("suspended");
    const ask = await waitFor(
      async () => (await networkAsks(s.conversationId)).find((a) => a.status === "pending"),
      15_000,
      "a pending network ask",
    );
    expect(ask.detail).toMatchObject({ ...s.enrollment, class: "private", deviceId: s.deviceId });
    const url = `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`;
    const payload = {
      decision: "approve",
      scope: "always",
      digest: createHash("sha256").update(`curl ${DB} 10.0.0.9`).digest("hex"),
      hosts: [DB],
    };
    const pat = await apiTokensFor(db).createPersonal(s.accountId, { name: "cli" });
    const denied = await k.http.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${pat.token}` },
      payload,
    });
    expect(codeOf(denied)).toBe("auth.session_required");
    const res = await s.req({
      method: "POST",
      url,
      payload,
    });
    expect(res.statusCode, res.body).toBe(200);
    const [decision] = await networkAsks(s.conversationId);
    expect(decision?.detail).toMatchObject({ sessionConfirmed: true, grantedHosts: [DB] });
    // only the checked host is remembered; nothing joins the task's grants
    const rows = await db
      .selectFrom("device_private_hosts")
      .select(["host", "granted_by"])
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(rows).toEqual([{ host: DB, granted_by: s.accountId }]);
    expect(await grantKeys(s, taskId)).toEqual([]);
  });
});

describe("who approved decides what is remembered, in automations too", () => {
  it("a trial approval is remembered but a later unattended run needs its own host grant", async () => {
    const s = await setup();
    const taskId = await createTask(s);
    const trial = await taskRun(s, taskId, true);
    expect((await curlStep(s, trial, taskId, [DB], true)).kind).toBe("suspended");
    const ask = await waitFor(
      async () => (await networkAsks(s.conversationId)).find((a) => a.status === "pending"),
      15_000,
      "a pending network ask",
    );
    expect(ask.detail).toMatchObject({ ...s.enrollment, class: "private", deviceId: s.deviceId });
    const res = await s.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
      payload: {
        decision: "approve",
        scope: "always",
        digest: createHash("sha256").update(`curl ${DB}`).digest("hex"),
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    await sql`UPDATE capybara.runs SET status = 'completed' WHERE id = ${trial.runId}`.execute(raw);
    expect(
      await db
        .selectFrom("device_private_hosts")
        .select("host")
        .where("device_id", "=", s.deviceId)
        .where("revoked_at", "is", null)
        .execute(),
    ).toEqual([{ host: DB }]);
    await delegateTask(s, taskId);
    const before = curlExecs(s.machine).length;
    const run = await taskRun(s, taskId, false);
    expect(await curlStep(s, run, taskId, [DB], false)).toEqual({ kind: "done" });
    const last = curlExecs(s.machine).at(-1);
    expect(curlExecs(s.machine)).toHaveLength(before + 1);
    if (!last) throw new Error("Missing unattended command");
    expect(last.rules.privateHosts).not.toContain(DB);
    const row = await db
      .selectFrom("automation_runs")
      .select("missing_grants")
      .where("id", "=", run.taskRunId)
      .executeTakeFirstOrThrow();
    expect(row.missing_grants).toEqual([`network:${DB}`]);
    expect((await networkAsks(s.conversationId)).filter((a) => a.status === "pending")).toEqual([]);
  });

  it("an automation run gets no automatic approval: under Full access the ask waits for the person and nothing is remembered", async () => {
    const s = await setup();
    await sql`UPDATE capybara.conversations SET permission_profile = 'full-access'
      WHERE id = ${s.conversationId}`.execute(raw);
    const taskId = await createTask(s);
    await delegateTask(s, taskId);
    const run = await taskRun(s, taskId, false);
    expect((await curlStep(s, run, taskId, [DB], false, "wait")).kind).toBe("suspended");
    const ask = await waitFor(
      async () => (await networkAsks(s.conversationId)).find((a) => a.status === "pending"),
      15_000,
      "a pending network ask",
    );
    expect(ask).toBeDefined();
    const rows = await db
      .selectFrom("device_private_hosts")
      .select("host")
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(rows).toEqual([]);
  });
});
