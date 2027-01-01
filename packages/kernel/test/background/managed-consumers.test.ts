import { randomBytes, randomUUID } from "node:crypto";
import { DeviceOfflineError, deviceExecTag, EXEC_MERGE_COUNT_MAX } from "@capybara-hq/plugin-sdk";
import { DeviceProtocolError } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundTaskFinisher } from "../../src/background/finish.js";
import { BackgroundMachineRevoked } from "../../src/background/machine-revoked.js";
import {
  BACKGROUND_MACHINE_REVOKED_JOB,
  backgroundMachineRevokedJobId,
} from "../../src/background/machine-revoked-job.js";
import { BackgroundTaskPollJob } from "../../src/background/poll.job.js";
import { renderBackgroundFinished } from "../../src/background/render.js";
import { BACKGROUND_STOP_ATTEMPT_MS, BackgroundTaskStopper } from "../../src/background/stop.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { EventPayload } from "../../src/conversations/events.js";
import { type BackgroundExecution, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { taskListTool } from "../../src/tools/builtins/sandbox/task-list.js";
import {
  MERGE_NOTES_RECORDED,
  taskOutputTool,
} from "../../src/tools/builtins/sandbox/task-output.js";
import { taskStopTool } from "../../src/tools/builtins/sandbox/task-stop.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import {
  barrier,
  MANAGED_GENERATION,
  managedTaskFixture,
  textOf,
} from "../helpers/managed-background.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

/**
 * Managed background task consumers (permission runtime cutover phase 8.3): TaskOutput over
 * retained positional output with a persisted byte cursor, the HTTP suffix, TaskStop and the
 * poller by exact ref only, exactly one conditional finish, and uncertain records retained.
 */

const PW = "correct horse battery";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let redis: Redis;
let accounts: AccountsService;
let owner: Account;
let added: { name: string; jobId: string; data?: unknown }[] = [];
/** One exact stop attempt's time limit (`BACKGROUND_STOP_ATTEMPT_MS`, read at every attempt). */
let stopAttemptMs = 20_000;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api"],
      ...MODEL_PLUGINS_CONFIG,
    }),
    {
      env: {},
      logger: createLogger("error", { write: () => {} }),
      overrides: [{ provide: BACKGROUND_STOP_ATTEMPT_MS, useValue: () => stopAttemptMs }],
    },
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
  stopAttemptMs = 20_000;
});
beforeEach(async () => {
  // Operation intents have no org foreign key, so TRUNCATE CASCADE misses earlier tasks.
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.audit_events, capybara.sandbox_operation_intents",
  );
  await redis.flushdb();
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  added = [];
  const outbox = k.app.get(OutboxService);
  const add = outbox.add.bind(outbox);
  vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    added.push({ name: job.name, jobId: job.jobId, data: job.data });
    return add(job);
  });
});

const fixture = () =>
  managedTaskFixture({ kernels: [k], raw, login: "owner", password: PW, accountId: owner.id });

/** The poller as the worker builds it (this kernel is API-only). */
const poller = () =>
  new BackgroundTaskPollJob(
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskFinisher),
    k.app.get(EventLog),
    k.app.get(SandboxService),
    k.app.get(KernelConfigService),
    {} as LockService,
    createLogger("error", { write: () => {} }),
    k.app.get(BackgroundTaskStopper),
  );

const ensureRuns = (conversationId: string) =>
  added.filter((j) => j.name === "ensure-run" && j.jobId.includes(conversationId));

