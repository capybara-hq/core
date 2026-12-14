import { randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  type ExecStatus,
  type SandboxHandle,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { expect } from "vitest";
import { BackgroundTaskFinisher } from "../../src/background/finish.js";
import { BackgroundTaskStopper } from "../../src/background/stop.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import {
  type BackgroundExecution,
  type KernelSchemaDb,
  kernelDb,
} from "../../src/db/kernel-schema.js";
import type { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { ExecutionClaim } from "../../src/runtime/run-execution.js";
import { operationIdFor } from "../../src/sandbox/operation-intents.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { runInBackgroundManaged } from "../../src/tools/builtins/sandbox/bash.js";
import type { SandboxToolDeps } from "../../src/tools/builtins/sandbox/common.js";
import { taskOutputTool } from "../../src/tools/builtins/sandbox/task-output.js";
import { taskStopTool } from "../../src/tools/builtins/sandbox/task-stop.js";
import type { BuiltinCallContext, BuiltinResult } from "../../src/tools/registry.js";
import { asUser, cookieJar } from "./http.js";
import { seedInstalledEvidence } from "./installed-evidence.js";
import { recordingDeviceContext } from "./managed-tool-stubs.js";
import { enableModelProviders, type Req, type TestKernel } from "./runs.js";

/**
 * Managed background task fixtures (permission runtime cutover phase 8.3): a provider that owns
 * executions by exact ref with retained positional output, and one org / local device / root
 * conversation / running run whose Bash call launches through the real managed path.
 */

export const managedCapabilities = {
  declarations: {
    owner: true,
    outsideSandbox: true,
    hostServices: false,
    privateHosts: true,
    egressAllowlist: false,
  },
  async report() {
    return {
      revision: "1",
      description: { en: "Test computer", zh: "测试电脑" },
      limits: [],
      home: "/home/owner",
      reset: false,
    };
  },
  async lowerCeiling() {},
  async refreshDeadline() {},
};
export const MANAGED_GENERATION = 1700000000000;
export const MANAGED_PROVIDER = "@managed-consumer-test";

/** Keep the report, enrollment and free-mode root on the same owner machine. */
export async function enrollManagedOwner(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  accountId: string,
) {
  const machineId = randomUUID();
  const epoch = randomUUID();
  const consent = { epoch, revision: 1, outsideSandbox: false, hostServices: false };
  await db
    .insertInto("device_machines")
    .values({
      id: machineId,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      credential_hash: randomUUID(),
      name: "Laptop",
      os: "darwin",
      arch: "arm64",
      consent: JSON.stringify(consent),
      consent_revision: consent.revision,
    })
    .execute();
  const report = await managedCapabilities.report();
  await db
    .updateTable("devices")
    .set({ report: JSON.stringify(report) })
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .execute();
  return {
    workspace: `${report.home}/.capybara/workspace/${deviceId}`,
    async confirmDelegation(req: OwnerHttp, conversationId: string) {
      const grant = await req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/devices/${deviceId}/delegations`,
        payload: {
          machineId,
          epoch,
          ceilingRevision: consent.revision,
          conversationId,
          expectedRevision: 0,
          kinds: [],
          expiresAt: Date.now() + 3_600_000,
        },
      });
      expect(grant.statusCode).toBe(201);
    },
  };
}

export function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** One execution as the provider owns it. */
export interface OwnedExecution {
  ref: BackgroundExecution;
  output: Uint8Array;
  status: ExecStatus;
  /** What a stop answers while the execution runs (default `stopped`). */
  stopAs: "stopped" | "cancel-pending" | "lost";
  retained: "ok" | "lost" | "expired";
  /** The device applied a cancellation: the process exited, the claimed outcome is `stopped`. */
  cancelled?: boolean;
  /** The merge report a stopped (killed) command's stop carries (any shape). */
  stopMerge?: Record<string, unknown>;
}

/**
 * A provider owning background executions by exact operation id, with retained append-only
 * output read by position (clamped to `capacity`, like the transport adapter). Every call is
 * counted; native operations, preparation, exec, create and resume are never expected here.
 */
export function managedOutputProvider() {
  const executions = new Map<string, OwnedExecution>();
  const calls = {
    start: 0,
    status: 0,
    readOutput: [] as { offset: number; maxBytes: number }[],
    tail: 0,
    stop: [] as string[],
    forbidden: [] as string[],
  };
  const state = {
    capacity: 65_536,
    /** Throws on the next read (a dropped connection), once. */
    dropNextRead: false,
    beforeRead: undefined as (() => Promise<void>) | undefined,
    /** Runs before a new execution is launched (a start may be held or fail before its effect). */
    afterStart: undefined as (() => Promise<void>) | undefined,
    beforeStart: undefined as (() => Promise<void>) | undefined,
    /** Tail reads throw (a dropped connection after a stop). */
    failTail: false,
    /** Status reads of these operations throw. */
    statusFailsFor: new Set<string>(),
    /**
     * Runs before a stop takes effect, with the stop's signal (a machine that is offline or never
     * answers: throw, or wait until the signal aborts).
     */
    beforeStop: undefined as
      | ((signal: AbortSignal, ref: BackgroundExecution) => Promise<void>)
      | undefined,
  };
  const owned = (h: SandboxHandle, tag: string) => {
    const e = executions.get(tag);
    if (!e || h.id !== e.ref.instanceId)
      throw new SandboxScopeDeniedError("Unknown background task on this instance");
    return e;
  };
  const tombstones = new Set<string>();
  const pending = new Set<string>();
  const background: Pick<
    DeviceProvider,
    "startBackground" | "backgroundStatus" | "backgroundTail" | "kill"
  > = {
    async startBackground(h, { tag }) {
      calls.start++;
      if (pending.has(tag) || executions.has(tag)) throw new Error("Duplicate command start");
      pending.add(tag);
      try {
        await state.beforeStart?.();
        if (tombstones.has(tag)) throw new SandboxScopeDeniedError("Command already stopped");
        const startedAt = new Date().toISOString();
        executions.set(tag, {
          ref: { instanceId: h.id, tag, startedAt },
          output: new Uint8Array(),
          status: { state: "running" },
          stopAs: "stopped",
          retained: "ok",
        });
        await state.afterStart?.();
        return { startedAt };
      } finally {
        pending.delete(tag);
      }
    },
    async backgroundStatus(h, { tag }) {
      calls.status++;
      if (state.statusFailsFor.has(tag) || pending.has(tag)) throw new Error("status read failed");
      if (!executions.has(tag)) return { state: "unknown" };
      const e = owned(h, tag);
      if (e.retained !== "ok") return { state: e.retained === "expired" ? "too_old" : "unknown" };
      return e.status;
    },
    async backgroundTail(h, { tag, fromByte, maxBytes }) {
      calls.tail++;
      calls.readOutput.push({ offset: fromByte, maxBytes });
      expect(maxBytes).toBeLessThanOrEqual(65536);
      const e = owned(h, tag);
      await state.beforeRead?.();
      if (state.dropNextRead || state.failTail) {
        state.dropNextRead = false;
        throw new Error("device connection closed");
      }
      const bytes = e.retained === "ok" ? e.output : new Uint8Array();
      let end = Math.min(fromByte + maxBytes, fromByte + state.capacity, bytes.length);
      while (end > fromByte && end < bytes.length && ((bytes[end] ?? 0) & 192) === 128) end--;
      const decoder = new TextDecoder();
      const stdout = decoder.decode(bytes.slice(fromByte, end), {
        stream: e.status.state === "running",
      });
      return {
        stdout,
        stderr: "",
        nextByte: fromByte + Buffer.byteLength(stdout),
        truncated: false,
      };
    },
    async kill(h, { tags }, signal) {
      const stopped: string[] = [],
        killed: string[] = [];
      for (const tag of tags) {
        calls.stop.push(tag);
        if (!executions.has(tag)) {
          tombstones.add(tag);
          stopped.push(tag);
          continue;
        }
        const e = owned(h, tag);
        await state.beforeStop?.(signal, e.ref);
        if (e.stopAs !== "stopped" && !e.cancelled) continue;
        if (e.status.state === "running") {
          killed.push(tag);
          e.status = { state: "exited", exitCode: null, ...e.stopMerge };
          e.cancelled = true;
        }
        stopped.push(tag);
        tombstones.add(tag);
      }
      return { stopped, killed };
    },
  };
  const forbid = (name: string) => () => {
    calls.forbidden.push(name);
    throw new Error(`${name} must not be called by a task consumer`);
  };
  const impl = {
    concurrentExec: true,
    // a provider that offers projects (where one may lie is its own rule)
    async list() {
      return { entries: [], truncated: false };
    },
    async scan() {
      return [];
    },
    ...managedCapabilities,
    async readFile() {
      return null;
    },
    async writeFile() {},
    async stat() {
      return null;
    },
    exec: forbid("exec"),
    create: forbid("create"),
    resume: forbid("resume"),
    ...background,
  } as unknown as DeviceProvider;
  /** The single execution this fixture launched. */
  const only = (): OwnedExecution => {
    const [e] = [...executions.values()];
    if (!e) throw new Error("nothing launched");
    return e;
  };
  return {
    impl,
    calls,
    state,
    executions,
    only,
    write(text: string | Uint8Array) {
      const e = only();
      const more = typeof text === "string" ? new Uint8Array(Buffer.from(text, "utf8")) : text;
      const out = new Uint8Array(e.output.length + more.length);
      out.set(e.output);
      out.set(more, e.output.length);
      e.output = out;
    },
    /** The command exits, with the merge report its device sends (`merge`, any shape). */
    exit(exitCode: number | null, merge: Record<string, unknown> = {}) {
      only().status = { state: "exited", exitCode, ...merge };
    },
    /** The device applies the pending cancellation on its own (status then shows exit 143). */
    applyPendingCancel(e: OwnedExecution = only()) {
      e.status = { state: "exited", exitCode: null };
      e.cancelled = true;
    },
  };
}

export type ManagedOutputProvider = ReturnType<typeof managedOutputProvider>;

/** The HTTP calls the fixture's tests make, as the logged-in owner. */
export type OwnerHttp = (opts: {
  method: "GET" | "POST";
  url: string;
  payload?: object;
}) => Promise<{ statusCode: number; json: () => unknown }>;

export const textOf = (r: unknown): string =>
  (r as { content: { type: string; text: string }[] }).content.map((c) => c.text).join("\n");

/**
 * One org (created over `k`'s HTTP API as `login`), one local device on a running instance of
 * `provider`, a root conversation with a running run and a Bash call that launched one managed
 * task through the real path. `kernels` are every replica that must know the provider.
 */
export async function managedTaskFixture(opts: {
  kernels: TestKernel[];
  raw: ReturnType<typeof createDb>;
  login: string;
  password: string;
  accountId: string;
  provider?: ManagedOutputProvider;
  launch?: boolean;
}) {
  const [k] = opts.kernels as [TestKernel];
  const db: KernelSchemaDb = kernelDb(opts.raw);
  const req: Req = asUser(k.http, cookieJar());
  expect(
    (
      await req({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { login: opts.login, password: opts.password },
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
  const conversationId = (conv.json() as { conversation: { id: string } }).conversation.id;
  const provider = opts.provider ?? managedOutputProvider();
  for (const kk of opts.kernels)
    kk.app
      .get(DeviceProviders)
      .register({ plugin: MANAGED_PROVIDER, version: "test-1", impl: provider.impl });
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: opts.accountId,
      provider: MANAGED_PROVIDER,
      name: "Laptop",
    })
    .execute();
  const machine = provider.impl.declarations.owner
    ? await enrollManagedOwner(db, orgId, deviceId, opts.accountId)
    : undefined;
  await db
    .updateTable("conversations")
    .set({
      device_id: deviceId,
      ...(machine && { permission_profile: "request-approval" as const }),
    })
    .where("id", "=", conversationId)
    .execute();
  const roots = { ...DEFAULT_SANDBOX_ROOTS, workspace: machine?.workspace ?? "/work" };
  await db
    .insertInto("device_instances")
    .values({
      device_id: deviceId,
      org_id: orgId,
      provider: MANAGED_PROVIDER,
      status: "running",
      handle: JSON.stringify({ id: deviceId, roots }),
      created_at: new Date(MANAGED_GENERATION),
      fs_status: "ready",
      had_instance: true,
      instance_limits: JSON.stringify({
        mode: "auto",
        network: { kind: "open-public", hosts: [] },
      }),
    })
    .execute();
  // admission proves the installed environment (B-16): the provider's report and its binding
  await seedInstalledEvidence(k, opts.raw, {
    orgId,
    deviceId,
    provider: MANAGED_PROVIDER,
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
      trigger_account_id: opts.accountId,
      status: "running",
      agent_version: 1,
      trigger_seq: 0,
    })
    .execute();
  let seq = 0;
  const event = async (type: string, payload: object) => {
    // the kernel may have appended events of its own since (a launch's notices)
    const conv = await db
      .selectFrom("conversations")
      .select(["last_seq", "org_id"])
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow();
    seq = Math.max(seq, Number(conv.last_seq)) + 1;
    await db
      .insertInto("conversation_events")
      .values({
        conversation_id: conversationId,
        org_id: conv.org_id,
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
  const depsOf = (kk: TestKernel): SandboxToolDeps => ({
    sandbox: kk.app.get(SandboxService),
    devices: kk.app.get(ConversationDevices),
    background: kk.app.get(BackgroundTaskStore),
    tasks: {
      finisher: kk.app.get(BackgroundTaskFinisher),
      stopper: kk.app.get(BackgroundTaskStopper),
    },
    attachments: {
      listForConversation: async () => [],
      openForConversation: async () => {
        throw new Error("no attachments");
      },
    },
    storage: {} as SandboxToolDeps["storage"],
    eventLog: kk.app.get(EventLog),
    config: kk.app.get(KernelConfigService),
    // the call runs outside a run's claim wrapper: a recording writer stands in for the real one
    managedDeviceContext: recordingDeviceContext(),
  });
  const ctxFor = async (over: Partial<BuiltinCallContext> = {}): Promise<BuiltinCallContext> => ({
    orgId,
    accountId: opts.accountId,
    agentId,
    conversationId,
    rootConversationId: conversationId,
    callId,
    runId,
    signal: new AbortController().signal,
    executionClaim: await claimFor(),
    ...over,
  });
  const operationId = operationIdFor({ claim: { runId }, callId, ordinal: 0 });
  const taskRow = () =>
    db
      .selectFrom("background_tasks")
      .selectAll()
      .where("operation_id", "=", operationId)
      .executeTakeFirstOrThrow();
  const intent = () =>
    db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", operationId)
      .executeTakeFirstOrThrow();
  let taskId = "";
  if (opts.launch !== false) {
    await withOrgScope(orgId, async () =>
      runInBackgroundManaged(depsOf(k), await ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    );
    taskId = (await taskRow()).id;
  }
  /** Launches one more managed task in the same run, as a new Bash call. */
  const launchAnother = async (): Promise<string> => {
    const another = randomUUID();
    await event("tool_call_started", { callId: another, toolKey: "Bash" });
    await withOrgScope(orgId, async () =>
      runInBackgroundManaged(depsOf(k), await ctxFor({ callId: another }), {
        command: "npm run worker",
        description: "Worker",
        run_in_background: true,
      }),
    );
    const row = await db
      .selectFrom("background_tasks")
      .select("id")
      .where("run_id", "=", runId)
      .where("call_id", "=", another)
      .executeTakeFirstOrThrow();
    return row.id;
  };
  const taskOutput = async (
    input: { block?: boolean; timeout?: number; task_id?: string },
    kk: TestKernel = k,
    over: Partial<BuiltinCallContext> = {},
  ): Promise<BuiltinResult> => {
    const ctx = await ctxFor(over);
    return (await withOrgScope(ctx.orgId, () =>
      taskOutputTool(depsOf(kk)).run({ task_id: taskId, block: false, ...input }, ctx),
    )) as BuiltinResult;
  };
  const taskStop = async (kk: TestKernel = k, over: Partial<BuiltinCallContext> = {}) => {
    const ctx = await ctxFor(over);
    return (await withOrgScope(ctx.orgId, () =>
      taskStopTool(depsOf(kk)).run({ task_id: taskId }, ctx),
    )) as BuiltinResult;
  };
  const finishedEvents = () =>
    db
      .selectFrom("conversation_events")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "background_task_finished")
      .execute();
  const http: OwnerHttp = (o) => req(o);
  return {
    req: http,
    async confirmDelegation() {
      if (!machine) throw new Error("Missing owner enrollment");
      await machine.confirmDelegation(http, conversationId);
    },
    db,
    orgId,
    agentId,
    conversationId,
    rootConversationId: conversationId,
    deviceId,
    runId,
    callId,
    operationId,
    provider,
    get taskId() {
      return taskId;
    },
    depsOf,
    ctxFor,
    claimFor,
    taskRow,
    intent,
    taskOutput,
    taskStop,
    launchAnother,
    finishedEvents,
  };
}
