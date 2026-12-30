import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { ErasureWorkerModule } from "../../src/erasure/worker.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { currentScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { KernelModule } from "../../src/kernel.module.js";
import { createLogger } from "../../src/log.js";
import { logContext } from "../../src/log-context.js";
import { WorkerModule } from "../../src/roles/worker.module.js";
import { MaintenanceModule, MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { SANDBOX_SUSPEND_JOB } from "../../src/sandbox/jobs.js";
import {
  SandboxOperationReconcileJob,
  SandboxStopSweep,
} from "../../src/sandbox/operation-reconcile.job.js";
import { PRIVATE_HOST_REVOKE_JOB } from "../../src/sandbox/private-hosts.js";
import {
  DeviceStopHost,
  ProviderEmergencyStop,
} from "../../src/sandbox/provider-emergency-stop.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { OUTPUT_CLEANUP_JOB } from "../../src/tools/job-ids.js";
import { ToolJobs } from "../../src/tools/jobs.js";
import { deleteExpiredOutputs } from "../../src/tools/outputs.js";
import { truncateTables } from "../helpers/db.js";
import { runConfig, startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";
import { configFrom, kernelDbFor } from "../helpers/tools.js";

/**
 * The kernel maintenance queue (`cap-kernel-maintenance`) and the hourly cleanup of output
 * archives (a `@LockedCron` of `ToolJobs`).
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let probe: Queue;
/**
 * The client the queue above uses. A queue given a client does not close it, so afterAll quits it
 * before Redis stops: an open client without an error listener reports "[ioredis] Unhandled error
 * event" on every reconnect, which can land after Vitest tore the worker down.
 */
const redisClients: Redis[] = [];
const redisClient = (): Redis => {
  const c = new Redis(rd.url);
  redisClients.push(c);
  return c;
};
let seed: Awaited<ReturnType<typeof seedConversation>>;
const log = createLogger("error", { write: () => {} });

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  probe = new Queue(MAINTENANCE_QUEUE_NAME, { connection: redisClient() });
  await probe.obliterate({ force: true });
});
afterAll(async () => {
  await probe?.close();
  await Promise.all(redisClients.splice(0).map((c) => c.quit()));
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs");
  seed = await seedConversation(raw);
});

/** 插入 n 条输出存档，到期时间为 now() + offsetSeconds。 */
async function insertOutputs(n: number, offsetSeconds: number, prefix: string): Promise<void> {
  await sql`INSERT INTO capybara.tool_outputs
      (id, org_id, conversation_id, call_id, size_chars, line_count, content, expires_at)
    SELECT ${prefix} || g, ${seed.orgId}, ${seed.conversationId}, 'c', 1, 1, 'x',
      now() + ${offsetSeconds}::integer * interval '1 second'
    FROM generate_series(1, ${n}) AS g`.execute(raw);
}

async function countOutputs(prefix: string): Promise<number> {
  const r = await sql<{ n: string }>`SELECT count(*)::text AS n FROM capybara.tool_outputs
    WHERE id LIKE ${`${prefix}%`}`.execute(raw);
  return Number(r.rows[0]?.n ?? 0);
}

describe("deleteExpiredOutputs", () => {
  it("分批删除已过期的存档，保留未过期的", async () => {
    await insertOutputs(25, -60, "old-");
    await insertOutputs(3, 3600, "new-");
    expect(await deleteExpiredOutputs(db, 10)).toBe(25);
    expect(await countOutputs("old-")).toBe(0);
    expect(await countOutputs("new-")).toBe(3);
    expect(await deleteExpiredOutputs(db, 10)).toBe(0);
  });
});