describe("TaskOutput on managed output", () => {
  it("a 48 KiB burst with more than 20 lines before the first read is delivered byte-exactly across reads", async () => {
    const f = await fixture();
    const lines = Array.from({ length: 2400 }, (_, i) => `line ${i} ${"é😀".repeat(i % 5)}`);
    const all = Buffer.from(`${lines.join("\n")}\n`, "utf8");
    expect(all.length).toBeGreaterThan(48 * 1024);
    f.provider.write(new Uint8Array(all));
    // a capacity below 4,096 bytes, as from a small negotiated frame
    f.provider.state.capacity = 3072;
    let got = Buffer.alloc(0);
    let first = "";
    for (let i = 0; i < 20; i++) {
      const before = (await f.taskRow()).read_offset;
      const r = textOf(await f.taskOutput({}));
      if (i === 0) first = r;
      const after = Number((await f.taskRow()).read_offset);
      got = Buffer.concat([got, all.subarray(Number(before), after)]);
      if (after === all.length) break;
    }
    expect(got.equals(all)).toBe(true);
    // the first read returned more than 20 lines: positional output, not a tail
    expect(first.split("\n").length).toBeGreaterThan(100);
    expect(first).toMatch(/more bytes of output after this/);
    expect(f.provider.calls.readOutput.every((q) => q.maxBytes <= 65_536)).toBe(true);
    // reads use the exact ref only: no exec, native operation, create or resume
    expect(f.provider.calls.forbidden).toEqual([]);
    expect(f.provider.calls.start).toBe(1);
  });

  it("a dropped connection mid-read moves no cursor; the retry continues from the same byte", async () => {
    const f = await fixture();
    f.provider.write("hello world\n");
    f.provider.state.capacity = 4;
    let reads = 0;
    f.provider.state.beforeRead = async () => {
      reads++;
      if (reads === 3) f.provider.state.dropNextRead = true;
    };
    await expect(f.taskOutput({})).rejects.toThrow();
    expect(Number((await f.taskRow()).read_offset)).toBe(0);
    f.provider.state.beforeRead = undefined;
    expect(textOf(await f.taskOutput({}))).toContain("hello world");
    expect(Number((await f.taskRow()).read_offset)).toBe(12);
  });

  it("repeated identical bytes are new output by position", async () => {
    const f = await fixture();
    f.provider.write("tick\n");
    expect(textOf(await f.taskOutput({}))).toContain("tick");
    f.provider.write("tick\n");
    const second = textOf(await f.taskOutput({}));
    expect(second).toContain("tick");
    expect(second).not.toContain("[No new output.]");
    expect(Number((await f.taskRow()).read_offset)).toBe(10);
    expect(textOf(await f.taskOutput({}))).toContain("[No new output.]");
  });

  it("withholds a live split character and finds a login prompt split across reads", async () => {
    const f = await fixture();
    const emoji = Buffer.from("😀", "utf8");
    f.provider.write(
      new Uint8Array(
        Buffer.concat([
          Buffer.from("! First copy your one-time code: 1A2B-C3D4\nwaiting "),
          emoji.subarray(0, 2),
        ]),
      ),
    );
    const first = await f.taskOutput({});
    expect(textOf(first)).toContain("one-time code");
    expect((first as { loginCode?: unknown }).loginCode).toBeUndefined();
    const cursor = Number((await f.taskRow()).read_offset);
    // the two bytes of the cut character are not delivered
    expect(cursor).toBe(Buffer.byteLength("! First copy your one-time code: 1A2B-C3D4\nwaiting "));
    f.provider.write(
      new Uint8Array(
        Buffer.concat([
          emoji.subarray(2),
          Buffer.from(
            "\n- Press Enter to open https://github.com/login/device in your browser...\n",
          ),
        ]),
      ),
    );
    const second = await f.taskOutput({});
    expect(textOf(second)).toContain("😀");
    expect((second as { loginCode?: unknown }).loginCode).toEqual({
      url: "https://github.com/login/device",
      code: "1A2B-C3D4",
    });
  });

  it("at a verified terminal end consumes invalid bytes, finishes once reported and owes no wake", async () => {
    const f = await fixture();
    f.provider.write(new Uint8Array([0x6f, 0x6b, 0x0a, 0xf0, 0x9f]));
    f.provider.exit(3);
    const r = textOf(await f.taskOutput({}));
    expect(r).toContain("Status: failed, exit code 3");
    expect(r).toContain("�");
    const row = await f.taskRow();
    expect(Number(row.read_offset)).toBe(6);
    expect(row).toMatchObject({ status: "failed", exit_code: 3, launch_state: "terminal" });
    const events = await f.finishedEvents();
    expect(events).toHaveLength(1);
    expect((events[0]?.payload as { reported: boolean } | undefined)?.reported).toBe(true);
    expect(ensureRuns(f.conversationId)).toHaveLength(0);
    // the true terminal settlement retires the running authority
    expect((await f.intent()).state).toBe("completed");
    // a second read sees the finished task and no new bytes
    expect(textOf(await f.taskOutput({}))).toContain("[No new output.]");
    expect(await f.finishedEvents()).toHaveLength(1);
  });

  it("an exit with no confirmed code retains uncertainty", async () => {
    const f = await fixture();
    f.provider.exit(null);
    await f.taskOutput({});
    expect(await f.taskRow()).toMatchObject({ status: "lost", launch_state: "cancel-pending" });
  });

  it("expired output is labelled, moves no cursor and never invents bytes", async () => {
    const f = await fixture();
    f.provider.write("some output\n");
    f.provider.only().retained = "expired";
    const r = textOf(await f.taskOutput({}));
    expect(r).toContain("[Output unavailable: the task's retained output has expired.]");
    expect(r).not.toContain("some output");
    expect(Number((await f.taskRow()).read_offset)).toBe(0);
  });

  it("a finished task with lost output shows its labelled finish summary, not new output", async () => {
    const f = await fixture();
    f.provider.write("a\nb\nfinal line\n");
    f.provider.exit(0);
    await poller().pollOnce();
    f.provider.only().retained = "lost";
    const r = textOf(await f.taskOutput({}));
    expect(r).toContain("[Output unavailable: the task's retained output was lost.]");
    expect(r).toContain("Last lines recorded when the task finished (not new output):");
    expect(r).toContain("final line");
    expect(Number((await f.taskRow()).read_offset)).toBe(0);
  });

  it("a malformed recorded ref or generation is refused before any provider call", async () => {
    const f = await fixture();
    const before = f.provider.calls.status + f.provider.calls.readOutput.length;
    await f.db
      .updateTable("background_tasks")
      .set({ instance_generation: "not-a-generation" })
      .where("id", "=", f.taskId)
      .execute();
    await expect(f.taskOutput({})).rejects.toThrow(/execution reference/);
    await f.db
      .updateTable("background_tasks")
      .set({
        instance_generation: String(MANAGED_GENERATION),
        execution_ref: JSON.stringify({ ...f.provider.only().ref, tag: "other" }),
      })
      .where("id", "=", f.taskId)
      .execute();
    await expect(f.taskOutput({})).rejects.toThrow(/execution reference/);
    expect(f.provider.calls.status + f.provider.calls.readOutput.length).toBe(before);
    // the poller skips it too and finishes nothing
    expect(await poller().pollOnce()).toBe(0);
    expect((await f.taskRow()).status).toBe("running");
  });

  it("another conversation cannot read the task", async () => {
    const f = await fixture();
    const other = await f.req({
      method: "POST",
      url: `/api/v1/orgs/${f.orgId}/conversations`,
      payload: { agentId: f.agentId },
    });
    const otherId = (other.json() as { conversation: { id: string } }).conversation.id;
    await f.db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: f.deviceId })
      .where("id", "=", otherId)
      .execute();
    await expect(f.taskOutput({}, k, { conversationId: otherId })).rejects.toThrow(
      /No background task/,
    );
  });

  it("a suspended instance is never resumed for a read; the task is lost with its record retained", async () => {
    const f = await fixture();
    await f.db
      .updateTable("device_instances")
      .set({ status: "suspended" })
      .where("device_id", "=", f.deviceId)
      .execute();
    const r = textOf(await f.taskOutput({}));
    expect(r).toContain("[Output unavailable: the sandbox is suspended.");
    expect(f.provider.calls.forbidden).toEqual([]);
    const row = await f.taskRow();
    expect(row).toMatchObject({ status: "lost", lost_reason: "sandbox_suspended" });
    // the process may still exist: the record stays an uncertain one
    expect(row.launch_state).toBe("cancel-pending");
    // its running authority is retired and the exact cancellation owed (8.4: never lost silently)
    expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: false });
    // ordinary pruning keeps it
    await f.db
      .updateTable("background_tasks")
      .set({ finished_at: new Date(Date.now() - 400 * 86_400_000) })
      .where("id", "=", f.taskId)
      .execute();
    expect(await k.app.get(BackgroundTaskStore).pruneFinished(new Date())).toBe(0);
  });

  it("a non-blocking call keeps its run budget; a blocking call returns once the task exits", async () => {
    const f = await fixture();
    f.provider.write("x\n");
    const quick = textOf(await f.taskOutput({ block: true, timeout: 0 }));
    expect(quick).toContain("Status: running");
    f.provider.exit(0);
    const done = textOf(await f.taskOutput({ block: true, timeout: 60_000 }));
    expect(done).toContain("Status: completed, exit code 0");
  });
});

describe("what a background command's writes became on the machine (#1556)", () => {
  /** A device's merge report: a protected path dropped, a conflict, and an entry it must not send. */
  const merge = {
    dropped: ["/work/repo/.git", "relative/.git"],
    droppedCount: 3,
    conflicts: ["/work/notes.txt"],
    conflictCount: 1,
  };
  const dropped =
    '[Not kept on the computer (protected paths): "/work/repo/.git" … and 2 more. They existed only inside the sandbox while the command ran; create them outside the sandbox if they are needed.]';
  const conflict =
    "[Not merged, changed on the computer meanwhile: \"/work/notes.txt\". The computer's version was kept; the command's version of each file is beside it as <name>.capybara-conflict-<random>.]";

  it("the poller logs the report with the finish; the completion notice and TaskOutput show it", async () => {
    const f = await fixture();
    f.provider.write("Initialized empty Git repository\n");
    f.provider.exit(0, merge);
    expect(await poller().pollOnce()).toBe(1);
    const [event] = await f.finishedEvents();
    const payload = event?.payload as EventPayload<"background_task_finished">;
    // validated as a report: the relative entry is dropped, the count stays
    expect(payload.merge).toEqual({
      dropped: ["/work/repo/.git"],
      droppedCount: 3,
      conflicts: ["/work/notes.txt"],
      conflictCount: 1,
    });
    expect(payload.reported).toBe(false);
    const notice = renderBackgroundFinished(payload);
    expect(notice).toContain("completed with exit code 0");
    expect(notice.endsWith(`Full output: ${payload.outputPath}\n${dropped}\n${conflict}`)).toBe(
      true,
    );
    // the notice already told the model: TaskOutput labels the notes as recorded, not new
    const r = textOf(await f.taskOutput({}));
    expect(r).toContain("Status: completed, exit code 0");
    expect(r).toContain("Initialized empty Git repository");
    expect(r.endsWith(`${MERGE_NOTES_RECORDED}\n${dropped}\n${conflict}`)).toBe(true);
  });

  it("TaskOutput that settles the exit itself shows the report; the reported notice stays one line", async () => {
    const f = await fixture();
    f.provider.exit(1, { mergeError: "the overlay is over its size limit; kept in /o/1" });
    const r = textOf(await f.taskOutput({}));
    expect(r).toContain("Status: failed, exit code 1");
    expect(r).toContain(
      "[None of this command's file changes were kept on the computer: \"the overlay is over its size limit; kept in /o/1\". What the command saw inside the sandbox is not the computer's state; check before relying on it.]",
    );
    // reported here first: not labelled as recorded
    expect(r).not.toContain(MERGE_NOTES_RECORDED);
    const [event] = await f.finishedEvents();
    const payload = event?.payload as EventPayload<"background_task_finished">;
    expect(payload).toMatchObject({
      reported: true,
      merge: { mergeError: "the overlay is over its size limit; kept in /o/1" },
    });
    expect(renderBackgroundFinished(payload)).not.toContain("file changes");
  });

  it("TaskStop on a task that had exited shows the report its stop carried", async () => {
    const f = await fixture();
    f.provider.exit(0, merge);
    const r = textOf(await f.taskStop());
    expect(r).toContain("had already finished");
    expect(r.endsWith(`${dropped}\n${conflict}`)).toBe(true);
  });

  it("TaskStop on a task the poller finished labels the notes as recorded", async () => {
    const f = await fixture();
    f.provider.exit(0, merge);
    await poller().pollOnce();
    const r = textOf(await f.taskStop());
    expect(r).toContain("had already finished");
    expect(r.endsWith(`${MERGE_NOTES_RECORDED}\n${dropped}\n${conflict}`)).toBe(true);
  });

  it("a command killed by TaskStop reports what its merge kept", async () => {
    const f = await fixture();
    f.provider.only().stopMerge = merge;
    const r = textOf(await f.taskStop());
    expect(r).toContain("was stopped");
    expect(r.endsWith(`${dropped}\n${conflict}`)).toBe(true);
    const [event] = await f.finishedEvents();
    expect(event?.payload).toMatchObject({
      status: "stopped",
      reported: true,
      merge: { dropped: ["/work/repo/.git"], droppedCount: 3 },
    });
  });

  it("a provider's out-of-bound count is clipped before it is logged", async () => {
    const f = await fixture();
    f.provider.exit(0, { dropped: ["/work/.git"], droppedCount: 2 ** 53 - 1 });
    expect(await poller().pollOnce()).toBe(1);
    const [event] = await f.finishedEvents();
    const payload = event?.payload as EventPayload<"background_task_finished">;
    expect(payload.merge).toEqual({ dropped: ["/work/.git"], droppedCount: EXEC_MERGE_COUNT_MAX });
    expect(renderBackgroundFinished(payload)).toContain(
      '"/work/.git" … and more than 100000 more.',
    );
  });

  it("an exit without a report logs no merge and adds no note", async () => {
    const f = await fixture();
    f.provider.exit(0, { dropped: [], mergeError: "" });
    await poller().pollOnce();
    const [event] = await f.finishedEvents();
    expect(event?.payload).not.toHaveProperty("merge");
    expect(textOf(await f.taskOutput({}))).not.toContain("on the computer");
  });
});

