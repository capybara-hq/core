import { randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  deviceExecTagTime,
  type ExecRequest,
  type ExecStatus,
  type SandboxHandle,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backgroundMaxSeconds,
  managedTaskArtifactPath,
  newTaskId,
} from "../../src/background/launch.js";
import { BackgroundTaskStopper } from "../../src/background/stop.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { BackgroundTasks } from "../../src/background/tasks.service.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import type { ExecutionClaim } from "../../src/runtime/run-execution.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { operationIdFor, SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { runInBackgroundManaged } from "../../src/tools/builtins/sandbox/bash.js";
import type { SandboxToolDeps } from "../../src/tools/builtins/sandbox/common.js";
import type { BuiltinCallContext, BuiltinResult } from "../../src/tools/registry.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor } from "../helpers/identity.js";
import { seedInstalledEvidence } from "../helpers/installed-evidence.js";
import { enrollManagedOwner, managedCapabilities } from "../helpers/managed-background.js";
import { recordingDeviceContext } from "../helpers/managed-tool-stubs.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { enableModelProviders, startKernel, type TestKernel } from "../helpers/runs.js";

/**
 * Durable managed background launches (permission runtime cutover phase 8.2): the launch identity
 * persisted before dispatch, exact typed refs, cancellation races and genuinely authorized
 * artifacts, through the real operation facade, intents and background store.
 */

const MAX_TASKS = 2;
const GENERATION = 1700000000000;
const PROVIDER = "@managed-launch-test";
const PW = "correct horse battery";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let redis: Redis;
let accounts: AccountsService;
let owner: Account;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      // API-only: no worker consumes the outbox while the tests assert on it
      roles: ["api"],
      sandbox: { background: { maxTasks: MAX_TASKS } },
      ...MODEL_PLUGINS_CONFIG,
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pgc.url, 5);
  redis = new Redis(rd.url);
  accounts = accountsFor(kernelDb(raw));
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(async () => {
  // Operation intents have no org foreign key, so TRUNCATE CASCADE misses earlier tasks.
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.audit_events, capybara.sandbox_operation_intents",
  );
  await redis.flushdb();
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Once a tag is fenced, a late first delivery may not start it. */
function managedProvider() {
  const calls: ExecRequest[] = [];
  const launched = new Map<string, { tag: string; instanceId: string; startedAt: string }>();
  const stopped = new Set<string>();
  const stops: string[] = [];
  const observations: string[] = [];
  const hooks: {
    beforeEffect?: ((c: ExecRequest) => Promise<void>) | undefined;
    afterEffect?: ((c: ExecRequest) => Promise<void>) | undefined;
    status?: ((tag: string) => Promise<ExecStatus>) | undefined;
    kill?: ((tag: string) => Promise<boolean>) | undefined;
  } = {};
  const impl = {
    ...managedCapabilities,
    async list() {
      return { entries: [], truncated: false };
    },
    async scan() {
      return [];
    },
    async readFile() {
      return null;
    },
    async stat() {
      return null;
    },
    async writeFile() {},
    async startBackground(h: SandboxHandle, r: ExecRequest) {
      calls.push(r);
      await hooks.beforeEffect?.(r);
      if (stopped.has(r.tag) || launched.has(r.tag))
        throw new SandboxScopeDeniedError("This command tag is already consumed");
      const startedAt = new Date().toISOString();
      launched.set(r.tag, { tag: r.tag, instanceId: h.id, startedAt });
      await hooks.afterEffect?.(r);
      return { startedAt };
    },
    async backgroundStatus(h: SandboxHandle, { tag }: { tag: string }) {
      observations.push(tag);
      if (hooks.status) return hooks.status(tag);
      if (!launched.has(tag)) return { state: "unknown" };
      if (launched.get(tag)?.instanceId !== h.id) throw new Error("Wrong instance");
      return stopped.has(tag) ? { state: "exited", exitCode: null } : { state: "running" };
    },
    async backgroundTail() {
      return { stdout: "", stderr: "", nextByte: 0, truncated: false };
    },
    async kill(h: SandboxHandle, { tags }: { tags: string[] }) {
      const tag = tags[0];
      if (!tag || tags.length !== 1) throw new Error("Expected a single tag");
      if (launched.has(tag) && launched.get(tag)?.instanceId !== h.id)
        throw new Error("Wrong instance");
      stops.push(tag);
      if (hooks.kill && !(await hooks.kill(tag))) return { killed: [], stopped: [] };
      const killed = launched.has(tag) && !stopped.has(tag) ? [tag] : [];
      stopped.add(tag);
      return { killed, stopped: [tag] };
    },
  } as unknown as DeviceProvider;
  return { calls, launched, stops, observations, hooks, impl };
}

async function createOrg() {
  const req = asUser(k.http, cookieJar());
  expect(
    (
      await req({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { login: "owner", password: PW },
      })
    ).statusCode,
  ).toBe(200);
  const org = await req({ method: "POST", url: "/api/v1/orgs", payload: { name: randomUUID() } });
  const orgId = (org.json() as { org: { id: string } }).org.id;
  await enableModelProviders(k, orgId);
  const agent = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "org",
    },
  });
  const agentId = (agent.json() as { agent: { id: string } }).agent.id;
  const conv = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId },
  });
  return {
    req,
    orgId,
    agentId,
    conversationId: (conv.json() as { conversation: { id: string } }).conversation.id,
  };
}

