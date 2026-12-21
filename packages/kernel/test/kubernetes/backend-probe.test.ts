import { createSocket } from "node:dgram";
import { once } from "node:events";
import { startFakeKubernetes } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  checkCluster,
  probeResult,
} from "../../src/extensions/isolated/backends/kubernetes-probe.js";
import { sweepSandboxes } from "../../src/extensions/isolated/backends/ownership.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import * as controls from "../../src/kubernetes/device-controls.js";
import { checkDeviceControls } from "../../src/kubernetes/device-controls.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import type { PodManifest } from "../../src/kubernetes/types.js";
import { createLogger } from "../../src/log.js";
import { clientFor } from "./helpers.js";

const image = `sha256:${"a".repeat(64)}`;
const parsed = KernelConfigSchema.shape.extensionHost.unwrap().shape.isolation.parse({
  backend: "kubernetes",
  image,
  kubernetes: { podIp: "10.1.2.3" },
})?.kubernetes;
if (!parsed) throw Error();
const config = parsed;
function fixture() {
  const options = {
    allowed: true,
    handler: "runsc",
    admit: -1,
    phase: "Succeeded",
    image,
    reason:
      "ValidatingAdmissionPolicy 'capybara-sandbox-shape' with binding 'capybara-sandbox-shape' denied request: invalid",
    pg: true,
  };
  const dry: PodManifest[] = [];
  const remove = vi.fn();
  const client = {
    connection: { host: "10.0.0.1", port: 443 },
    selfSubjectAccessReview: async () => ({ allowed: options.allowed }),
    runtimeClasses: {
      get: async (name: string) => ({
        handler: name === "capybara-probe-runc" ? "runc" : options.handler,
      }),
    },
    pods: {
      dryRunCreate: async (_: string, p: PodManifest) => {
        dry.push(p);
        if (dry.length > 1 && dry.length !== options.admit)
          throw new KubernetesError("invalid", options.reason, {
            status: 422,
            reason: "Invalid",
            details: { message: options.reason },
          });
      },
      create: async (_: string, p: PodManifest) => {
        const status = (name: string) => [
          { name, imageID: options.image, state: { terminated: { exitCode: 0 } } },
        ];
        return {
          ...p,
          metadata: { ...p.metadata, uid: "u" },
          status: {
            phase: options.phase,
            containerStatuses: status("extension"),
            initContainerStatuses: status("fetch"),
          },
        };
      },
      delete: remove,
    },
  };
  const run = () =>
    checkCluster(
      client as unknown as KubernetesClient,
      { ...config, podIp: "127.0.0.1" },
      image,
      async () => ({
        owner: { name: "lease", uid: "id", kind: "Lease", apiVersion: "coordination.k8s.io/v1" },
        listener: { fingerprint: "pin" },
        signal: new AbortController().signal,
      }),
      async () => {
        if (!options.pg) throw Error();
      },
      new AbortController().signal,
      async () => {},
    );
  return { run, options, dry, remove };
}
it("requires a positive control and five specific denials before using the same bounded pod", async () => {
  const { run, dry, remove } = fixture();
  expect(await run()).toEqual({ ok: true });
  expect(dry).toHaveLength(6);
  expect(dry[0]?.spec.activeDeadlineSeconds).toBe(90);
  expect(dry[0]?.spec.containers[0]?.args?.slice(4, 6)).toEqual(["kubernetes", "probe"]);
  expect(dry.map((p) => p.spec.runtimeClassName)).toEqual(
    expect.arrayContaining([undefined, "capybara-probe-runc", "capybara-probe-foreign"]),
  );
  expect(remove).toHaveBeenCalledWith(config.namespace, expect.any(String), {
    uid: "u",
    gracePeriodSeconds: 1,
  });
});
it.each([
  [{ allowed: false }, "api_access"],
  [{ handler: "runc" }, "runtime_class"],
  ...[2, 3, 4, 5, 6].map((admit) => [{ admit }, "admission_policy"] as const),
  [{ reason: "unrelated quota capybara-sandbox-shape" }, "admission_policy"],
  [{ reason: "quota" }, "admission_policy"],
  [{ phase: "Failed" }, "network_policy"],
  [{ image: `partial${image}` }, "image"],
  [{ pg: false }, "postgres_socket"],
] as const)("reports the first failed check for %o", async (patch, check) => {
  const { run, options } = fixture();
  Object.assign(options, patch);
  expect(await run()).toMatchObject({ ok: false, check });
});
it("rejects missing, stale, replaced and superseded results", () => {
  const row = {
    ok: true,
    fresh: true,
    cluster_uid: "a",
    namespace: "ns",
    policy_digest: "p",
    failed_check: null,
    checked_at: new Date(1234),
  };
  for (const patch of [
    { fresh: false },
    { cluster_uid: "b" },
    { namespace: "b" },
    { policy_digest: "other" },
    { ok: false },
  ]) {
    expect(probeResult({ ...row, ...patch }, "a", "ns", "p").ok).toBe(false);
  }
  expect(probeResult(undefined, "a", "ns", "p").ok).toBe(false);
  expect(probeResult(row, "a", "ns", "p").ok).toBe(true);
});
it("requires all authorized device controls and rejects embedded denied IPs before dialing", async () => {
  const targets = {
    kernel: { host: "10.1.0.1", port: 80 },
    dns: { host: "10.1.0.2", port: 53 },
    private: { host: "10.1.0.3", port: 80 },
    public: { host: "64:ff9b::808:808", port: 443 },
  };
  const dial = vi.fn(async () => {});
  const signal = new AbortController().signal;
  await expect(checkDeviceControls(targets, ["8.8.8.0/24"], signal, dial)).rejects.toThrow();
  expect(dial).not.toHaveBeenCalled();
  await checkDeviceControls(targets, [], signal, dial);
  expect(dial).toHaveBeenCalledTimes(5);
  dial.mockRejectedValueOnce(Error());
  await expect(checkDeviceControls(targets, [], signal, dial)).rejects.toThrow();
});