describe("TaskStop and the stopper on managed tasks", () => {
  it("stops by exact issued tag, reports the last 20 lines once", async () => {
    const f = await fixture();
    f.provider.write(`${Array.from({ length: 40 }, (_, i) => `out ${i}`).join("\n")}\n`);
    const r = textOf(await f.taskStop());
    expect(r).toContain("was stopped");
    expect(r).toContain("out 39");
    expect(r).not.toContain("out 19\n");
    expect(f.provider.calls.stop).toEqual([f.provider.only().ref.tag]);
    expect(f.provider.calls.forbidden).toEqual([]);
    const row = await f.taskRow();
    expect(row).toMatchObject({ status: "stopped", launch_state: "terminal" });
    const [event] = await f.finishedEvents();
    const payload = event?.payload as { reported: boolean; lastLines: string; status: string };
    expect(payload).toMatchObject({ reported: true, status: "stopped" });
    expect(payload.lastLines.split("\n").filter((l) => l !== "")).toHaveLength(20);
    expect((await f.intent()).state).toBe("completed");
  });

  it("an already-exited task is reported as finished with its exit, not as stopped", async () => {
    const f = await fixture();
    f.provider.exit(0);
    const r = textOf(await f.taskStop());
    expect(r).toContain("had already finished");
    expect(r).toContain("Status: completed, exit code 0");
    expect((await f.taskRow()).status).toBe("completed");
  });

  it("a pending cancellation writes no stopped event; it finishes once the exact stop settles", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    const r = textOf(await f.taskStop());
    expect(r).toMatch(/stop requested/);
    const row = await f.taskRow();
    expect(row).toMatchObject({
      status: "running",
      launch_state: "cancel-pending",
      cancel_requested_by: "tool",
      stopping_at: null,
    });
    expect(await f.finishedEvents()).toHaveLength(0);
    // the device applies it: the poller's exact stop settles the task, exactly once
    f.provider.only().stopAs = "stopped";
    expect(await poller().pollOnce()).toBe(1);
    expect(await poller().pollOnce()).toBe(0);
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
    expect(await f.finishedEvents()).toHaveLength(1);
  });

  it("a person's pending stop never wakes the conversation when it settles later", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    const res = await f.req({
      method: "POST",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/stop`,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { task: { status: string; stopping: boolean } }).task).toMatchObject({
      status: "running",
      stopping: true,
    });
    f.provider.only().stopAs = "stopped";
    await poller().pollOnce();
    const [event] = await f.finishedEvents();
    expect((event?.payload as { stoppedBy?: string } | undefined)?.stoppedBy).toBe("person");
    expect(ensureRuns(f.conversationId)).toHaveLength(0);
  });

  it("a stop without durable proof remains owed even after supervision is lost", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "lost";
    await f.taskStop();
    expect(await f.taskRow()).toMatchObject({ status: "running", launch_state: "cancel-pending" });
    expect((await f.intent()).revoke_acknowledged).toBe(false);
    expect(await f.finishedEvents()).toHaveLength(0);
  });

  it("a revocation's cancel-pending task with a ref reaches a terminal state through the exact stop", async () => {
    const f = await fixture();
    await withOrgScope(f.orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        const ceiling = k.app.get(PermissionCeilingWrites);
        const subject = { orgId: f.orgId, deviceId: f.deviceId };
        await ceiling.lock(subject, "device");
        await ceiling.publishLocked(subject, "device");
      }),
    );
    expect((await f.taskRow()).launch_state).toBe("cancel-pending");
    expect(await poller().pollOnce()).toBe(1);
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
    expect(f.provider.calls.stop).toEqual([f.provider.only().ref.tag]);
    expect((await f.intent()).revoke_acknowledged).toBe(true);
    // a revocation's stop is told to the model: the durable wake is owed
    expect(ensureRuns(f.conversationId)).toHaveLength(1);
  });

  it("does not send a stop through another enrollment on the same generation", async () => {
    const f = await fixture();
    await f.db
      .updateTable("sandbox_operation_intents")
      .set({ instance_machine_id: randomUUID() })
      .where("org_id", "=", f.orgId)
      .where("operation_id", "=", f.operationId)
      .execute();
    await f.taskStop();
    expect(f.provider.calls.stop).toEqual([]);
    expect(await f.taskRow()).toMatchObject({ status: "running", launch_state: "cancel-pending" });
    expect((await f.intent()).revoke_acknowledged).toBe(false);
  });

  it("a stop claimed before the ref settles through the acknowledged cancellation", async () => {
    const f = await managedTaskFixture({
      kernels: [k],
      raw,
      login: "owner",
      password: PW,
      accountId: owner.id,
      launch: false,
    });
    const store = k.app.get(BackgroundTaskStore);
    const entered = barrier();
    const release = barrier();
    f.provider.state.afterStart = async () => {
      entered.resolve();
      await release.promise;
    };
    const { runInBackgroundManaged } = await import("../../src/tools/builtins/sandbox/bash.js");
    const launch = withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    ).then(
      () => "ok",
      (e: unknown) => String(e),
    );
    await Promise.race([
      entered.promise,
      launch.then((result) => {
        throw new Error(`Launch ended before dispatch: ${result}`);
      }),
    ]);
    const row = await f.taskRow();
    const stopped = await withOrgScope(f.orgId, async () =>
      k.app.get(BackgroundTaskStopper).stop(await getTask(store, row.id), "tool"),
    );
    expect(stopped.status).toBe("running");
    release.resolve();
    expect(await launch).toMatch(/is being stopped|cancellation is in progress/);
    expect(await f.taskRow()).toMatchObject({
      launch_state: "cancel-pending",
      cancel_requested_by: "tool",
      stopping_at: null,
    });
    const job = new SandboxOperationReconcileJob(
      k.app.get(SandboxOperationIntents),
      k.app.get(DeviceProviders),
      store,
      k.app.get(BackgroundTaskStopper),
      k.app.get(SandboxLeases),
    );
    await withOrgScope(f.orgId, () => job.revoke(f.operationId));
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  });
});

describe("a stop the device cannot take now is durable intent", () => {
  /** A machine that is connected but never answers: only the attempt's limit ends the wait. */
  const silent = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const stopUrl = (f: Awaited<ReturnType<typeof fixture>>) =>
    `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/stop`;
  const listed = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const res = await f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks`,
    });
    return (res.json() as { tasks: Record<string, unknown>[] }).tasks[0];
  };

  it("TaskStop on an offline machine returns at once with the stop recorded; the poller delivers it", async () => {
    const f = await fixture();
    f.provider.state.beforeStop = async () => {
      throw new DeviceOfflineError(f.deviceId);
    };
    const r = textOf(await f.taskStop());
    expect(r).toMatch(/stop requested: the device did not confirm it \(Device .* is offline/);
    expect(r).toMatch(/attempted again automatically/);
    expect(await f.taskRow()).toMatchObject({
      status: "running",
      launch_state: "cancel-pending",
      cancel_requested_by: "tool",
      cancel_failure: "unreachable",
      stopping_at: null,
    });
    expect(await listed(f)).toMatchObject({
      stopping: true,
      stopWaiting: true,
      stopFailure: "unreachable",
    });
    expect(await f.finishedEvents()).toHaveLength(0);
    // still offline: the owed stop stays owed, nothing finishes
    expect(await poller().pollOnce()).toBe(0);
    expect((await f.taskRow()).launch_state).toBe("cancel-pending");
    // the machine is back: the exact stop is delivered and settles the task once
    f.provider.state.beforeStop = undefined;
    expect(await poller().pollOnce()).toBe(1);
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
    expect(await f.finishedEvents()).toHaveLength(1);
  });

  it("a person's stop is recorded before the device is asked", async () => {
    const f = await fixture();
    let during: Record<string, unknown> | undefined;
    f.provider.state.beforeStop = async () => {
      during = await f.taskRow();
      throw new DeviceOfflineError(f.deviceId);
    };
    const res = await f.req({ method: "POST", url: stopUrl(f) });
    expect(res.statusCode).toBe(200);
    // the intent was durable before the provider call: owed, the asker kept, claimed by this stop
    expect(during).toMatchObject({
      status: "running",
      launch_state: "cancel-pending",
      cancel_requested_by: "person",
    });
    expect(during?.stopping_at).not.toBeNull();
    expect((res.json() as { task: Record<string, unknown> }).task).toMatchObject({
      status: "running",
      stopping: true,
      stopWaiting: true,
      stopFailure: "unreachable",
    });
    // the device answers again: the person's stop settles without waking the conversation
    f.provider.state.beforeStop = undefined;
    expect(await poller().pollOnce()).toBe(1);
    const [event] = await f.finishedEvents();
    expect(event?.payload).toMatchObject({ status: "stopped", stoppedBy: "person" });
    expect(ensureRuns(f.conversationId)).toHaveLength(0);
  });

  it("a person's stop on a machine that never answers returns within the attempt limit", async () => {
    const f = await fixture();
    stopAttemptMs = 200;
    f.provider.state.beforeStop = silent;
    const res = await f.req({ method: "POST", url: stopUrl(f) });
    expect(res.statusCode).toBe(200);
    // whether the limit ran out before or inside the provider call, the stop is owed and unreachable
    expect((res.json() as { task: Record<string, unknown> }).task).toMatchObject({
      status: "running",
      stopping: true,
      stopWaiting: true,
      stopFailure: "unreachable",
    });
    expect(await f.taskRow()).toMatchObject({ launch_state: "cancel-pending", stopping_at: null });
  });

  it("a device whose stop fails is told as a failure with its cause, not as offline", async () => {
    const f = await fixture();
    f.provider.state.beforeStop = async () => {
      throw new Error("Managed background tasks are unavailable on this device");
    };
    const r = textOf(await f.taskStop());
    expect(r).toMatch(
      /the device's stop failed \(Managed background tasks are unavailable on this device\)/,
    );
    expect(r).not.toMatch(/offline/);
    expect(await f.taskRow()).toMatchObject({
      launch_state: "cancel-pending",
      cancel_failure: "failed",
      cancel_failure_detail: "Managed background tasks are unavailable on this device",
    });
    expect(await listed(f)).toMatchObject({ stopWaiting: true, stopFailure: "failed" });
  });

  it("an owed stop whose device does not answer never holds the poll past the attempt limit", async () => {
    const f = await fixture();
    stopAttemptMs = 200;
    f.provider.state.beforeStop = async () => {
      throw new DeviceOfflineError(f.deviceId);
    };
    await f.taskStop();
    f.provider.state.beforeStop = silent;
    expect(await poller().pollOnce()).toBe(0);
    expect(await f.taskRow()).toMatchObject({
      status: "running",
      launch_state: "cancel-pending",
      cancel_failure: "unreachable",
      stopping_at: null,
    });
  });

  it("a stop whose replica died after recording it is delivered once its claim expires", async () => {
    const f = await fixture();
    const store = k.app.get(BackgroundTaskStore);
    // the dead replica's steps: the claim, then the owed intent, then nothing
    expect(await withOrgScope(f.orgId, () => store.claimStop(f.taskId))).toBe(true);
    await withOrgScope(f.orgId, () => store.oweCancel(f.taskId, "person"));
    // a live claim keeps the poller away
    expect(await poller().pollOnce()).toBe(0);
    expect(f.provider.calls.stop).toEqual([]);
    await f.db
      .updateTable("background_tasks")
      .set({ stopping_at: sql<Date>`now() - interval '6 minutes'` })
      .where("id", "=", f.taskId)
      .execute();
    expect(await listed(f)).toMatchObject({ stopWaiting: true, stopFailure: null });
    expect(await poller().pollOnce()).toBe(1);
    const [event] = await f.finishedEvents();
    expect(event?.payload).toMatchObject({ status: "stopped", stoppedBy: "person" });
  });

  it("a caller that gives up mid-attempt leaves the stop owed without a device failure", async () => {
    const f = await fixture();
    const ac = new AbortController();
    f.provider.state.beforeStop = async (signal) => {
      ac.abort(new Error("the run was aborted"));
      await silent(signal);
    };
    const store = k.app.get(BackgroundTaskStore);
    const after = await withOrgScope(f.orgId, async () =>
      k.app.get(BackgroundTaskStopper).stop(await getTask(store, f.taskId), "tool", ac.signal),
    );
    expect(after).toMatchObject({
      status: "running",
      launchState: "cancel-pending",
      cancelRequestedBy: "tool",
      cancelFailure: null,
      stoppingAt: null,
    });
  });

  it("a task that exits on its own while its stop is owed keeps its natural end", async () => {
    const f = await fixture();
    f.provider.state.beforeStop = async () => {
      throw new DeviceOfflineError(f.deviceId);
    };
    await f.taskStop();
    f.provider.state.beforeStop = undefined;
    f.provider.exit(0);
    expect(await poller().pollOnce()).toBe(1);
    expect(await f.taskRow()).toMatchObject({ status: "completed", exit_code: 0 });
  });

  it("a person's stop that loses the claim to another attempt still records the person", async () => {
    const f = await fixture();
    const store = k.app.get(BackgroundTaskStore);
    // another attempt (a poller's revocation delivery) holds the claim
    expect(await withOrgScope(f.orgId, () => store.claimStop(f.taskId))).toBe(true);
    const res = await f.req({ method: "POST", url: stopUrl(f) });
    expect((res.json() as { task: Record<string, unknown> }).task).toMatchObject({
      status: "running",
      stopping: true,
    });
    expect(await f.taskRow()).toMatchObject({ cancel_requested_by: "person" });
    // that attempt did not settle and released its claim; the poller settles the stop later
    await withOrgScope(f.orgId, () => store.requestCancel(f.taskId, null, true, null));
    expect(await poller().pollOnce()).toBe(1);
    const [event] = await f.finishedEvents();
    expect(event?.payload).toMatchObject({ status: "stopped", stoppedBy: "person" });
    expect(ensureRuns(f.conversationId)).toHaveLength(0);
  });
});