/** One org, one local device running instance, one root conversation with one running run. */
async function fixture(opts: { project?: string } = {}) {
  const { orgId, agentId, conversationId, req } = await createOrg();
  const db = kernelDb(raw);
  const provider = managedProvider();
  k.app.get(DeviceProviders).register({ plugin: PROVIDER, version: "test-1", impl: provider.impl });
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: owner.id,
      provider: PROVIDER,
      name: "Laptop",
    })
    .execute();
  const { workspace, confirmDelegation } = await enrollManagedOwner(db, orgId, deviceId, owner.id);
  await db
    .updateTable("conversations")
    .set({ device_id: deviceId, permission_profile: "request-approval" })
    .where("id", "=", conversationId)
    .execute();
  if (opts.project) {
    await db
      .insertInto("device_projects")
      .values({
        device_id: deviceId,
        name: "app",
        path: opts.project,
        confirmed_at: new Date(),
        created_by: owner.id,
      })
      .execute();
    // Fixture setup intentionally writes the otherwise immutable project binding.
    await sql`UPDATE capybara.conversations SET project_name = 'app',
      project_path = ${opts.project} WHERE id = ${conversationId}`.execute(raw);
  }
  const roots = { ...DEFAULT_SANDBOX_ROOTS, workspace };
  await db
    .insertInto("device_instances")
    .values({
      device_id: deviceId,
      org_id: orgId,
      provider: PROVIDER,
      status: "running",
      handle: JSON.stringify({ id: deviceId, roots }),
      created_at: new Date(GENERATION),
      fs_status: "ready",
      had_instance: true,
      instance_limits: JSON.stringify({
        mode: "auto",
        network: { kind: "open-public", hosts: [] },
      }),
    })
    .execute();
  // admission proves the installed environment (B-16): the provider's report and its binding
  await seedInstalledEvidence(k, raw, {
    orgId,
    deviceId,
    provider: PROVIDER,
    version: "test-1",
  });
  const runId = randomUUID();
  const callId = randomUUID();
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      execution_id: randomUUID(),
      trigger_account_id: owner.id,
      status: "running",
      agent_version: 1,
      trigger_seq: 0,
    })
    .execute();
  const event = async (type: string, payload: object) => {
    // the launch appends its own events: continue after the conversation's last one
    const { last_seq, org_id } = await db
      .selectFrom("conversations")
      .select(["last_seq", "org_id"])
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow();
    const seq = Number(last_seq) + 1;
    await db
      .insertInto("conversation_events")
      .values({
        conversation_id: conversationId,
        org_id,
        run_id: runId,
        seq,
        type,
        payload: JSON.stringify(payload),
      })
      .execute();
    await db
      .updateTable("conversations")
      .set({ last_seq: seq })
      .where("id", "=", conversationId)
      .execute();
  };
  if (opts.project) await event("project_root", { root: opts.project });
  await event("tool_call_started", { callId, toolKey: "Bash" });
  const claimFor = async (): Promise<ExecutionClaim> => {
    const run = await db
      .selectFrom("runs")
      .select("execution_id")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    if (!run.execution_id) throw new Error("the run has no execution claim");
    return { orgId, conversationId, rootId: conversationId, runId, executionId: run.execution_id };
  };
  /** A new execution claim of the same run (a resumed worker retrying the same call). */
  const reclaim = async () => {
    await db
      .updateTable("runs")
      .set({ execution_id: randomUUID() })
      .where("id", "=", runId)
      .execute();
  };
  const deps: SandboxToolDeps = {
    sandbox: k.app.get(SandboxService),
    devices: k.app.get(ConversationDevices),
    background: k.app.get(BackgroundTaskStore),
    attachments: {
      listForConversation: async () => [],
      openForConversation: async () => {
        throw new Error("no attachments");
      },
    },
    storage: {} as SandboxToolDeps["storage"],
    eventLog: k.app.get(EventLog),
    config: k.app.get(KernelConfigService),
    // the call runs outside a run's claim wrapper: a recording writer stands in for the real one
    managedDeviceContext: recordingDeviceContext(),
  };
  const ctxFor = async (claim?: ExecutionClaim): Promise<BuiltinCallContext> => ({
    orgId,
    accountId: owner.id,
    agentId,
    conversationId,
    rootConversationId: conversationId,
    callId,
    runId,
    signal: new AbortController().signal,
    executionClaim: claim ?? (await claimFor()),
  });
  const run = (input: { command: string; timeout?: number }, claim?: ExecutionClaim) =>
    withOrgScope(orgId, async () =>
      runInBackgroundManaged(deps, await ctxFor(claim), {
        ...input,
        description: "Serve",
        run_in_background: true,
      }),
    );
  /** A second Bash call of the same run (a sibling task in the same tree). */
  const runCall = async (call: string, input: { command: string }) => {
    await event("tool_call_started", { callId: call, toolKey: "Bash" });
    return withOrgScope(orgId, async () =>
      runInBackgroundManaged(
        deps,
        { ...(await ctxFor()), callId: call },
        { ...input, description: "Serve", run_in_background: true },
      ),
    );
  };
  const opFor = (call: string) => operationIdFor({ claim: { runId }, callId: call, ordinal: 0 });
  /**
   * How the call ended for the model: a thrown `ToolError`, or an error result (a start sent but
   * not confirmed returns one with its `launch_unconfirmed` view), is `ok: false` with its text.
   */
  const outcome = (p: Promise<BuiltinResult>) =>
    p.then(
      (value) =>
        "isError" in value && value.isError === true
          ? { ok: false as const, error: new ToolError(textOf(value)), value }
          : { ok: true as const, value },
      (error: unknown) => ({ ok: false as const, error }),
    );
  const operationId = operationIdFor({ claim: { runId }, callId, ordinal: 0 });
  const task = () =>
    db
      .selectFrom("background_tasks")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .executeTakeFirst();
  const intent = () =>
    db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", operationId)
      .executeTakeFirst();
  // the owed jobs as written in their transactions (the fast path may deliver and delete rows)
  const added: { name: string; jobId: string }[] = [];
  const outbox = k.app.get(OutboxService);
  const add = outbox.add.bind(outbox);
  vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    added.push({ name: job.name, jobId: job.jobId });
    return add(job);
  });
  const revokeJobs = async () =>
    added.filter((j) => j.name === "sandbox-operation-revoke" && j.jobId.includes(operationId));
  const jobs = () => added;
  return {
    inOrg: <T>(call: () => T) => withOrgScope(orgId, call),
    confirmDelegation: () => confirmDelegation((o) => req(o), conversationId),
    workspace,
    orgId,
    deviceId,
    conversationId,
    rootConversationId: conversationId,
    runId,
    callId,
    db,
    provider,
    claimFor,
    reclaim,
    run,
    runCall,
    event,
    ctxFor,
    deps,
    opFor,
    outcome,
    operationId,
    task,
    intent,
    revokeJobs,
    jobs,
  };
}

