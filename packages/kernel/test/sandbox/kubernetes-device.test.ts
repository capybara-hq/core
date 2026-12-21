import { randomUUID } from "node:crypto";
import { startFakeKubernetes } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import { podSchema } from "../../src/kubernetes/types.js";
import {
  type DeviceClusterDeps,
  measureDeviceCluster,
  policyDigest,
} from "../../src/sandbox/kubernetes/attest.js";
import { deviceFixtures, expectedRefusal } from "../../src/sandbox/kubernetes/device-probe.js";
import { deviceShapePolicy, shapeName } from "../../src/sandbox/kubernetes/device-shape-policy.js";
import { type AgentSession, checkPod, exchange } from "../../src/sandbox/kubernetes/session.js";
import { verifyStop } from "../../src/sandbox/kubernetes/stop.js";
import { cloudStopCredentialRef } from "../../src/sandbox/provider-emergency-stop.js";
import { deviceAgent } from "../../src/sandbox/provider-transports/docker.js";
import { deviceObjects, gracefulDelete } from "../../src/sandbox/provider-transports/kubernetes.js";
import { config, id, kubernetesFixture, profile } from "../helpers/kubernetes-fixture.js";
import { clientFor } from "../kubernetes/helpers.js";

it("separates the two selectors and denies public API access on both layers", () => {
  const { instance, egress, policies, pvc } = deviceObjects(config, profile, {
    publicNetwork: "open",
    networkFence: "1",
  });
  expect(pvc.spec.resources.requests.storage).toBe("20Gi");
  expect(instance.spec.runtimeClassName).toBe(config.runtimeClass);
  expect(
    instance.spec.containers[0]?.volumeMounts?.filter((m) => m.name === "fs").map((m) => m.subPath),
  ).toEqual(["ws", "skills", "skills", "state"]);
  expect(policies.map((p) => p.spec.podSelector.matchLabels?.["capybara.dev/role"])).toEqual([
    "instance",
    "egress",
  ]);
  expect(JSON.stringify(policies[0])).not.toContain("ipBlock");
  expect(JSON.stringify(policies[1])).toContain("203.0.113.7/32");
  expect(JSON.stringify(egress)).toContain("203.0.113.7/32");
});
it("never force deletes", () =>
  expect(gracefulDelete(id, new AbortController().signal)).toMatchObject({
    uid: id,
    gracePeriodSeconds: 1,
    propagationPolicy: "Background",
  }));