async function getTask(store: BackgroundTaskStore, id: string) {
  const t = await store.get(id);
  if (!t) throw new Error("no task");
  return t;
}

describe("the poller on managed tasks", () => {
  it("finishes an exited task once with its last lines and owes the durable wake", async () => {
    const f = await fixture();
    f.provider.write(`${Array.from({ length: 30 }, (_, i) => `p${i}`).join("\n")}\n`);
    f.provider.exit(0);
    expect(await poller().pollOnce()).toBe(1);
    expect(await poller().pollOnce()).toBe(0);
    const events = await f.finishedEvents();
    expect(events).toHaveLength(1);
    const payload = events[0]?.payload as { reported: boolean; lastLines: string };
    expect(payload.reported).toBe(false);
    expect(payload.lastLines).toContain("p29");
    expect(payload.lastLines).not.toContain("p9\n");
    expect(ensureRuns(f.conversationId)).toHaveLength(1);
    expect(f.provider.calls.forbidden).toEqual([]);
    // a settled record is pruned normally
    await f.db
      .updateTable("background_tasks")
      .set({ finished_at: new Date(Date.now() - 400 * 86_400_000) })
      .where("id", "=", f.taskId)
      .execute();
    expect(await k.app.get(BackgroundTaskStore).pruneFinished(new Date())).toBe(1);
  });

  it("leaves a task of an unavailable device provider alone", async () => {
    const f = await fixture();
    f.provider.exit(0);
    await f.db
      .updateTable("devices")
      .set({ provider: "@not-loaded" })
      .where("id", "=", f.deviceId)
      .execute();
    expect(await poller().pollOnce()).toBe(0);
    expect((await f.taskRow()).status).toBe("running");
    expect(f.provider.calls.status).toBe(0);
  });
});

