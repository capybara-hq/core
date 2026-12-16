import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OperationRules } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { readFakeSandboxOps } from "../fixtures/plugins/device-fake/index.js";
import { type Answer, EnvelopeMachine, type KernelReq } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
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
 * Cross-runtime product acceptance, kernel side (permission profile delivery plan, Task 14): the
 * owner API, the policy, the fresh per-call facade and the provider, end to end on two kernel
 * replicas that share only PostgreSQL, Redis and the fake provider's backing directory. Replica A
 * runs the worker and the device gateway; replica B serves the API only, so every profile change
 * and every decision made through B reaches A's runs through the database, never process memory.
 *
 * The cloud provider runs commands in a temporary directory. The dial-in provider
 * relays rules to an owner machine over a real WebSocket.
 */

const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

type Profile = "request-approval" | "approve-for-me" | "full-access";
type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>;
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
let orgId: string;
let agentId: string;
const machines: EnvelopeMachine[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-profiles-dual-"));
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  const config = (roles: string[]) =>
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles,
        extensions: [MODEL_FAKE, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        // every case makes its own device
        devices: { maxPersonal: 30, dialIn: { reconnectGraceSeconds: 30, leaseTtlMs: 6000 } },
      },
    );
  const boot = { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest };
  kA = await startKernel(config(["api", "worker", "gateway"]), boot);
  kB = await startKernel(config(["api"]), boot);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  ownerA = await session(kA, "owner");
  ownerB = await session(kB, "owner");
  orgId = await createOrgWithProviders(kA, ownerA);
  const created = await ownerA({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(
          ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "TaskOutput", "TaskStop"].map(
            (name) => ({
              kind: "builtin" as const,
              name,
            }),
          ),
        ),
      },
      visibility: "org",
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  agentId = (created.json() as { agent: { id: string } }).agent.id;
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

const results = async (conv: string): Promise<ToolResult[]> =>
  (await eventsOf(db, conv)).filter((e): e is ToolResult => e.type === "tool_result");