/** The reconcile job as the maintenance consumer builds it. */
const reconcileJob = (
  orgId: string,
  events?: EventLog,
): Pick<SandboxOperationReconcileJob, "reconcile" | "revoke"> => {
  const job = new SandboxOperationReconcileJob(
    k.app.get(SandboxOperationIntents),
    k.app.get(DeviceProviders),
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskStopper),
    k.app.get(SandboxLeases),
    events,
  );
  // These direct deliveries bypass runJob, which normally enters the job payload's org.
  return {
    reconcile: (id) => withOrgScope(orgId, () => job.reconcile(id)),
    revoke: (id, attempt, deliveryOrg) =>
      withOrgScope(deliveryOrg ?? orgId, () => job.revoke(id, attempt, deliveryOrg)),
  };
};

/** Publishes an actual ceiling write at `level`, revoking what it selects. */
async function narrow(
  subject: { orgId: string; deviceId?: string; rootConversationId?: string },
  level: "device" | "root",
) {
  await withOrgScope(subject.orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const ceiling = k.app.get(PermissionCeilingWrites);
      await ceiling.lock(subject, level);
      await ceiling.publishLocked(subject, level);
    }),
  );
}

const textOf = (r: unknown): string =>
  (r as { content: { type: string; text: string }[] }).content.map((c) => c.text).join("\n");