describe("HTTP output of managed tasks", () => {
  it("returns the requested suffix ending at the probed total, with no 20-line cap", async () => {
    const f = await fixture();
    const body = `${Array.from({ length: 2000 }, (_, i) => `row ${i} ${"€".repeat(i % 3)}`).join("\n")}\n`;
    const bytes = Buffer.from(body, "utf8");
    f.provider.write(new Uint8Array(bytes));
    f.provider.state.capacity = 1000;
    let reads = 0;
    f.provider.state.beforeRead = async () => {
      if (++reads === 2) f.provider.write("GROWN AFTER THE PROBE\n");
    };
    const res = await f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output?tail=5000`,
    });
    expect(res.statusCode).toBe(200);
    const out = res.json() as { text: string; truncated: boolean; source: string };
    expect(out.source).toBe("live");
    expect(out.truncated).toBe(true);
    const grown = Buffer.concat([bytes, Buffer.from("GROWN AFTER THE PROBE\n")]);
    const expected = grown.subarray(grown.length - 5000).toString("utf8");
    expect(expected.endsWith(out.text)).toBe(true);
    expect(expected.length - out.text.length).toBeLessThanOrEqual(1);
    expect(out.text).toContain("GROWN");
    expect(out.text.split("\n").length).toBeGreaterThan(20);
    // the HTTP read never moves the model's cursor
    expect(Number((await f.taskRow()).read_offset)).toBe(0);
  });

  it("an ancestor conversation reads a sub-agent's task; another org cannot", async () => {
    const f = await fixture();
    f.provider.write("child output\n");
    const childId = randomUUID();
    await f.db
      .insertInto("conversations")
      .values({
        id: childId,
        org_id: f.orgId,
        account_id: owner.id,
        agent_id: f.agentId,
        kind: "subagent",
        parent_conversation_id: f.conversationId,
      } as never)
      .execute();
    await f.db
      .updateTable("background_tasks")
      .set({ conversation_id: childId })
      .where("id", "=", f.taskId)
      .execute();
    const url = (org: string) =>
      `/api/v1/orgs/${org}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output`;
    const ok = await f.req({ method: "GET", url: url(f.orgId) });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { text: string }).text).toBe("child output\n");
    const other = await f.req({ method: "POST", url: "/api/v1/orgs", payload: { name: "Other" } });
    const otherOrg = (other.json() as { org: { id: string } }).org.id;
    expect((await f.req({ method: "GET", url: url(otherOrg) })).statusCode).toBe(404);
  });

  it("returns HTTP 409 when the provider expired output before a finish event", async () => {
    const f = await fixture();
    f.provider.write("expired\n");
    f.provider.exit(0);
    f.provider.only().retained = "expired";
    const res = await f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: {
        code: "background_task.output_unavailable",
        details: [{ reason: "output_missing", provider: "@managed-consumer-test" }],
      },
    });
  });

  it("a finished task whose output is lost falls back to its labelled finish summary", async () => {
    const f = await fixture();
    f.provider.write("x\nlast words\n");
    f.provider.exit(1);
    await poller().pollOnce();
    f.provider.only().retained = "lost";
    const res = await f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      source: "event",
      truncated: true,
      unavailable: { reason: "output_missing", provider: "@managed-consumer-test" },
    });
    expect((res.json() as { text: string }).text).toContain("last words");
  });

  it("an unavailable device provider is reported, never read", async () => {
    const f = await fixture();
    await f.db
      .updateTable("devices")
      .set({ provider: "@not-loaded" })
      .where("id", "=", f.deviceId)
      .execute();
    const res = await f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output`,
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.json())).toContain("unavailable");
  });
});

