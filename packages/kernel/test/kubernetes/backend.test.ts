import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { TLSSocket } from "node:tls";
import { describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { KubernetesBackend } from "../../src/extensions/isolated/backends/kubernetes.js";
import { sweepSandboxes } from "../../src/extensions/isolated/backends/ownership.js";
import { buildSandboxPod } from "../../src/extensions/isolated/backends/pod-builder.js";
import { SandboxQuota } from "../../src/extensions/isolated/backends/quota.js";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import type { PodManifest } from "../../src/kubernetes/types.js";
import golden from "../fixtures/kubernetes-sandbox-pod.json" with { type: "json" };

const schema = KernelConfigSchema.shape.extensionHost.unwrap().shape.isolation;
const image = `sha256:${"a".repeat(64)}`;
const input = { backend: "kubernetes", image, kubernetes: { podIp: "10.2.3.4" } };
const engine = { image, engineUrl: "http://guard", socketDir: "/stage" };
it("requires exactly one complete backend and defaults only Engine", () => {
  expect(schema.parse(engine)?.backend).toBe("engine");
  expect(schema.parse(input)?.kubernetes?.classes.stream).toEqual({
    cpu: "1000m",
    memory: "384Mi",
  });
  for (const bad of [
    { image },
    { ...input, kubernetes: {} },
    { ...input, backend: "other" },
    { ...engine, kubernetes: input.kubernetes },
    { ...input, runtime: "userns" },
    { ...input, engineUrl: "http://guard" },
    { ...input, socketDir: "/stage" },
  ])
    expect(schema.safeParse(bad).success).toBe(false);
  expect(KernelConfigSchema.shape.devices.parse({}).kubernetes).toEqual({
    namespace: "capybara-devices",
    runtimeClass: "capybara-gvisor",
    storageClass: "sandbox-block",
    storageMinimumMb: 0,
    egressDeniedCidrs: [],
    apiServerPublicCidrs: [],
    imagePullSecret: "",
    launchWaitMs: 120000,
    maxConcurrentExecs: 64,
    serviceAccount: "capybara-device",
  });
});
function fixture() {
  const session = randomUUID();
  const lane = randomUUID();
  const events: string[] = [];
  const del = vi.fn(async () => {
    events.push("delete");
  });
  const destroy = vi.fn(() => {
    events.push("destroy");
  });
  const rpc = new TLSSocket(new PassThrough());
  const register = vi.fn(() => ({
    ready: Promise.resolve({ rpc, stderr: new PassThrough() }),
    exited: new Promise<void>(() => {}),
    destroy,
  }));
  let manifest: PodManifest;
  const create = vi.fn(async (_ns: string, p: PodManifest) => {
    manifest = p;
    return { ...p, metadata: { ...p.metadata, uid: "uid", resourceVersion: "2" } };
  });
  const pending = vi.fn(() => false);
  const runtime = vi.fn(async () => ({ handler: "runsc" }));
  const closeListener = vi.fn(async () => {});
  const client = {
    runtimeClasses: { get: runtime },
    leases: {
      create: async (_: string, p: PodManifest) => ({
        ...p,
        metadata: { ...p.metadata, uid: "owner", resourceVersion: "1" },
      }),
      update: async (_: string, p: PodManifest) => ({
        ...p,
        metadata: { ...p.metadata, uid: "owner", resourceVersion: "2" },
      }),
      delete: async () => {},
    },
    pods: {
      create,
      delete: del,
      watch: async function* (_: string, { signal }: { signal: AbortSignal }) {
        yield {
          type: "RESET",
          items: [
            {
              ...manifest,
              metadata: { ...manifest.metadata, uid: "uid" },
              spec: { ...manifest.spec, nodeName: "node" },
              status: { phase: pending() ? "Pending" : "Running" },
            },
          ],
        };
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    },
    close: async () => {},
  } as unknown as KubernetesClient;
  const config = schema.parse(input)?.kubernetes;
  if (!config) throw Error();
  const backend = new KubernetesBackend({
    config,
    image,
    session,
    probe: async () => ({ ok: true }),
    connect: async () => client,
    listen: async () => ({ port: 7443, fingerprint: "pin", register, close: closeListener }),
    archive: async () => Buffer.from("abc"),
  });
  const start = (signal?: AbortSignal) =>
    backend.start({
      session,
      sandboxId: lane,
      priority: "demand",
      laneClass: "standard",
      package: { root: "", files: new Map() },
      signal,
    });
  return {
    closeListener,
    start,
    backend,
    create,
    del,
    events,
    register,
    lane,
    pending,
    config,
    runtime,
    client,
  };
}
describe("Kubernetes admission", () => {
  it("fails closed before acquiring a Lease if the probe or handler is unavailable", async () => {
    const f = fixture();
    try {
      const backend = new KubernetesBackend({ config: f.config, image, session: randomUUID() });
      expect(await backend.probe()).toMatchObject({ ok: false });
      f.runtime.mockResolvedValueOnce({ handler: "runc" });
      await expect(f.start()).rejects.toThrow("unavailable");
      expect(f.create).not.toHaveBeenCalled();
    } finally {
      await f.backend.endSession();
    }
  });
  it("rejects an injected container before exposing the archive", async () => {
    const f = fixture();
    try {
      f.create.mockImplementationOnce(async (_, p) => ({
        ...p,
        metadata: { ...p.metadata, uid: "uid", resourceVersion: "2" },
        spec: { ...p.spec, containers: [...p.spec.containers, { name: "extra", image: "other" }] },
      }));
      await expect(f.start()).rejects.toThrow("changed");
      expect(f.register).not.toHaveBeenCalled();
      expect(f.events).toEqual(["delete"]);
    } finally {
      await f.backend.endSession();
    }
  });
  it("cancels pending launches and fences the link before deletion", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.pending.mockImplementation(() => {
      controller.abort();
      return true;
    });
    try {
      await expect(f.start(controller.signal)).rejects.toThrow();
      expect(f.events).toEqual(["destroy", "delete"]);
    } finally {
      await f.backend.endSession();
    }
  });
  it("applies the post-Running link deadline separately", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const link = f.register.getMockImplementation()?.();
    if (!link) throw Error();
    f.register.mockReturnValueOnce({ ...link, ready: new Promise(() => {}) });
    try {
      const result = expect(f.start()).rejects.toThrow("unavailable");
      await vi.advanceTimersByTimeAsync(29999);
      expect(f.del).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(f.events).toEqual(["destroy", "delete"]);
    } finally {
      vi.useRealTimers();
      await f.backend.endSession();
    }
  });
  it("reads the total quota for class admission and releases the watch", async () => {
    const f = fixture();
    let stopped = false;
    const resourceQuotas = {
      watch: async function* (_: string, { signal }: { signal: AbortSignal }) {
        yield {
          type: "RESET",
          items: [
            {
              metadata: { name: "sandboxes" },
              status: { hard: { "limits.memory": "1Gi" }, used: { "limits.memory": "768Mi" } },
            },
          ],
        };
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              stopped = true;
              resolve();
            },
            { once: true },
          ),
        );
      },
    };
    const quota = new SandboxQuota(
      f.config,
      async () => ({ ...f.client, resourceQuotas }) as unknown as KubernetesClient,
    );
    try {
      await vi.waitFor(() => expect(quota.admits("stream")).toBe(false));
      expect(quota.admits("control")).toBe(true);
    } finally {
      quota.stop();
    }
    expect(stopped).toBe(true);
  });

  it("binds the reviewed package to a hardened pod and fences before retrying deletion", async () => {
    const f = fixture();
    try {
      const sandbox = await f.start();
      const pod = f.create.mock.calls[0]?.[1];
      const args = [
        "10.2.3.4",
        "7443",
        "pin",
        f.lane,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      ];
      expect(pod?.spec.initContainers?.[0]?.args).toEqual(["fetch", ...args]);
      expect(pod?.spec.containers[0]?.args).toEqual([
        "201326592",
        "500000000",
        "805306368",
        "1",
        "kubernetes",
        ...args,
        "0",
      ]);
      expect(pod?.spec).toMatchObject({
        runtimeClassName: "capybara-gvisor",
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        dnsPolicy: "None",
        securityContext: { fsGroup: 10001 },
        containers: [
          {
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
              readOnlyRootFilesystem: true,
            },
          },
        ],
      });
      expect(f.register).toHaveBeenCalledWith(
        expect.objectContaining({ podUid: "uid", lane: f.lane }),
      );
      f.del.mockRejectedValueOnce(Error());
      await expect(sandbox.close()).rejects.toHaveProperty("retryRemove");
      expect(f.events[0]).toBe("destroy");
      await sandbox.close();
      expect(f.del).toHaveBeenCalledWith("capybara-sandboxes", `capybara-ext-${f.lane}`, {
        uid: "uid",
        gracePeriodSeconds: 1,
      });
    } finally {
      await f.backend.endSession();
    }
  });
  it.each([
    ["pods", "sandboxes"],
    ["limits.memory", "budget"],
  ])("maps quota %s", async (resource, kind) => {
    const f = fixture();
    try {
      f.create.mockRejectedValueOnce(
        new KubernetesError("forbidden", "quota", {
          status: 403,
          details: { message: `exceeded quota: sandboxes, requested: ${resource}=1` },
        }),
      );
      await expect(f.start()).rejects.toMatchObject({ kind });
    } finally {
      await f.backend.endSession();
    }
  });
  it("deletes an unscheduled pod on expiry", async () => {
    const f = fixture();
    f.pending.mockReturnValue(true);
    f.config.launchWaitMs = 1;
    try {
      await expect(f.start()).rejects.toMatchObject({ kind: "launches" });
      expect(f.events).toEqual(["destroy", "delete"]);
    } finally {
      await f.backend.endSession();
    }
  });
});
it("sweeps only expired leases, terminal pods and old orphans", async () => {
  const old = new Date(0).toISOString();
  const metadata = (uid: string) => ({
    uid,
    name: `capybara-replica-${uid}`,
    resourceVersion: "1",
    creationTimestamp: old,
    labels: { "capybara.dev/sandbox": "true" },
  });
  const lease = (uid: string, renewTime: string) => ({
    metadata: metadata(uid),
    spec: { renewTime },
  });
  const pod = (uid: string, owner: string, phase = "Running") => ({
    metadata: {
      ...metadata(uid),
      name: `capybara-ext-${uid}`,
      ownerReferences: [
        {
          kind: "Lease",
          name: `capybara-replica-${owner}`,
          uid: owner,
          apiVersion: "coordination.k8s.io/v1",
        },
      ],
    },
    status: { phase },
  });
  const leases = {
    list: async () => ({ items: [lease("dead", old), lease("live", new Date().toISOString())] }),
    delete: vi.fn(),
  };
  const pods = {
    list: async () => ({
      items: [pod("ok", "live"), pod("terminal", "live", "Failed"), pod("orphan", "gone")],
    }),
    delete: vi.fn(),
  };
  await sweepSandboxes({ leases, pods } as unknown as KubernetesClient, "ns");
  expect(leases.delete).toHaveBeenCalledWith(
    "ns",
    "capybara-replica-dead",
    expect.objectContaining({ uid: "dead", resourceVersion: "1" }),
  );
  expect(pods.delete.mock.calls.map((c) => c[1]).sort()).toEqual([
    "capybara-ext-orphan",
    "capybara-ext-terminal",
  ]);
});