describe("managed background launch identity", () => {
  it("persists the full reservation before dispatch and records the typed ref on acknowledgement", async () => {
    const f = await fixture();
    let seenAtDispatch: Awaited<ReturnType<typeof f.task>>;
    f.provider.hooks.beforeEffect = async () => {
      seenAtDispatch = await f.task();
    };
    const result = await f.run({ command: "npm run dev" });
    const row = await f.task();
    expect(row).toBeDefined();
    if (!row || !seenAtDispatch) throw new Error("no reservation");
    // every identity field was durable before the provider saw the start
    expect(seenAtDispatch).toMatchObject({
      launch_state: "dispatched",
      operation_id: f.operationId,
      task_tag: f.provider.calls[0]?.tag,
      instance_id: f.deviceId,
      instance_provider: PROVIDER,
      instance_provider_version: "test-1",
      instance_generation: String(GENERATION),
      working_root: f.workspace,
      output_path: managedTaskArtifactPath(f.workspace, row.id),
      execution_ref: null,
    });
    expect(seenAtDispatch.input_digest).toMatch(/\S/);
    expect(seenAtDispatch.run_execution_id).toBe((await f.claimFor()).executionId);
    expect(seenAtDispatch.profile_revision).toBe(0);
    expect(seenAtDispatch.ceiling_revision).toMatch(/\S/);
    expect(seenAtDispatch.retain_until).not.toBeNull();
    const [call] = f.provider.calls;
    expect(deviceExecTagTime(call?.tag ?? "")).not.toBeNull();
    expect(call?.cwd).toBe(f.workspace);
    expect(call?.background).toMatchObject({
      taskId: row.id,
      outputPath: managedTaskArtifactPath(f.workspace, row.id),
      retainUntilMs: row.retain_until?.getTime(),
    });
    expect(row.launch_state).toBe("acknowledged");
    expect(row.execution_ref).toEqual(f.provider.launched.get(row.task_tag ?? ""));
    expect(new Date(row.sandbox_created_at ?? 0).getTime()).toBe(GENERATION);
    const i = await f.intent();
    expect(i?.state).toBe("background-running");
    expect(i?.execution_ref).toEqual(row.execution_ref);
    expect(i?.result).toBeNull();
    expect(textOf(result)).toContain(`Output: ${managedTaskArtifactPath(f.workspace, row.id)}`);
    // a retry of the acknowledged call returns the recorded ref without a new start
    await f.reclaim();
    expect(textOf(await f.run({ command: "npm run dev" }))).toContain(row.id);
    expect(f.provider.calls).toHaveLength(1);
  });

  it("a lost start acknowledgement launches once; the retry of the same call returns the same files and ref", async () => {
    const f = await fixture();
    let lose = true;
    f.provider.hooks.afterEffect = async () => {
      if (lose) {
        lose = false;
        throw new Error("connection dropped after the device launched");
      }
    };
    const first = await f.outcome(f.run({ command: "npm run dev" }));
    expect(first.ok).toBe(false);
    const lost = await f.task();
    if (!lost) throw new Error("no reservation");
    expect(lost.launch_state).toBe("dispatched");
    expect(lost.execution_ref).toBeNull();
    expect(lost.status).toBe("running");
    // the output path is not advertised before the acknowledgement
    expect(String((first as { error: unknown }).error)).not.toContain(lost.output_path);
    expect((await f.intent())?.state).toBe("started-or-unknown");
    // the same call on a newly claimed execution reconciles the same identity
    await f.reclaim();
    await reconcileJob(f.orgId).reconcile(f.operationId);
    const retried = await f.run({ command: "npm run dev" });
    const after = await f.task();
    expect(f.provider.launched.size).toBe(1);
    expect(f.provider.calls).toHaveLength(1);
    expect(f.provider.observations).toEqual([lost.task_tag]);
    expect(after).toMatchObject({
      id: lost.id,
      output_path: lost.output_path,
      launch_state: "acknowledged",
      execution_ref: { instanceId: f.deviceId, tag: lost.task_tag, startedAt: null },
    });
    expect(textOf(retried)).toContain(lost.output_path);
    expect(
      await f.db
        .selectFrom("background_tasks")
        .select("id")
        .where("run_id", "=", f.runId)
        .execute(),
    ).toHaveLength(1);
  });

  it("recovers a lost acknowledgement after the launching run ended, without a new identity", async () => {
    const f = await fixture();
    f.provider.hooks.afterEffect = async () => {
      throw new Error("acknowledgement lost");
    };
    expect((await f.outcome(f.run({ command: "sleep 100" }))).ok).toBe(false);
    f.provider.hooks.afterEffect = undefined;
    await f.db.updateTable("runs").set({ status: "completed" }).where("id", "=", f.runId).execute();
    await reconcileJob(f.orgId).reconcile(f.operationId);
    const row = await f.task();
    expect(row?.launch_state).toBe("acknowledged");
    expect(row?.execution_ref).toEqual({
      tag: row?.task_tag,
      instanceId: f.deviceId,
      startedAt: null,
    });
    expect(f.provider.launched.size).toBe(1);
    expect(f.provider.calls).toHaveLength(1);
    expect(f.provider.observations).toEqual([row?.task_tag]);
    expect(await f.intent()).toMatchObject({
      state: "background-running",
      execution_id: (await f.claimFor()).executionId,
    });
  });

  it("an unconfirmed start keeps its error text, adds the launch_unconfirmed view and lists as starting", async () => {
    const f = await fixture();
    f.provider.hooks.afterEffect = async () => {
      throw new Error("acknowledgement lost");
    };
    const result = await f.run({ command: "sleep 100" });
    f.provider.hooks.afterEffect = undefined;
    const row = await f.task();
    if (!row) throw new Error("no reservation");
    // the model's text and isError are those of the former thrown ToolError; the view is display only
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `Background task ${row.id} ("Serve") may have started, but its start was not confirmed; it is being reconciled under its original identity and will not be started again. Check TaskList before starting it again.`,
        },
      ],
      isError: true,
      view: { kind: "launch_unconfirmed", taskId: row.id },
    });
    const tasks = k.app.get(BackgroundTasks);
    const listed = async () =>
      (await f.inOrg(() => tasks.list(f.orgId, f.conversationId, owner.id))).find(
        (t) => t.id === row.id,
      );
    expect(await listed()).toMatchObject({ status: "running", starting: true, stopping: false });
    // recovery confirms it, and tells the pages listing it to read the list again
    const eventLog = k.app.get(EventLog);
    const published = vi.spyOn(eventLog, "publishChanged");
    await reconcileJob(f.orgId, eventLog).reconcile(f.operationId);
    expect(await listed()).toMatchObject({ status: "running", starting: false });
    expect(published).toHaveBeenCalledWith(f.conversationId, "background");
    // a reconcile that moves nothing publishes nothing
    published.mockClear();
    await reconcileJob(f.orgId, eventLog).reconcile(f.operationId);
    expect(published).not.toHaveBeenCalled();
  });

  it("an unreachable instance keeps the uncertainty durable and defers recovery", async () => {
    const f = await fixture();
    f.provider.hooks.afterEffect = async () => {
      throw new Error("acknowledgement lost");
    };
    expect((await f.outcome(f.run({ command: "sleep 100" }))).ok).toBe(false);
    await f.db
      .updateTable("device_instances")
      .set({ status: "suspended" })
      .where("device_id", "=", f.deviceId)
      .execute();
    f.provider.hooks.status = async () => {
      throw new Error("Offline");
    };
    await reconcileJob(f.orgId).reconcile(f.operationId);
    expect((await f.task())?.launch_state).toBe("dispatched");
    expect((await f.intent())?.state).toBe("started-or-unknown");
    expect(f.jobs().some((j) => j.jobId.includes(`${f.operationId}-retry-1`))).toBe(true);
    expect(f.provider.calls).toHaveLength(1);
  });

  it("the same operation with changed input is rejected with zero further launches", async () => {
    const f = await fixture();
    await f.run({ command: "npm run dev" });
    await f.reclaim();
    await expect(f.run({ command: "rm -rf /" })).rejects.toThrow(/different command/);
    expect(f.provider.calls).toHaveLength(1);
    // at the facade, the same stable id with a changed start input is refused before effects
    const row = await f.task();
    if (!row?.retain_until) throw new Error("no reservation");
    const claim = await f.claimFor();
    const service = k.app.get(SandboxService);
    const changed = f.inOrg(() =>
      service.withOperations(
        {
          orgId: f.orgId,
          deviceId: f.deviceId,
          holderConversationId: f.conversationId,
          actor: { accountId: owner.id, conversationId: f.conversationId, runId: f.runId },
        },
        { claim, callId: f.callId, deadlineMs: Date.now() + 30_000 },
        async (h, p, _i, signal) =>
          p.backgroundStart?.(h, {
            command: "npm run dev",
            cwd: f.workspace,
            timeoutMs: 1000,
            maxOutputBytes: 1024,
            taskId: row.id,
            outputPath: row.output_path,
            retainUntilMs: row.retain_until?.getTime() ?? 0,
            signal,
          }),
        new AbortController().signal,
      ),
    );
    await expect(changed).rejects.toThrow(/different input/);
    expect(f.provider.calls).toHaveLength(1);
  });

  it("a stale invocation launches nothing and cannot settle the current claim's reservation", async () => {
    const f = await fixture();
    const stale = await f.claimFor();
    await f.reclaim();
    await expect(f.run({ command: "npm run dev" }, stale)).rejects.toThrow();
    expect(f.provider.calls).toHaveLength(0);
    expect(await f.task()).toMatchObject({ status: "running", launch_state: "pending" });
    expect(["pending", "admitted", undefined]).toContain((await f.intent())?.state);
    // the current claim's retry of the same call launches once from the same reservation
    const id = (await f.task())?.id;
    expect(textOf(await f.run({ command: "npm run dev" }))).toContain(`${id}`);
    expect(f.provider.launched.size).toBe(1);
  });

  it("a stop claimed before dispatch prevents both launch and intent publication", async () => {
    const f = await fixture();
    const intents = k.app.get(SandboxOperationIntents);
    const begin = intents.begin.bind(intents);
    const spy = vi.spyOn(intents, "begin").mockImplementation(async (...args) => {
      const row = await f.task();
      if (row) await k.app.get(BackgroundTaskStore).claimStop(row.id);
      return begin(...args);
    });
    try {
      await expect(f.run({ command: "npm run dev" })).rejects.toThrow(/not started/);
    } finally {
      spy.mockRestore();
    }
    expect(f.provider.calls).toHaveLength(0);
    expect(await f.task()).toMatchObject({ status: "failed", launch_state: "terminal" });
    expect(await f.intent()).toBeUndefined();
  });

  it("a stop claimed during an in-flight start attaches the ref to an owed exact cancellation", async () => {
    const f = await fixture();
    const entered = barrier();
    const release = barrier();
    f.provider.hooks.afterEffect = async () => {
      entered.resolve();
      await release.promise;
    };
    const work = f.outcome(f.run({ command: "npm run dev" }));
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw new Error("Launch ended before dispatch");
      }),
    ]);
    const row = await f.task();
    if (!row) throw new Error("no reservation");
    expect(await f.inOrg(() => k.app.get(BackgroundTaskStore).claimStop(row.id))).toBe(true);
    release.resolve();
    const r = await work;
    expect(r.ok).toBe(false);
    expect(String((r as { error: unknown }).error)).toMatch(
      /is being stopped|cancellation is in progress/,
    );
    expect(await f.task()).toMatchObject({
      launch_state: "cancel-pending",
      status: "running",
      execution_ref: null,
    });
    expect(await f.intent()).toMatchObject({ state: "revoked" });
    expect(await f.revokeJobs()).toHaveLength(1);
    expect(f.provider.launched.size).toBe(1);
  });

  it("owner narrowing before the acknowledgement keeps the revocation and owes an exact cancellation", async () => {
    const f = await fixture();
    const entered = barrier();
    const release = barrier();
    f.provider.hooks.afterEffect = async () => {
      entered.resolve();
      await release.promise;
    };
    const work = f.outcome(f.run({ command: "npm run dev" }));
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw new Error("Launch ended before dispatch");
      }),
    ]);
    await narrow({ orgId: f.orgId, deviceId: f.deviceId }, "device");
    expect((await f.intent())?.state).toBe("revoked");
    release.resolve();
    const r = await work;
    expect(r.ok).toBe(false);
    // never resurrected as running authority
    expect(await f.intent()).toMatchObject({
      state: "revoked",
      execution_ref: null,
    });
    expect(await f.task()).toMatchObject({
      launch_state: "cancel-pending",
      execution_ref: null,
    });
    expect((await f.revokeJobs()).length).toBeGreaterThanOrEqual(1);
    await reconcileJob(f.orgId).revoke(f.operationId);
    expect(f.provider.stops).toEqual([f.provider.calls[0]?.tag]);
    expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  });

  it("acknowledged authority survives a real profile change and launch-run completion, not owner narrowing", async () => {
    const f = await fixture();
    await f.run({ command: "npm run dev" });
    await f.db.updateTable("runs").set({ status: "completed" }).where("id", "=", f.runId).execute();
    // Started work keeps its original authority across the profile change.
    await f.confirmDelegation();
    await f.inOrg(() =>
      k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, owner.id, {
        profile: "approve-for-me",
        expectedRevision: 0,
      }),
    );
    expect((await f.intent())?.state).toBe("background-running");
    expect((await f.task())?.launch_state).toBe("acknowledged");
    await narrow({ orgId: f.orgId, deviceId: f.deviceId }, "device");
    expect((await f.intent())?.state).toBe("revoked");
    expect(await f.task()).toMatchObject({ launch_state: "cancel-pending", status: "running" });
    expect(await f.revokeJobs()).toHaveLength(1);
  });

  it("the reservation cap refuses a new launch with zero effects; a retry takes no second slot", async () => {
    const f = await fixture();
    await f.run({ command: "first" });
    await f.reclaim();
    // the same call again: the persisted reservation, not a second slot
    await f.run({ command: "first" });
    expect(
      await f.db
        .selectFrom("background_tasks")
        .select("id")
        .where("status", "=", "running")
        .execute(),
    ).toHaveLength(1);
    // fill the tree's remaining slot with another running task
    await f.db
      .insertInto("background_tasks")
      .values({
        id: "bt_aaaaaa",
        org_id: f.orgId,
        conversation_id: f.conversationId,
        sandbox_conversation_id: f.conversationId,
        device_id: f.deviceId,
        run_id: randomUUID(),
        call_id: randomUUID(),
        trigger_account_id: owner.id,
        description: "other",
        command: "other",
        launch_state: "pending",
        operation_id: randomUUID(),
        working_root: f.workspace,
        retain_until: new Date(Date.now() + 86_400_000),
        output_path: managedTaskArtifactPath(f.workspace, "bt_aaaaaa"),
        deadline_at: new Date(Date.now() + 60_000),
        sandbox_created_at: new Date(GENERATION),
      })
      .execute();
    const callId = randomUUID();
    const { last_seq } = await f.db
      .selectFrom("conversations")
      .select("last_seq")
      .where("id", "=", f.conversationId)
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("conversation_events")
      .values({
        conversation_id: f.conversationId,
        org_id: f.orgId,
        run_id: f.runId,
        seq: Number(last_seq) + 1,
        type: "tool_call_started",
        payload: JSON.stringify({ callId, toolKey: "Bash" }),
      })
      .execute();
    const deps = {
      sandbox: k.app.get(SandboxService),
      devices: k.app.get(ConversationDevices),
      background: k.app.get(BackgroundTaskStore),
      attachments: { listForConversation: async () => [], openForConversation: async () => null },
      storage: {},
      eventLog: k.app.get(EventLog),
      config: k.app.get(KernelConfigService),
      managedDeviceContext: recordingDeviceContext(),
    } as unknown as SandboxToolDeps;
    await expect(
      f.inOrg(async () =>
        runInBackgroundManaged(
          deps,
          {
            orgId: f.orgId,
            accountId: owner.id,
            agentId: "a",
            conversationId: f.conversationId,
            rootConversationId: f.conversationId,
            callId,
            runId: f.runId,
            signal: new AbortController().signal,
            executionClaim: await f.claimFor(),
          },
          { command: "second", description: "second", run_in_background: true },
        ),
      ),
    ).rejects.toThrow(`${MAX_TASKS} background tasks are already running`);
    expect(f.provider.calls).toHaveLength(1);
    expect(
      await f.db
        .selectFrom("background_tasks")
        .select("id")
        .where("call_id", "=", callId)
        .execute(),
    ).toHaveLength(0);
  });

  it("concurrent launches over the cap: exactly maxTasks start, the rest are refused with the actionable text", async () => {
    const f = await fixture();
    const calls = Array.from({ length: 6 }, () => randomUUID());
    // the tool calls are recorded one after another; the launches then race
    for (const call of calls) await f.event("tool_call_started", { callId: call, toolKey: "Bash" });
    const ctx = await f.ctxFor();
    const results = await Promise.all(
      calls.map((call, i) =>
        f.outcome(
          f.inOrg(() =>
            runInBackgroundManaged(
              f.deps,
              { ...ctx, callId: call },
              { command: `serve ${i}`, description: "Serve", run_in_background: true },
            ),
          ),
        ),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(MAX_TASKS);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(6 - MAX_TASKS);
    for (const r of refused) {
      expect((r as { error: unknown }).error).toBeInstanceOf(ToolError);
      expect(String((r as { error: Error }).error.message)).toBe(
        `${MAX_TASKS} background tasks are already running; stop one with TaskStop or wait for one to finish, then retry`,
      );
    }
    // only the admitted ones were reserved and started
    expect(f.provider.calls).toHaveLength(MAX_TASKS);
    expect(
      await f.db
        .selectFrom("background_tasks")
        .select("id")
        .where("sandbox_conversation_id", "=", f.conversationId)
        .where("status", "=", "running")
        .execute(),
    ).toHaveLength(MAX_TASKS);
  });

  it("a sub-agent's reservation counts against its root conversation's maxTasks", async () => {
    const f = await fixture();
    const childId = randomUUID();
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, parent_conversation_id, device_id)
      SELECT ${childId}, org_id, agent_id, account_id, 'subagent', id, device_id
      FROM capybara.conversations WHERE id = ${f.conversationId}`.execute(raw);
    const store = k.app.get(BackgroundTaskStore);
    const now = Date.now();
    const reservation = (conversationId: string) => {
      const id = newTaskId();
      return {
        id,
        orgId: f.orgId,
        conversationId,
        rootConversationId: conversationId,
        sandboxConversationId: f.conversationId,
        deviceId: f.deviceId,
        runId: f.runId,
        callId: randomUUID(),
        triggerAccountId: owner.id,
        description: "d",
        command: "serve",
        operationId: randomUUID(),
        workingRoot: f.workspace,
        outputPath: managedTaskArtifactPath(f.workspace, id),
        startedAt: new Date(now),
        deadlineAt: new Date(now + 60_000),
        retainUntil: new Date(now + 120_000),
      };
    };
    // the sub-agent's tasks fill the root's slots
    for (let i = 0; i < MAX_TASKS; i++) {
      const r = await f.inOrg(() => store.reserveManaged(reservation(childId), MAX_TASKS));
      expect(r.kind).toBe("reserved");
      if (r.kind === "reserved") expect(r.row.conversationId).toBe(childId);
    }
    // the parent's own launch, and another of the sub-agent's, find the tree full
    expect(
      (await f.inOrg(() => store.reserveManaged(reservation(f.conversationId), MAX_TASKS))).kind,
    ).toBe("full");
    expect((await f.inOrg(() => store.reserveManaged(reservation(childId), MAX_TASKS))).kind).toBe(
      "full",
    );
    expect(await f.inOrg(() => store.countRunning(f.conversationId))).toBe(MAX_TASKS);
  });

  it("clamps the task to the background maximum duration in the persisted deadline and start input", async () => {
    const f = await fixture();
    const max = backgroundMaxSeconds(k.app.get(KernelConfigService).get()) * 1000;
    const result = await f.run({ command: "npm run dev", timeout: max * 10 });
    const row = await f.task();
    if (!row) throw new Error("no task");
    expect(f.provider.calls[0]?.timeoutMs).toBe(max);
    expect(new Date(row.deadline_at).getTime() - new Date(row.started_at).getTime()).toBe(max);
    expect(textOf(result)).toContain("lowered");
  });

  it("places the artifact under the project even when the workspace is writable", async () => {
    const project = "/home/owner/app";
    const f = await fixture({ project });
    await f.run({ command: "npm run dev" });
    const row = await f.task();
    if (!row) throw new Error("no task");
    const [call] = f.provider.calls;
    if (!call) throw new Error("no start");
    expect(call.rules.writeRoots).toContain(project);
    expect(call.rules.writeRoots).toContain(f.workspace);
    expect(call.cwd).toBe(project);
    expect(call.background?.outputPath).toBe(`${project}/.capybara/tasks/${row.id}.out`);
    expect(row.output_path).toBe(call.background?.outputPath);
  });

  it("a denied or swapped artifact parent launches nothing, settles the task and adds no authority", async () => {
    const f = await fixture();
    f.provider.hooks.beforeEffect = async () => {
      throw new SandboxScopeDeniedError("The task directory parent is a symbolic link");
    };
    const r = await f.outcome(f.run({ command: "npm run dev" }));
    expect(r.ok).toBe(false);
    expect((r as { error: unknown }).error).toBeInstanceOf(ToolError);
    // the kernel's reason, never the provider's words
    expect(String((r as { error: unknown }).error)).toMatch(
      /outside what this conversation may use/,
    );
    expect(String((r as { error: unknown }).error)).not.toMatch(/symbolic link/);
    expect(f.provider.launched.size).toBe(0);
    expect(f.provider.calls).toHaveLength(1);
    expect(await f.task()).toMatchObject({ status: "failed", launch_state: "terminal" });
    expect((await f.intent())?.state).toBe("completed");
    // no fallback location, no added grant, no retry under another identity
    expect(await f.db.selectFrom("permission_call_grants").select("id").execute()).toHaveLength(0);
    expect(
      await f.db.selectFrom("sandbox_operation_intents").select("operation_id").execute(),
    ).toHaveLength(1);
    expect(f.provider.calls[0]?.rules.writeRoots).toContain(f.workspace);
  });

  it("a start the provider answers with a ToolError is refused with the kernel's reason (#903)", async () => {
    const f = await fixture();
    f.provider.hooks.beforeEffect = async () => {
      throw new ToolError("spawn failed: provider detail");
    };
    const r = await f.outcome(f.run({ command: "npm run dev" }));
    expect(r.ok).toBe(false);
    expect(String((r as { error: unknown }).error)).toMatch(
      /the device answered that the start failed/,
    );
    expect(String((r as { error: unknown }).error)).not.toMatch(/provider detail/);
    expect(f.provider.calls).toHaveLength(1);
    expect(await f.task()).toMatchObject({ status: "failed", launch_state: "terminal" });
    expect((await f.intent())?.state).toBe("completed");
  });

  it("an abandoned pending reservation fails, but a dispatched launch is never failed as abandoned", async () => {
    const f = await fixture();
    f.provider.hooks.afterEffect = async () => {
      throw new Error("acknowledgement lost");
    };
    expect((await f.outcome(f.run({ command: "sleep 100" }))).ok).toBe(false);
    const failed = await k.app
      .get(BackgroundTaskStore)
      .failAbandonedLaunches(new Date(Date.now() + 60_000));
    expect(failed).toEqual([]);
    expect((await f.task())?.launch_state).toBe("dispatched");
  });

  it("deleting the conversation through the real writer revokes acknowledged authority and owes the exact cancellation", async () => {
    const f = await fixture();
    await f.run({ command: "npm run dev" });
    expect((await f.intent())?.state).toBe("background-running");
    await f.inOrg(() =>
      k.app.get(ConversationsService).remove(f.orgId, f.conversationId, owner.id),
    );
    expect(await f.intent()).toMatchObject({ state: "revoked" });
    // the deletion's own stop applies the exact cancellation (phase 8.3), with no wake
    expect(await f.task()).toMatchObject({ launch_state: "terminal", status: "stopped" });
    const finished = await f.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", f.conversationId)
      .where("type", "=", "background_task_finished")
      .execute();
    expect(finished.map((e) => (e.payload as { stoppedBy?: string }).stoppedBy)).toEqual([
      "deletion",
    ]);
    expect((await f.revokeJobs()).length).toBeGreaterThanOrEqual(1);
    // the deletion's verified stop already settled it: the owed revoke is acknowledged as is
    await reconcileJob(f.orgId).revoke(f.operationId);
    expect(new Set(f.provider.stops)).toEqual(new Set([f.provider.calls[0]?.tag]));
    expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  });

  it("the facade refuses an artifact outside the admitted write roots before dispatch, with zero launches", async () => {
    const project = "/home/owner/app";
    const f = await fixture({ project });
    const store = k.app.get(BackgroundTaskStore);
    // Neither path is the project's working root or this enrollment's workspace.
    for (const root of ["/work", "/tmp"]) {
      await f.reclaim();
      const claim = await f.claimFor();
      const id = root === "/work" ? "bt_wwwwww" : "bt_tttttt";
      const startedAt = new Date();
      await f.db.deleteFrom("background_tasks").where("run_id", "=", f.runId).execute();
      await f.db
        .deleteFrom("sandbox_operation_intents")
        .where("operation_id", "=", f.operationId)
        .execute();
      const reserved = await f.inOrg(() =>
        store.reserveManaged(
          {
            id,
            orgId: f.orgId,
            conversationId: f.conversationId,
            sandboxConversationId: f.conversationId,
            deviceId: f.deviceId,
            runId: f.runId,
            callId: f.callId,
            triggerAccountId: owner.id,
            description: "d",
            command: "npm run dev",
            operationId: f.operationId,
            workingRoot: root,
            outputPath: `${root}/.capybara/tasks/${id}.out`,
            startedAt,
            deadlineAt: new Date(startedAt.getTime() + 60_000),
            retainUntil: new Date(startedAt.getTime() + 120_000),
          },
          MAX_TASKS,
        ),
      );
      expect(reserved.kind).toBe("reserved");
      const attempt = f.inOrg(() =>
        k.app.get(SandboxService).withOperations(
          {
            orgId: f.orgId,
            deviceId: f.deviceId,
            holderConversationId: f.conversationId,
            actor: { accountId: owner.id, conversationId: f.conversationId, runId: f.runId },
          },
          { claim, callId: f.callId, deadlineMs: Date.now() + 30_000 },
          async (h, p, _i, signal) =>
            p.backgroundStart?.(h, {
              command: "npm run dev",
              cwd: root,
              timeoutMs: 60_000,
              maxOutputBytes: 1024,
              taskId: id,
              outputPath: `${root}/.capybara/tasks/${id}.out`,
              retainUntilMs: startedAt.getTime() + 120_000,
              signal,
            }),
          new AbortController().signal,
        ),
      );
      await expect(attempt).rejects.toThrow(/outside the admitted write roots/);
      expect(f.provider.calls).toHaveLength(0);
      // Without a Bash caller to fail the reservation, the pre-effect denial rolls back.
      expect(await f.task()).toMatchObject({ launch_state: "pending", run_execution_id: null });
      expect(await f.intent()).toBeUndefined();
    }
    expect(await f.db.selectFrom("permission_call_grants").select("id").execute()).toHaveLength(0);
  });

  it.each(["unknown", "too_old"] as const)(
    "a %s launch never retries and owes a tombstone",
    async (state) => {
      const f = await fixture();
      f.provider.hooks.beforeEffect = async () => {
        throw new Error("Lost start");
      };
      await f.outcome(f.run({ command: "true" }));
      f.provider.hooks.status = async () => ({ state });
      const job = reconcileJob(f.orgId);
      await job.reconcile(f.operationId);
      expect(await f.intent()).toMatchObject({
        state: "revoked",
        outcome_unknown: true,
        revoke_acknowledged: false,
      });
      expect(f.provider.calls).toHaveLength(1);
      await job.revoke(f.operationId);
      expect(f.provider.stops).toEqual([f.provider.calls[0]?.tag]);
      expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
      expect((await f.task())?.launch_state).toBe("terminal");
    },
  );

  it("recovers a lost start after an upgrade of the original provider", async () => {
    const f = await fixture();
    f.provider.hooks.afterEffect = async () => {
      throw new Error("lost");
    };
    await f.outcome(f.run({ command: "true" }));
    k.app
      .get(DeviceProviders)
      .register({ plugin: PROVIDER, version: "changed", impl: f.provider.impl });
    await reconcileJob(f.orgId).reconcile(f.operationId);
    expect((await f.intent())?.state).toBe("background-running");
    expect(f.provider.calls).toHaveLength(1);
    expect(f.provider.observations).toHaveLength(1);
  });

  it("a delayed start cannot resurrect a tag already settled by its worker", async () => {
    const f = await fixture();
    const sent = barrier(),
      release = barrier();
    f.provider.hooks.beforeEffect = async () => {
      sent.resolve();
      await release.promise;
    };
    const dispatch = f.outcome(f.run({ command: "true" }));
    try {
      await Promise.race([sent.promise, dispatch]);
      const job = reconcileJob(f.orgId);
      await job.reconcile(f.operationId);
      expect(f.provider.observations).toEqual([]);
      expect((await f.intent())?.state).toBe("dispatching");
      await narrow({ orgId: f.orgId, deviceId: f.deviceId }, "device");
      await job.revoke(f.operationId);
      expect((await f.intent())?.revoke_acknowledged).toBe(true);
    } finally {
      release.resolve();
      await dispatch;
    }
    expect(f.provider.launched.size).toBe(0);
    expect(f.provider.calls).toHaveLength(1);
    expect((await f.intent())?.state).toBe("revoked");
  });

  it("a person stopping a dispatched launch before its receipt owes the original tag", async () => {
    const f = await fixture();
    f.provider.hooks.afterEffect = async () => {
      throw new Error("lost");
    };
    await f.outcome(f.run({ command: "true" }));
    const task = await f.inOrg(() => k.app.get(BackgroundTaskStore).byOperation(f.operationId));
    if (!task) throw new Error("missing task");
    await f.inOrg(() => k.app.get(BackgroundTaskStopper).stop(task, "person"));
    expect((await f.task())?.launch_state).toBe("cancel-pending");
    await reconcileJob(f.orgId).revoke(f.operationId);
    expect(await f.task()).toMatchObject({
      status: "stopped",
      launch_state: "terminal",
      cancel_requested_by: "person",
    });
    expect(f.provider.stops).toEqual([task.taskTag]);
    await reconcileJob(f.orgId).reconcile(f.operationId);
    expect(f.provider.calls).toHaveLength(1);
  });
});

describe("durable stops on the original instance", () => {
  it.each(["acknowledged", "unconfirmed"] as const)(
    "a cloud destruction record cannot settle an %s enrolled start",
    async (kind) => {
      const f = await fixture();
      if (kind === "unconfirmed")
        f.provider.hooks.afterEffect = async () => {
          throw new Error("lost");
        };
      await f.outcome(f.run({ command: "true" }));
      await narrow({ orgId: f.orgId, deviceId: f.deviceId }, "device");
      await f.db
        .updateTable("device_instances")
        .set({
          created_at: new Date(GENERATION + 1),
          handle: JSON.stringify({ id: "replacement" }),
        })
        .where("device_id", "=", f.deviceId)
        .execute();
      await f.db
        .insertInto("device_instance_destructions")
        .values({
          device_id: f.deviceId,
          provider: PROVIDER,
          instance_generation: String(GENERATION),
          confirmed: true,
        })
        .execute();
      const job = reconcileJob(f.orgId);
      f.provider.hooks.kill = async () => false;
      await job.revoke(f.operationId, 0, randomUUID());
      expect(f.provider.stops).toEqual([]);
      await job.revoke(f.operationId, 0);
      expect(await f.intent()).toMatchObject({ revoke_acknowledged: false, revoke_attempt: 1 });
      f.provider.hooks.kill = undefined;
      await job.revoke(f.operationId, 1);
      expect(await f.intent()).toMatchObject({ revoke_acknowledged: true, outcome_unknown: true });
      expect(f.provider.stops).toEqual([f.provider.calls[0]?.tag, f.provider.calls[0]?.tag]);
    },
  );

  it("continues owing stops through repeated failures, retention expiry and a deleted task", async () => {
    const f = await fixture();
    await f.run({ command: "true" });
    await narrow({ orgId: f.orgId, deviceId: f.deviceId }, "device");
    await f.db.deleteFrom("background_tasks").where("operation_id", "=", f.operationId).execute();
    await f.db
      .updateTable("sandbox_operation_intents")
      .set({ retain_until: new Date(0) })
      .where("operation_id", "=", f.operationId)
      .execute();
    f.provider.hooks.kill = async () => {
      throw new Error("outage");
    };
    const job = reconcileJob(f.orgId);
    for (let i = 0; i < 10; i++) await job.revoke(f.operationId, i);
    expect(await f.intent()).toMatchObject({
      state: "revoked",
      revoke_acknowledged: false,
      revoke_attempt: 8,
    });
    f.provider.hooks.kill = undefined;
    await job.revoke(f.operationId, 8);
    expect((await f.intent())?.revoke_acknowledged).toBe(true);
    expect(new Set(f.provider.stops)).toEqual(new Set([f.provider.calls[0]?.tag]));
  });
});