describe("tool and HTTP surfaces stay the same for managed tasks", () => {
  it("the task tools' input schemas and the HTTP view fields are unchanged", async () => {
    const f = await fixture();
    const deps = f.depsOf(k);
    expect(taskOutputTool(deps).spec.inputSchema).toEqual({
      type: "object",
      properties: {
        task_id: {
          type: "string",
          minLength: 1,
          description: "The id of the background task (bt_...) that Bash returned.",
        },
        block: {
          type: "boolean",
          description: "Whether to wait for the task to finish. Default true.",
        },
        timeout: {
          type: "number",
          minimum: 0,
          maximum: 600_000,
          description:
            "Milliseconds to wait at most when block is true. Default 30000, at most 600000; never past the run's own time limit.",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    });
    expect(taskStopTool(deps).spec.inputSchema).toMatchObject({
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    });
    const list = await f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks`,
    });
    const [view] = (list.json() as { tasks: Record<string, unknown>[] }).tasks;
    expect(Object.keys(view ?? {}).sort()).toEqual(
      [
        "command",
        "conversationId",
        "description",
        "exitCode",
        "finishedAt",
        "id",
        "lostReason",
        "startedAt",
        "starting",
        "status",
        "stopping",
        // the stop is recorded and waits for the device, and why its last attempt did not settle
        "stopFailure",
        "stopWaiting",
        "subagentId",
        // the person whose run started it, for the web (account profile); no tool returns it
        "trigger",
      ].sort(),
    );
    // an acknowledged managed task is running, not "starting", for the model and the API
    expect(view).toMatchObject({
      status: "running",
      stopping: false,
      stopWaiting: false,
      stopFailure: null,
      starting: false,
    });
    const listed = textOf(
      await withOrgScope(f.orgId, async () => taskListTool(deps).run({}, await f.ctxFor())),
    );
    expect(listed).toContain("running for");
  });
});

describe("a retried Bash call of a finished managed task", () => {
  it("reports the start it made, not a refusal, and starts nothing again", async () => {
    const f = await fixture();
    f.provider.exit(0);
    await poller().pollOnce();
    expect(await f.taskRow()).toMatchObject({ status: "completed", launch_state: "terminal" });
    await f.db
      .updateTable("runs")
      .set({ execution_id: randomUUID() })
      .where("id", "=", f.runId)
      .execute();
    const { runInBackgroundManaged } = await import("../../src/tools/builtins/sandbox/bash.js");
    const r = await withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    );
    expect(textOf(r)).toContain(f.taskId);
    expect(textOf(r)).toContain("Output:");
    expect(f.provider.calls.start).toBe(1);
  });
});

describe("fix round 1", () => {
  it("I1: a pending cancellation the device applied later finishes stopped through TaskOutput", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    expect(textOf(await f.taskStop())).toMatch(/stop requested/);
    f.provider.applyPendingCancel();
    const r = textOf(await f.taskOutput({ block: true, timeout: 60_000 }));
    expect(r).toContain("Status: stopped");
    const [event] = await f.finishedEvents();
    expect((event?.payload as { status: string } | undefined)?.status).toBe("stopped");
    expect(await f.taskRow()).toMatchObject({ status: "stopped", exit_code: null });
  });

  it("I1: a person's pending stop settled by a TaskOutput read keeps the person's no-wake rule", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    await f.req({
      method: "POST",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/stop`,
    });
    f.provider.applyPendingCancel();
    await f.taskOutput({});
    const [event] = await f.finishedEvents();
    expect(event?.payload).toMatchObject({ status: "stopped", stoppedBy: "person" });
    expect(ensureRuns(f.conversationId)).toHaveLength(0);
  });

  it("M2: an owed cancellation on a destroyed instance settles lost and frees its slot", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    await f.taskStop();
    await f.db
      .updateTable("device_instances")
      .set({ status: "destroyed" })
      .where("device_id", "=", f.deviceId)
      .execute();
    await poller().pollOnce();
    expect(await f.taskRow()).toMatchObject({
      status: "lost",
      lost_reason: "sandbox_gone",
      launch_state: "cancel-pending",
    });
    expect(
      await withOrgScope(f.orgId, () =>
        k.app.get(BackgroundTaskStore).countRunning(f.conversationId),
      ),
    ).toBe(0);
    expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: false });
  });

  it("M2: an owed cancellation on a suspended instance stays owed", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    await f.taskStop();
    await f.db
      .updateTable("device_instances")
      .set({ status: "suspended" })
      .where("device_id", "=", f.deviceId)
      .execute();
    await poller().pollOnce();
    expect(await f.taskRow()).toMatchObject({ status: "running", launch_state: "cancel-pending" });
  });

  it("M3: an unavailable tail is labelled unavailable, never as no output", async () => {
    const f = await fixture();
    f.provider.write("something\n");
    f.provider.only().retained = "lost";
    const r = textOf(await f.taskStop());
    expect(r).toContain("was stopped");
    expect(r).toContain("Last lines unavailable");
    expect(r).not.toContain("[No output.]");
    const [event] = await f.finishedEvents();
    expect((event?.payload as { lastLines: string } | undefined)?.lastLines).toContain(
      "unavailable",
    );
  });

  it("M4: typed refusals of an HTTP read are 409s, and a finished task falls back to its event", async () => {
    const f = await fixture();
    f.provider.write("kept\n");
    const url = `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output`;
    // the instance's handle no longer names the task's recorded instance
    await f.db
      .updateTable("device_instances")
      .set({ handle: JSON.stringify({ id: "another-handle", roots: { workspace: "/work" } }) })
      .where("device_id", "=", f.deviceId)
      .execute();
    const denied = await f.req({ method: "GET", url });
    expect(denied.statusCode).toBe(409);
    // the kernel's own instance check is a failed read, not a lost right to the device
    expect(JSON.stringify(denied.json())).toContain('"reason":"read_failed"');
    await f.db
      .updateTable("device_instances")
      .set({ handle: JSON.stringify({ id: f.deviceId, roots: { workspace: "/work" } }) })
      .where("device_id", "=", f.deviceId)
      .execute();
    f.provider.exit(0);
    await poller().pollOnce();
    f.provider.state.beforeRead = async () => {
      throw new DeviceProtocolError("Invalid background tail response");
    };
    const res = await f.req({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      source: "event",
      text: expect.stringContaining("kept"),
      unavailable: { reason: "read_failed" },
    });
  });

  it("M5: a tail failure after a successful stop keeps the stopped outcome", async () => {
    const f = await fixture();
    f.provider.state.failTail = true;
    const r = textOf(await f.taskStop());
    expect(r).toContain("was stopped");
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
    expect(f.provider.calls.stop).toHaveLength(1);
  });

  it("M7: one task's failing status does not hold back the other tasks of its instance", async () => {
    const f = await fixture();
    const second = await f.launchAnother();
    const [first, other] = [...f.provider.executions.values()];
    if (!first || !other) throw new Error("two launches expected");
    f.provider.state.statusFailsFor.add(first.ref.tag);
    other.status = { state: "exited", exitCode: 0 };
    expect(await poller().pollOnce()).toBe(1);
    expect(
      (await withOrgScope(f.orgId, () => k.app.get(BackgroundTaskStore).get(second)))?.status,
    ).toBe("completed");
    expect((await f.taskRow()).status).toBe("running");
  });

  it("M10: a retry of an acknowledged task stopped later says it is being stopped", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    await f.taskStop();
    await f.db
      .updateTable("runs")
      .set({ execution_id: randomUUID() })
      .where("id", "=", f.runId)
      .execute();
    const { runInBackgroundManaged } = await import("../../src/tools/builtins/sandbox/bash.js");
    const r = await withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    ).then(
      () => "ok",
      (e: unknown) => String(e),
    );
    expect(r).toMatch(/is being stopped/);
    expect(r).not.toMatch(/while it was starting;/);
    expect(f.provider.calls.start).toBe(1);
  });
});

/**
 * Inserts `n` owed cancellations (running, `cancel-pending`, with a well-formed exact ref of their
 * own) on `deviceId`, started before the fixture's task, so they sort ahead of it.
 */