const pins = {
  sandboxImage: profile.image,
  egressImage: profile.egressImage,
  agentDigest: profile.agentDigest,
};
const ns = config.namespace;
const signal = new AbortController().signal;
const check = async () => signal.throwIfAborted();
it("requires a named admission denial and keeps the positive control unchanged", () => {
  const { objects, negative } = deviceFixtures(config, pins, id);
  expect(objects.instance.spec.runtimeClassName).toBe(config.runtimeClass);
  expect(negative.map((v) => v.name)).toEqual(
    expect.arrayContaining([
      "runtime-runc",
      "runtime-foreign",
      "runtime-missing",
      "policy-other-device",
      "egress-policy-other-device",
    ]),
  );
  const error = (message: string) =>
    new KubernetesError("invalid", "denied", {
      status: 422,
      reason: "Invalid",
      details: { message },
    });
  expect(expectedRefusal(error("quota exceeded"), true)).toBe(false);
  expect(
    expectedRefusal(
      error(
        "ValidatingAdmissionPolicy 'capybara-device-shape' with binding 'capybara-device-shape' denied request",
      ),
      false,
    ),
  ).toBe(true);
});
it("rechecks the exact VAP, binding, namespace claim and gVisor handler", async () => {
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);
  try {
    const { policy, binding } = deviceShapePolicy(config);
    const seed = () => {
      fake.setClusterObject("namespaces", {
        metadata: {
          name: ns,
          annotations: { "capybara.dev/deployment": id },
          labels: {
            "pod-security.kubernetes.io/enforce": "baseline",
            "pod-security.kubernetes.io/warn": "restricted",
            "pod-security.kubernetes.io/audit": "restricted",
          },
        },
      });
      fake.setClusterObject("runtimeclasses", {
        metadata: { name: config.runtimeClass },
        handler: "runsc",
      });
      fake.setClusterObject("validatingadmissionpolicies", policy);
      fake.setClusterObject("validatingadmissionpolicybindings", binding);
      fake.setConfigMap(ns, shapeName, {
        ...pins,
        runtimeClass: config.runtimeClass,
        storageClass: config.storageClass,
        serviceAccount: config.serviceAccount,
        imagePullSecret: "",
      });
    };
    const measure = () =>
      measureDeviceCluster({ config, deploymentId: id } as DeviceClusterDeps, client, signal);
    seed();
    expect(await measure()).toMatchObject(pins);
    for (const mutate of [
      () =>
        fake.setClusterObject("validatingadmissionpolicies", {
          ...policy,
          spec: { ...policy.spec, failurePolicy: "Ignore" },
        }),
      () =>
        fake.setClusterObject("validatingadmissionpolicybindings", {
          ...binding,
          spec: { ...binding.spec, validationActions: ["Warn"] },
        }),
      () =>
        fake.setClusterObject("validatingadmissionpolicybindings", {
          ...binding,
          spec: { ...binding.spec, matchResources: { namespaceSelector: {} } },
        }),
      () =>
        fake.setClusterObject("runtimeclasses", {
          metadata: { name: config.runtimeClass },
          handler: "runc",
        }),
      () =>
        fake.setClusterObject("namespaces", {
          metadata: { name: ns, annotations: { "capybara.dev/deployment": randomUUID() } },
        }),
    ]) {
      seed();
      mutate();
      await expect(measure()).rejects.toThrow();
    }
  } finally {
    await client.close();
    await fake.close();
  }
});
it("exec pins both reads and ignores the result on a UID change", async () => {
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);
  const { instance } = deviceFixtures(config, pins, id).objects;
  const name = instance.metadata.name;
  try {
    const s: AgentSession = {
      client,
      namespace: ns,
      check,
      signal,
      name,
      uid: id,
      incarnation: "known",
      agentDigest: pins.agentDigest,
      maxConcurrentExecs: 1,
    };
    expect(await verifyStop(s)).toBe(true);
    const pod = await client.pods.create(ns, instance);
    expect(await verifyStop(s)).toBe(true);
    s.uid = pod.metadata.uid;
    fake.setPodStatus(ns, name, { phase: "Running" });
    expect(await verifyStop(s)).toBe(false);
    const get = client.pods.get;
    const spy = vi.spyOn(client.pods, "get").mockImplementationOnce(async () => ({
      ...pod,
      metadata: { ...pod.metadata, deletionTimestamp: new Date().toISOString() },
    }));
    expect(await verifyStop(s)).toBe(false);
    spy.mockRestore();
    const tag = "00000000-0000-7000-8000-000000000001";
    fake.onExec(async (session) => {
      const chunks: Buffer[] = [];
      for await (const chunk of session.stdin) chunks.push(chunk);
      expect(JSON.parse(Buffer.concat(chunks).subarray(4).toString())).toMatchObject({
        incarnation: "known",
        agentDigest: pins.agentDigest,
      });
      session.stdout(
        deviceAgent.requestFrame({
          t: "result",
          ok: true,
          value: { state: "exited", exitCode: 0 },
        }),
      );
    });
    expect(await verifyStop(s, tag)).toBe(true);
    const replace = vi
      .spyOn(client.pods, "get")
      .mockImplementationOnce(get)
      .mockImplementationOnce(async () => ({ ...pod, metadata: { ...pod.metadata, uid: id } }));
    await expect(exchange(s, "status", {}, [tag])).rejects.toMatchObject({
      sandboxOperationOutcomeUnknown: true,
    });
    replace.mockRestore();
    await expect(exchange({ ...s, uid: id }, "status", {}, [tag])).rejects.toMatchObject({
      sandboxOperationOutcomeUnknown: true,
    });
    await expect(exchange(s, "file.write", { data: "x".repeat(8454144) })).rejects.toThrow();
    await expect(
      exchange({ ...s, maxConcurrentExecs: 0 }, "status", {}, [tag]),
    ).rejects.toMatchObject({ notSent: true });
    await expect(
      verifyStop({
        ...s,
        check: async () => {
          throw new Error("retired");
        },
      }),
    ).rejects.toThrow("retired");
  } finally {
    await client.close();
    await fake.close();
  }
});
it("binds the claim and pod, settles before work and suspends without deleting the claim", async () => {
  const { fake, client, verbs, invoke, close } = await kubernetesFixture();
  try {
    await invoke({ method: "createFileSystem" });
    await invoke({ method: "create", publicNetwork: "open" });
    expect(verbs).toEqual(["settle", "harden", "version"]);
    expect(fake.objects("networkpolicies", ns)).toHaveLength(2);
    const proxyName = `cap-device-${id}-egress`;
    const old = await client.pods.get(ns, proxyName);
    const deletion = vi.spyOn(client.pods, "delete");
    const stat = {
      method: "stat",
      networkFence: "2",
      path: "/workspace/test",
      publicNetwork: "open",
    } as const;
    await invoke(stat);
    expect(deletion).toHaveBeenCalledWith(
      ns,
      proxyName,
      expect.objectContaining({ uid: old.metadata.uid, gracePeriodSeconds: 1 }),
    );
    const current = await client.pods.get(ns, proxyName);
    expect(current.metadata.uid).not.toBe(old.metadata.uid);
    await expect(invoke({ ...stat, networkFence: "1" })).rejects.toThrow();
    expect(deletion).toHaveBeenCalledTimes(1);
    await invoke({ method: "suspend" });
    expect(fake.objects("pods", ns)).toHaveLength(0);
    expect(fake.objects("networkpolicies", ns)).toHaveLength(0);
    expect(fake.objects("persistentvolumeclaims", ns)).toHaveLength(1);
    expect(
      await invoke({ method: "resume", networkFence: "2", publicNetwork: "open", live: [] }),
    ).toEqual({ value: "gone" });
  } finally {
    await close();
  }
});