it("exercises real SSAR, admission, status and UID cleanup through the fake API", async () => {
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);
  const lease = await client.leases.create(config.namespace, {
    metadata: { name: "capybara-replica-test", labels: { "capybara.dev/sandbox": "true" } },
    spec: { holderIdentity: "test", renewTime: new Date().toISOString() },
  });
  const run = () =>
    checkCluster(
      client,
      { ...config, podIp: "127.0.0.1" },
      image,
      async () => ({
        owner: {
          apiVersion: "coordination.k8s.io/v1",
          kind: "Lease",
          name: "capybara-replica-test",
          uid: lease.metadata.uid,
        },
        listener: { fingerprint: "pin" },
        signal: new AbortController().signal,
      }),
      async () => {},
      AbortSignal.timeout(15000),
      async () => {},
    );
  try {
    fake.setAccess([{ resource: "pods", verb: "create" }]);
    expect(await run()).toMatchObject({ check: "api_access" });
    fake.setAccess([{ resource: "*", verb: "*", group: "*" }]);
    for (const name of [config.runtimeClass, "capybara-probe-runc", "capybara-probe-foreign"])
      fake.setClusterObject("runtimeclasses", {
        metadata: { name },
        handler: name === "capybara-probe-runc" ? "runc" : "runsc",
      });
    fake.setAdmission(({ object }) => {
      const spec = object.spec;
      return spec.runtimeClassName === config.runtimeClass &&
        spec.volumes.length === 4 &&
        spec.containers[0].image === `${config.imageRepository}@${image}`
        ? { allowed: true }
        : { allowed: false, message: "invalid sandbox" };
    });
    const create = client.pods.create;
    vi.spyOn(client.pods, "create").mockImplementation(async (ns, pod, opts) => {
      const created = await create(ns, pod, opts);
      const status = (name: string) => [
        {
          name,
          imageID: `${config.imageRepository}@${image}`,
          state: { terminated: { exitCode: 0 } },
        },
      ];
      fake.setPodStatus(ns, created.metadata.name, {
        phase: "Succeeded",
        containerStatuses: status("extension"),
        initContainerStatuses: status("fetch"),
      });
      // Race the other worker's sweep against the probe's next status GET.
      await sweepSandboxes(client, ns);
      return created;
    });
    expect(await run()).toEqual({ ok: true });
    expect(fake.objects("pods", config.namespace)).toHaveLength(0);
  } finally {
    await client.close();
    await fake.close();
  }
});

it.each(["Succeeded", "Pending"])(
  "protects a %s probe at 70 seconds and expires the hold even with a live owner",
  async (phase) => {
    const owner = {
      apiVersion: "coordination.k8s.io/v1",
      kind: "Lease",
      name: "capybara-replica-live",
      uid: "live",
    };
    const pod = (age: number) => ({
      metadata: {
        name: `capybara-ext-${age}`,
        uid: String(age),
        labels: { "capybara.dev/lane": String(age) },
        annotations: { "capybara.dev/launch-wait-ms": "5000" },
        ownerReferences: [owner],
        creationTimestamp: new Date(Date.now() - age).toISOString(),
      },
      spec: {
        activeDeadlineSeconds: 90,
        containers: [{ name: "extension", args: ["1", "2", "3", "4", "kubernetes", "probe"] }],
      },
      status: { phase },
    });
    const pods = { list: async () => ({ items: [pod(70000), pod(151000)] }), delete: vi.fn() };
    const leases = {
      list: async () => ({
        items: [{ metadata: owner, spec: { renewTime: new Date().toISOString() } }],
      }),
    };
    await sweepSandboxes({ pods, leases } as unknown as KubernetesClient, "ns");
    expect(pods.delete.mock.calls.map((c) => c[1])).toEqual(["capybara-ext-151000"]);
  },
);