describe("output-cleanup", () => {
  it("the maintenance queue and the cleanup job have no `:` in their names", () => {
    expect(MAINTENANCE_QUEUE_NAME).not.toContain(":");
    expect(OUTPUT_CLEANUP_JOB).not.toContain(":");
  });

  it("the @LockedCron job deletes expired archives and keeps the others", async () => {
    await insertOutputs(5, -60, "old-");
    await insertOutputs(2, 3600, "new-");
    const redis = new Redis(rd.url);
    try {
      const jobs = new ToolJobs(
        { scan: async () => 0 },
        kernelDbFor(raw),
        configFrom(() => ({})) as never,
        new LockService(redis, log),
        log,
      );
      await jobs.cleanupOutputs();
      expect(await countOutputs("old-")).toBe(0);
      expect(await countOutputs("new-")).toBe(2);
    } finally {
      redis.disconnect();
    }
  });

  it("registers maintenance providers only on worker replicas", async () => {
    // the maintenance processor's module is imported by the worker role only
    const config = (roles: string[]) =>
      KernelConfigSchema.parse({
        db: { url: pgc.url },
        redis: { url: rd.url },
        masterKey: Buffer.alloc(32, 7).toString("base64"),
        roles,
      });
    const imports = (roles: string[]) =>
      (KernelModule.forRoot(config(roles), { logger: log }).imports ?? []).map(
        (m) => (m as { module?: unknown }).module ?? m,
      );
    expect(imports(["api", "gateway"])).not.toContain(WorkerModule);
    expect(imports(["worker"])).toContain(WorkerModule);
    expect(WorkerModule.forRoot(config(["worker"])).imports).toContain(MaintenanceModule);
    expect(Reflect.getMetadata("exports", ErasureWorkerModule)).toContain(DeviceCleanupAllowance);
    expect(Reflect.getMetadata("providers", ErasureWorkerModule)).toContain(DeviceCleanupAllowance);
    expect(
      (Reflect.getMetadata("providers", MaintenanceModule) as { provide: unknown }[]).map(
        (p) => p.provide ?? p,
      ),
    ).toEqual([
      GrantRepair,
      GrantWorker,
      DeviceStopHost,
      ProviderEmergencyStop,
      SandboxOperationReconcileJob,
      SandboxStopSweep,
      MaintenanceProcessor,
    ]);
  });
});