it("maps only keyless NULL to the empty stop credential", () => {
  expect(
    cloudStopCredentialRef({ credential_origin: "keyless", cleanup_credential_ref: null }),
  ).toBe("");
  expect(() =>
    cloudStopCredentialRef({ credential_origin: "keyless", cleanup_credential_ref: id }),
  ).toThrow();
  expect(() =>
    cloudStopCredentialRef({ credential_origin: "platform", cleanup_credential_ref: null }),
  ).toThrow();
});

it("pins scheduling and overhead to the measured RuntimeClass", () => {
  const { instance } = deviceFixtures(config, pins, id).objects;
  const scheduling = {
    nodeSelector: { pool: "devices" },
    tolerations: [{ key: "sandbox", operator: "Exists", effect: "NoSchedule" }],
  };
  const overhead = { cpu: "100m" };
  const pod = podSchema.parse({
    metadata: { ...instance.metadata, namespace: ns, uid: id, resourceVersion: "1" },
    spec: { ...instance.spec, ...scheduling, overhead },
  });
  expect(() =>
    checkPod(pod, instance, ns, { scheduling, overhead: { podFixed: overhead } }),
  ).not.toThrow();
  expect(() => checkPod(pod, instance, ns, {})).toThrow();
});
it("invalidates a successful probe when a target, admission input or pin changes", () => {
  const targets = {
    public: { host: "203.0.113.10", port: 443 },
    private: { host: "10.1.2.3", port: 80 },
    kernel: { host: "10.1.2.4", port: 80 },
    dns: { host: "10.1.2.5", port: 53 },
  };
  const digest = policyDigest(config, pins, targets);
  expect(
    policyDigest(config, pins, { ...targets, kernel: { ...targets.kernel, port: 81 } }),
  ).not.toBe(digest);
  expect(policyDigest({ ...config, imagePullSecret: "new" }, pins, targets)).not.toBe(digest);
  expect(policyDigest(config, { ...pins, agentDigest: "a".repeat(64) }, targets)).not.toBe(digest);
});

it("exposes the same enrollment provider to device creation and allocation", async () => {
  const { SandboxModule } = await import("../../src/sandbox/sandbox.module.js");
  const { DockerDispatchModule } = await import("../../src/sandbox/providers.module.js");
  const { DevicesModule } = await import("../../src/devices/devices.module.js");
  const { DeviceKubernetesEnrollment } = await import("../../src/sandbox/kubernetes/enrollment.js");
  expect(Reflect.getMetadata("imports", DevicesModule)).toContain(SandboxModule);
  const shared = Reflect.getMetadata("imports", SandboxModule).find((module: object) =>
    Reflect.getMetadata("providers", module)?.includes(DeviceKubernetesEnrollment),
  );
  expect(shared).toBeDefined();
  expect(Reflect.getMetadata("exports", shared)).toContain(DeviceKubernetesEnrollment);
  expect(Reflect.getMetadata("exports", SandboxModule)).toContain(shared);
  expect(Reflect.getMetadata("imports", DockerDispatchModule)).toContain(shared);
  expect(Reflect.getMetadata("providers", DockerDispatchModule)).not.toContain(
    DeviceKubernetesEnrollment,
  );
});

