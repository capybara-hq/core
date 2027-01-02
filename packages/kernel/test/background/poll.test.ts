import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxOperationOutcomeUnknownError } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundTaskFinisher } from "../../src/background/finish.js";
import { newTaskId } from "../../src/background/launch.js";
import {
  BACKGROUND_POLL_JOB,
  BACKGROUND_PRUNE_JOB,
  BackgroundTaskPollJob,
  launchAbandonedAfterMs,
} from "../../src/background/poll.job.js";
import { BackgroundTaskStopper } from "../../src/background/stop.js";
import {
  type BackgroundTaskRow,
  BackgroundTaskStore,
  STOP_CLAIM_TTL_MS,
} from "../../src/background/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { Account } from "../../src/identity/accounts.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, currentScope, withOrgScope } from "../../src/infra/database/org-scope.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { Waits } from "../../src/runtime/waits.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { sandboxBaseTimeoutMs } from "../../src/tools/builtins/sandbox/common.js";
import { removeFakeSandbox } from "../fixtures/plugins/device-fake/index.js";
import type { ScriptRule } from "../fixtures/plugins/model-script/index.js";
import {
  fakeExecutionAlive,
  fakeExecutionExited,
  killFakeExecution,
  launchManaged,
  type ManagedLauncher,
} from "../helpers/background-fake.js";
import { taskReservation } from "../helpers/background-reservation.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { managedTaskFixture } from "../helpers/managed-background.js";
import { managedUseOn, startClaimedRun } from "../helpers/managed-calls.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernelUnscheduled,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";
import { finishedDeliveries } from "../helpers/subagents.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * Polling, finishing and stopping background tasks (spec 2026-11-05-background-bash-design §4.3)
 * on one kernel with the fake sandbox. Tasks are started with the launch script directly (as the
 * `Bash` launch does), except in the sub-agent test, where a scripted child launches one. The
 * scheduled poll never runs here; the tests call its body (`pollOnce`).
 */

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));
const MODEL_SCRIPT = fixture("model-script");
const SANDBOX_FAKE = fixture("device-fake");

const CHILD = "You are a sub-agent";

const RULES: ScriptRule[] = [
  {
    when: { systemIncludes: CHILD, lastUserIncludes: "bg-child", assistantTurns: 0 },
    reply: {
      toolCalls: [
        {
          name: "Bash",
          input: { command: "sleep 301", description: "Sleep", run_in_background: true },
        },
      ],
    },
  },
  {
    when: { systemIncludes: CHILD, lastUserIncludes: "bg-child", assistantTurns: 1 },
    reply: { text: "launched" },
  },
  {
    when: { lastUserIncludes: "SCENARIO bg", assistantTurns: 0 },
    reply: {
      toolCalls: [
        { name: "Agent", input: { description: "Start a task", prompt: "bg-child: start it" } },
      ],
    },
  },
  { when: { lastToolResultIncludes: "in the background" }, reply: { text: "parent done" } },
  // a child that starts a task, then waits for the approval of a Write
  {
    when: { systemIncludes: CHILD, lastUserIncludes: "bg-wait", assistantTurns: 0 },
    reply: {
      toolCalls: [
        {
          name: "Bash",
          input: { command: "sleep 313", description: "Sleep", run_in_background: true },
        },
      ],
    },
  },
  {
    when: { systemIncludes: CHILD, lastUserIncludes: "bg-wait", assistantTurns: 1 },
    reply: {
      toolCalls: [{ name: "Write", input: { file_path: "/workspace/w.txt", content: "w" } }],
    },
  },
  {
    when: { lastUserIncludes: "SCENARIO wait", assistantTurns: 0 },
    reply: {
      toolCalls: [
        { name: "Agent", input: { description: "Start and wait", prompt: "bg-wait: go" } },
      ],
    },
  },
];

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let root: string;
let sandbox: SandboxService;
let store: BackgroundTaskStore;
let job: BackgroundTaskPollJob;
let stopper: BackgroundTaskStopper;
/** The devices a test used (destroyed after it: their tasks die with them). */
let used: { orgId: string; deviceId: string }[] = [];

const signal = () => AbortSignal.timeout(30_000);

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  root = await mkdtemp(join(tmpdir(), "cap-bg-poll-"));
  // the tests call the poll's body (`pollOnce`) and count what it finished: the scheduled poll
  // never runs (its hourly tick is epoch-aligned, so it would land in a test at the full hour)
  k = await startKernelUnscheduled(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        devices: { network: { mode: "allowlist", hosts: ["api.example.com"] } },
        extensions: [MODEL_FAKE, MODEL_SCRIPT, SANDBOX_FAKE],
        extensionConfig: { "model-script": { rules: RULES }, "device-fake": { root } },
      },
    ),
    [BACKGROUND_POLL_JOB],
  );
  sandbox = k.app.get(SandboxService);
  store = k.app.get(BackgroundTaskStore);
  job = k.app.get(BackgroundTaskPollJob);
  stopper = k.app.get(BackgroundTaskStopper);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { orgId, deviceId } of used)
    await withOrgScope(orgId, () => sandbox.destroyDevice(deviceId)).catch(() => {});
  used = [];
  // a test's tasks never reach the next one's polls
  await sql`UPDATE capybara.background_tasks SET status = 'lost', finished_at = now()
    WHERE status = 'running'`.execute(raw);
});