describe("MaintenanceProcessor (the one consumer)", () => {
  it("dispatches each one-off job by name to its domain, a periodic job's name to its body; an unknown name fails", async () => {
    const calls: unknown[][] = [];
    const warned: unknown[][] = [];
    const conv = seed.conversationId;
    const run = "r1";
    await db
      .insertInto("runs")
      .values({
        id: run,
        conversation_id: conv,
        status: "waiting",
        agent_version: 1,
        trigger_account_id: seed.accountId,
        trigger_seq: 0,
      })
      .execute();
    const wait = { kind: "input", id: "w" };
    await db
      .insertInto("questions")
      .values({
        id: wait.id,
        conversation_id: conv,
        org_id: seed.orgId,
        run_id: run,
        call_id: "c",
        spec: "{}",
        expires_at: new Date(),
      })
      .execute();
    const processor = new MaintenanceProcessor(
      { recheck: async (data) => void calls.push(["permission-recheck", data]) },
      {
        processTimeout: async (job, token) => void calls.push(["wait", job.data, token]),
        childFinished: async (id) => {
          calls.push(["deliver", id]);
          return false;
        },
        stopChildren: async (id, by) => {
          calls.push(["stop-children", id, by]);
          return 0;
        },
        stopDescendantsOfStopped: async (id) => {
          calls.push(["stop-descendants", id]);
          return 0;
        },
        stopTree: async (id, by, opts) => {
          calls.push(["stop-tree", id, by, opts]);
          return 0;
        },
      },
      {
        reconcileNetwork: async (data) =>
          void calls.push(["sandbox-network-apply", data, currentScope()]),
        destroyDevice: async (id) => void calls.push(["sandbox", id]),
        resetFileSystem: async (id) => void calls.push(["reset", id]),
        revokeDeadHolder: async (id, token) =>
          void calls.push(["revoke-holder", id, token, currentScope()]),
      },
      {
        check: async (...a) => {
          calls.push(["drift", ...a]);
          return undefined as never;
        },
      },
      { runSyncJob: async (d) => void calls.push(["directory", d]) },
      {
        stopOrg: async (d) => void calls.push(["stop-org", d]),
        stopTree: async (id, by) => void calls.push(["stop-deleted-tree", id, by]),
      },
      { stopRun: async (d) => void calls.push(["run-stop", d]) },
      {
        ensureRun: async (id) => {
          calls.push(["wake", id]);
          return null;
        },
      },
      {
        fire: async (id) => void calls.push(["automation-fire", id]),
        settle: async (d) => void calls.push(["automation-settle", d]),
      },
      {
        runNow: async (name) => {
          if (name !== "sandbox-suspend-idle") return false;
          calls.push(["periodic", name]);
          return true;
        },
      },
      { error: () => {}, warn: (...a: unknown[]) => void warned.push(a) },
      {
        reconcile: async (id, orgId) => void calls.push(["reconcile", id, orgId, currentScope()]),
        revoke: async (id, attempt, orgId) => void calls.push(["revoke", id, attempt, orgId]),
      },
      {
        deleteBlob: async (d) => void calls.push(["blob-delete", d]),
        deleteStaging: async (d) => void calls.push(["file-staging-delete", d]),
        releaseFile: async (d) => void calls.push(["file-release", d]),
      },
      {
        dispatch: async () => {
          calls.push(["file-library-hash"]);
          return 0;
        },
        runOrgBatch: async (d) => {
          calls.push(["file-library-hash-org", d]);
          return { ran: true, outcomes: {}, next: null };
        },
      },
      { deleteObject: async (d) => void calls.push(["platform-icon-delete", d]) },
      {
        attempt: async (orgId, noticeId, opts) => {
          calls.push(["conversation-notice", orgId, noticeId, opts?.timeoutMs]);
          return "delivered";
        },
      },
      { dispatch: async (d) => void calls.push(["trigger-dispatch", d]) },
      { flush: async (d) => void calls.push(["automation-coalesce", d]) },
      {
        fire: async (d) => {
          calls.push(["idle-compaction", d, currentScope()]);
          return "obsolete";
        },
      },
      kernelDbFor(raw),
      { refresh: async (d) => void calls.push(["loopback-refresh", d]) },
      {
        deliverOwedStops: async (d) => void calls.push(["host-services-stop", d]),
        announceRestartDelivery: async (d) => void calls.push(["device-restart-deliver", d]),
        announceRestartConfirmation: async (d) => void calls.push(["device-restart-confirm", d]),
        announceRestartPreparation: async (d) => void calls.push(["device-restart-prepare", d]),
        announceRestartRecheck: async (d) => void calls.push(["device-restart-recheck", d]),
        announceProviderOff: async (d) => void calls.push(["device-provider-off", d]),
        retryHostIntent: async (d) => void calls.push(["device-host-intent", d, currentScope()]),
      },
      { run: async (workId, jobId) => void calls.push(["retention", workId, jobId]) },
      {
        cloud: { run: async () => void calls.push(["cloud-recovery"]) },
        createReconcile: {
          run: async (data) => {
            calls.push(["create-reconcile", data, currentScope()]);
            return "settled";
          },
        },
        run: async (requestId, jobId) => void calls.push(["data-erasure", requestId, jobId]),
      },
      {
        writeFetchSummaries: async (runId) =>
          void calls.push(["git-fetch-audit", runId, currentScope()]),
      },
      { run: async (data) => void calls.push(["client-kill", data]) },
      {
        deliver: async (d) => void calls.push(["private-host-revoke", d, currentScope()]),
      },
      { deliver: async (d) => void calls.push(["service-network", d, currentScope()]) },
      {
        flushAccessMinute: async (d) =>
          void calls.push(["service-access-minute", d, currentScope()]),
        pruneHistory: async (d) => void calls.push(["service-network-prune", d, currentScope()]),
      },
      {
        process: async (d) => void calls.push(["device-grant", d, currentScope()]),
        lower: async (d) => void calls.push(["device-lower-ceiling", d, currentScope()]),
      },
      {
        finishTasks: async (d) => {
          calls.push(["background-machine-revoked", d, currentScope()]);
          return 0;
        },
      },
      { process: async (d) => void calls.push(["e2b-template-build", d]) },
    );
    const job = (name: string, data: unknown) => ({ name, data, id: `${name}-1` }) as never;
    await processor.process(job("retention-batch", { workId: "row" }));
    await processor.process(job("device-erasure-due", {}));
    const reconcile = { orgId: seed.orgId, allocationId: "01941f29-7c00-4000-8000-000000000007" };
    await processor.process(job("device-create-reconcile", reconcile));
    // a malformed reconcile job does nothing
    await processor.process(job("device-create-reconcile", { orgId: seed.orgId }));
    await processor.process(job("data-erasure", { requestId: "erasure" }));
    await processor.process(job("wait-timeout", wait), "tok");
    await processor.process(job("sandbox-destroy-for", { deviceIds: ["c1"] }));
    await processor.process(job("sandbox-reset-files", { deviceId: "e1", expectedResets: 0 }));
    await processor.process(
      job("sandbox-holder-revoke", { deviceId: "e1", token: "t1", orgId: seed.orgId }),
    );
    await processor.process(
      job("drift-connector", { orgId: "o", connectorId: "k", trigger: "schedule" }),
    );
    await processor.process(job("directory-sync", { orgId: "o" }));
    await processor.process(job("run-stop", { conversationId: conv, runId: run }));
    await processor.process(job("bg-wake", { conversationId: conv }));
    await processor.process(job("stop-tree", { runId: "r1" }));
    await processor.process(job("stop-tree", { conversationId: conv, byAccountId: "a1" }));
    await processor.process(job("deliver-to-parent", { childRunId: run }));
    await processor.process(job("automation-fire", { taskRunId: "tr1" }));
    await processor.process(job("automation-settle", { taskRunId: "tr1", check: 2 }));
    await processor.process(job("blob-delete", { orgId: "o", blobId: "b1" }));
    const staging = { orgId: "o", fileId: "f1", objectKey: "uploads/f1" };
    await processor.process(job("file-staging-delete", staging));
    await processor.process(job("file-release", { orgId: "o", fileId: "f2" }));
    await processor.process(job("file-library-hash", null));
    await processor.process(job("file-library-hash-org", { orgId: "o", after: null }));
    const iconObject = { purpose: "app", objectKey: `platform-icons/app-${"a".repeat(64)}.png` };
    await processor.process(job("platform-icon-delete", iconObject));
    await processor.process(job("device-conversation-notice", { orgId: "o", noticeId: "n1" }));
    await processor.process(job("trigger-dispatch", { orgId: "o", eventId: "e1" }));
    const pair = { orgId: "o", automationId: "a1", subjectKey: "item-0123456789abcdef" };
    await processor.process(job("automation-coalesce", pair));
    const idle = {
      orgId: "stale-owner",
      conversationId: conv,
      runId: run,
      armedSeq: 9,
      cacheCallSeq: 7,
      expiresAt: 1,
    };
    await processor.process(job("idle-compaction", idle));
    const loopback = { orgId: "o", deviceId: "d1", serviceId: "browser.daemon" };
    await processor.process(job("device-loopback-refresh", loopback));
    const hostStop = { orgId: "o", extension: "local-agents" };
    await processor.process(job("device-host-services-stop", hostStop));
    const providerOff = { orgId: "o", provider: "device-local" };
    await processor.process(job("device-provider-off", providerOff));
    const restart = { orgId: "o", snapshotId: "snapshot" };
    const confirm = { ...restart, attempt: "attempt" };
    const delivery = { ...restart, decisionId: "decision" };
    await processor.process(job("device-restart-deliver", delivery));
    await processor.process(job("device-restart-confirm", confirm));
    await processor.process(job("device-restart-prepare", restart));
    await processor.process(job("device-restart-recheck", restart));
    await processor.process(job("git-fetch-audit", { runId: run }));
    const kill = { plugin: "p", version: "1.0.0", sha512: "f".repeat(128), generation: 2 };
    await processor.process(job("client-kill", kill));
    const hostRevoke = { orgId: seed.orgId, deviceId: "d1", hostId: "h1" };
    await processor.process(job(PRIVATE_HOST_REVOKE_JOB, hostRevoke));
    await processor.process(
      job("sandbox-operation-reconcile", { operationId: "command", orgId: seed.orgId }),
    );
    await processor.process(
      job("sandbox-operation-revoke", { operationId: "command", attempt: 8, orgId: seed.orgId }),
    );
    const target = { orgId: seed.orgId, deviceId: "d1" };
    const scopedJobs = [
      ["device-host-intent", { orgId: seed.orgId, intentId: "i1" }],
      ["sandbox-network-apply", { ...target, level: "platform", epoch: 3 }],
      ["service-network", { ...target, generation: "g1" }],
      ["service-access-minute", { ...target, minute: 60000 }],
      ["service-network-prune", target],
      ["device-grant", { ...target, kind: "stop", id: "b1", revision: 2 }],
      ["device-lower-ceiling", { ...target, machineId: "m1", epoch: "test", revision: 2 }],
      ["background-machine-revoked", { ...target, machineId: "m1" }],
    ] as const;
    for (const [name, data] of scopedJobs) await processor.process(job(name, data));
    await processor.process(job("sandbox-suspend-idle", {}));
    // an unknown name fails (BullMQ retries it, a newer replica knows it), never completes unrun
    for (const name of ["no-such-job", "share-object-delete", "file-library-backfill"]) {
      await expect(processor.process(job(name, {}))).rejects.toThrow(
        `unknown maintenance job "${name}"`,
      );
    }
    expect(calls).toEqual([
      ["retention", "row", "retention-batch-1"],
      ["cloud-recovery"],
      ["create-reconcile", reconcile, { kind: "org", orgId: seed.orgId }],
      ["data-erasure", "erasure", "data-erasure-1"],
      ["wait", wait, "tok"],
      ["sandbox", "c1"],
      ["reset", "e1"],
      ["revoke-holder", "e1", "t1", { kind: "org", orgId: seed.orgId }],
      ["drift", "o", "k", "schedule"],
      ["directory", { orgId: "o" }],
      ["run-stop", { conversationId: conv, runId: run }],
      ["wake", conv],
      ["stop-children", "r1", null],
      ["stop-descendants", "r1"],
      ["stop-deleted-tree", conv, "a1"],
      ["deliver", run],
      ["automation-fire", "tr1"],
      ["automation-settle", { taskRunId: "tr1", check: 2 }],
      ["blob-delete", { orgId: "o", blobId: "b1" }],
      ["file-staging-delete", staging],
      ["file-release", { orgId: "o", fileId: "f2" }],
      ["file-library-hash"],
      ["file-library-hash-org", { orgId: "o", after: null }],
      ["platform-icon-delete", iconObject],
      // the prompt attempt runs on a short device budget
      ["conversation-notice", "o", "n1", 5_000],
      ["trigger-dispatch", { orgId: "o", eventId: "e1" }],
      ["automation-coalesce", pair],
      ["idle-compaction", { ...idle, orgId: seed.orgId }, { kind: "org", orgId: seed.orgId }],
      ["loopback-refresh", loopback],
      ["host-services-stop", hostStop],
      ["device-provider-off", providerOff],
      ["device-restart-deliver", delivery],
      ["device-restart-confirm", confirm],
      ["device-restart-prepare", restart],
      ["device-restart-recheck", restart],
      // in the run's org scope, read from the run
      ["git-fetch-audit", run, { kind: "org", orgId: seed.orgId }],
      ["client-kill", kill],
      // in the row's org scope
      ["private-host-revoke", hostRevoke, { kind: "org", orgId: seed.orgId }],
      ["reconcile", "command", seed.orgId, { kind: "org", orgId: seed.orgId }],
      ["revoke", "command", 8, seed.orgId],
      ...scopedJobs.map(([name, data]) => [name, data, { kind: "org", orgId: seed.orgId }]),
      ["periodic", "sandbox-suspend-idle"],
    ]);
    expect(warned).toEqual([]);

    const missingOwners = [
      job("wait-timeout", { kind: "subagents", id: "missing-wait" }),
      job("wait-timeout", { kind: "input", id: "missing-question" }),
      job("ensure-run", { conversationId: "missing-conversation" }),
    ];
    const handled = calls.length;
    for (const missing of missingOwners) await processor.process(missing);
    expect(calls).toHaveLength(handled);
    expect(warned).toEqual([
      [
        "maintenance job owner not found; skipped",
        { name: "wait-timeout", jobId: "wait-timeout-1" },
      ],
      [
        "maintenance job owner not found; skipped",
        { name: "wait-timeout", jobId: "wait-timeout-1" },
      ],
      ["maintenance job owner not found; skipped", { name: "ensure-run", jobId: "ensure-run-1" }],
    ]);
  });
});