it("requires a VAP-specific refusal for a capability allowed by baseline", () => {
  const row = deviceFixtures(config, pins, id).negative.find(
    (v) => v.name === "cap-baseline-extra",
  );
  expect(row).toMatchObject({
    psa: false,
    body: {
      spec: {
        containers: [
          {
            securityContext: {
              capabilities: { add: expect.arrayContaining(["NET_BIND_SERVICE"]) },
            },
          },
        ],
      },
    },
  });
});
it.each(["status", "tail"])("preserves command debt after a refused %s stream", async (refused) => {
  const { DeviceRequestNotSentError } = await import("@capybara-hq/plugin-sdk");
  const { followCommand } = await import("../../src/sandbox/provider-transports/docker.js");
  const op = {
    method: "exec",
    req: { tag: id, timeoutMs: 1000, maxOutputBytes: 1024 },
  } as Parameters<typeof followCommand>[0];
  const invoke = async (verb: string) => {
    if (verb === refused) throw new DeviceRequestNotSentError("capacity");
    if (verb === "status") return { state: "exited", exitCode: 0 };
    return {
      accepted: true,
      pid: 1,
      startTime: 1,
      bootId: id,
      incarnation: id,
      startedAt: new Date().toISOString(),
    };
  };
  await expect(followCommand(op, {}, invoke, signal)).rejects.toMatchObject({
    sandboxOperationOutcomeUnknown: true,
  });
  await expect(
    followCommand(
      op,
      {},
      async () => {
        throw new DeviceRequestNotSentError("capacity");
      },
      signal,
    ),
  ).rejects.toMatchObject({ notSent: true });
});
it("recovers a lost create reply without deleting a replacement or a foreign probe", async () => {
  const { probeObjects, cleanProbe } = await import(
    "../../src/sandbox/kubernetes/probe-cleanup.js"
  );
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);
  try {
    const first = deviceFixtures(config, pins, id).objects;
    const second = deviceFixtures(config, pins, id).objects;
    const planned = probeObjects(first, second);
    const session = { client, signal, namespace: ns, check };
    await client.persistentVolumeClaims.create(ns, first.pvc);
    for (const body of [...first.policies, ...second.policies])
      await client.networkPolicies.create(ns, body);
    const pod = await client.pods.create(ns, first.egress);
    const saved = structuredClone(planned);
    const persist = vi.fn(async () => {});
    await expect(cleanProbe(session, randomUUID(), saved, persist)).rejects.toThrow();
    expect(fake.objects("pods", ns)).toHaveLength(1);
    const deletion = vi
      .spyOn(client.pods, "delete")
      .mockRejectedValueOnce(new Error("interrupted"));
    await expect(cleanProbe(session, id, saved, persist)).rejects.toThrow();
    expect(persist).toHaveBeenCalled();
    expect(deletion).toHaveBeenCalledWith(
      ns,
      pod.metadata.name,
      expect.objectContaining({ uid: pod.metadata.uid, gracePeriodSeconds: 1 }),
    );
    await client.pods.delete(ns, pod.metadata.name, gracefulDelete(pod.metadata.uid, signal));
    const replacement = await client.pods.create(ns, first.egress);
    await expect(cleanProbe(session, id, saved, persist)).rejects.toThrow();
    expect((await client.pods.get(ns, pod.metadata.name)).metadata.uid).toBe(
      replacement.metadata.uid,
    );
    await client.pods.delete(
      ns,
      pod.metadata.name,
      gracefulDelete(replacement.metadata.uid, signal),
    );
    await cleanProbe(session, id, saved, persist);
    expect(fake.objects("networkpolicies", ns)).toHaveLength(0);
    expect(fake.objects("persistentvolumeclaims", ns)).toHaveLength(0);
  } finally {
    await client.close();
    await fake.close();
  }
});