/** A conversation with the actor and the claimed run its managed launches belong to. */
type Conv = ManagedLauncher & { deviceId: string };

/**
 * A new conversation (seeded in the database) bound to a device of its own, its actor an org
 * member (a managed call's actor must be one), with a running claimed run.
 */
async function pendingReservation(c: Conv, startedAt: Date): Promise<string> {
  const id = newTaskId();
  await withOrgScope(c.orgId, () =>
    store.reserveManaged(
      taskReservation({
        id,
        orgId: c.orgId,
        conversationId: c.conversationId,
        deviceId: c.deviceId,
        triggerAccountId: c.accountId,
        startedAt,
      }),
      20,
    ),
  );
  return id;
}

/** Ends a row a test left running, so it holds no slot for the next test. */
async function settleRow(id: string): Promise<void> {
  await sql`UPDATE capybara.background_tasks
    SET status = 'failed', finished_at = now(), stopping_at = NULL
    WHERE id = ${id}`.execute(raw);
}

async function conversation(): Promise<Conv> {
  const s = await seedConversation(raw);
  const deviceId = await seedDevice(raw, s.orgId, s.accountId);
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId })
    .where("id", "=", s.conversationId)
    .execute();
  await db
    .insertInto("memberships")
    .values({ org_id: s.orgId, account_id: s.accountId, role: "owner" })
    .execute();
  used.push({ orgId: s.orgId, deviceId });
  return { ...s, deviceId, ...(await startClaimedRun(k, raw, s.conversationId, s.accountId)) };
}

/**
 * Runs `command` in the conversation's device (creating or resuming its instance) as a tool call
 * of the conversation's claimed run does: the managed route under the run's claim fence, the exec
 * admitted by the real operation intents.
 */
const execInDevice = (
  c: Conv,
  command: string,
): Promise<{ exitCode: number | null; stdout: string }> =>
  managedUseOn(
    k,
    raw,
    {
      orgId: c.orgId,
      deviceId: c.deviceId,
      holderConversationId: c.conversationId,
      actor: { accountId: c.accountId, conversationId: c.conversationId },
    },
    (h, p, _info, sig) =>
      p.exec(h, {
        command,
        cwd: "/workspace",
        timeoutMs: 20_000,
        maxOutputBytes: 64_000,
        signal: sig,
      }),
    signal(),
    { run: { runId: c.runId, claim: c.claim } },
  );

/** Starts `command` as a managed background task of the conversation through the `Bash` path. */
const launch = (c: ManagedLauncher, command: string, seconds = 300): Promise<BackgroundTaskRow> =>
  launchManaged(k, raw, c, command, seconds);

/** Whether a process of the task's group still runs (the fake's record of its execution). */
const alive = (_c: unknown, t: BackgroundTaskRow): Promise<boolean> => fakeExecutionAlive(root, t);

/** Waits until the fake recorded the task's command exit. */
const exited = (t: BackgroundTaskRow) =>
  waitFor(async () => fakeExecutionExited(root, t), 10_000, "the task's exit");

type Finished = Extract<ConversationEvent, { type: "background_task_finished" }>;
const finishedEvents = async (conversationId: string, taskId: string): Promise<Finished[]> =>
  (await eventsOf(db, conversationId)).filter(
    (e): e is Finished => e.type === "background_task_finished" && e.payload.taskId === taskId,
  );

/** Polls until `task` left `running` (or `ms` passed); returns its row. */
async function pollUntilFinished(task: BackgroundTaskRow, ms = 15_000): Promise<BackgroundTaskRow> {
  return waitFor(
    async () => {
      await job.pollOnce();
      const t = await withOrgScope(task.orgId, () => store.get(task.id));
      return t?.status !== "running" && t;
    },
    ms,
    `task ${task.id} finished`,
    200,
  );
}