/** Calls expected to finish without an approval. Match the result to this message. */
async function call(conv: string, key: string, input: unknown, n: number): Promise<ToolResult> {
  const seq = await postMessage(ownerA, orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
  const events = await waitFor(
    async () => {
      const log = await eventsOf(db, conv);
      const current = log.filter((e) => e.seq > seq);
      const ask = current.find((e) => e.type === "approval_requested");
      expect(ask?.payload, `Unexpected approval for ${key} on turn ${n}`).toBeUndefined();
      const terminals = log.filter((e) =>
        ["run_finished", "run_failed", "run_aborted"].includes(e.type),
      );
      return terminals.length >= n && terminals.some((e) => e.seq > seq) ? current : null;
    },
    60_000,
    `${key} on turn ${n} to finish`,
  );
  const result = events.find((e): e is ToolResult => e.type === "tool_result");
  expect(result?.payload.toolKey).toBe(key);
  return result as ToolResult;
}

/** A new cloud device of the owner on device-fake, created through the API (two providers are on). */
async function cloudDevice(): Promise<string> {
  const res = await ownerA({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/devices`,
    payload: { name: `Cloud ${randomUUID().slice(0, 8)}`, provider: "device-fake" },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { device: { id: string } }).device.id;
}

/** A conversation on `deviceId` (optionally bound to one of its projects), created on replica A. */
async function conversation(deviceId: string, project?: string): Promise<string> {
  const res = await ownerA({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId, deviceId, ...(project !== undefined && { project }) },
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
async function permissions(conv: string): Promise<PermissionsBody> {
  const res = await ownerB({
    method: "GET",
    url: `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as PermissionsBody;
}

/** Changes the profile through replica B's owner API (Full access with the displayed consent). */
async function setProfile(
  conv: string,
  profile: Profile,
  enrollment?: object,
): Promise<PermissionsBody> {
  const view = await permissions(conv);
  const res = await ownerB({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`,
    payload: {
      profile,
      expectedRevision: view.revision,
      ...(enrollment && { deviceGrant: { ...enrollment, expectedRevision: 0, scope: {} } }),
      ...(profile === "full-access" && view.scopeRevision !== null
        ? { consentScopeRevision: view.scopeRevision }
        : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  const after = await permissions(conv);
  expect(after.profile).toBe(profile);
  expect(after.revision).toBe(view.revision + 1);
  return after;
}

const approvalsOf = (conv: string) =>
  db
    .selectFrom("approvals")
    .select(["id", "status", "detail"])
    .where("conversation_id", "=", conv)
    .orderBy("created_at")
    .execute();

const intentsOf = (conv: string) =>
  db
    .selectFrom("sandbox_operation_intents")
    .select(["method", "tag", "rules", "operation_id"])
    .where("conversation_id", "=", conv)
    .orderBy("created_at")
    .execute();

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

/** Approves an ask once through replica B. */
async function approveThrough(askId: string): Promise<void> {
  const res = await ownerB({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/approvals/${askId}/decision`,
    payload: { decision: "approve", scope: "once" },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** All profiles use the entire cloud instance and preserve command identity. */
async function matrix(profile: Profile): Promise<void> {
  const deviceId = await cloudDevice();
  const conv = await conversation(deviceId);
  // the first call starts the device under the default profile
  const bound = await call(conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
  expect(bound.payload.isError, bound.payload.content).toBe(false);
  if (profile !== "approve-for-me") await setProfile(conv, profile);
  const before = (await intentsOf(conv)).length;
  const file = `/workspace/matrix-${profile}.txt`;
  let n = 1;

  const write = await call(conv, "Write", { file_path: file, content: "alpha\n" }, ++n);
  expect(write.payload.isError, write.payload.content).toBe(false);
  const read = await call(conv, "Read", { file_path: file }, ++n);
  expect(read.payload.isError, read.payload.content).toBe(false);
  expect(read.payload.content).toContain("alpha");
  const edit = await call(
    conv,
    "Edit",
    { file_path: file, old_string: "alpha", new_string: "beta" },
    ++n,
  );
  expect(edit.payload.isError, edit.payload.content).toBe(false);
  const bash = await call(conv, "Bash", { command: `cat ${file}`, description: "Show" }, ++n);
  expect(bash.payload.isError, bash.payload.content).toBe(false);
  expect(bash.payload.content).toContain("beta");
  const started = await call(
    conv,
    "Bash",
    { command: "sleep 120", description: "Wait", run_in_background: true },
    ++n,
  );
  expect(started.payload.isError, started.payload.content).toBe(false);
  const task = await waitFor(
    async () =>
      db
        .selectFrom("background_tasks")
        .select(["id", "status", "operation_id", "profile_revision"])
        .where("conversation_id", "=", conv)
        .where("status", "=", "running")
        .executeTakeFirst(),
    30_000,
    "the running background task",
  );
  const stopped = await call(conv, "TaskStop", { task_id: task.id }, ++n);
  expect(stopped.payload.isError, stopped.payload.content).toBe(false);
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("background_tasks")
          .select("status")
          .where("id", "=", task.id)
          .executeTakeFirstOrThrow()
      ).status === "stopped",
    30_000,
    "the task stopped by its ref",
  );

  // none of the in-project work asked anyone, under any profile
  expect(await approvalsOf(conv)).toEqual([]);
  const ran = (await intentsOf(conv)).slice(before);
  expect(new Set(ran.map((i) => i.method))).toEqual(new Set(["writeFile", "exec", "background"]));
  expect(ran.find((i) => i.method === "background")?.operation_id).toBe(task.operation_id);
  for (const i of ran) expect(i.rules).toMatchObject({ writeRoots: "instance", privateHosts: [] });
  const outside = `/tmp/capybara-matrix-${profile}/note.txt`;
  const wrote = await call(conv, "Write", { file_path: outside, content: "x" }, ++n);
  expect(wrote.payload.isError, wrote.payload.content).toBe(false);
  expect(await approvalsOf(conv)).toEqual([]);
  expect((await intentsOf(conv)).at(-1)?.rules.writeRoots).toBe("instance");
}

describe("profile × operation matrix through the owner API on two replicas", () => {
  it.each(["request-approval", "approve-for-me", "full-access"] as const)(
    "%s allows work throughout the cloud instance",
    matrix,
  );

  // reads are the provider's rule (device-provider spec §6.1): a Read outside the scope proposes
  // no read root and asks no one; what it may read is the device's to decide
  it("an outside Read asks no one: the device's own read rule decides it", async () => {
    const deviceId = await cloudDevice();
    const conv = await conversation(deviceId);
    const bound = await call(conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
    expect(bound.payload.isError, bound.payload.content).toBe(false);
    await setProfile(conv, "request-approval");
    await call(conv, "Read", { file_path: "/tmp/capybara-read/note.txt" }, 2);
    expect(
      await db.selectFrom("approvals").select("id").where("conversation_id", "=", conv).execute(),
    ).toEqual([]);
  });
});

describe("a profile change applies to following operations only", () => {
  it("Switching to Request approval keeps a running cloud task and its original revision", async () => {
    const deviceId = await cloudDevice();
    const conv = await conversation(deviceId);
    expect(
      (await call(conv, "Bash", { command: "echo bound", description: "Bind" }, 1)).payload.isError,
    ).toBe(false);
    const full = await setProfile(conv, "full-access");
    const started = await call(
      conv,
      "Bash",
      { command: "sleep 120", description: "Wait", run_in_background: true },
      2,
    );
    expect(started.payload.isError, started.payload.content).toBe(false);
    const task = await waitFor(
      async () =>
        db
          .selectFrom("background_tasks")
          .select(["id", "status", "profile_revision"])
          .where("conversation_id", "=", conv)
          .where("status", "=", "running")
          .executeTakeFirst(),
      30_000,
      "the Full background task",
    );
    expect(task.profile_revision).toBe(full.revision);
    const outside = "/tmp/capybara-change/before.txt";
    const wrote = await call(conv, "Write", { file_path: outside, content: "full" }, 3);
    expect(wrote.payload.isError, wrote.payload.content).toBe(false);

    const narrow = await setProfile(conv, "request-approval");
    // narrowing alone cancels nothing: the started task still runs with its starting revision
    expect(
      await db
        .selectFrom("background_tasks")
        .select(["status", "profile_revision"])
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "running", profile_revision: full.revision });
    // a read of what Full wrote outside the project asks no one: reads are the provider's rule
    await call(conv, "Read", { file_path: outside }, 4);
    expect(
      await db.selectFrom("approvals").select("id").where("conversation_id", "=", conv).execute(),
    ).toEqual([]);
    const after = await call(
      conv,
      "Write",
      { file_path: "/tmp/capybara-change/after.txt", content: "x" },
      5,
    );
    expect(after.payload.isError, after.payload.content).toBe(false);
    expect(await approvalsOf(conv)).toEqual([]);
    const inside = await call(
      conv,
      "Write",
      { file_path: "/workspace/after.txt", content: "inside" },
      6,
    );
    expect(inside.payload.isError, inside.payload.content).toBe(false);
    const read = await call(conv, "Read", { file_path: "/workspace/after.txt" }, 7);
    expect(read.payload.content).toContain("inside");
    const latest = (await intentsOf(conv)).at(-1);
    expect(latest).toMatchObject({ method: "writeFile", rules: { writeRoots: "instance" } });
    expect(narrow.revision).toBe(full.revision + 1);

    // the person can still stop the started task by its exact reference
    const stopped = await call(conv, "TaskStop", { task_id: task.id }, 8);
    expect(stopped.payload.isError, stopped.payload.content).toBe(false);
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("background_tasks")
            .select("status")
            .where("id", "=", task.id)
            .executeTakeFirstOrThrow()
        ).status === "stopped",
      30_000,
      "the Full task stopped",
    );
  });
});

describe("a dial-in device's project outside its fixed workspace", () => {
  const HOME = "/home/me";
  const PROJECT = "/home/me/code/app";

  /**
   * Serve files from memory and return the search result used by Glob and Grep.
   */
  const machineAnswer =
    (files: Map<string, string>, dirs: Set<string>) =>
    (req: KernelReq): Answer => {
      const a = req.args as { path?: string; dataB64?: string };
      switch (req.op) {
        case "resume":
          return { state: "resumed" };
        case "stat": {
          if (a.path !== undefined && dirs.has(a.path)) return { size: 0, isDir: true };
          const f = a.path === undefined ? undefined : files.get(a.path);
          return f === undefined ? null : { size: f.length, isDir: false };
        }
        case "list":
          return a.path !== undefined && dirs.has(a.path)
            ? { entries: [], truncated: false }
            : null;
        case "readFile": {
          const f = a.path === undefined ? undefined : files.get(a.path);
          return f === undefined
            ? null
            : { dataB64: Buffer.from(f).toString("base64"), truncated: false };
        }
        case "writeFile":
          if (a.path !== undefined && a.dataB64 !== undefined)
            files.set(a.path, Buffer.from(a.dataB64, "base64").toString());
          return null;
        case "exec":
          return {
            exitCode: 0,
            stdout: "./README.md\0",
            stderr: "",
            truncated: false,
            timedOut: false,
          };
        default:
          return null;
      }
    };

  /**
   * Connect an owner device and confirm its exact project path through replica B.
   */
  async function homeProject(
    label: string,
    outsideSandbox: boolean,
    answer: (req: KernelReq) => Answer,
  ) {
    const { deviceId, credential, machineId } = await withOrgScope(orgId, () =>
      kA.app.get(TransactionHost).run(async () => {
        const { id } = await kA.app
          .get(DevicesService)
          .createDialIn(orgId, ownerId, "fake-dial-in", label);
        const issued = await kA.app.get(DialInMachines).issue({
          orgId,
          deviceId: id,
          accountId: ownerId,
          name: "laptop",
          os: "linux",
          arch: "x64",
          programVersion: "0.1.0",
        });
        return { deviceId: id, ...issued };
      }),
    );
    const machine = new EnvelopeMachine(
      `ws://127.0.0.1:${kA.port}/device/connect`,
      credential,
      (req) =>
        req.op === "create"
          ? {
              roots: {
                workspace: `${HOME}/.capybara/workspace/${deviceId}`,
                skills: "/skills",
                tmp: "/tmp",
              },
            }
          : answer(req),
      { hello: false },
    );
    machines.push(machine);
    await machine.opened;
    const epoch = randomUUID();
    machine.hello({
      home: HOME,
      consent: { epoch, revision: 1, outsideSandbox, hostServices: false },
    });
    await machine.ready;
    await waitFor(
      async () =>
        (
          (
            await db
              .selectFrom("devices")
              .select("report")
              .where("id", "=", deviceId)
              .executeTakeFirst()
          )?.report as { home?: string } | null
        )?.home === HOME,
      15_000,
      "the device report stored",
    );
    const url = `/api/v1/orgs/${orgId}/devices/${deviceId}`;
    const enrollment = { machineId, epoch, ceilingRevision: 1 };
    const state = await ownerB({ method: "GET", url: `${url}/machine-consents` });
    expect(state.json()).toMatchObject({
      machineId,
      ceiling: { epoch, revision: 1, outsideSandbox },
    });
    const added = await ownerB({
      method: "POST",
      url: `${url}/projects`,
      payload: { path: "code/app", confirmedPath: PROJECT },
    });
    expect(added.statusCode, added.body).toBe(201);
    const conv = await conversation(deviceId, "app");
    expect((await permissions(conv)).profile).toBe("request-approval");
    return { deviceId, machine, conv, enrollment, credential };
  }

  // Holding the grant lets us observe both real writers waiting in PostgreSQL before
  // releasing the withdrawal. No request is mocked or sequenced by elapsed time.
  async function blockedWriter(blocker: number, request: ReturnType<Req>) {
    let response: Awaited<ReturnType<Req>> | undefined;
    void request.then((r) => {
      response = r;
    });
    return waitFor(
      async () => {
        if (response)
          throw new Error(
            `Writer finished before blocking: ${response.statusCode} ${response.body}`,
          );
        const { rows } = await sql<{ pid: number }>`
        select pid from pg_stat_activity
        where datname=current_database() and ${blocker} = any(pg_blocking_pids(pid))
      `.execute(raw);
        return rows[0]?.pid;
      },
      15000,
      "the dependent database writer",
    );
  }

  // Both requests must actually wait in PostgreSQL. The transaction releases the
  // device on return or error, before we await any responses.
  async function raceWriters(
    deviceId: string,
    first: () => ReturnType<Req>,
    second: () => ReturnType<Req>,
    beforeRelease?: () => void,
  ) {
    const pending: ReturnType<Req>[] = [];
    try {
      await db.transaction().execute(async (tx) => {
        const { pid } = await tx
          .selectFrom("devices")
          .select(sql<number>`pg_backend_pid()`.as("pid"))
          .where("org_id", "=", orgId)
          .where("id", "=", deviceId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const a = first();
        pending.push(a);
        const writer = await blockedWriter(pid, a);
        const b = second();
        pending.push(b);
        await blockedWriter(writer, b);
        beforeRelease?.();
      });
      return await Promise.all(pending);
    } finally {
      await Promise.allSettled(pending);
    }
  }

  async function reviewedDevice(label: string) {
    const { deviceId, conv, enrollment } = await homeProject(
      label,
      true,
      machineAnswer(new Map(), new Set([PROJECT])),
    );
    const base = `/api/v1/orgs/${orgId}`;
    const device = `${base}/devices/${deviceId}`;
    const grant = {
      ...enrollment,
      expectedRevision: 0,
      scope: { kinds: ["outside-sandbox"] },
      outsideConsent: { enabled: false, revision: 0, enable: true },
    };
    const patch = (req: Req, id: string, edit = false) =>
      req({
        method: "PATCH",
        url: `${base}/conversations/${id}/permissions`,
        payload: {
          profile: "approve-for-me",
          expectedRevision: edit ? 1 : 0,
          deviceGrant: edit
            ? {
                ...enrollment,
                expectedRevision: 1,
                outsideConsent: { enabled: true, revision: 1 },
                scope: { kinds: ["outside-sandbox", "directory"], directories: ["/extra"] },
              }
            : grant,
        },
      });
    const change = (method: "POST" | "DELETE") =>
      ownerB({
        method,
        url: device + "/machine-consents",
        payload: {
          ...enrollment,
          kind: "outsideSandbox",
          expectedRevision: method === "POST" ? 0 : 1,
        },
      });
    const state = async () => ({
      consents: await db
        .selectFrom("device_owner_consents")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute(),
      grants: await db
        .selectFrom("device_delegations")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute(),
      audits: await db
        .selectFrom("audit_events")
        .select(["id", "action", "detail", "target"])
        .where("org_id", "=", orgId)
        .where(sql<boolean>`detail->>'deviceId' = ${deviceId}`)
        .where("action", "in", [
          "device.owner_consent_changed",
          "device.delegation_granted",
          "device.delegation_scope_changed",
          "device.delegation_revoked",
          "conversation.permission_profile_changed",
        ])
        .orderBy("id")
        .execute(),
    });
    return { deviceId, conv, base, device, grant, patch, change, state };
  }

  for (const rival of ["root", "task", "settings"] as const) {
    it.each([true, false])(
      `serializes off confirmations against ${rival} on B (A first: %s)`,
      async (aFirst) => {
        const f = await reviewedDevice(`Confirm ${rival} ${aFirst}`);
        const a = () => f.patch(ownerA, f.conv);
        const other = rival === "root" ? await conversation(f.deviceId, "app") : undefined;
        const task =
          rival === "task"
            ? await db
                .insertInto("automations")
                .values({
                  id: randomUUID(),
                  org_id: orgId,
                  account_id: ownerId,
                  agent_id: agentId,
                  device_id: f.deviceId,
                  name: "Concurrent task",
                  prompt: "Check",
                  trigger: JSON.stringify({ kind: "event" }),
                  mode: "new",
                })
                .returning(["id", "device_grant_revision", "updated_at"])
                .executeTakeFirstOrThrow()
            : undefined;
        const b = () => {
          if (other) return f.patch(ownerB, other);
          if (!task) return f.change("POST");
          const { scope, ...flat } = f.grant;
          return ownerB({
            method: "POST",
            url: f.device + "/delegations",
            payload: {
              ...flat,
              kinds: scope.kinds,
              taskId: task.id,
              expectedTaskRevision: task.device_grant_revision,
              taskUpdatedAt: task.updated_at.toISOString(),
            },
          });
        };
        const responses = await raceWriters(f.deviceId, aFirst ? a : b, aFirst ? b : a);
        expect(
          responses.map((r) => r.statusCode),
          responses.map((r) => r.body).join("\n"),
        ).toEqual([aFirst || other ? 200 : 201, 409]);
        const { consents, grants, audits } = await f.state();
        expect(consents).toMatchObject([{ kind: "outsideSandbox", revision: 1, revoked_at: null }]);
        const settingsWon = !aFirst && rival === "settings";
        expect(grants).toMatchObject(
          settingsWon
            ? []
            : [
                {
                  revision: 1,
                  revoked_at: null,
                  conversation_id: aFirst ? f.conv : (other ?? null),
                  task_id: aFirst ? null : (task?.id ?? null),
                  scope: { kinds: ["outside-sandbox"] },
                },
              ],
        );
        expect(audits.filter((r) => r.action === "device.owner_consent_changed")).toMatchObject([
          { target: consents[0]?.id, detail: { enabled: true, revision: 1 } },
        ]);
        expect(audits.filter((r) => r.action.startsWith("device.delegation"))).toHaveLength(
          grants.length,
        );
        expect(await permissions(f.conv)).toMatchObject({
          revision: aFirst ? 1 : 0,
          profile: aFirst ? "approve-for-me" : "request-approval",
        });
        if (other)
          expect(await permissions(other)).toMatchObject({
            revision: aFirst ? 0 : 1,
            profile: aFirst ? "request-approval" : "approve-for-me",
          });
      },
    );
  }

  it.each([true, false])(
    "withdrawal leaves no outside grant after an on-scope edit (edit first: %s)",
    async (editFirst) => {
      const f = await reviewedDevice(`Withdraw ${editFirst}`);
      const initial = await f.patch(ownerA, f.conv);
      expect(initial.statusCode, initial.body).toBe(200);
      const edit = () => f.patch(ownerA, f.conv, true);
      const withdraw = () => f.change("DELETE");
      const responses = await raceWriters(
        f.deviceId,
        editFirst ? edit : withdraw,
        editFirst ? withdraw : edit,
      );
      expect(
        responses.map((r) => r.statusCode),
        responses.map((r) => r.body).join("\n"),
      ).toEqual(editFirst ? [200, 204] : [204, 409]);
      const { consents, grants, audits } = await f.state();
      expect(consents).toMatchObject([{ revision: 2, revoked_at: expect.any(Date) }]);
      const revision = editFirst ? 3 : 2;
      expect(grants).toMatchObject([{ revision, revoked_at: expect.any(Date) }]);
      expect(await permissions(f.conv)).toMatchObject({ revision, profile: "request-approval" });
      expect(audits.filter((r) => r.action === "device.owner_consent_changed")).toHaveLength(2);
      expect(audits.filter((r) => r.action === "device.delegation_revoked")).toMatchObject([
        { target: grants[0]?.id, detail: { revision } },
      ]);
      expect(audits.filter((r) => r.action === "device.delegation_scope_changed")).toHaveLength(
        editFirst ? 1 : 0,
      );
    },
  );

  it("runs one first message across replicas without reopening withdrawn outside consent on replay", async () => {
    const f = await reviewedDevice("First message");
    const message = { text: "Hello", clientMessageId: randomUUID() };
    const send = (req: Req, revision = 0) =>
      req({
        method: "POST",
        url: f.base + "/conversations/first-message",
        payload: {
          agentId,
          deviceId: f.deviceId,
          message,
          permission: {
            profile: "approve-for-me",
            deviceGrant: { ...f.grant, outsideConsent: { ...f.grant.outsideConsent, revision } },
          },
        },
      });
    // Both replicas must pass findCreated before the device barrier lets lockInitial finish.
    const locks = [kA, kB].map((k) =>
      vi.spyOn(k.app.get(PermissionProfilesService), "lockInitial"),
    );
    let responses: Awaited<ReturnType<Req>>[];
    try {
      responses = await raceWriters(
        f.deviceId,
        () => send(ownerA),
        () => send(ownerB),
        () => {
          for (const lock of locks) expect(lock).toHaveBeenCalledOnce();
        },
      );
    } finally {
      for (const lock of locks) lock.mockRestore();
    }
    expect(
      responses.map((r) => r.statusCode).sort(),
      responses.map((r) => r.body).join("\n"),
    ).toEqual([200, 201]);
    const winner = responses.find((r) => r.statusCode === 201);
    if (!winner) throw new Error("Missing first-message winner");
    const {
      conversation: { id },
      event,
    } = winner.json();
    expect(event).toMatchObject({
      conversationId: id,
      type: "user_message",
      seq: expect.any(Number),
    });
    expect(responses.find((r) => r.statusCode === 200)?.json()).toMatchObject({
      conversation: { id },
      event,
    });
    expect(await waitForTerminal(db, id)).toMatchObject([{ type: "run_finished" }]);
    const enabled = await f.state();
    expect(enabled.consents).toMatchObject([{ revision: 1, revoked_at: null }]);
    expect(enabled.grants).toMatchObject([{ conversation_id: id, revision: 1, revoked_at: null }]);
    expect(enabled.audits.map((a) => a.action).sort()).toEqual([
      "conversation.permission_profile_changed",
      "device.delegation_granted",
      "device.owner_consent_changed",
    ]);
    const off = await f.change("DELETE");
    expect(off.statusCode, off.body).toBe(204);
    const withdrawn = await f.state();
    expect(withdrawn.consents).toMatchObject([{ revision: 2, revoked_at: expect.any(Date) }]);
    expect(withdrawn.grants).toMatchObject([{ revision: 2, revoked_at: expect.any(Date) }]);
    const replay = await send(ownerB);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ conversation: { id }, event });
    const changed = await send(ownerA, 2);
    expect(changed.statusCode, changed.body).toBe(409);
    expect(await f.state()).toEqual(withdrawn);
    expect(
      await db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("create_request_id", "=", message.clientMessageId)
        .execute(),
    ).toEqual([{ id }]);
    const log = await eventsOf(db, id);
    expect(log.filter((e) => e.type === "user_message")).toMatchObject([{ seq: event.seq }]);
    expect(log.filter((e) => e.type === "run_finished")).toHaveLength(1);
    expect(
      await db.selectFrom("runs").select("trigger_seq").where("conversation_id", "=", id).execute(),
    ).toEqual([{ trigger_seq: String(event.seq) }]);
  });

  it.each(["profile off", "device revoke", "machine logout", "ceiling reduction"] as const)(
    "rejects a concurrent auto scope edit and late retry after %s on another replica",
    async (event) => {
      const { deviceId, conv, enrollment, credential } = await homeProject(
        `Race ${event}`,
        true,
        machineAnswer(new Map(), new Set([PROJECT])),
      );
      const url = `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`;
      const device = `/api/v1/orgs/${orgId}/devices/${deviceId}`;
      const auto = (revision: number) =>
        ownerA({
          method: "PATCH",
          url,
          payload: {
            profile: "approve-for-me",
            expectedRevision: revision,
            deviceGrant: {
              ...enrollment,
              expectedRevision: revision,
              scope:
                revision === 0
                  ? { kinds: ["outside-sandbox"] }
                  : { kinds: ["outside-sandbox", "directory"], directories: ["/extra"] },
            },
          },
        });
      const enabled = await ownerB({
        method: "POST",
        url: `${device}/machine-consents`,
        payload: { ...enrollment, kind: "outsideSandbox", expectedRevision: 0 },
      });
      expect(enabled.statusCode, enabled.body).toBe(201);
      const initial = await auto(0);
      expect(initial.statusCode, initial.body).toBe(200);
      const grants = () =>
        db
          .selectFrom("device_delegations")
          .select(["id", "revision", "revoked_at"])
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("conversation_id", "=", conv);
      const grant = await grants().executeTakeFirstOrThrow();
      const profile = await permissions(conv);
      expect(profile).toMatchObject({ profile: "approve-for-me", revision: 1 });
      expect(grant.revision).toBe(1);
      const withdraw = () => {
        switch (event) {
          case "profile off":
            return ownerB({
              method: "PATCH",
              url,
              payload: {
                profile: "request-approval",
                expectedRevision: profile.revision,
                expectedGrantRevision: grant.revision,
              },
            });
          case "device revoke":
            return ownerB({
              method: "DELETE",
              url: `${device}/delegations/${grant.id}`,
              payload: {
                expectedRevision: grant.revision,
                expectedProfileRevision: profile.revision,
              },
            });
          case "machine logout":
            return ownerB({
              method: "POST",
              url: "/api/v1/device/logout",
              payload: { credential },
            });
          case "ceiling reduction":
            return ownerB({
              method: "POST",
              url: `${device}/lower-ceiling`,
              payload: { ...enrollment, outsideSandbox: false },
            });
        }
      };
      const writes = await db.transaction().execute(async (tx) => {
        const { pid } = await tx
          .selectFrom("device_delegations")
          .select(sql<number>`pg_backend_pid()`.as("pid"))
          .where("org_id", "=", orgId)
          .where("id", "=", grant.id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const withdrawal = withdraw();
        const writer = await blockedWriter(pid, withdrawal);
        const edit = auto(1);
        await blockedWriter(writer, edit);
        return [withdrawal, edit] as const;
      });
      const [withdrawn, stale] = await Promise.all(writes);
      expect(withdrawn.statusCode, withdrawn.body).toBe(
        event === "profile off" ? 200 : event === "ceiling reduction" ? 201 : 204,
      );
      expect(stale.statusCode, stale.body).toBe(409);
      const late = await auto(1);
      expect(late.statusCode, late.body).toBe(409);
      expect(await grants().execute()).toEqual([
        { id: grant.id, revision: 2, revoked_at: expect.any(Date) },
      ]);
      const state = await db
        .selectFrom("conversations")
        .select(["permission_revision", "permission_profile", "permission_consent"])
        .where("org_id", "=", orgId)
        .where("id", "=", conv)
        .executeTakeFirstOrThrow();
      expect(state).toEqual({
        permission_revision: 2,
        permission_profile: "request-approval",
        permission_consent: null,
      });
    },
  );

  it("rejects an approval click on A after B has turned auto off", async () => {
    const files = new Map<string, string>();
    const { conv, enrollment } = await homeProject(
      "Late approval",
      false,
      machineAnswer(files, new Set([PROJECT, "/extra"])),
    );
    const selected = await setProfile(conv, "approve-for-me", enrollment);
    const path = "/extra/late.txt";
    await postMessage(
      ownerA,
      orgId,
      conv,
      `tool:Write:${JSON.stringify({ file_path: path, content: "late" })}`,
    );
    const ask = await pendingAsk(conv);
    const off = await ownerB({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`,
      payload: {
        profile: "request-approval",
        expectedRevision: selected.revision,
        expectedGrantRevision: 1,
      },
    });
    expect(off.statusCode, off.body).toBe(200);
    const click = await ownerA({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(click.statusCode, click.body).toBe(409);
    expect(click.json().error.code).toBe("approval.already_decided");
    expect(files.has(path)).toBe(false);
    expect(
      await db
        .selectFrom("permission_call_grants")
        .select("id")
        .where("org_id", "=", orgId)
        .where("root_conversation_id", "=", conv)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("conversation_device_directories")
        .select("id")
        .where("org_id", "=", orgId)
        .where("root_conversation_id", "=", conv)
        .execute(),
    ).toEqual([]);
  });

  /**
   * A project outside the workspace, read first in a restricted conversation. Whether the
   * provider runs calls outside the sandbox decides only whether a call may run outside it: it
   * must not change which paths the file tools accept inside the project.
   */
  async function firstProjectRead(outsideSandbox: boolean): Promise<void> {
    const files = new Map([[`${PROJECT}/README.md`, "hello app\n"]]);
    const { machine, conv } = await homeProject(
      `Laptop ${outsideSandbox ? "on" : "off"}`,
      outsideSandbox,
      machineAnswer(files, new Set([PROJECT])),
    );

    const read = await call(conv, "Read", { file_path: `${PROJECT}/README.md` }, 1);
    expect(read.payload.isError, read.payload.content).toBe(false);
    expect(read.payload.content).toContain("hello app");
    expect(await approvalsOf(conv)).toEqual([]);
    // A preparatory stat may use read-only rules. Check the actual file read.
    const first = machine.frames.find(
      (f): f is KernelReq =>
        f.type === "req" &&
        f.op === "readFile" &&
        (f.args as { path?: string }).path === `${PROJECT}/README.md`,
    );
    expect(first).toBeDefined();
    expect(first?.args).toMatchObject({
      rules: {
        publicNetwork: "open",
        privateHosts: [],
        writeRoots: expect.arrayContaining([PROJECT]),
      },
    });
    expect(
      machine.frames.some(
        (f) =>
          f.type === "req" &&
          String(f.op) === "exec" &&
          machine.frames.indexOf(f) < machine.frames.indexOf(first as KernelReq),
      ),
    ).toBe(false);
    // a write in the project needs no ask either
    const wrote = await call(conv, "Write", { file_path: `${PROJECT}/NEW.md`, content: "x" }, 2);
    expect(wrote.payload.isError, wrote.payload.content).toBe(false);
    const write = machine.frames.find(
      (f): f is KernelReq =>
        f.type === "req" &&
        String(f.op) === "writeFile" &&
        (f.args as { path?: string }).path === `${PROJECT}/NEW.md`,
    );
    expect(write).toBeDefined();
    expect(write?.args).toMatchObject({ rules: { writeRoots: expect.arrayContaining([PROJECT]) } });
  }

  it("the first call of a restricted conversation is a Read of the project: the device gets the project as its root", async () => {
    await firstProjectRead(true);
  });

  // R3 Mac dogfood (2026-11-20): with outside-sandbox off (a new install's default) the file tools
  // kept the fixed roots and refused the project, while Bash in it ran
  it("the same first Read when the provider keeps every call in the sandbox (outside-sandbox off)", async () => {
    await firstProjectRead(false);
  });

  /**
   * The file tools while the provider keeps every call in the sandbox (outside-sandbox off):
   * bounded by the operation's admitted scope, as `Bash` is, never by that switch. Every file
   * tool works in the project outside the workspace with no ask; a directory crossing outside it
   * requires owner confirmation under every profile. A protected path stays denied.
   */
  async function fileToolsOutsideOff(profile: Profile): Promise<void> {
    const NOTES = "/home/me/notes";
    const SECRET = "/home/me/.ssh/id_ed25519";
    const files = new Map<string, string>([
      [`${PROJECT}/README.md`, "hello app\n"],
      [`${NOTES}/todo.txt`, "buy milk\n"],
    ]);
    const { machine, conv, enrollment } = await homeProject(
      `Laptop off ${profile}`,
      false,
      machineAnswer(files, new Set([PROJECT, NOTES])),
    );
    if (profile !== "request-approval") {
      await setProfile(conv, profile, enrollment);
    }
    const native = (op: string, path: string) =>
      machine.frames.filter(
        (f): f is KernelReq =>
          f.type === "req" && String(f.op) === op && (f.args as { path?: string }).path === path,
      );
    let n = 0;

    // every file tool works in the project, with no ask
    const read = await call(conv, "Read", { file_path: `${PROJECT}/README.md` }, ++n);
    expect(read.payload.isError, read.payload.content).toBe(false);
    expect(read.payload.content).toContain("hello app");
    const wrote = await call(
      conv,
      "Write",
      { file_path: `${PROJECT}/NEW.md`, content: "one\n" },
      ++n,
    );
    expect(wrote.payload.isError, wrote.payload.content).toBe(false);
    const edited = await call(
      conv,
      "Edit",
      { file_path: `${PROJECT}/NEW.md`, old_string: "one", new_string: "two" },
      ++n,
    );
    expect(edited.payload.isError, edited.payload.content).toBe(false);
    expect(files.get(`${PROJECT}/NEW.md`)).toBe("two\n");
    const globbed = await call(conv, "Glob", { pattern: "**/*.md" }, ++n);
    expect(globbed.payload.isError, globbed.payload.content).toBe(false);
    expect(globbed.payload.content).toContain(`${PROJECT}/README.md`);
    const grepped = await call(conv, "Grep", { pattern: "hello", path: PROJECT }, ++n);
    expect(grepped.payload.isError, grepped.payload.content).toBe(false);
    expect(grepped.payload.content).toContain(`${PROJECT}/README.md`);
    expect(await approvalsOf(conv)).toEqual([]);

    // Each profile asks the owner to confirm the directory crossing.
    const crossing = async (key: string, input: unknown, kind: "write") => {
      await postMessage(ownerA, orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
      const ask = await pendingAsk(conv);
      expect(ask.detail).toMatchObject({ kind });
      expect(ask.detail).toMatchObject({ permissionScope: { writeDirectories: [NOTES] } });
      await approveThrough(ask.id);
      await waitForTerminal(db, conv, ++n, 60_000);
      const r = (await results(conv)).at(-1) as ToolResult;
      expect(r.payload.toolKey).toBe(key);
      expect(r.payload.isError, r.payload.content).toBe(false);
      return r;
    };
    // a read outside the project is no crossing: it asks no one and reaches the machine, whose own
    // read rule decides it (a scope names no read roots)
    const outsideRead = await call(conv, "Read", { file_path: `${NOTES}/todo.txt` }, ++n);
    expect(outsideRead.payload.content).toContain("buy milk");
    expect(await approvalsOf(conv)).toEqual([]);
    const readReq = native("readFile", `${NOTES}/todo.txt`).at(-1);
    if (!readReq) throw new Error("Missing read of the outside file");
    const { rules } = readReq.args as { rules: OperationRules };
    expect(rules.writeRoots).toContain(PROJECT);
    expect(rules.writeRoots).not.toContain(NOTES);
    await crossing(
      "Edit",
      { file_path: `${NOTES}/todo.txt`, old_string: "milk", new_string: "tea" },
      "write",
    );
    expect(files.get(`${NOTES}/todo.txt`)).toBe("buy tea\n");
    // The approved directory is available to the rest of this conversation.
    const asked = (await approvalsOf(conv)).length;
    const covered = await call(conv, "Write", { file_path: `${NOTES}/new.txt`, content: "x" }, ++n);
    expect(covered.payload.isError, covered.payload.content).toBe(false);
    expect(await approvalsOf(conv)).toHaveLength(asked);
    expect(files.get(`${NOTES}/new.txt`)).toBe("x");
    const writeReq = native("writeFile", `${NOTES}/new.txt`).at(-1);
    expect(writeReq?.args).toMatchObject({
      rules: {
        writeRoots: expect.arrayContaining([NOTES]),
      },
    });

    // a protected path stays denied under every profile: nothing asks and nothing reaches it
    const asks = (await approvalsOf(conv)).length;
    const secret = await call(conv, "Read", { file_path: SECRET }, ++n);
    expect(secret.payload.isError).toBe(true);
    expect(secret.payload.review).toMatchObject({ decision: "deny" });
    expect(await approvalsOf(conv)).toHaveLength(asks);
    expect(native("readFile", SECRET)).toEqual([]);
  }

  it("Request approval with outside-sandbox off: the file tools follow the admitted scope", async () => {
    await fileToolsOutsideOff("request-approval");
  });
  it("Approve for me with outside-sandbox off: the file tools follow the admitted scope", async () => {
    await fileToolsOutsideOff("approve-for-me");
  });
  it("Full access with outside-sandbox off: the file tools follow the admitted scope", async () => {
    await fileToolsOutsideOff("full-access");
  });
});

describe("a cloud provider cannot run outside its instance", () => {
  it.each(["request-approval", "full-access"] as const)(
    "under %s it is refused before any effect and asks no one",
    async (profile) => {
      const deviceId = await cloudDevice();
      const conv = await conversation(deviceId);
      const bound = await call(conv, "Bash", { command: "echo bound", description: "Bind" }, 1);
      expect(bound.payload.isError, bound.payload.content).toBe(false);
      await setProfile(conv, profile);
      const before = await intentsOf(conv);
      const ops = await readFakeSandboxOps(sandboxRoot);
      const refused = await call(
        conv,
        "Bash",
        {
          command: "echo escalated",
          description: "Escalate",
          sandbox: "escalated",
          justification: "The build writes the system cache outside the project.",
        },
        2,
      );
      expect(refused.payload.isError).toBe(true);
      expect(await approvalsOf(conv)).toEqual([]);
      expect(await intentsOf(conv)).toEqual(before);
      expect(
        (await readFakeSandboxOps(sandboxRoot)).slice(ops.length).filter((o) => o[0] === "exec"),
      ).toEqual([]);
    },
  );
});
