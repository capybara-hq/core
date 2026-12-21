import { randomUUID } from "node:crypto";
import { startFakeKubernetes } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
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
import {
  type DeviceKubernetesConfig,
  deviceObjects,
  gracefulDelete,
  type KubernetesProfile,
  type KubernetesRoute,
  kubernetesTransport,
} from "../../src/sandbox/provider-transports/kubernetes.js";
import { clientFor } from "../kubernetes/helpers.js";

const config: DeviceKubernetesConfig = {
  namespace: "capybara-devices",
  runtimeClass: "capybara-gvisor",
  storageClass: "sandbox-block",
  storageMinimumMb: 20480,
  egressDeniedCidrs: [],
  apiServerPublicCidrs: ["203.0.113.7/32"],
  imagePullSecret: "",
  launchWaitMs: 120000,
  maxConcurrentExecs: 64,
  serviceAccount: "capybara-device",
};
const id = "00000000-0000-4000-8000-000000000001";
const profile: KubernetesProfile = {
  identity: {
    provider: "device-kubernetes",
    orgId: id,
    deviceId: id,
    deploymentId: id,
    engineId: id,
    generation: "1",
    allocationId: id,
    resourceId: "",
    fence: "1",
    role: "instance",
  },
  fileSystem: { allocationId: id },
  image: `example/device@sha256:${"a".repeat(64)}`,
  egressImage: `example/proxy@sha256:${"b".repeat(64)}`,
  agentDigest: "d".repeat(64),
  runtime: "runsc",
  egress: { network: "cap-sandbox", deniedCidrs: [], refuseOpenNetwork: false },
  memory: 512 * 1024 ** 2,
  nanoCpus: 500000000,
  diskMb: 500,
};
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
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);
  try {
    const p = structuredClone(profile);
    p.identity = { ...p.identity, generation: randomUUID(), allocationId: randomUUID() };
    const route: KubernetesRoute = {
      client,
      config,
      origin: `kubernetes:${ns}`,
      engineId: id,
      deploymentId: id,
      attest: async () => ({}),
      close: () => client.close(),
      verifiedIncarnation: async (v) => {
        p.incarnation = v;
      },
      bind: async (_, uid) => {
        if (uid !== `cap-device-${id}`) p.identity = { ...p.identity, resourceId: uid };
        return true;
      },
    };
    const verbs: string[] = [];
    fake.onExec((session) => {
      const verb = session.command[1];
      if (!verb) throw new Error();
      verbs.push(verb);
      const value =
        verb === "file.stat"
          ? null
          : verb === "settle"
            ? { incarnation: "new", swept: 0 }
            : verb === "harden"
              ? { incarnation: "new", hardened: true }
              : {
                  contract: 2,
                  treeSha256: p.agentDigest,
                  ptraceScope: "absent",
                  workspaceChecked: true,
                  seccomp: 2,
                };
      session.stdout(deviceAgent.requestFrame({ t: "result", ok: true, value }));
    });
    const create = client.pods.create;
    vi.spyOn(client.pods, "create").mockImplementation(async (...args) => {
      const pod = await create(...args);
      const status = (c: { name: string; image: string }) => ({
        name: c.name,
        imageID: c.image,
        ready: true,
        state: { terminated: { exitCode: 0 } },
      });
      fake.setPodStatus(ns, pod.metadata.name, {
        phase: "Running",
        podIP: "10.1.2.3",
        conditions: [{ type: "Ready", status: "True" }],
        containerStatuses: pod.spec.containers.map(status),
        initContainerStatuses: pod.spec.initContainers?.map(status),
      });
      return pod;
    });
    const invoke = (op: Parameters<typeof kubernetesTransport>[3]) =>
      withOrgScope(id, () => {
        const fs = op.method === "createFileSystem";
        const bound = {
          exclusive: true,
          orgId: id,
          deviceId: id,
          provider: p.identity.provider,
          method: op.method,
          signal,
          check,
          parentDeadline: performance.now() + 5000,
          generation: fs ? id : p.identity.allocationId,
          instanceId: fs
            ? `cap-device-${id}`
            : p.identity.resourceId || `cap-device-${id}-g${p.identity.generation}`,
        } as Parameters<typeof kubernetesTransport>[2];
        const shape = fs
          ? { ...p, identity: { ...p.identity, role: "workspace", allocationId: id } }
          : p;
        return kubernetesTransport(route, shape, bound, op, "ref").dispatch(bound, {
          step: op.method,
          localIds: op.method.startsWith("create") ? [] : ["ref"],
        });
      });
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
    await client.close();
    await fake.close();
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