// Shared with the chart admission-policy fixtures.
it("matches the complete sandbox admission fixture", () => {
  const config = schema.parse(input)?.kubernetes;
  if (!config) throw Error();
  const owner = {
    kind: "Lease",
    apiVersion: "coordination.k8s.io/v1",
    name: "capybara-replica-22222222-2222-4222-8222-222222222222",
    uid: "33333333-3333-4333-8333-333333333333",
  };
  const pod = buildSandboxPod(
    config,
    image,
    owner,
    {
      sandboxId: "11111111-1111-4111-8111-111111111111",
      laneClass: "standard",
      priority: "demand",
    },
    Array(32).fill("AA").join(":"),
    "b".repeat(64),
  );
  expect({ apiVersion: "v1", kind: "Pod", ...pod }).toEqual(golden);
});
describe("Lease authority", () => {
  it.each(["lost response", "503"])(
    "recovers from %s using the observed version",
    async (fault) => {
      vi.useFakeTimers();
      const f = fixture();
      let record: Awaited<ReturnType<typeof f.client.leases.create>>;
      const create = vi.spyOn(f.client.leases, "create");
      const update = vi.spyOn(f.client.leases, "update").mockImplementationOnce(async (_, p) => {
        record =
          fault === "503"
            ? await create.mock.results[0]?.value
            : { ...p, metadata: { ...p.metadata, uid: "owner", resourceVersion: "7" } };
        throw new KubernetesError("status", "unavailable", { status: 503 });
      });
      f.client.leases.get = vi.fn(async () => record);
      try {
        await f.start();
        await vi.advanceTimersByTimeAsync(21000);
        expect(f.closeListener).not.toHaveBeenCalled();
        expect(update.mock.calls[1]?.[1].metadata.resourceVersion).toBe(
          fault === "503" ? "1" : "7",
        );
      } finally {
        await f.backend.endSession();
        vi.useRealTimers();
      }
    },
  );
  it.each(["uid", "holder", "deadline"])(
    "fences on %s and uses a fresh incarnation",
    async (fault) => {
      vi.useFakeTimers();
      const f = fixture();
      const create = vi.spyOn(f.client.leases, "create");
      vi.spyOn(f.client.leases, "update").mockRejectedValue(
        new KubernetesError("timeout", "unknown"),
      );
      f.client.leases.get = vi.fn(async () => {
        if (fault === "deadline") throw new KubernetesError("timeout", "unknown");
        const old = await create.mock.results[0]?.value;
        return {
          ...old,
          metadata: { ...old.metadata, uid: fault === "uid" ? "replacement" : "owner" },
          spec: {
            ...old.spec,
            holderIdentity: fault === "holder" ? "other" : old.spec.holderIdentity,
          },
        };
      });
      try {
        await f.start();
        if (fault === "deadline") {
          await vi.advanceTimersByTimeAsync(59999);
          expect(f.closeListener).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        } else await vi.advanceTimersByTimeAsync(10000);
        expect(f.closeListener).toHaveBeenCalledOnce();
        await f.start();
        expect(create).toHaveBeenCalledTimes(2);
        expect(create.mock.calls[1]?.[1].metadata.name).not.toBe(
          create.mock.calls[0]?.[1].metadata.name,
        );
      } finally {
        await f.backend.endSession();
        vi.useRealTimers();
      }
    },
  );
});
it("reconciles a timed-out POST even when the first GET predates the pod", async () => {
  const f = fixture();
  const controller = new AbortController();
  const create = vi.spyOn(f.client.pods, "create").mockImplementationOnce(async () => {
    controller.abort();
    throw new KubernetesError("timeout", "unknown");
  });
  const get = vi.fn().mockRejectedValueOnce(new KubernetesError("not_found", "missing"));
  f.client.pods.get = get;
  try {
    const error = await f.start(controller.signal).catch((e) => e);
    expect(error).toHaveProperty("retryRemove");
    expect(get).toHaveBeenCalledOnce();
    const manifest = create.mock.calls[0]?.[1];
    get.mockResolvedValueOnce({ ...manifest, metadata: { ...manifest?.metadata, uid: "late" } });
    await error.retryRemove();
    expect(f.del).toHaveBeenCalledWith("capybara-sandboxes", `capybara-ext-${f.lane}`, {
      uid: "late",
      gracePeriodSeconds: 1,
    });
  } finally {
    await f.backend.endSession();
  }
});
it("reaps a late Pending launch under a live owner only after the startup window", async () => {
  const f = fixture();
  try {
    await f.start();
    const manifest = f.create.mock.calls[0]?.[1];
    const owner = manifest?.metadata.ownerReferences?.[0];
    const pod = (uid: string, created: number) => ({
      metadata: { ...manifest?.metadata, uid, creationTimestamp: new Date(created).toISOString() },
      status: { phase: "Pending" },
    });
    const pods = {
      list: async () => ({ items: [pod("late", 0), pod("new", Date.now())] }),
      delete: f.del,
    };
    const leases = {
      list: async () => ({
        items: [{ metadata: owner, spec: { renewTime: new Date().toISOString() } }],
      }),
    };
    await sweepSandboxes({ pods, leases } as unknown as KubernetesClient, "ns");
    expect(f.del).toHaveBeenCalledExactlyOnceWith("ns", manifest?.metadata.name, {
      uid: "late",
      gracePeriodSeconds: 1,
    });
  } finally {
    await f.backend.endSession();
  }
});
it.each(["success", "failure"])(
  "discards a stale quota GET %s after a watch event",
  async (outcome) => {
    const config = schema.parse(input)?.kubernetes;
    if (!config) throw Error();
    let finish!: () => void;
    let publish!: () => void;
    const gate = new Promise<void>((resolve) => {
      publish = resolve;
    });
    const resourceQuotas = {
      get: vi.fn(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              outcome === "success"
                ? resolve({ status: { hard: { pods: "1" }, used: { pods: "1" } } })
                : reject(Error("offline"));
          }),
      ),
      watch: async function* (_: string, { signal }: { signal: AbortSignal }) {
        await gate;
        yield {
          type: "MODIFIED",
          object: {
            metadata: { name: "sandboxes" },
            status: { hard: { "limits.memory": "1Gi" }, used: { "limits.memory": "768Mi" } },
          },
        };
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    };
    const quota = new SandboxQuota(
      config,
      async () => ({ resourceQuotas }) as unknown as KubernetesClient,
    );
    try {
      const reading = quota.refresh();
      await vi.waitFor(() => expect(resourceQuotas.get).toHaveBeenCalledOnce());
      publish();
      await vi.waitFor(() => expect(quota.admits("stream")).toBe(false));
      finish();
      await reading;
      expect(quota.admits("stream")).toBe(false);
      expect(quota.admits("standard")).toBe(true);
    } finally {
      quota.stop();
    }
  },
);