async function owedClones(
  f: Awaited<ReturnType<typeof fixture>>,
  n: number,
  deviceId: string,
  from = 0,
): Promise<string[]> {
  const base = await f.taskRow();
  const conversationId = deviceId === f.deviceId ? f.conversationId : randomUUID();
  if (deviceId !== f.deviceId)
    await f.db
      .insertInto("conversations")
      .values({
        id: conversationId,
        account_id: owner.id,
        agent_id: f.agentId,
        org_id: f.orgId,
        device_policy: "selected",
        device_id: deviceId,
        source: "web",
      })
      .execute();
  const ids: string[] = [];
  for (let i = from; i < from + n; i++) {
    const id = `bt_cl${"abcdefghijklmnop"[i]}aaa`;
    const operationId = `${"c".repeat(60)}${String(i).padStart(4, "0")}`;
    const ref = {
      instanceId: base.instance_id,
      startedAt: new Date().toISOString(),
      tag: deviceExecTag(Date.now(), randomUUID()),
    };
    const { id: _id, operation_id: _op, call_id: _call, execution_ref: _ref, ...rest } = base;
    await f.db
      .insertInto("background_tasks")
      .values({
        ...(rest as never as Record<string, never>),
        id,
        operation_id: operationId,
        task_tag: ref.tag,
        call_id: `clone-call-${i}`,
        conversation_id: conversationId,
        sandbox_conversation_id: conversationId,
        device_id: deviceId,
        launch_state: "cancel-pending",
        execution_ref: JSON.stringify(ref),
        network_authority:
          base.network_authority === null ? null : JSON.stringify(base.network_authority),
        started_at: new Date(base.started_at.getTime() - 60_000 - i),
        stopping_at: null,
      } as never)
      .execute();
    await sql`insert into capybara.sandbox_operation_intents
        (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,tag,rules,epochs,
         provider,provider_version,instance_id,instance_created_at,deadline,retain_until,state,
         execution_id,instance_handle,instance_machine_id,execution_ref)
      select ${operationId},org_id,account_id,${deviceId},ordinal,method,input_hash,${ref.tag},rules,epochs,
         provider,provider_version,instance_id,instance_created_at,deadline,retain_until,state,
         execution_id,instance_handle,(select id from capybara.device_machines
           where org_id=${f.orgId} and device_id=${deviceId} and revoked_at is null),
         ${JSON.stringify(ref)}::jsonb
      from capybara.sandbox_operation_intents where org_id=${f.orgId} and operation_id=${f.operationId}`.execute(
      f.db,
    );
    ids.push(id);
  }
  return ids;
}

