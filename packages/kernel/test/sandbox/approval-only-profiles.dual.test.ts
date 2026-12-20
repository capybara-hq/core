import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SANDBOX_ROOTS, type OperationRules } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  runOutsideTransaction,
  TransactionHost,
} from "../../src/infra/database/transaction-host.js";
import { ExecutionRevoked, RunExecution } from "../../src/runtime/run-execution.js";
import {
  PERMISSION_AUTO_GRANT_HOOKS,
  type PermissionAutoGrantHooks,
} from "../../src/sandbox/permission-auto-grants.js";
import { REVIEW_SYSTEM_PROMPT } from "../../src/sandbox/review/index.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { SCOPE_DENIED_TOOL_TEXT } from "../../src/tools/builtins/sandbox/common.js";
import { ToolOutputs } from "../../src/tools/outputs.js";
import { TOOL_PIPELINE_HOOKS, type ToolPipelineHooks } from "../../src/tools/pipeline.js";
import { readFakeSandboxOps } from "../fixtures/plugins/device-fake/index.js";
import { type ScriptRule, scriptRules } from "../fixtures/plugins/model-script/index.js";
import { type Answer, EnvelopeMachine, type KernelReq } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { seedOutsideConsent } from "../helpers/installed-evidence.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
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
 * Approval-only profiles across two replicas (approval-only profiles design; plan task T12). A
 * profile only chooses who approves a crossing (the person, the review model, nobody); the sandbox
 * is the device's and the same under every profile. Replica A runs the worker and the device
 * gateway, replica B serves the API only: every profile change, approval and ceiling write goes
 * through B and reaches A's runs only through PostgreSQL and Redis.
 *
 * The owner device uses fake-dial-in on a local WebSocket. The review
 * model is the `model-script` extension mapped to the `review` purpose, answering what each test
 * scripts. `device-fake` backs the cloud devices of the replay context and first-start cases.
 *
 * Covered elsewhere and taken as given here: the service-level auto-grant race on one binding
 * (permission-approvals.dual), the in-project profile × operation matrix and the cloud escalation
 * refusal (permission-profiles.dual), the platform ceiling revocation (permission-wiring).
 */

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));
const SANDBOX_FAKE = fixture("device-fake");
const MODEL_SCRIPT = fixture("model-script");

type Profile = "request-approval" | "approve-for-me" | "full-access";
type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>;
const HOME = "/home/me";
/** A public host not named by the organization's empty allowlist. */
const HOST = "api.example.org";
const JUSTIFICATION = "The build writes the system cache outside the project.";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let sandboxRoot: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
/** Replica A: api, worker and gateway (runs every job and holds the device sockets). */
let kA: TestKernel;
/** Replica B: api only. */
let kB: TestKernel;
let ownerA: Req;
let ownerB: Req;
let ownerId: string;
const machines: EnvelopeMachine[] = [];
/** Armed by the race test: replica A's auto-grant waits here after its precheck. */
let autoGrantBarrier: (() => Promise<void>) | undefined;
const autoGrantHooks: PermissionAutoGrantHooks = {
  afterPrecheck: async () => {
    await autoGrantBarrier?.();
  },
};

const pipelineHooks: ToolPipelineHooks = {};
beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-approval-only-dual-"));
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  const config = (roles: string[]) =>
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles,
        extensions: [MODEL_FAKE, MODEL_SCRIPT, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        devices: { dialIn: { reconnectGraceSeconds: 30, leaseTtlMs: 6000 } },
      },
    );
  const boot = { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest };
  kA = await startKernel(config(["api", "worker", "gateway"]), {
    ...boot,
    overrides: [
      { provide: PERMISSION_AUTO_GRANT_HOOKS, useValue: autoGrantHooks },
      { provide: TOOL_PIPELINE_HOOKS, useValue: pipelineHooks },
    ],
  });
  kB = await startKernel(config(["api"]), boot);
  raw = createDb(pgc.url, 4);
  db = kernelDb(raw);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  ownerA = await session(kA, "owner");
  ownerB = await session(kB, "owner");
  // the review model: every org's `review` purpose is the scripted model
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
});

afterEach(() => {
  scriptRules([]);
  autoGrantBarrier = undefined;
});

