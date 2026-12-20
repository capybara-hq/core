import type { Job } from "bullmq";
import { describe, expect, it } from "vitest";
import { outboxJobOptions } from "../../src/infra/outbox/registry.js";
import {
  deviceDestroyJobId,
  oweDeviceDestroy,
  oweFileReset,
  resetFilesJobId,
  runSandboxDestroyFor,
  runSandboxResetFiles,
  SANDBOX_DESTROY_FOR_JOB,
  SANDBOX_RESET_FILES_JOB,
} from "../../src/sandbox/jobs.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";

/**
 * The one-off sandbox maintenance jobs: the destruction of devices (deleted devices,
 * offboarding) and the reset of a device's files; enqueue and worker side.
 */

const job = (data: unknown) => ({ data }) as Job;

describe("sandbox-destroy-for", () => {
  it("owed: job name, one device per job under its deterministic id, retries on failure", async () => {
    const owed: unknown[] = [];
    await oweDeviceDestroy({ add: async (j) => owed.push(j) > 0 }, "c1", "o1");
    expect(owed).toEqual([
      {
        queue: "cap-kernel-maintenance",
        name: SANDBOX_DESTROY_FOR_JOB,
        jobId: "device-destroy-c1",
        data: { deviceIds: ["c1"] },
        orgId: "o1",
      },
    ]);
    expect(deviceDestroyJobId("c1")).toBe("device-destroy-c1");
    expect(SANDBOX_DESTROY_FOR_JOB).not.toContain(":");
    expect(outboxJobOptions(SANDBOX_DESTROY_FOR_JOB)).toMatchObject({ attempts: 5 });
  });

  it("worker: destroyDevice one by one; a failure is warned and fails the job (the batch is retried) after the others were destroyed", async () => {
    const called: string[] = [];
    const warns: string[] = [];
    const sandbox = {
      destroyDevice: async (id: string) => {
        called.push(id);
        if (id === "bad") throw new Error("provider down");
      },
    } as unknown as SandboxService;
    const log = { warn: (msg: string) => void warns.push(msg) };
    const run = (j: Job) => runSandboxDestroyFor(sandbox, log, j);
    await run(job({ deviceIds: ["a", "b"] }));
    expect(called).toEqual(["a", "b"]);
    await expect(run(job({ deviceIds: ["c", "bad", "d"] }))).rejects.toThrow(/1 of 3/);
    expect(called).toEqual(["a", "b", "c", "bad", "d"]);
    expect(warns).toEqual(["cannot destroy device; will retry"]);
  });
});

describe("sandbox-reset-files", () => {
  it("owes a reset per device for the admitted reset count with the existing retry policy", async () => {
    const owed: unknown[] = [];
    await oweFileReset({ add: async (j) => owed.push(j) > 0 }, "env-1", "o1", 2);
    expect(owed).toEqual([
      {
        queue: "cap-kernel-maintenance",
        name: SANDBOX_RESET_FILES_JOB,
        data: { deviceId: "env-1", expectedResets: 2 },
        jobId: "sandbox-reset-files-env-1",
        orgId: "o1",
      },
    ]);
    expect(outboxJobOptions(SANDBOX_RESET_FILES_JOB)).toMatchObject({
      attempts: 5,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: true,
    });
    expect(resetFilesJobId("env-1")).not.toContain(":");
  });

  it("worker: resets the device's file system; a failure fails the job", async () => {
    const called: string[] = [];
    const sandbox = {
      resetFileSystem: async (id: string) => {
        called.push(id);
        if (id === "bad") throw new Error("lease not obtained");
      },
    } as unknown as SandboxService;
    await runSandboxResetFiles(sandbox, job({ deviceId: "env-1", expectedResets: 2 }));
    expect(called).toEqual(["env-1"]);
    await expect(
      runSandboxResetFiles(sandbox, job({ deviceId: "bad", expectedResets: 0 })),
    ).rejects.toThrow(/lease/);
  });
});