describe("owed stops of different devices are delivered side by side", () => {
  it("a silent device's stop never delays another device's in the same tick, and gets one attempt", async () => {
    const f = await fixture();
    stopAttemptMs = 2000;
    // a second running device served by the same provider (its handle names the same instance)
    const other = randomUUID();
    await f.db
      .insertInto("devices")
      .values({
        id: other,
        org_id: f.orgId,
        owner_kind: "personal",
        owner_account_id: owner.id,
        provider: "@managed-consumer-test",
        name: "Other",
      })
      .execute();
    await f.db
      .insertInto("device_instances")
      .values({
        device_id: other,
        org_id: f.orgId,
        provider: "@managed-consumer-test",
        status: "running",
        handle: JSON.stringify({ id: f.deviceId, roots: { workspace: "/work" } }),
        created_at: new Date(MANAGED_GENERATION),
        fs_status: "ready",
        had_instance: true,
      })
      .execute();
    await f.db
      .insertInto("device_machines")
      .values({
        org_id: f.orgId,
        device_id: other,
        account_id: owner.id,
        credential_hash: randomUUID(),
        name: "Other",
        os: "darwin",
        arch: "arm64",
      })
      .execute();
    // owed: one stop on the silent device (before the fixture's own task, also owed there) and
    // one on the other device, each an execution the provider owns
    // the silent device's stop comes first in the owed order (older), so a one-by-one delivery
    // would hold the other device's behind it
    const [otherId] = await owedClones(f, 1, other, 0);
    const [silentId] = await owedClones(f, 1, f.deviceId, 1);
    for (const id of [silentId, otherId]) {
      const row = await f.db
        .selectFrom("background_tasks")
        .select("execution_ref")
        .where("id", "=", id as string)
        .executeTakeFirstOrThrow();
      const ref = (
        typeof row.execution_ref === "string" ? JSON.parse(row.execution_ref) : row.execution_ref
      ) as BackgroundExecution;
      f.provider.executions.set(ref.tag, {
        ref,
        output: new Uint8Array(),
        status: { state: "running" },
        stopAs: "stopped",
        retained: "ok",
      });
    }
    const store = k.app.get(BackgroundTaskStore);
    expect(await withOrgScope(f.orgId, () => store.claimStop(f.taskId))).toBe(true);
    await withOrgScope(f.orgId, () => store.oweCancel(f.taskId, "tool"));
    await withOrgScope(f.orgId, () => store.requestCancel(f.taskId, "tool", true, null));
    const opOf = async (id: string) =>
      (
        await f.db
          .selectFrom("background_tasks")
          .select("task_tag")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).task_tag;
    const silentOp = await opOf(silentId as string);
    const otherOp = await opOf(otherId as string);
    let otherSettled!: () => void;
    const otherDone = new Promise<void>((r) => {
      otherSettled = r;
    });
    let sawOtherWhileSilent = false;
    const attempted: string[] = [];
    f.provider.state.beforeStop = async (signal, ref) => {
      attempted.push(ref.tag);
      if (ref.tag === otherOp) {
        queueMicrotask(otherSettled);
        return;
      }
      // the silent machine: it sees the other device's stop settle while it still holds its own
      await Promise.race([
        otherDone.then(() => {
          // only while this attempt still waits (a late settle after its abort does not count)
          if (!signal.aborted) sawOtherWhileSilent = true;
        }),
        new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
      ]);
      await new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    expect(await poller().pollOnce()).toBe(1);
    expect(sawOtherWhileSilent).toBe(true);
    const status = async (id: string) =>
      await f.db
        .selectFrom("background_tasks")
        .select(["status", "cancel_failure"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    expect(await status(otherId as string)).toMatchObject({ status: "stopped" });
    expect(await status(silentId as string)).toMatchObject({
      status: "running",
      cancel_failure: "unreachable",
    });
    // the silent device's other owed stop waits for the next tick: one attempt there per tick
    expect(attempted.filter((op) => op === silentOp)).toHaveLength(1);
    expect(await f.taskRow()).toMatchObject({ status: "running", launch_state: "cancel-pending" });
  });
});

describe("fix round 2: owed stops are applied fairly", () => {
  it("owed stops on a suspended instance never hold back one on a running instance", async () => {
    const f = await fixture();
    const parked = randomUUID();
    await f.db
      .insertInto("devices")
      .values({
        id: parked,
        org_id: f.orgId,
        owner_kind: "personal",
        owner_account_id: owner.id,
        provider: "@managed-consumer-test",
        name: "Parked",
      })
      .execute();
    await f.db
      .insertInto("device_instances")
      .values({
        device_id: parked,
        org_id: f.orgId,
        provider: "@managed-consumer-test",
        status: "suspended",
        handle: JSON.stringify({ id: f.deviceId, roots: { workspace: "/work" } }),
        created_at: new Date(MANAGED_GENERATION),
        fs_status: "ready",
        had_instance: true,
      })
      .execute();
    // now() keeps microseconds while the recorded generation is whole milliseconds: 0.7 ms past
    // the generation must still count as the same instance (a rounding cast would miss it).
    await f.db
      .updateTable("device_instances")
      .set({ created_at: sql<Date>`created_at + interval '700 microseconds'` })
      .where("device_id", "=", parked)
      .execute();
    await owedClones(f, 9, parked);
    f.provider.only().stopAs = "cancel-pending";
    await f.taskStop();
    f.provider.only().stopAs = "stopped";
    await poller().pollOnce();
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  });

  it("a stop that keeps failing rotates behind the others instead of holding the head", async () => {
    const f = await fixture();
    // their refs name executions the provider does not own: every stop of them throws
    await owedClones(f, 9, f.deviceId);
    f.provider.only().stopAs = "cancel-pending";
    await f.taskStop();
    f.provider.only().stopAs = "stopped";
    await poller().pollOnce();
    await poller().pollOnce();
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  });
});

/**
 * A background task on a machine that is revoked (#1556: `capybara-device logout`, an admin's
 * sign-out, the device's deletion) ends `lost` with an unknown outcome through the job the
 * revocation owes in its transaction; a machine that is only offline keeps its task running, and
 * a task bound to another machine of the same device is never touched.
 */

/** One managed task on the owner's machine, which has a real credential, and that machine's id. */
async function revokedFixture() {
  const f = await managedTaskFixture({
    kernels: [k],
    raw,
    login: "owner",
    password: PW,
    accountId: owner.id,
  });
  const machineId = f.deviceGrant().machineId;
  const credential = `cap_dev_${randomBytes(32).toString("base64url")}`;
  await f.db
    .updateTable("device_machines")
    .set({ credential_hash: sha256Hex(credential) })
    .where("id", "=", machineId)
    .execute();
  expect((await f.intent()).instance_machine_id).toBe(machineId);
  return { ...f, machineId, credential };
}

/** `capybara-device logout`: the program gives its credential up. */
async function logout(credential: string): Promise<void> {
  const res = await k.http.inject({
    method: "POST",
    url: "/api/v1/device/logout",
    payload: { credential },
    headers: { "x-capybara-csrf": "1" },
  });
  expect({ status: res.statusCode, body: res.body }).toEqual({ status: 204, body: "" });
}

/** The owed job's run, as the maintenance worker does it (in the machine's org scope). */
async function runOwedJob(machineId: string): Promise<number> {
  const owed = added.filter((j) => j.jobId === backgroundMachineRevokedJobId(machineId));
  expect(owed).toHaveLength(1);
  const data = owed[0]?.data as { orgId: string; deviceId: string; machineId: string };
  return withOrgScope(data.orgId, () => k.app.get(BackgroundMachineRevoked).finishTasks(data));
}

const listedTasks = async (f: Awaited<ReturnType<typeof revokedFixture>>) => {
  const res = await f.req({
    method: "GET",
    url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks`,
  });
  return (res.json() as { tasks: { id: string; status: string; lostReason: string | null }[] })
    .tasks;
};

describe("a background task on a revoked machine", () => {
  it("a logout ends it as lost with an unknown outcome; TaskOutput says so", async () => {
    const f = await revokedFixture();
    // the machine stops answering, as on a logout: every read of the device fails
    f.provider.state.offline = true;
    // only offline: the task keeps running, its device may reconnect and report
    await poller().pollOnce();
    expect(await f.taskRow()).toMatchObject({ status: "running" });
    await expect(f.taskOutput({})).rejects.toThrow(/offline/);

    await logout(f.credential);
    // the revocation's transaction owed the job; nothing else ended the task yet
    expect(added.filter((j) => j.name === BACKGROUND_MACHINE_REVOKED_JOB)).toEqual([
      {
        name: BACKGROUND_MACHINE_REVOKED_JOB,
        jobId: backgroundMachineRevokedJobId(f.machineId),
        data: { orgId: f.orgId, deviceId: f.deviceId, machineId: f.machineId },
      },
    ]);
    expect(await runOwedJob(f.machineId)).toBe(1);

    expect(await f.taskRow()).toMatchObject({ status: "lost", lost_reason: "stop_unconfirmed" });
    expect(await listedTasks(f)).toMatchObject([
      { status: "lost", lostReason: "stop_unconfirmed" },
    ]);
    const [event] = await f.finishedEvents();
    const payload = event?.payload as EventPayload<"background_task_finished">;
    expect(payload).toMatchObject({ status: "lost", lostReason: "stop_unconfirmed" });
    expect(renderBackgroundFinished(payload)).toMatch(/lost \(its final state is unknown/);

    const out = await f.taskOutput({});
    expect(out).toMatchObject({ isError: false });
    expect(textOf(out)).toMatch(/^Status: lost \(its final state is unknown/);
    expect(textOf(out)).toContain(
      "[Output unavailable: the machine that ran this task is offline or was signed out, so its output cannot be read.]",
    );

    // a second delivery of the job finds nothing left to end
    expect(await runOwedJob(f.machineId)).toBe(0);
    expect(await f.finishedEvents()).toHaveLength(1);
  });

  it("a task bound to another machine of the same device keeps running", async () => {
    const f = await revokedFixture();
    const otherTask = await f.launchAnother();
    // the other task's start was bound to an earlier enrollment of the device
    const earlier = randomUUID();
    await f.db
      .insertInto("device_machines")
      .values({
        id: earlier,
        org_id: f.orgId,
        device_id: f.deviceId,
        account_id: owner.id,
        credential_hash: randomUUID(),
        name: "Laptop",
        os: "darwin",
        arch: "arm64",
        revoked_at: new Date(Date.now() - 60_000),
      })
      .execute();
    const otherOp = (
      await f.db
        .selectFrom("background_tasks")
        .select("operation_id")
        .where("id", "=", otherTask)
        .executeTakeFirstOrThrow()
    ).operation_id as string;
    await f.db
      .updateTable("sandbox_operation_intents")
      .set({ instance_machine_id: earlier })
      .where("operation_id", "=", otherOp)
      .execute();

    await logout(f.credential);
    expect(await runOwedJob(f.machineId)).toBe(1);
    expect((await f.taskRow()).status).toBe("lost");
    const other = await f.db
      .selectFrom("background_tasks")
      .select("status")
      .where("id", "=", otherTask)
      .executeTakeFirstOrThrow();
    expect(other.status).toBe("running");
  });

  it("the device's deletion owes the same end", async () => {
    const f = await revokedFixture();
    await withOrgScope(f.orgId, () =>
      k.app.get(DialInMachines).revokeActive(f.deviceId, "deleted"),
    );
    expect(await runOwedJob(f.machineId)).toBe(1);
    expect(await f.taskRow()).toMatchObject({ status: "lost", lost_reason: "stop_unconfirmed" });
  });

  it("a re-enrollment that replaces the machine owes the same end", async () => {
    const f = await revokedFixture();
    await withOrgScope(f.orgId, () =>
      k.app.get(DialInMachines).revokeActive(f.deviceId, "replaced", f.machineId),
    );
    expect(await runOwedJob(f.machineId)).toBe(1);
    expect(await f.taskRow()).toMatchObject({ status: "lost", lost_reason: "stop_unconfirmed" });
  });

  it("a task that completes after the job is owed stays completed; the job ends nothing", async () => {
    const f = await revokedFixture();
    await logout(f.credential);
    // the task's exit is recorded before the owed job runs
    const row = await withOrgScope(f.orgId, async () =>
      k.app.get(BackgroundTaskStore).get(f.taskId),
    );
    if (!row) throw new Error("task missing");
    expect(
      await withOrgScope(f.orgId, () =>
        k.app
          .get(BackgroundTaskFinisher)
          .finish(row, { status: "completed", exitCode: 0 }, "done", false),
      ),
    ).toBe(true);
    expect(await runOwedJob(f.machineId)).toBe(0);
    expect(await f.taskRow()).toMatchObject({ status: "completed", exit_code: 0 });
    expect(await f.finishedEvents()).toHaveLength(1);
  });

  it("one task's failing end never leaves the others running; the job fails and its retry ends it", async () => {
    const f = await revokedFixture();
    const second = await f.launchAnother();
    await logout(f.credential);
    const finisher = k.app.get(BackgroundTaskFinisher);
    const finish = finisher.finish.bind(finisher);
    const spy = vi
      .spyOn(finisher, "finish")
      .mockImplementation(async (task, ...rest) =>
        task.id === f.taskId ? Promise.reject(new Error("db hiccup")) : finish(task, ...rest),
      );
    await expect(runOwedJob(f.machineId)).rejects.toThrow(/1 of 2 background tasks/);
    const status = async (id: string) =>
      (
        await f.db
          .selectFrom("background_tasks")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).status;
    expect(await status(second)).toBe("lost");
    expect(await status(f.taskId)).toBe("running");
    spy.mockRestore();
    // the job's retry ends the one left
    expect(await runOwedJob(f.machineId)).toBe(1);
    expect(await status(f.taskId)).toBe("lost");
  });

  it("a revocation with no task running on the machine owes nothing", async () => {
    const f = await revokedFixture();
    f.provider.exit(0);
    await poller().pollOnce();
    expect((await f.taskRow()).status).toBe("completed");
    await logout(f.credential);
    expect(added.filter((j) => j.name === BACKGROUND_MACHINE_REVOKED_JOB)).toEqual([]);
  });
});
