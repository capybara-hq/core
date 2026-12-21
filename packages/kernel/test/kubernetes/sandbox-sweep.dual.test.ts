import { randomUUID } from "node:crypto";
import {
  type FakeKubernetes,
  startFakeKubernetes,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ExtensionHost } from "../../src/extensions/host.js";
import { KubernetesBackend } from "../../src/extensions/isolated/backends/kubernetes.js";
import { SandboxSweepJob } from "../../src/extensions/sandbox-sweep.job.js";
import { runConfig, startKernelUnscheduled, type TestKernel } from "../helpers/runs.js";
import { clientFor, NS } from "./helpers.js";

let pg: TestContainer, redis: TestContainer, fake: FakeKubernetes;
const kernels: TestKernel[] = [];
const image = `sha256:${"a".repeat(64)}`;
beforeAll(async () => {
  [pg, redis, fake] = await Promise.all([
    startTestPostgres(),
    startTestRedis(),
    startFakeKubernetes(),
  ]);
  fake.setClusterObject("runtimeclasses", {
    metadata: { name: "capybara-gvisor" },
    handler: "runsc",
  });
  for (let i = 0; i < 2; i++) {
    const config = runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["worker"],
        extensions: [],
        extensionHost: {
          isolation: {
            backend: "kubernetes",
            image,
            kubernetes: { podIp: "10.2.3.4", launchWaitMs: 120000 },
          },
        },
      },
    );
    kernels.push(await startKernelUnscheduled(config, ["extension-kubernetes-sweep"]));
  }
});
afterAll(async () => {
  await Promise.all(kernels.map((k) => k.close()));
  await Promise.all([pg?.stop(), redis?.stop(), fake?.close()]);
});
it("sweeps the disconnected replica's pending pod once while its peer renews", async () => {
  const pending: Promise<unknown>[] = [];
  const abort = new AbortController();
  const clients = await Promise.all(kernels.map(() => clientFor(fake)));
  const updates = clients.map((c) => vi.spyOn(c.leases, "update"));
  const pods: string[] = [];
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    for (const [i, kernel] of kernels.entries()) {
      const host = kernel.app.get(ExtensionHost);
      const config = runConfig(
        { pg: pg.url, redis: redis.url },
        {
          extensionHost: {
            isolation: {
              backend: "kubernetes",
              image,
              kubernetes: { podIp: "10.2.3.4", launchWaitMs: 120000 },
            },
          },
        },
      ).extensionHost.isolation?.kubernetes;
      const client = clients[i];
      if (!config || !client) throw Error();
      const session = randomUUID();
      const backend = new KubernetesBackend({
        config,
        image,
        session,
        connect: async () => client,
        probe: async () => ({ ok: true }),
        archive: async () => Buffer.from("abc"),
        listen: async () => ({
          port: 7443,
          fingerprint: "pin",
          register: () => ({
            ready: new Promise(() => {}),
            exited: new Promise(() => {}),
            destroy: () => {},
          }),
          close: async () => {},
        }),
      });
      // Replace only the transport configuration. The worker resolves the real ExtensionHost.
      Reflect.set(host, "backend", backend);
      const sandboxId = randomUUID();
      pods.push(`capybara-ext-${sandboxId}`);
      pending.push(
        backend
          .start({
            sandboxId,
            session,
            package: { root: "", files: new Map() },
            laneClass: "standard",
            priority: "demand",
            signal: abort.signal,
          })
          .catch((e) => e),
      );
    }
    await vi.waitFor(() => expect(fake.objects("pods", NS)).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(10000);
    await Promise.all(updates.map((u) => u.mock.results[0]?.value));
    for (const update of updates) expect(update).toHaveBeenCalledOnce();
    // Partition one replica from the API. Its last successful renewal ages out.
    updates[0]?.mockRejectedValue(Error("disconnected"));
    const dead = clients[0];
    if (!dead) throw Error();
    vi.spyOn(dead.leases, "get").mockRejectedValue(Error("disconnected"));
    vi.spyOn(dead.pods, "delete").mockRejectedValue(Error("disconnected"));
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(10000);
      await updates[1]?.mock.results.at(-1)?.value;
    }
    expect(fake.objects("pods", NS)).toHaveLength(2);
    expect(fake.objects("leases", NS)).toHaveLength(2);
    const live = kernels[1];
    if (!live) throw Error();
    const job = live.app.get(SandboxSweepJob);
    const observed = vi.spyOn(live.app.get(ExtensionHost), "sweepKubernetesSandboxes");
    await job.sweep();
    await job.sweep();
    expect(observed).toHaveBeenCalledOnce();
    expect(fake.objects("pods", NS).map((p) => p.metadata.name)).toEqual([pods[1]]);
    expect(fake.objects("leases", NS)).toHaveLength(1);
  } finally {
    abort.abort();
    await Promise.all(pending);
    vi.useRealTimers();
  }
});