afterAll(async () => {
  for (const m of machines.splice(0)) m.close();
  await kA?.close();
  await kB?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

/** Scripts the review model's answer to every review it is asked for. */
const reviewModelAnswers = (decision: "allow" | "ask" | "deny") =>
  scriptRules([
    {
      when: { systemIncludes: REVIEW_SYSTEM_PROMPT },
      reply: {
        text: JSON.stringify({ decision, reason: `Scripted ${decision}.` }),
        usage: { inputTokens: 11, outputTokens: 3 },
      },
    },
  ] as ScriptRule[]);

/** The review model's calls in `conv` so far (its `usage` events with purpose `review`). */
const reviewModelCalls = async (conv: string) =>
  (await eventsOf(db, conv)).filter(
    (e) => e.type === "usage" && (e.payload as { purpose?: string }).purpose === "review",
  ).length;

interface Scene {
  orgId: string;
  agentId: string;
}

/** A fresh org (so org ceiling writes stay within one test) with an agent that uses the device. */
async function scene(): Promise<Scene> {
  const orgId = await createOrgWithProviders(kA, ownerA, `Org ${randomUUID().slice(0, 8)}`);
  const created = await ownerA({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(
          ["Bash", "Read", "Write", "Edit", "TaskOutput", "TaskStop"].map((name) => ({
            kind: "builtin" as const,
            name,
          })),
        ),
      },
      visibility: "org",
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  return { orgId, agentId: (created.json() as { agent: { id: string } }).agent.id };
}

interface LocalDevice {
  deviceId: string;
  enrollment: Awaited<ReturnType<typeof seedOutsideConsent>>;
  machine: EnvelopeMachine;
  /** The requests of `op` the machine received, oldest first. */
  reqs(op: string): KernelReq[];
}

/**
 * Owner commands run on the open public network regardless of stored device settings.
 */
async function localDevice(s: Scene): Promise<LocalDevice> {
  const { deviceId, credential, machineId } = await withOrgScope(s.orgId, () =>
    kA.app.get(TransactionHost).run(async () => {
      const { id } = await kA.app
        .get(DevicesService)
        .createDialIn(s.orgId, ownerId, "fake-dial-in", `Laptop ${randomUUID().slice(0, 6)}`);
      const issued = await kA.app.get(DialInMachines).issue({
        orgId: s.orgId,
        deviceId: id,
        accountId: ownerId,
        name: "laptop",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId: id, credential: issued.credential, machineId: issued.machineId };
    }),
  );
  const files = new Map<string, Buffer>();
  const executions = new Set<string>();
  const answer = (req: KernelReq): Answer => {
    const a = req.args as Record<string, unknown>;
    switch (req.op) {
      case "create":
        return {
          roots: { ...DEFAULT_SANDBOX_ROOTS, workspace: `${HOME}/.capybara/workspace/${deviceId}` },
        };
      case "resume":
        return { state: "resumed" };
      case "stat": {
        const file = files.get(String(a.path));
        return file === undefined ? null : { size: file.length, isDir: false };
      }
      case "readFile": {
        const file = files.get(String(a.path));
        return file === undefined ? null : { dataB64: file.toString("base64"), truncated: false };
      }
      case "writeFile":
        files.set(String(a.path), Buffer.from(String(a.dataB64), "base64"));
        return null;
      case "exec":
        return {
          exitCode: 0,
          stdout: `ran: ${String(a.command)}\n`,
          stderr: "",
          truncated: false,
          timedOut: false,
        };
      case "backgroundStart":
        executions.add(String(a.tag));
        return { startedAt: new Date().toISOString() };
      case "backgroundStatus":
        return { state: executions.has(String(a.tag)) ? "running" : "unknown" };
      case "kill": {
        const stopped = a.tags as string[];
        return { killed: stopped.filter((tag) => executions.delete(tag)), stopped };
      }
      case "backgroundTail":
        return { stdout: "", stderr: "", nextByte: 0, truncated: false };
      case "list":
        return { entries: [], truncated: false };
      default:
        return null;
    }
  };
  const machine = new EnvelopeMachine(
    `ws://127.0.0.1:${kA.port}/device/connect`,
    credential,
    answer,
    { hello: false },
  );
  machines.push(machine);
  await machine.opened;
  machine.hello({ home: HOME });
  await machine.ready;
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirst()
      )?.report != null,
    15_000,
    "the device report stored",
  );
  const enrollment = await seedOutsideConsent(
    db,
    { orgId: s.orgId, accountId: ownerId, deviceId },
    machineId,
  );
  return {
    deviceId,
    machine,
    enrollment,
    reqs: (op) =>
      machine.frames.filter((f): f is KernelReq => f.type === "req" && String(f.op) === op),
  };
}

/** A conversation of `s`'s agent on `deviceId`, created on replica A. */
async function conversation(s: Scene, deviceId: string): Promise<string> {
  const res = await ownerA({
    method: "POST",
    url: `/api/v1/orgs/${s.orgId}/conversations`,
    payload: { agentId: s.agentId, deviceId },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { conversation: { id: string } }).conversation.id;
}

interface PermissionsBody {
  profile: Profile;
  revision: number;
  scopeRevision: string | null;
}

/** The owner's permissions view, read through replica B. */
async function permissions(s: Scene, conv: string): Promise<PermissionsBody> {
  const res = await ownerB({
    method: "GET",
    url: `/api/v1/orgs/${s.orgId}/conversations/${conv}/permissions`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as PermissionsBody;
}

/** Changes the profile through replica B's owner API (Full access with the displayed consent). */
async function setProfile(
  s: Scene,
  conv: string,
  profile: Profile,
  d?: LocalDevice,
): Promise<PermissionsBody> {
  const view = await permissions(s, conv);
  const res = await ownerB({
    method: "PATCH",
    url: `/api/v1/orgs/${s.orgId}/conversations/${conv}/permissions`,
    payload: {
      profile,
      expectedRevision: view.revision,
      ...(d && {
        deviceGrant: { ...d.enrollment, ceilingRevision: 1, expectedRevision: 0, scope: {} },
      }),
      ...(profile === "full-access" && view.scopeRevision !== null
        ? { consentScopeRevision: view.scopeRevision }
        : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  const after = await permissions(s, conv);
  expect(after.profile).toBe(profile);
  return after;
}

/** The super admin's session on replica B, created on first use. */
let platformAdmin: Awaited<ReturnType<typeof session>> | undefined;
/** Change the platform public policy through replica B. */
async function platformNetwork(mode: "open" | "allowlist"): Promise<void> {
  if (platformAdmin === undefined) {
    await accountsFor(db).createLocal({
      login: "platform-admin",
      password: PW,
      displayName: "P",
      superAdmin: true,
    });
    platformAdmin = await session(kB, "platform-admin");
  }
  const res = await platformAdmin({
    method: "PUT",
    url: "/api/v1/admin/settings",
    payload: { devicesNetwork: { mode, hosts: [] } },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function orgSettings(s: Scene, patch: Record<string, unknown>): Promise<void> {
  const res = await ownerB({
    method: "PATCH",
    url: `/api/v1/orgs/${s.orgId}/settings`,
    payload: patch,
  });
  expect(res.statusCode, res.body).toBe(200);
}

const results = async (conv: string): Promise<ToolResult[]> =>
  (await eventsOf(db, conv)).filter((e): e is ToolResult => e.type === "tool_result");

/** Posts one tool call on replica A and waits for the conversation's `n`th terminal event. */
async function call(
  s: Scene,
  conv: string,
  key: string,
  input: unknown,
  n: number,
): Promise<ToolResult> {
  await postMessage(ownerA, s.orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
  await waitForTerminal(db, conv, n, 60_000);
  const r = (await results(conv)).at(-1);
  expect(r?.payload.toolKey).toBe(key);
  return r as ToolResult;
}

const pendingAsk = (conv: string) =>
  waitFor(
    async () =>
      db
        .selectFrom("approvals")
        .select(["id", "detail"])
        .where("conversation_id", "=", conv)
        .where("status", "=", "pending")
        .executeTakeFirst(),
    30_000,
    "the pending ask",
  );

/** Approves an ask through replica B, then waits for the run A parked on it to end. */
async function approveThrough(
  s: Scene,
  conv: string,
  askId: string,
  terminal: number,
): Promise<ToolResult> {
  const res = await ownerB({
    method: "POST",
    url: `/api/v1/orgs/${s.orgId}/approvals/${askId}/decision`,
    payload: { decision: "approve", scope: "once" },
  });
  expect(res.statusCode, res.body).toBe(200);
  await waitForTerminal(db, conv, terminal, 60_000);
  return (await results(conv)).at(-1) as ToolResult;
}

const grantsOf = (conv: string) =>
  db
    .selectFrom("permission_call_grants")
    .select(["source", "scope_kind", "expansion", "approval_id", "call_id", "review_event_seq"])
    .where("conversation_id", "=", conv)
    .orderBy("created_at")
    .execute();

const autoGrantAudits = (deviceId: string) =>
  db
    .selectFrom("audit_events")
    .select(["detail", "actor_account_id"])
    .where("action", "=", "permission.crossing_auto_granted")
    .where("target", "=", deviceId)
    .orderBy("at")
    .execute();

const rulesOf = (req: KernelReq) => (req.args as { rules: OperationRules }).rules;
const commandOf = (req: KernelReq) => String((req.args as { command?: unknown }).command);

/** One call per crossing kind (approval-only profiles design, "Profiles" table). */
const CROSSINGS = (tag: string) =>
  ({
    directory: {
      key: "Write",
      input: { file_path: `/srv/cap-${tag}/note.txt`, content: "x" },
    },
    host: {
      key: "Bash",
      input: { command: `curl https://${HOST}/${tag}`, description: "Fetch" },
    },
    "outside-sandbox": {
      key: "Bash",
      input: {
        command: `echo escalated-${tag}`,
        description: "Escalate",
        sandbox: "escalated",
        justification: JUSTIFICATION,
      },
    },
    sensitive: {
      key: "Bash",
      input: { command: `sudo echo sensitive-${tag}`, description: "Elevate" },
    },
  }) as const;
type Crossing = keyof ReturnType<typeof CROSSINGS>;
/**
 * The crossings of a device with an owner (device model simplification design, §5.2): its
 * internet is open, so a public host is no crossing there (a private address is an ask of its
 * own).
 */
const KINDS: Crossing[] = ["directory", "outside-sandbox", "sensitive"];

/** Checks what the device ran for `crossing`: once, with the sandbox (or outside it, escalated). */
function expectRanOnce(
  d: LocalDevice,
  crossing: Crossing,
  tag: string,
  source: "auto" | "once" = "once",
): void {
  const command = (CROSSINGS(tag)[crossing].input as { command?: string }).command;
  if (crossing === "directory") {
    const writes = d
      .reqs("writeFile")
      .filter((r) => (r.args as { path?: string }).path === `/srv/cap-${tag}/note.txt`);
    expect(writes).toHaveLength(1);
    // a device with an owner: its rules carry the granted directory
    expect(rulesOf(writes[0] as KernelReq)).toMatchObject({
      writeRoots: expect.arrayContaining([`/srv/cap-${tag}`]),
    });
    return;
  }
  const execs = d.reqs("exec").filter((r) => commandOf(r) === command);
  expect(execs).toHaveLength(1);
  const exec = execs[0] as KernelReq;
  const rules = rulesOf(exec);
  expect(rules.publicNetwork).toBe("open");
  // only an escalated call runs outside the sandbox (its rules say so for this call); every
  // other call keeps the sandbox, Full access included
  if (crossing === "outside-sandbox") expect(rules.outsideSandbox).toBe(true);
  else expect(rules).not.toHaveProperty("outsideSandbox");
  expect(exec.args).not.toHaveProperty("scope");
  expect(exec.args).toHaveProperty("authoritySource", source);
  expect(exec.args).not.toHaveProperty("deadline");
}

describe("profile × crossing on a dial-in device: approvals through replica B, runs on replica A", () => {
  /** Widening needs an owner approval under each profile. Sensitive commands use the profile. */
  async function matrix(profile: Profile): Promise<void> {
    const s = await scene();
    await orgSettings(s, { deviceNetwork: { hosts: [] } });
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    // the first call starts the device (Full access chosen before the first start: the separate
    // case below)
    const bound = await call(s, conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    expect(bound.payload.isError, bound.payload.content).toBe(false);
    expect((await permissions(s, conv)).profile).toBe("request-approval");
    if (profile !== "request-approval") {
      await setProfile(s, conv, profile, d);
    }
    reviewModelAnswers("allow");
    const crossings = CROSSINGS(profile);
    let n = 1;
    for (const kind of KINDS) {
      const { key, input } = crossings[kind];
      let r: ToolResult;
      if (profile === "request-approval" || kind !== "sensitive") {
        const effects = () => d.reqs("exec").length + d.reqs("writeFile").length;
        const before = effects();
        await postMessage(ownerA, s.orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
        const ask = await pendingAsk(conv);
        // nothing ran while the ask waited
        expect(effects()).toBe(before);
        if (kind === "outside-sandbox")
          expect(ask.detail).toMatchObject({ escalation: { justification: JUSTIFICATION } });
        if (kind === "directory")
          expect(ask.detail).toMatchObject({
            permissionScope: { writeDirectories: [`/srv/cap-${profile}`] },
          });
        r = await approveThrough(s, conv, ask.id, ++n);
        expect(r.payload.review).toMatchObject({ decision: "allow", by: "person" });
      } else {
        r = await call(s, conv, key, input, ++n);
        expect(r.payload.review).toMatchObject({
          decision: "allow",
          decisionSource: profile === "full-access" ? "full-access" : "review-model",
          crossing: kind,
        });
      }
      expect(r.payload.isError, r.payload.content).toBe(false);
      expectRanOnce(
        d,
        kind,
        profile,
        kind === "sensitive" && profile !== "request-approval" ? "auto" : "once",
      );
    }

    const decisions = () =>
      db
        .selectFrom("approvals")
        .select(["id", "status"])
        .where("conversation_id", "=", conv)
        .orderBy("id")
        .execute();
    const beforePublic = {
      approvals: await decisions(),
      grants: await grantsOf(conv),
      execs: d.reqs("exec").length,
    };
    const publicCall = crossings.host;
    const fetched = await call(s, conv, publicCall.key, publicCall.input, ++n);
    expect(fetched.payload.isError, fetched.payload.content).toBe(false);
    expectRanOnce(d, "host", profile, profile === "request-approval" ? "once" : "auto");
    expect(d.reqs("exec")).toHaveLength(beforePublic.execs + 1);
    expect(await decisions()).toEqual(beforePublic.approvals);
    const grants = await grantsOf(conv);
    expect(grants).toEqual(beforePublic.grants);
    expect(grants.map((g) => [g.scope_kind, g.source])).toEqual([["sandbox-escalation", "human"]]);
    const directories = await db
      .selectFrom("conversation_device_directories")
      .select(["path", "granted_by"])
      .where("root_conversation_id", "=", conv)
      .execute();
    expect(directories).toEqual([{ path: `/srv/cap-${profile}`, granted_by: ownerId }]);
    expect(await autoGrantAudits(d.deviceId)).toEqual([]);
    const approvals = await decisions();
    expect(approvals.map((a) => a.status)).toEqual(
      profile === "request-approval"
        ? ["approved", "approved", "approved"]
        : ["approved", "approved"],
    );
    expect(await reviewModelCalls(conv)).toBe(profile === "approve-for-me" ? 1 : 0);
  }

  it("Request approval: every crossing asks the person (approved on B) and runs once on A", async () => {
    await matrix("request-approval");
  });
  it("Approve for me: widening asks the person while the review model decides the sensitive command", async () => {
    await matrix("approve-for-me");
  });
  it("Full access: widening asks the person while the sensitive command keeps its profile", async () => {
    await matrix("full-access");
  });

  it("keeps the owner’s one-time decision when the review model asks about a sensitive command", async () => {
    const s = await scene();
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    await call(s, conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    await setProfile(s, conv, "approve-for-me", d);
    reviewModelAnswers("ask");
    const { input } = CROSSINGS("person").sensitive;
    await postMessage(ownerA, s.orgId, conv, `tool:Bash:${JSON.stringify(input)}`);
    const ask = await pendingAsk(conv);
    const result = await approveThrough(s, conv, ask.id, 2);
    expect(result.payload.isError, result.payload.content).toBe(false);
    expect(result.payload.review).toMatchObject({ by: "person" });
    expectRanOnce(d, "sensitive", "person", "once");
  });

  it("Full access: an escalation carrying credential consent still asks the owner", async () => {
    const s = await scene();
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    await call(s, conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    await setProfile(s, conv, "full-access", d);
    reviewModelAnswers("allow");
    const input = {
      command: "gh auth token",
      description: "Token",
      sandbox: "escalated",
      justification: JUSTIFICATION,
    };
    await postMessage(ownerA, s.orgId, conv, `tool:Bash:${JSON.stringify(input)}`);
    const ask = await pendingAsk(conv);
    const r = await approveThrough(s, conv, ask.id, 2);
    expect(r.payload.isError, r.payload.content).toBe(false);
    expect(r.payload.review).toMatchObject({ by: "person" });
    expect(await reviewModelCalls(conv)).toBe(0);
    expect((await grantsOf(conv)).map((g) => g.source)).toEqual(["human"]);
    expect(await autoGrantAudits(d.deviceId)).toEqual([]);
    const exec = d.reqs("exec").find((x) => commandOf(x) === "gh auth token");
    expect(exec && rulesOf(exec).outsideSandbox).toBe(true);
  });
});

describe("a profile change while a card waits", () => {
  it("a profile change replaces a pending approval and the approved crossing runs once", async () => {
    const s = await scene();
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    const target = "/srv/cap-switch/note.txt";
    await postMessage(
      ownerA,
      s.orgId,
      conv,
      `tool:Write:${JSON.stringify({ file_path: target, content: "x" })}`,
    );
    const ask = await pendingAsk(conv);
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("runs")
            .select("status")
            .where("conversation_id", "=", conv)
            .executeTakeFirst()
        )?.status === "waiting",
      30_000,
      "the run waiting on the card",
    );
    await setProfile(s, conv, "full-access", d);
    const replacement = await pendingAsk(conv);
    expect(replacement.id).not.toBe(ask.id);
    const r = await approveThrough(s, conv, replacement.id, 1);
    expect(r.payload.isError, r.payload.content).toBe(false);
    expect(r.payload.review).toMatchObject({ by: "person" });
    const card = await db
      .selectFrom("approvals")
      .select("status")
      .where("id", "=", ask.id)
      .executeTakeFirstOrThrow();
    expect(card.status).toBe("superseded");
    expect(await grantsOf(conv)).toEqual([]);
    expect(await autoGrantAudits(d.deviceId)).toEqual([]);
    expect(
      d.reqs("writeFile").filter((x) => (x.args as { path?: string }).path === target),
    ).toHaveLength(1);
  });
});

/** The background task of `conv` whose command is `command`, once it runs. */
const runningTask = (conv: string, command: string) =>
  waitFor(
    async () =>
      db
        .selectFrom("background_tasks")
        .select(["id", "status", "operation_id"])
        .where("conversation_id", "=", conv)
        .where("command", "=", command)
        .where("status", "=", "running")
        .executeTakeFirst(),
    30_000,
    `the running task ${command}`,
  );

const stopsOf = (d: LocalDevice) =>
  d.reqs("kill").flatMap((r) => (r.args as { tags: string[] }).tags);
const intentState = async (operationId: string | null) =>
  (
    await db
      .selectFrom("sandbox_operation_intents")
      .select("state")
      .where("operation_id", "=", operationId as string)
      .executeTakeFirstOrThrow()
  ).state;

describe("org ceilings leave a device with an owner alone", () => {
  // device model simplification design, §5.2: the owner consents to the rules on the machine; no
  // org or platform setting narrows them, so none revokes the owner's running work
  it("public restrictions keep an owner device's running work and rules", async () => {
    await platformNetwork("open");
    const s = await scene();
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    await call(s, conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    await setProfile(s, conv, "full-access", d);
    const input = {
      command: "sleep 301",
      description: "Serve",
      run_in_background: true,
      sandbox: "escalated",
      justification: JUSTIFICATION,
    };
    await postMessage(ownerA, s.orgId, conv, `tool:Bash:${JSON.stringify(input)}`);
    const ask = await pendingAsk(conv);
    const escalated = await approveThrough(s, conv, ask.id, 2);
    expect(escalated.payload.isError, escalated.payload.content).toBe(false);
    const sibling = await call(
      s,
      conv,
      "Bash",
      { command: "sleep 302", description: "Watch", run_in_background: true },
      3,
    );
    expect(sibling.payload.isError, sibling.payload.content).toBe(false);
    const starts = d.reqs("backgroundStart");
    expect(starts.find((x) => commandOf(x) === "sleep 301")?.args).toHaveProperty(
      "authoritySource",
      "once",
    );
    expect(starts.find((x) => commandOf(x) === "sleep 302")?.args).toHaveProperty(
      "authoritySource",
      "auto",
    );
    const outside = await runningTask(conv, "sleep 301");
    const inside = await runningTask(conv, "sleep 302");
    const initial = await permissions(s, conv);

    await orgSettings(s, { deviceNetwork: { hosts: [] } });
    expect(await intentState(outside.operation_id)).toBe("background-running");
    expect(await intentState(inside.operation_id)).toBe("background-running");
    expect(stopsOf(d)).toEqual([]);
    expect((await permissions(s, conv)).profile).toBe("full-access");
    // The next owner call still uses the open public network.
    const next = await call(s, conv, "Bash", { command: "echo after", description: "Run" }, 4);
    expect(next.payload.isError, next.payload.content).toBe(false);
    const exec = d.reqs("exec").find((x) => commandOf(x) === "echo after") as KernelReq;
    expect(exec.args).not.toHaveProperty("scope");
    expect(exec.args).toHaveProperty("authoritySource", "auto");
    expect(exec.args).not.toHaveProperty("deadline");
    expect(rulesOf(exec)).toMatchObject({ privateHosts: [], publicNetwork: "open" });
    // widening the org again (a reset of Full consent for devices without an owner) and the
    // platform policy moving both ways leave owner Full access as it is
    const changes = async () =>
      (await eventsOf(db, conv)).filter((e) => e.type === "permission_profile_changed").length;
    const before = await changes();
    await orgSettings(s, { deviceNetwork: null });
    await platformNetwork("allowlist");
    await platformNetwork("open");
    expect((await permissions(s, conv)).profile).toBe("full-access");
    expect(await changes()).toBe(before);
    const after = await permissions(s, conv);
    expect(after.revision).toBe(initial.revision);
    expect(after.scopeRevision).toBe(initial.scopeRevision);
    expect(await intentState(outside.operation_id)).toBe("background-running");
    expect(await intentState(inside.operation_id)).toBe("background-running");
    expect(stopsOf(d)).toEqual([]);
  });

  it("a platform and org narrowing and widening leave an owner device's pending grant valid", async () => {
    await platformNetwork("open");
    const s = await scene();
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    await call(s, conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    await setProfile(s, conv, "request-approval");
    const { key, input } = CROSSINGS("pending").directory;
    await postMessage(ownerA, s.orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
    const ask = await pendingAsk(conv);
    // every ceiling writer bumps its platform or org epoch while the ask waits
    await orgSettings(s, { deviceNetwork: { hosts: [] } });
    await orgSettings(s, { deviceNetwork: null });
    await platformNetwork("allowlist");
    await platformNetwork("open");
    const r = await approveThrough(s, conv, ask.id, 2);
    expect(r.payload.isError, r.payload.content).toBe(false);
    expectRanOnce(d, "directory", "pending");
  });
});

describe("sandbox lease authority after a run takeover", () => {
  async function started() {
    const s = await scene();
    const created = await ownerA({
      method: "POST",
      url: `/api/v1/orgs/${s.orgId}/devices`,
      payload: { name: `Lease ${randomUUID().slice(0, 8)}`, provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const deviceId = (created.json() as { device: { id: string } }).device.id;
    const conversationId = await conversation(s, deviceId);
    const result = await call(
      s,
      conversationId,
      "Bash",
      { command: "echo ready", description: "Start" },
      1,
    );
    expect(result.payload.isError, result.payload.content).toBe(false);
    // No job is enqueued for this run. Only the two explicit claimants can own it.
    const runId = randomUUID();
    await db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conversationId,
        trigger_account_id: ownerId,
        status: "running",
        agent_version: 1,
        trigger_seq: 0,
      })
      .execute();
    const claim = (k: TestKernel) =>
      withOrgScope(s.orgId, () =>
        k.app.get(RunExecution).claim(conversationId, runId, randomUUID()),
      );
    const first = await claim(kA);
    if (!first) throw new Error("Replica A did not acquire the run");
    const service = kA.app.get(SandboxService);
    const provider = service["providers"].forDevice("device-fake");
    if (!provider) throw new Error("Missing device provider");
    const ctx = { deviceId, orgId: s.orgId };
    const row = await withOrgScope(s.orgId, () => service["readRow"](ctx));
    if (!row?.handle) throw new Error("Missing running device");
    const stale = async (work: () => Promise<void>) => {
      expect(await claim(kB)).not.toBeNull();
      await kA.app.get(RunExecution).withClaim(first, () => true, work);
    };
    return { service, provider, ctx, row, handle: row.handle, stale };
  }

  it("refuses a bare KernelDb write by the replaced worker before executing SQL", async () => {
    const { stale, ctx, row, service } = await started();
    await stale(async () => {
      await expect(
        (async () =>
          kA.app
            .get(KernelDb)
            .updateTable("device_instances")
            .set({ generation: row.generation + 1 })
            .where("org_id", "=", ctx.orgId)
            .where("device_id", "=", ctx.deviceId)
            .execute())(),
      ).rejects.toThrow("A fenced run must write inside a transaction");
      expect((await service["readRow"](ctx))?.generation).toBe(row.generation);
    });
  });

  it("rejects stale shared admission, lifecycle publication and generation repair after lease transfer", async () => {
    const { service, provider, ctx, row, stale } = await started();
    const { deviceId } = ctx;
    const lease = await service["leases"].tryShared(deviceId, 1);
    if (!lease) throw new Error("Missing shared lease");
    const other = kB.app.get(SandboxService);
    const fence = { gen: row.generation };
    // Transfer after A reads the generation. Simulate delayed notification of lease loss
    // so the database comparisons themselves must reject the stale snapshot.
    const delayed = { ...lease, signal: new AbortController().signal };
    const snapshot = Object.create(service) as SandboxService;
    snapshot["mustRetire"] = async () => {
      await lease.release();
      const next = await other["leases"].tryExclusive(deviceId);
      if (!next) throw new Error("Replica B could not take over the lease");
      try {
        await other["fenced"](next, deviceId, { ...fence }, {});
      } finally {
        await next.release();
      }
      return false;
    };
    try {
      await stale(async () => {
        expect(
          await snapshot["asShared"](
            ctx,
            provider,
            delayed,
            (r): r is typeof row & { handle: NonNullable<typeof row.handle> } =>
              service["usable"](r, provider, null),
            delayed.signal,
          ),
        ).toBeNull();
        await expect(
          service["fenced"](delayed, deviceId, fence, { status: "suspended" }),
        ).rejects.toMatchObject({ reason: "generation" });
        const raised = await runOutsideTransaction(() =>
          service["raiseGeneration"](deviceId, fence.gen, fence.gen + 100),
        );
        expect(Number(raised.numUpdatedRows)).toBe(0);
        expect(await service["readRow"](ctx)).toMatchObject({
          generation: row.generation + 1,
          status: "running",
        });
      });
    } finally {
      await lease.release();
    }
  });

  it("allows the still leased worker to publish and stop the instance after run takeover", async () => {
    const { service, provider, ctx, row, handle, stale } = await started();
    const lease = await service["leases"].tryExclusive(ctx.deviceId);
    if (!lease) throw new Error("Missing exclusive lease");
    try {
      const fence = await withOrgScope(ctx.orgId, () => service["lifecycleFence"](row, provider));
      expect(fence.verifyNetworkLocked).toBeDefined();
      await stale(async () => {
        await service["networkWrite"](row, lease, fence, {});
        await service["quarantine"](row, provider, lease, fence, handle, true);
        expect(await service["readRow"](ctx)).toMatchObject({
          status: "suspended",
          generation: row.generation + 3,
        });
      });
    } finally {
      await lease.release();
    }
  });
});

describe("Bash result recovery across worker claims", () => {
  it.each([
    "completed",
    "started-or-unknown",
    "archived",
    "timed-out",
    "denied",
    "unsupported",
    "project-refusal",
  ] as const)("recovers %s without another dispatch", async (state) => {
    const s = await scene();
    const created = await ownerA({
      method: "POST",
      url: `/api/v1/orgs/${s.orgId}/devices`,
      payload: { name: `Recovery ${randomUUID().slice(0, 8)}`, provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const conv = await conversation(s, created.json().device.id);
    let interrupted = 0;
    let instanceId: string | null = null;
    let outputId: string | undefined;
    const archived = `${"x".repeat(32000)}\n[exit code: 0]`;
    const outputs = kA.app.get(ToolOutputs);
    const save = outputs.save.bind(outputs);
    const spill = vi.spyOn(outputs, "save");
    if (state === "archived")
      spill.mockImplementationOnce(async (args) => {
        // An unrelated archive with identical content and call id must never be selected.
        const { bashRunId, ...unrelated } = args;
        expect(bashRunId).toBeTruthy();
        await save(unrelated);
        outputId = (await save(args)).id;
        interrupted++;
        throw new ExecutionRevoked();
      });
    // Claim from the other replica outside the live worker’s execution context.
    // The old worker returns normally and must lose its append under the stale claim.
    let takeClaim!: (runId: string) => void;
    const gate = new Promise<string>((resolve) => {
      takeClaim = resolve;
    });
    const takeover = gate.then((runId) =>
      withOrgScope(s.orgId, () => kB.app.get(RunExecution).claim(conv, runId, randomUUID())),
    );
    let replaced = false;
    let staleWrites: PromiseSettledResult<unknown>[] = [];
    let unchanged = false;
    pipelineHooks.afterExecute = async (runId, callId) => {
      // Stop at the result boundary, after the provider returned and before tool_result.
      delete pipelineHooks.afterExecute;
      const intent = await db
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("org_id", "=", s.orgId)
        .where("conversation_id", "=", conv)
        .where("run_id", "=", runId)
        .where("call_id", "=", callId)
        .where("method", "=", "exec")
        .executeTakeFirstOrThrow();
      expect(intent.state).toBe("completed");
      instanceId = intent.instance_id;
      if (state === "archived") return;
      if (state === "completed") {
        takeClaim(runId);
        replaced = !!(await takeover);
        const snapshot = () =>
          db
            .selectFrom("device_instances")
            .select("last_used_at")
            .where("device_id", "=", created.json().device.id)
            .where("org_id", "=", s.orgId)
            .executeTakeFirstOrThrow();
        const before = await snapshot();
        staleWrites = await Promise.allSettled([
          kA.app.get(SandboxService)["touchInstance"](created.json().device.id),
          save({ orgId: s.orgId, conversationId: conv, callId, content: "stale archive" }),
        ]);
        const after = await snapshot();
        unchanged = before.last_used_at.getTime() === after.last_used_at.getTime();
        interrupted++;
        return;
      }
      if (state === "denied" || state === "unsupported") {
        await db
          .updateTable("sandbox_operation_intents")
          .set({
            result: JSON.stringify({ $failure: { kind: state, message: "private diagnostic" } }),
          })
          .where("org_id", "=", s.orgId)
          .where("operation_id", "=", intent.operation_id)
          .execute();
      }
      if (state === "project-refusal") {
        const projectRefusal = "Project write refused.";
        await db
          .updateTable("sandbox_operation_intents")
          .set({
            input: JSON.stringify({
              ...(intent.input as object),
              presentation: {
                notices: ["Recorded notice"],
                lowered: "",
                clamped: false,
                projectRefusal,
                hint: "\n[sandbox] " + projectRefusal,
              },
            }),
          })
          .where("org_id", "=", s.orgId)
          .where("operation_id", "=", intent.operation_id)
          .execute();
      }
      if (state === "started-or-unknown") {
        // Simulate a lost provider answer with only the dispatch record retained.
        await db
          .updateTable("sandbox_operation_intents")
          .set({ state, outcome_unknown: true, result: "null" })
          .where("org_id", "=", s.orgId)
          .where("operation_id", "=", intent.operation_id)
          .execute();
      }
      interrupted++;
      throw new ExecutionRevoked();
    };
    try {
      const r = await call(
        s,
        conv,
        "Bash",
        {
          command:
            state === "archived"
              ? "printf '%032000d' 0 | tr 0 x"
              : state === "timed-out"
                ? "sleep 60"
                : "echo recovered-once",
          description: "Record output",
          ...(state === "timed-out" && { timeout: 1000 }),
        },
        1,
      );
      expect(interrupted).toBe(1);
      const ops = await readFakeSandboxOps(sandboxRoot);
      expect(ops.filter(([method, id]) => method === "exec" && id === instanceId)).toHaveLength(1);
      const last = (await eventsOf(db, conv)).filter((e) => e.type === "assistant_message").at(-1);
      expect(last?.payload.content).toContainEqual({
        type: "text",
        text: `Tool result: ${r.payload.content}`,
      });
      expect(await results(conv)).toHaveLength(1);
      expect((await eventsOf(db, conv)).filter((e) => e.type === "tool_call_started")).toHaveLength(
        1,
      );
      if (state === "completed") {
        expect(r.payload.isError, r.payload.content).toBe(false);
        expect(replaced).toBe(true);
        expect(staleWrites).toHaveLength(2);
        for (const write of staleWrites)
          expect(write).toMatchObject({ status: "rejected", reason: expect.any(ExecutionRevoked) });
        expect(unchanged).toBe(true);
        expect(
          await db
            .selectFrom("tool_outputs")
            .select("id")
            .where("org_id", "=", s.orgId)
            .where("conversation_id", "=", conv)
            .where("content", "=", "stale archive")
            .execute(),
        ).toEqual([]);
        expect(r.payload.content).toContain("recovered-once\n[exit code: 0]");
        expect(r.payload.view).toMatchObject({ kind: "command", exitCode: 0, timedOut: false });
      } else if (state === "denied" || state === "unsupported") {
        expect(r.payload).toMatchObject({ isError: true, content: SCOPE_DENIED_TOOL_TEXT });
      } else if (state === "project-refusal") {
        expect(r.payload.isError).toBe(true);
        expect(r.payload.content).toContain("Recorded notice");
        expect(r.payload.content).toContain("[sandbox] Project write refused.");
      } else if (state === "archived") {
        expect(outputId).toBeTruthy();
        expect(r.payload.outputId).toBe(outputId);
        expect(r.payload.content).toContain(outputId);
        expect(
          await withOrgScope(s.orgId, () =>
            kA.app
              .get(ToolOutputs)
              .load({ orgId: s.orgId, conversationId: conv }, outputId as string),
          ),
        ).toContain(archived);
      } else if (state === "timed-out") {
        expect(r.payload.isError).toBe(true);
        expect(r.payload.content).toContain("[timedOut: the command did not finish within 1s");
        expect(r.payload.view).toMatchObject({ kind: "command", exitCode: null, timedOut: true });
      } else {
        expect(r.payload).toMatchObject({
          isError: true,
          recovery: "uncertain",
          content:
            "This command may have run. Its outcome is unknown. Do not repeat it without checking.",
        });
      }
    } finally {
      spill.mockRestore();
      delete pipelineHooks.afterExecute;
    }
  });
});

describe("a current permission context without a sandbox block", () => {
  it("the worker replica completes the run and records the new sandbox facts once", async () => {
    const s = await scene();
    const created = await ownerA({
      method: "POST",
      url: `/api/v1/orgs/${s.orgId}/devices`,
      payload: { name: `Cloud ${randomUUID().slice(0, 8)}`, provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const deviceId = (created.json() as { device: { id: string } }).device.id;
    const conv = await conversation(s, deviceId);
    // the first run starts the device; the second records the supported context with its block
    await setProfile(s, conv, "request-approval");
    for (const [n, command] of [
      [1, "echo one"],
      [2, "echo two"],
    ] as const) {
      const r = await call(s, conv, "Bash", { command, description: "Run" }, n);
      expect(r.payload.isError, r.payload.content).toBe(false);
    }
    const contexts = () =>
      db
        .selectFrom("conversation_events")
        .select(["seq", "payload", "idem_key"])
        .where("conversation_id", "=", conv)
        .where("type", "=", "permission_context")
        .orderBy("seq")
        .execute();
    const recorded = (await contexts()).at(-1);
    if (!recorded) throw new Error("no permission context recorded");
    const v2 = recorded.payload as Record<string, unknown>;
    expect(v2).toMatchObject({ version: 2, sandbox: { boundary: "instance" } });
    const before = (await contexts()).length;
    // A normalized context can have a null sandbox block.
    const withoutSandbox = { ...v2, sandbox: null };
    await db
      .updateTable("conversation_events")
      .set({ payload: JSON.stringify(withoutSandbox) })
      .where("conversation_id", "=", conv)
      .where("seq", "=", recorded.seq)
      .execute();
    // the profile view is still served by the API replica
    expect((await permissions(s, conv)).profile).toBe("request-approval");
    const third = await call(s, conv, "Bash", { command: "echo three", description: "Run" }, 3);
    expect(third.payload.isError, third.payload.content).toBe(false);
    // The prior context remains intact and the worker appends the observed block.
    const after = await contexts();
    expect(after).toHaveLength(before + 1);
    expect(after.at(-2)?.payload).toEqual(withoutSandbox);
    const latest = after.at(-1) as (typeof after)[number];
    expect(latest.payload).toEqual(v2);
    expect(String(latest.idem_key).endsWith(`:${recorded.seq}`)).toBe(true);
    const runs = await db
      .selectFrom("runs")
      .select("status")
      .where("conversation_id", "=", conv)
      .execute();
    expect(runs.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);
  });
});

describe("Full access chosen before a device's first start", () => {
  it("keeps consent when the first start retains the declared owner capabilities", async () => {
    const s = await scene();
    const d = await localDevice(s);
    const conv = await conversation(s, d.deviceId);
    await setProfile(s, conv, "full-access", d);
    const first = await call(s, conv, "Bash", { command: "echo first", description: "Run" }, 1);
    expect(first.payload.isError, first.payload.content).toBe(false);
    expect((await permissions(s, conv)).profile).toBe("full-access");
  });

  it("keeps the consent when a cloud device's first instance allows no crossing", async () => {
    const s = await scene();
    const created = await ownerA({
      method: "POST",
      url: `/api/v1/orgs/${s.orgId}/devices`,
      payload: { name: `Cloud ${randomUUID().slice(0, 8)}`, provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const deviceId = (created.json() as { device: { id: string } }).device.id;
    const conv = await conversation(s, deviceId);
    await setProfile(s, conv, "full-access");
    const first = await call(s, conv, "Bash", { command: "echo first", description: "Run" }, 1);
    expect(first.payload.isError, first.payload.content).toBe(false);
    expect((await permissions(s, conv)).profile).toBe("full-access");
    expect(
      (await eventsOf(db, conv)).filter((e) => e.type === "permission_profile_changed"),
    ).toHaveLength(1);
  });
});