describe("polling", () => {
  it("a task that exits 3 ends failed with its exit code and last lines, in one poll, with one event", async () => {
    const c = await conversation();
    const t = await launch(c, "echo hi; exit 3");
    // The exit is recorded. A sweep enters the task's org before handling it.
    await exited(t);
    const availableFor = sandbox.availableFor.bind(sandbox);
    const scopes: ReturnType<typeof currentScope>[] = [];
    vi.spyOn(sandbox, "availableFor").mockImplementation((deviceId, orgId) => {
      if (deviceId === t.deviceId) scopes.push(currentScope());
      return availableFor(deviceId, orgId);
    });
    expect(await asPlatform("exercise the scheduled poll", () => job.pollOnce())).toBe(1);
    expect(scopes).toEqual([{ kind: "org", orgId: c.orgId }]);
    const row = await withOrgScope(t.orgId, () => store.get(t.id));
    expect(row).toMatchObject({ status: "failed", exitCode: 3, lostReason: null });
    expect(row?.finishedAt).toBeInstanceOf(Date);
    const events = await finishedEvents(c.conversationId, t.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      taskId: t.id,
      description: "Run echo hi; exit 3",
      status: "failed",
      exitCode: 3,
      lastLines: "hi\n",
      outputPath: `/workspace/.capybara/tasks/${t.id}.out`,
      reported: false,
    });
    expect(events[0]?.payload.lostReason).toBeUndefined();
    // a later poll finds nothing more
    expect(await job.pollOnce()).toBe(0);
    expect(await finishedEvents(c.conversationId, t.id)).toHaveLength(1);
  });

  it("a task that exits 0 ends completed", async () => {
    const c = await conversation();
    const t = await launch(c, "printf 'a\\nb\\n'");
    const row = await pollUntilFinished(t);
    expect(row).toMatchObject({ status: "completed", exitCode: 0 });
    expect((await finishedEvents(c.conversationId, t.id))[0]?.payload.lastLines).toBe("a\nb\n");
  });

  it("keeps a running task running, and keeps only the last 4 000 characters of the output", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 302");
    expect(await job.pollOnce()).toBe(0);
    expect((await withOrgScope(t.orgId, () => store.get(t.id)))?.status).toBe("running");
    const long = await launch(
      c,
      "for i in $(seq 1 20); do printf 'x%.0s' $(seq 1 400); echo; done",
    );
    const row = await pollUntilFinished(long);
    expect(row.status).toBe("completed");
    const last = (await finishedEvents(c.conversationId, long.id))[0]?.payload.lastLines ?? "";
    expect(last.length).toBe(4000);
    expect(last.endsWith("x\n")).toBe(true);
  });

  it("a task whose command exited but left processes running ends completed, nothing of it left running (M2)", async () => {
    const c = await conversation();
    const t = await launch(c, "sh -c 'sleep 300 & echo started'");
    await exited(t);
    // the provider ends what the command left running once it exits, as a device's exec does
    await waitFor(async () => !(await alive(c, t)), 10_000, "the task's group ended");
    const row = await pollUntilFinished(t);
    expect(row).toMatchObject({ status: "completed", exitCode: 0 });
    expect((await finishedEvents(c.conversationId, t.id))[0]?.payload.lastLines).toBe("started\n");
  });

  it("a task killed at its timeout ends timed_out", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 60", 1);
    const row = await pollUntilFinished(t);
    // the exit code is the provider's (the fake's timeout gives 124)
    expect(row).toMatchObject({ status: "timed_out", exitCode: 124 });
  });

  it("a task whose process group was killed from outside ends lost (supervision_lost)", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 303");
    // its whole process group killed from outside: the provider lost the execution
    await killFakeExecution(root, t);
    const row = await pollUntilFinished(t);
    expect(row).toMatchObject({
      status: "lost",
      lostReason: "supervision_lost",
      exitCode: null,
    });
    expect((await finishedEvents(c.conversationId, t.id))[0]?.payload).toMatchObject({
      status: "lost",
      lostReason: "supervision_lost",
    });
  });

  it("a suspended sandbox's task ends lost (sandbox_suspended); nothing of it is left alive", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 304");
    expect(
      await asPlatform("run the idle suspension sweep", () =>
        sandbox.suspendIdle(new Date(Date.now() + 2 * 86_400_000)),
      ),
    ).toBeGreaterThan(0);
    expect(await job.pollOnce()).toBe(1);
    // the suspension killed the exact execution: no kill is owed
    expect(await withOrgScope(t.orgId, () => store.get(t.id))).toMatchObject({
      status: "lost",
      lostReason: "sandbox_suspended",
    });
    // the poll neither resumed the sandbox nor ran anything in it
    const st = await db
      .selectFrom("device_instances")
      .select("status")
      .where("device_id", "=", c.deviceId)
      .executeTakeFirstOrThrow();
    expect(st.status).toBe("suspended");
    expect(await alive(c, t)).toBe(false);
  });

  it("a task of a rebuilt sandbox ends lost (sandbox_recreated)", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 305");
    const row = await db
      .selectFrom("device_instances")
      .select("handle")
      .where("device_id", "=", c.deviceId)
      .executeTakeFirstOrThrow();
    await killFakeExecution(root, t);
    // The fake writes the terminal tag on child close, after the kill signal returns.
    // Wait for that atomic rename before deleting the instance's tags directory.
    await exited(t);
    await removeFakeSandbox(root, (row.handle as { id: string }).id);
    // the next call's dispatched exec finds the instance gone: its outcome stays unknown (never
    // retried under a new identity) and the instance is rebuilt on the kept files (the gone
    // after dispatch branch of SandboxService.withOperations)
    await expect(execInDevice(c, "true")).rejects.toBeInstanceOf(
      SandboxOperationOutcomeUnknownError,
    );
    const rebuilt = await db
      .selectFrom("device_instances")
      .select(["handle", "status"])
      .where("device_id", "=", c.deviceId)
      .executeTakeFirstOrThrow();
    expect(rebuilt.status).toBe("running");
    expect(rebuilt.handle).not.toEqual(row.handle);
    expect((await execInDevice(c, "true")).exitCode).toBe(0);
    expect(await job.pollOnce()).toBe(1);
    expect(await withOrgScope(t.orgId, () => store.get(t.id))).toMatchObject({
      status: "lost",
      lostReason: "sandbox_recreated",
    });
  });

  it("a task whose sandbox is gone ends lost (sandbox_gone)", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 306");
    await withOrgScope(c.orgId, () => sandbox.destroyDevice(c.deviceId));
    expect(await job.pollOnce()).toBe(1);
    expect(await withOrgScope(t.orgId, () => store.get(t.id))).toMatchObject({
      status: "lost",
      lostReason: "sandbox_gone",
    });
  });

  it("keeps the sandbox alive: a poll moves last_used_at forward, so idle suspension skips it", async () => {
    const c = await conversation();
    await launch(c, "sleep 307");
    const idleMs =
      k.app.get(KernelConfigService).get().sandbox.limits.suspendAfterIdleMinutes * 60_000;
    const age = async (ago: number) =>
      db
        .updateTable("device_instances")
        .set({ last_used_at: new Date(Date.now() - ago) })
        .where("device_id", "=", c.deviceId)
        .execute();
    const status = async () =>
      await db
        .selectFrom("device_instances")
        .select(["status", "last_used_at"])
        .where("device_id", "=", c.deviceId)
        .executeTakeFirstOrThrow();
    await age(2 * idleMs);
    const before = Date.now();
    await job.pollOnce();
    expect((await status()).last_used_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
    // a minute before the idle limit would pass again: not suspended
    const later = new Date(Date.now() + idleMs - 60_000);
    await asPlatform("run the idle suspension sweep", () => sandbox.suspendIdle(later));
    expect((await status()).status).toBe("running");
    // without the poll it would have been
    await age(2 * idleMs);
    await asPlatform("run the idle suspension sweep", () => sandbox.suspendIdle(new Date()));
    expect((await status()).status).toBe("suspended");
  });

  it("skips a pending reservation that never started", async () => {
    const c = await conversation();
    const id = await pendingReservation(c, new Date());
    expect(await job.pollOnce()).toBe(0);
    expect((await withOrgScope(c.orgId, () => store.get(id)))?.status).toBe("running");
    await settleRow(id);
  });

  it("fails a reservation abandoned by its launch after 2 minutes, never a younger or live-claimed one", async () => {
    const c = await conversation();
    // only an abandoned reservation of its own: its frame comes from the abandoned path alone
    const lone = await conversation();
    const reserve = (startedAt: Date, conv = c) => pendingReservation(conv, startedAt);
    const limit = launchAbandonedAfterMs(k.app.get(KernelConfigService).get());
    // derived from config: twice the launch call's pipeline limit, so well over the lease wait
    const cfg = k.app.get(KernelConfigService).get();
    expect(limit).toBe(2 * (30_000 + sandboxBaseTimeoutMs(cfg)));
    expect(limit).toBeGreaterThan((cfg.sandbox.lockWaitSeconds + 30) * 1000 * 2);
    const old = new Date(Date.now() - limit - 1000);
    const abandoned = await reserve(old);
    const loneAbandoned = await reserve(old, lone);
    const young = await reserve(new Date(Date.now() - limit + 30_000));
    const claimed = await reserve(old);
    expect(await withOrgScope(c.orgId, () => store.claimStop(claimed))).toBe(true);
    // a stop claimed it, then its launch died: the claim expires and no longer holds the slot
    const staleClaim = await reserve(old);
    expect(await withOrgScope(c.orgId, () => store.claimStop(staleClaim))).toBe(true);
    await sql`UPDATE capybara.background_tasks
      SET stopping_at = now() - ${STOP_CLAIM_TTL_MS + 1000}::integer * interval '1 millisecond'
      WHERE id = ${staleClaim}`.execute(raw);
    const publish = vi.spyOn(k.app.get(EventLog), "publishChanged");
    await job.pollOnce();
    // a client that listed the reservations as running refreshes (M4)
    expect(publish).toHaveBeenCalledWith(lone.conversationId, "background");
    expect(await withOrgScope(lone.orgId, () => store.get(loneAbandoned))).toMatchObject({
      status: "failed",
    });
    expect(await withOrgScope(c.orgId, () => store.get(abandoned))).toMatchObject({
      status: "failed",
      lostReason: "launch_abandoned",
    });
    expect((await withOrgScope(c.orgId, () => store.get(abandoned)))?.finishedAt).not.toBeNull();
    // no event: the command never started and the model never saw the task's id
    expect(await finishedEvents(c.conversationId, abandoned)).toEqual([]);
    expect(await withOrgScope(c.orgId, () => store.get(staleClaim))).toMatchObject({
      status: "failed",
      lostReason: "launch_abandoned",
      stoppingAt: null,
    });
    expect(await finishedEvents(c.conversationId, staleClaim)).toEqual([]);
    expect((await withOrgScope(c.orgId, () => store.get(young)))?.status).toBe("running");
    expect((await withOrgScope(c.orgId, () => store.get(claimed)))?.status).toBe("running");
    for (const id of [young, claimed]) await settleRow(id);
  });
});