it("reloads the durable plan on restart and retires it only after confirmed cleanup", async () => {
  const { ProbeCleanup, probeObjects } = await import(
    "../../src/sandbox/kubernetes/probe-cleanup.js"
  );
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
    await import("kysely");
  const { databaseHandles } = await import("../helpers/database.js");
  const { createLogger } = await import("../../src/log.js");
  const driver = new DummyDriver();
  const cluster = randomUUID();
  let saved: { run_id: string; objects: unknown } | undefined;
  let settled = false;
  let scheduled = false;
  driver.acquireConnection = async () => ({
    executeQuery: async <R>({ sql, parameters: p }: import("kysely").CompiledQuery) => {
      if (sql.startsWith("INSERT")) {
        expect(p.slice(0, 3)).toEqual([id, cluster, ns]);
        saved = { run_id: String(p[3]), objects: JSON.parse(String(p[4])) };
      } else if (sql.startsWith("SELECT")) {
        expect(p).toEqual([id, cluster, ns]);
        return { rows: saved ? [{ ...structuredClone(saved), settled, scheduled } as R] : [] };
      } else if (sql.startsWith("UPDATE") && sql.includes("interval")) {
        expect(p).toEqual([saved?.run_id, id, cluster, ns]);
        expect(scheduled).toBe(false);
        scheduled = true;
      } else if (sql.startsWith("UPDATE") && saved) {
        expect(p.slice(1)).toEqual([saved.run_id, id, cluster, ns]);
        saved.objects = JSON.parse(String(p[0]));
        return { rows: [{ run_id: saved.run_id } as R] };
      } else if (sql.startsWith("DELETE")) {
        expect(p).toEqual([saved?.run_id, id, cluster, ns]);
        saved = undefined;
      } else throw new Error("Unexpected probe ledger statement");
      return { rows: [] };
    },
    streamQuery() {
      throw new Error("Not streamed");
    },
  });
  const pool = new Kysely<unknown>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const deps = {
    ...databaseHandles(pool, createLogger("error", { write: () => {} })),
    config,
    deploymentId: id,
  };
  const restart = () => new ProbeCleanup(deps, id, cluster);
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);
  try {
    const s = { client, signal, namespace: ns, check };
    const first = deviceFixtures(config, pins, id).objects;
    const plan = probeObjects(first, deviceFixtures(config, pins, id).objects);
    const run = await restart().begin(plan);
    expect(saved).toEqual({ run_id: run, objects: plan });
    // The first sweep sees only 404s. The interrupted POST commits later.
    await restart().recover(s);
    expect(saved).toBeDefined();
    expect(scheduled).toBe(true);
    await restart().recover(s);
    expect(saved).toBeDefined();
    settled = true;
    const pvc = await client.persistentVolumeClaims.create(ns, first.pvc);
    vi.spyOn(client.persistentVolumeClaims, "delete").mockRejectedValueOnce(
      new Error("interrupted"),
    );
    await expect(restart().recover(s)).rejects.toThrow("interrupted");
    expect(saved?.objects).toContainEqual(expect.objectContaining({ uid: pvc.metadata.uid }));
    await restart().recover(s);
    expect(saved).toBeUndefined();
    expect(fake.objects("persistentvolumeclaims", ns)).toHaveLength(0);
  } finally {
    await client.close();
    await fake.close();
    await pool.destroy();
  }
});

it.each([false, true])(
  "disposes inventory and enrollment signals after completion (failure %s)",
  async (fail) => {
    const { DeviceKubernetesInventory } = await import("../../src/erasure/kubernetes-inventory.js");
    const { LOCKED_JOB_BODY } = await import("../../src/infra/schedule/locked-tick.js");
    const { DeviceKubernetesEnrollment } = await import(
      "../../src/sandbox/kubernetes/enrollment.js"
    );
    const caller = new AbortController(),
      lost = new AbortController();
    const received: AbortSignal[] = [];
    const work = async (signal: AbortSignal) => {
      received.push(signal);
      if (fail) throw new Error("interrupted");
    };
    const job = Reflect.getMetadata(LOCKED_JOB_BODY, DeviceKubernetesInventory.prototype.sweep);
    const service = Object.assign(Object.create(DeviceKubernetesEnrollment.prototype), {
      locks: {
        run: (_key: string, _opts: unknown, fn: (lock: { lost: AbortSignal }) => Promise<void>) =>
          fn({ lost: lost.signal }),
      },
      write: work,
    });
    await job.body.call({ run: work, log: { warn: vi.fn() } }, caller.signal);
    const commit = service.commit(caller.signal, {});
    if (fail) await expect(commit).rejects.toThrow("interrupted");
    else await commit;
    caller.abort();
    lost.abort();
    expect(received).toHaveLength(2);
    expect(received.map((s) => s.aborted)).toEqual([false, false]);
  },
);