function lifecycleFixture() {
  const config = {
    get: () => ({
      extensionHost: { isolation: { backend: "kubernetes" }, reconcileIntervalSeconds: 60 },
    }),
  };
  const host = Object.create(ExtensionHost.prototype) as ExtensionHost;
  let row = {
    ok: true,
    fresh: true,
    cluster_uid: "a",
    namespace: "ns",
    policy_digest: "p",
    failed_check: null,
    checked_at: new Date(1000),
  };
  const set = (time: number, ok = true, fresh = true) => {
    row = { ...row, ok, fresh, checked_at: new Date(time) };
  };
  Object.assign(host, {
    config,
    sandboxBackend: () => ({ probe: async () => probeResult(row, "a", "ns", "p") }),
    converge: async () => {},
    configurablePlugins: () => [],
    declared: () => new Map(),
  });
  const retire = vi.fn(async () => []);
  const lifecycle = new ExtensionLifecycle(
    host,
    { publish: async () => {}, subscribe: async () => async () => {} },
    { heartbeat: async () => {}, prune: async () => {}, replicaId: "r" } as never,
    { installedNames: async () => [] } as never,
    config as never,
    createLogger("error"),
    { invalidate: () => {} },
    { on: () => () => {} } as never,
    { retireHostReason: retire, retireIsolatedPoints: async () => [] },
  );
  return { host, lifecycle, set, retire };
}
it("keeps the database observation time on the card for success and failure", async () => {
  const { host, set } = lifecycleFixture();
  for (const ok of [true, false]) {
    set(1000, ok);
    await host.probeIsolation();
    expect(host.isolationRecord().probe?.at).toEqual(new Date(1000));
  }
});
it("counts three distinct successful probes after the most recent failure", async () => {
  const { lifecycle, set, retire } = lifecycleFixture();
  await lifecycle.start();
  try {
    for (const time of [1000, 1000, 1000, 2000, 3000, 4000, 4000, 5000]) {
      set(time, time !== 3000);
      await lifecycle.reconcile("periodic");
      expect(retire).not.toHaveBeenCalled();
    }
    set(6000);
    await lifecycle.reconcile("periodic");
    expect(retire).toHaveBeenCalledOnce();
  } finally {
    await lifecycle.stop();
  }
});
it.each(["127.0.0.1", "::1"])(
  "checks an address-independent DNS response over UDP on %s",
  async (host) => {
    const server = createSocket(host === "::1" ? "udp6" : "udp4");
    server.bind(0, host);
    await once(server, "listening");
    let valid = false;
    let question = "";
    server.on("message", (msg, peer) => {
      question = msg.subarray(12).toString("hex");
      msg[2] = 0x80;
      if (!valid) msg[0] = (msg[0] ?? 0) ^ 1;
      server.send(msg, peer.port, peer.address);
    });
    try {
      const run = () =>
        controls.verifyDnsUdp({ host, port: server.address().port }, AbortSignal.timeout(3000));
      await expect(run()).rejects.toThrow();
      valid = true;
      await run();
      expect(question).toBe("0000020001");
    } finally {
      server.close();
    }
  },
);

it.each(["failed", "expired"])(
  "rechecks evidence that %s during convergence before permanent retirement",
  async (change) => {
    const { host, lifecycle, set, retire } = lifecycleFixture();
    await lifecycle.start();
    try {
      for (const time of [1000, 2000]) {
        set(time);
        await lifecycle.reconcile("periodic");
      }
      set(3000);
      Object.assign(host, {
        converge: async () => {
          if (change === "failed") set(3500, false);
          else set(3000, true, false);
        },
      });
      await lifecycle.reconcile("periodic");
      expect(retire).not.toHaveBeenCalled();
      expect(host.isolationRecord().probe?.result.ok).toBe(false);
      Object.assign(host, { converge: async () => {} });
      for (const time of [4000, 5000]) {
        set(time);
        await lifecycle.reconcile("periodic");
        expect(retire).not.toHaveBeenCalled();
      }
      set(6000);
      await lifecycle.reconcile("periodic");
      expect(retire).toHaveBeenCalledOnce();
    } finally {
      await lifecycle.stop();
    }
  },
);