describe("finishing", () => {
  it("writes the status and the event in one transaction: a failed append leaves the task running", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 308");
    const finisher = k.app.get(BackgroundTaskFinisher);
    vi.spyOn(k.app.get(EventLog), "appendIn").mockRejectedValueOnce(new Error("append failed"));
    await expect(
      withOrgScope(t.orgId, () =>
        finisher.finish(t, { status: "completed", exitCode: 0 }, "x", false),
      ),
    ).rejects.toThrow("append failed");
    expect((await withOrgScope(t.orgId, () => store.get(t.id)))?.status).toBe("running");
    expect(await finishedEvents(c.conversationId, t.id)).toHaveLength(0);
    // the next finish goes through, once
    expect(
      await withOrgScope(t.orgId, () =>
        finisher.finish(t, { status: "completed", exitCode: 0 }, "x", true),
      ),
    ).toBe(true);
    expect(
      await withOrgScope(t.orgId, () =>
        finisher.finish(t, { status: "failed", exitCode: 1 }, "y", false),
      ),
    ).toBe(false);
    const events = await finishedEvents(c.conversationId, t.id);
    expect(events.map((e) => [e.payload.status, e.payload.reported])).toEqual([
      ["completed", true],
    ]);
  });
});

describe("stopping", () => {
  it("stops a running task within 6 s as stopped, its session empty", async () => {
    const c = await conversation();
    const t = await launch(c, "echo started; sleep 309");
    await waitFor(
      async () => (await execInDevice(c, `grep -q started ${t.outputPath}`)).exitCode === 0,
      10_000,
      "output",
    );
    const t0 = Date.now();
    const row = await withOrgScope(t.orgId, () => stopper.stop(t, "person"));
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(row).toMatchObject({ status: "stopped", exitCode: null });
    expect(await alive(c, t)).toBe(false);
    const events = await finishedEvents(c.conversationId, t.id);
    expect(events.map((e) => e.payload)).toMatchObject([
      { status: "stopped", lastLines: "started\n", reported: false },
    ]);
    // stopping it again changes nothing
    expect(await withOrgScope(t.orgId, () => stopper.stop(t, "tool"))).toMatchObject({
      status: "stopped",
    });
    expect(await finishedEvents(c.conversationId, t.id)).toHaveLength(1);
  });

  it("a poll while a stop is between SIGTERM and its finish leaves the task to the stop", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 314");
    const finisher = k.app.get(BackgroundTaskFinisher);
    const original = finisher.finish.bind(finisher);
    let polled: number | undefined;
    vi.spyOn(finisher, "finish").mockImplementation(async (...args) => {
      // the stop's finish: the session is gone now; poll before it is written
      if (polled === undefined)
        polled = await asPlatform("exercise the scheduled background task poll", () =>
          job.pollOnce(),
        );
      return original(...args);
    });
    const row = await withOrgScope(t.orgId, () => stopper.stop(t, "tool"));
    expect(polled).toBe(0);
    expect(row).toMatchObject({ status: "stopped", stoppingAt: null });
    const events = await finishedEvents(c.conversationId, t.id);
    expect(events.map((e) => [e.payload.status, e.payload.reported])).toEqual([["stopped", true]]);
  });

  it("a poll that read a task before a stop claimed it does not finish it", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 316");
    expect(await withOrgScope(t.orgId, () => store.claimStop(t.id))).toBe(true);
    // a second stop finds it claimed
    expect(await withOrgScope(t.orgId, () => store.claimStop(t.id))).toBe(false);
    const finisher = k.app.get(BackgroundTaskFinisher);
    expect(
      await withOrgScope(t.orgId, () =>
        finisher.finish(t, { status: "lost", lostReason: "process_gone" }, "", false, {
          unclaimed: true,
        }),
      ),
    ).toBe(false);
    expect(await job.pollOnce()).toBe(0);
    expect((await withOrgScope(t.orgId, () => store.get(t.id)))?.status).toBe("running");
    await withOrgScope(t.orgId, () => store.releaseStop(t.id));
  });

  it("a stop that fails while the sandbox runs stays owed: the task keeps running, the claim is given up", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 317");
    vi.spyOn(sandbox, "ifRunning").mockRejectedValueOnce(new Error("sandbox busy"));
    expect(await withOrgScope(t.orgId, () => stopper.stop(t, "tool"))).toMatchObject({
      status: "running",
      stoppingAt: null,
      launchState: "cancel-pending",
      cancelRequestedBy: "tool",
    });
    expect(await withOrgScope(t.orgId, () => store.get(t.id))).toMatchObject({
      status: "running",
      stoppingAt: null,
    });
    expect(await finishedEvents(c.conversationId, t.id)).toHaveLength(0);
    expect(await alive(c, t)).toBe(true);
  });

  it("a stop of a pending reservation only claims it (the poller fails it as abandoned)", async () => {
    const c = await conversation();
    const id = await pendingReservation(c, new Date());
    const row = await withOrgScope(c.orgId, async () =>
      stopper.stop((await store.get(id)) as BackgroundTaskRow, "person"),
    );
    expect(row.status).toBe("running");
    expect(row.stoppingAt).toBeInstanceOf(Date);
    await settleRow(id);
  });

  it("a stop of a task that already exited finishes it as its exit says", async () => {
    const c = await conversation();
    const t = await launch(c, "echo done");
    await exited(t);
    expect(await withOrgScope(t.orgId, () => stopper.stop(t, "tool"))).toMatchObject({
      status: "completed",
      exitCode: 0,
    });
    expect((await finishedEvents(c.conversationId, t.id))[0]?.payload).toMatchObject({
      reported: true,
      lastLines: "done\n",
    });
  });

  it("a sub-agent run's end stops only the tasks that run started (M5)", async () => {
    const parent = await conversation();
    // a sub-agent of it, working in the parent's device
    const childId = randomUUID();
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, parent_conversation_id)
      VALUES (${childId}, ${parent.orgId}, ${parent.agentId}, ${parent.accountId}, 'subagent',
        ${parent.conversationId})`.execute(raw);
    const childRun = async () => ({
      ...parent,
      conversationId: childId,
      sandboxConversationId: parent.conversationId,
      ...(await startClaimedRun(k, raw, childId, parent.accountId)),
    });
    const c = await childRun();
    const older = await launch(c, "sleep 319");
    // the older run ends; a follow-up run starts its own task
    await db.updateTable("runs").set({ status: "completed" }).where("id", "=", c.runId).execute();
    const next = await childRun();
    const followUp = await launch(next, "sleep 320");
    // the older run's end, handled after the follow-up run started its own task
    await withOrgScope(c.orgId, () => stopper.stopSubagentTasks(childId, c.runId));
    expect(await withOrgScope(older.orgId, () => store.get(older.id))).toMatchObject({
      status: "stopped",
    });
    expect(await alive(c, older)).toBe(false);
    expect(await withOrgScope(followUp.orgId, () => store.get(followUp.id))).toMatchObject({
      status: "running",
    });
    expect(await alive(c, followUp)).toBe(true);
    await withOrgScope(c.orgId, () => stopper.stopSubagentTasks(childId, next.runId));
    expect(await withOrgScope(followUp.orgId, () => store.get(followUp.id))).toMatchObject({
      status: "stopped",
    });
  });

  it("a stop while the sandbox is suspended leaves the exact cancellation owed, never resuming it", async () => {
    const c = await conversation();
    const t = await launch(c, "sleep 310");
    expect(
      await asPlatform("run the idle suspension sweep", () =>
        sandbox.suspendIdle(new Date(Date.now() + 2 * 86_400_000)),
      ),
    ).toBeGreaterThan(0);
    const row = await withOrgScope(t.orgId, () => stopper.stop(t, "person"));
    expect(row).toMatchObject({ status: "running", cancelRequestedBy: "person" });
    expect(row.cancelRequestedAt).toBeInstanceOf(Date);
    const st = await db
      .selectFrom("device_instances")
      .select("status")
      .where("device_id", "=", c.deviceId)
      .executeTakeFirstOrThrow();
    expect(st.status).toBe("suspended");
  });

  describe("through the run worker and the conversation delete", () => {
    let owner: Req;
    let orgId: string;
    let agentId: string;

    /** The task once the deletion's owed stop ended it. */
    const stoppedAfterDeletion = (t: BackgroundTaskRow) =>
      waitFor(
        async () => {
          const r = await withOrgScope(t.orgId, () => store.get(t.id));
          return r?.status !== "running" && r;
        },
        15_000,
        "the deletion's stop",
      );

    /**
     * Launches `command` in conversation `conv` from a run of its own that then ends: the
     * conversation is idle with the task running.
     */
    async function launchIdle(conv: string, accountId: string, command: string) {
      const run = await startClaimedRun(k, raw, conv, accountId);
      const t = await launch({ orgId, accountId, agentId, conversationId: conv, ...run }, command);
      await db
        .updateTable("runs")
        .set({ status: "completed" })
        .where("id", "=", run.runId)
        .execute();
      return t;
    }

    beforeAll(async () => {
      await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" });
      owner = await session(k, "owner");
      orgId = await createOrgWithProviders(k, owner);
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/agents`,
        payload: {
          definition: {
            name: "Lead",
            instructions: "Lead the work.",
            model: { provider: "model-script", model: "script-1" },
            disabledTools: onlyBuiltins(
              ["Agent", "Bash", "Write"].map((name) => ({ kind: "builtin", name })),
            ),
            toolPolicies: { Write: "ask" },
          },
          visibility: "org",
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      agentId = (res.json() as { agent: { id: string } }).agent.id;
    });

    it("a background sub-agent's run end leaves its running task running (its finish wakes the child)", async () => {
      const conv = await createConv(owner, orgId, agentId);
      used.push({ orgId, deviceId: conv });
      await postMessage(owner, orgId, conv, "SCENARIO bg");
      await waitForTerminal(db, conv, 1, 30_000);
      // the child runs in the background (agent map spec §4.1): wait for its finish
      await finishedDeliveries(db, conv, 1);
      const child = await db
        .selectFrom("conversations")
        .select("id")
        .where("parent_conversation_id", "=", conv)
        .executeTakeFirstOrThrow();
      const [task] = await withOrgScope(orgId, () => store.listFor([child.id]));
      expect(task).toMatchObject({ conversationId: child.id, sandboxConversationId: conv });
      // the run's end handling, done again and awaited (idempotent: the delivery exists, so it
      // writes nothing): any task stop it makes has happened when it returns
      const childRun = await db
        .selectFrom("runs")
        .select("id")
        .where("conversation_id", "=", child.id)
        .executeTakeFirstOrThrow();
      expect(await withOrgScope(orgId, () => k.app.get(Waits).childFinished(childRun.id))).toBe(
        false,
      );
      const row = await withOrgScope(orgId, () => store.get(task?.id as string));
      expect(row).toMatchObject({ status: "running" });
      expect(await finishedEvents(child.id, task?.id as string)).toEqual([]);
      expect(await alive({ orgId, conversationId: conv }, row as NonNullable<typeof row>)).toBe(
        true,
      );
    });

    it("stopping a child waiting for approval stops the child's task", async () => {
      const conv = await createConv(owner, orgId, agentId);
      used.push({ orgId, deviceId: conv });
      await postMessage(owner, orgId, conv, "SCENARIO wait");
      const child = await waitFor(
        async () =>
          db
            .selectFrom("conversations")
            .select("id")
            .where("parent_conversation_id", "=", conv)
            .executeTakeFirst(),
        20_000,
        "child conversation",
      );
      await waitFor(
        async () =>
          (
            await db
              .selectFrom("runs")
              .select("status")
              .where("conversation_id", "=", child.id)
              .executeTakeFirst()
          )?.status === "waiting",
        20_000,
        "child waiting for approval",
      );
      const [task] = await withOrgScope(orgId, () => store.listFor([child.id]));
      expect(task?.status).toBe("running");
      // the parent's run ended after the dispatch; the child is stopped on its own
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${child.id}/abort`,
      });
      expect(res.statusCode, res.body).toBe(202);
      const row = await waitFor(
        async () => {
          const r = await withOrgScope(orgId, () => store.get(task?.id as string));
          return r?.status !== "running" && r;
        },
        15_000,
        "waiting child's task stopped",
      );
      expect(row).toMatchObject({ status: "stopped" });
      expect(await alive({ orgId, conversationId: conv }, row)).toBe(false);
    });

    it("deleting a conversation stops the running tasks in its sandbox first", async () => {
      const conv = await createConv(owner, orgId, agentId);
      used.push({ orgId, deviceId: conv });
      const owned = await db
        .selectFrom("conversations")
        .select("account_id")
        .where("id", "=", conv)
        .executeTakeFirstOrThrow();
      const t = await launchIdle(conv, owned.account_id, "sleep 311");
      const res = await owner({
        method: "DELETE",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}`,
      });
      expect(res.statusCode, res.body).toBe(204);
      // the deletion's stop is owed work after the commit (the outbox): wait for it
      expect(await stoppedAfterDeletion(t)).toMatchObject({ status: "stopped" });
      expect(await alive({ orgId, conversationId: conv }, t)).toBe(false);
    });

    it("a revocation that stops a task of a deleted conversation first still marks the stop the deletion's", async () => {
      const conv = await createConv(owner, orgId, agentId);
      used.push({ orgId, deviceId: conv });
      const owned = await db
        .selectFrom("conversations")
        .select("account_id")
        .where("id", "=", conv)
        .executeTakeFirstOrThrow();
      const t = await launchIdle(conv, owned.account_id, "sleep 319");
      // the deletion committed; its revocation reaches the task before the deletion's own stop
      await sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${conv}`.execute(
        raw,
      );
      const stopped = await withOrgScope(orgId, () =>
        k.app.get(BackgroundTaskStopper).stop(t, "revoked"),
      );
      expect(stopped.status).toBe("stopped");
      expect((await finishedEvents(conv, t.id)).map((e) => e.payload)).toMatchObject([
        { status: "stopped", reported: false, stoppedBy: "deletion" },
      ]);
    });

    it.each(["root", "org"] as const)(
      "a revocation winning against the %s's deletion stop still marks the stop the deletion's",
      async (deleted) => {
        const conv = await createConv(owner, orgId, agentId);
        used.push({ orgId, deviceId: conv });
        const owned = await db
          .selectFrom("conversations")
          .select("account_id")
          .where("id", "=", conv)
          .executeTakeFirstOrThrow();
        const t = await launchIdle(conv, owned.account_id, "sleep 320");
        const root = await createConv(owner, orgId, agentId);
        used.push({ orgId, deviceId: root });
        // the task is a sub-agent's: its tree's root is another conversation
        await sql`UPDATE capybara.background_tasks SET sandbox_conversation_id = ${root}
          WHERE id = ${t.id}`.execute(raw);
        const runsBefore = await db
          .selectFrom("runs")
          .select("id")
          .where("conversation_id", "=", conv)
          .execute();
        if (deleted === "root")
          await sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${root}`.execute(
            raw,
          );
        else
          await sql`UPDATE capybara.orgs SET deleted_at = now() WHERE id = ${orgId}`.execute(raw);
        try {
          const task = (await withOrgScope(t.orgId, () => store.get(t.id))) as BackgroundTaskRow;
          const stopped = await withOrgScope(orgId, () =>
            k.app.get(BackgroundTaskStopper).stop(task, "revoked"),
          );
          expect(stopped.status).toBe("stopped");
        } finally {
          if (deleted === "org")
            await sql`UPDATE capybara.orgs SET deleted_at = NULL WHERE id = ${orgId}`.execute(raw);
        }
        expect((await finishedEvents(conv, t.id)).map((e) => e.payload)).toMatchObject([
          { status: "stopped", reported: false, stoppedBy: "deletion" },
        ]);
        // nothing woke: no run beyond the launching one
        expect(
          await db.selectFrom("runs").select("id").where("conversation_id", "=", conv).execute(),
        ).toEqual(runsBefore);
      },
    );

    it("deleting an idle conversation with a running task wakes no run (I1)", async () => {
      const conv = await createConv(owner, orgId, agentId);
      used.push({ orgId, deviceId: conv });
      const owned = await db
        .selectFrom("conversations")
        .select("account_id")
        .where("id", "=", conv)
        .executeTakeFirstOrThrow();
      const t = await launchIdle(conv, owned.account_id, "sleep 318");
      const res = await owner({
        method: "DELETE",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}`,
      });
      expect(res.statusCode, res.body).toBe(204);
      // the deletion's stop is owed work after the commit (the outbox): wait for it
      expect(await stoppedAfterDeletion(t)).toMatchObject({ status: "stopped" });
      expect(await alive({ orgId, conversationId: conv }, t)).toBe(false);
      // the wake runs after the stop's commit; give a late one time to show up
      await new Promise((r) => setTimeout(r, 1000));
      // only the run that launched the task (ended before the deletion)
      const runs = await db
        .selectFrom("runs")
        .select("id")
        .where("conversation_id", "=", conv)
        .execute();
      expect(runs).toEqual([{ id: t.runId }]);
      // the stop's finish is marked as the deletion's, so nothing that reads it later wakes a run
      expect((await finishedEvents(conv, t.id)).map((e) => e.payload)).toMatchObject([
        { status: "stopped", reported: false, stoppedBy: "deletion" },
      ]);
    });
  });
});

describe("pruning", () => {
  it("the daily prune deletes finished tasks older than tools.outputRetentionDays", async () => {
    const c = await conversation();
    const old = await launch(c, "true");
    const recent = await launch(c, "true");
    const running = await launch(c, "sleep 312");
    await pollUntilFinished(old);
    await pollUntilFinished(recent);
    const days = k.app.get(KernelConfigService).get().tools.outputRetentionDays;
    await sql`UPDATE capybara.background_tasks SET finished_at = now() - make_interval(days => ${days + 1})
      WHERE id = ${old.id}`.execute(raw);
    const prune = vi.spyOn(store, "pruneFinished");
    await job.prune();
    expect(prune).toHaveBeenCalledTimes(1);
    const before = prune.mock.calls[0]?.[0] as Date;
    expect(Math.abs(before.getTime() - (Date.now() - days * 86_400_000))).toBeLessThan(60_000);
    expect(await withOrgScope(old.orgId, () => store.get(old.id))).toBeUndefined();
    expect(await withOrgScope(recent.orgId, () => store.get(recent.id))).toBeDefined();
    expect(await withOrgScope(running.orgId, () => store.get(running.id))).toBeDefined();
    expect(BACKGROUND_PRUNE_JOB).toBe("background-task-prune");
  });
});

/**
 * Exact background revocation end to end (permission runtime cutover 8.4, B3), on this worker-role
 * kernel: tasks admitted through the real path, real owner and org writers, the owed revoke
 * delivered through the outbox to the maintenance consumer, which stops only the affected task.
 */
describe("exact background revocation through the outbox and the worker", () => {
  const OWNER_PW = "correct horse battery";
  let current: { account: Account; login: string } | undefined;
  const owner = () => {
    if (!current) throw new Error("no owner yet");
    return current;
  };
  const ownerAccount = () => owner().account;
  const ownerLogin = () => owner().login;
  beforeEach(async () => {
    const login = `owner-${randomUUID().slice(0, 8)}`;
    const account = await accountsFor(kernelDb(raw)).createLocal({
      login,
      password: OWNER_PW,
      displayName: "Owner",
    });
    current = { account, login };
  });

  it("the org network writer preserves existing owner tasks under both starting profiles", async () => {
    const f = await managedTaskFixture({
      kernels: [k],
      raw,
      login: ownerLogin(),
      password: OWNER_PW,
      accountId: ownerAccount().id,
      launch: false,
    });
    const profiles = k.app.get(PermissionProfilesService);
    const deviceGrant = f.deviceGrant();
    // The first task starts with Full access to the displayed scope.
    const preview = await withOrgScope(f.orgId, () =>
      k.app.get(PermissionFacts).scope(f.orgId, f.deviceId, null, null),
    );
    if (!preview.scopeRevision) throw new Error("the fixture device has no Full scope");
    const { revision } = await withOrgScope(f.orgId, () =>
      profiles.set(f.orgId, f.conversationId, ownerAccount().id, {
        profile: "full-access",
        deviceGrant,
        consentScopeRevision: preview.scopeRevision,
        expectedRevision: 0,
      }),
    );
    const fullTask = await f.launchAnother();
    // back to a restricted profile: started work keeps its starting scope, the next task is restricted
    await withOrgScope(f.orgId, () =>
      profiles.set(f.orgId, f.conversationId, ownerAccount().id, {
        profile: "approve-for-me",
        expectedRevision: revision,
        deviceGrant: { ...deviceGrant, expectedRevision: 1 },
      }),
    );
    const restrictedTask = await f.launchAnother();
    const intentOf = async (taskId: string) => {
      const task = await f.db
        .selectFrom("background_tasks")
        .select(["operation_id", "profile_revision"])
        .where("id", "=", taskId)
        .executeTakeFirstOrThrow();
      const intent = await f.db
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("operation_id", "=", task.operation_id as string)
        .executeTakeFirstOrThrow();
      return { ...intent, profileRevision: task.profile_revision };
    };
    expect((await intentOf(fullTask)).profileRevision).toBe(revision);
    expect((await intentOf(restrictedTask)).profileRevision).toBe(revision + 1);
    await f.db.updateTable("runs").set({ status: "completed" }).where("id", "=", f.runId).execute();
    const settings = k.app.get(OrgSettingsService);
    const before = await withOrgScope(f.orgId, () => settings.view(f.orgId, null));
    expect(before.effectiveNetwork).toEqual({ mode: "allowlist", hosts: ["api.example.com"] });
    const after = await withOrgScope(f.orgId, () =>
      settings.updateAndView(f.orgId, { deviceNetwork: { hosts: [] } }, ownerAccount().id),
    );
    expect(after.effectiveNetwork).toEqual({ mode: "allowlist", hosts: [] });
    // Public network settings govern providers without an owner. These tasks run on the owner's device.
    expect((await intentOf(fullTask)).state).toBe("background-running");
    expect((await intentOf(restrictedTask)).state).toBe("background-running");
    expect(f.provider.calls.stop).toEqual([]);
  });
});