describe("jobs on the maintenance worker", () => {
  let k: TestKernel;
  beforeAll(async () => {
    k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api", "worker"] }));
  });
  afterAll(async () => {
    await k?.close();
  });

  it("an identifier-only ensure-run backstop uses the stored conversation owner", async () => {
    const runs = k.app.get(RunQueue);
    const ensure = runs.ensureRun.bind(runs);
    const scopes: ReturnType<typeof currentScope>[] = [];
    const observed = vi.spyOn(runs, "ensureRun").mockImplementation((id, opts) => {
      if (id === seed.conversationId) scopes.push(currentScope());
      return ensure(id, opts);
    });
    try {
      const job = await probe.add("ensure-run", { conversationId: seed.conversationId });
      await waitFor(
        async () => (await probe.getJobState(job.id as string)) === "completed",
        10_000,
        "ensure-run completed",
      );
      expect(scopes).toEqual([{ kind: "org", orgId: seed.orgId }]);
    } finally {
      observed.mockRestore();
    }
  });

  it("dispatches a periodic job's name to its body", async () => {
    const sweeps: (string | undefined)[] = [];
    const interrupted: (string | undefined)[] = [];
    const sandbox = k.app.get(SandboxService) as unknown as {
      suspendIdle: (now: Date) => Promise<number>;
      destroyInterruptedCreates: () => Promise<number>;
    };
    const observed = vi.spyOn(sandbox, "suspendIdle").mockImplementation(async () => {
      sweeps.push(logContext()?.jobId);
      return 0;
    });
    // the every-minute tick also destroys interrupted creates, under the same job
    const destroyed = vi
      .spyOn(sandbox, "destroyInterruptedCreates")
      .mockImplementation(async () => {
        interrupted.push(logContext()?.jobId);
        return 0;
      });
    try {
      const job = await probe.add(SANDBOX_SUSPEND_JOB, {}, { jobId: "suspend-now" });
      await waitFor(
        async () => (await probe.getJobState(job.id as string)) === "completed",
        10_000,
        "maintenance job completed",
      );
      expect(sweeps.filter((id) => id === "suspend-now")).toEqual(["suspend-now"]);
      expect(interrupted.filter((id) => id === "suspend-now")).toEqual(["suspend-now"]);
    } finally {
      observed.mockRestore();
      destroyed.mockRestore();
    }
  });
});
