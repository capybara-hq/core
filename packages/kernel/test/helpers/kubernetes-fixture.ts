import { randomUUID } from "node:crypto";
import { startFakeKubernetes } from "@capybara-hq/testing";
import { vi } from "vitest";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { deviceAgent } from "../../src/sandbox/provider-transports/docker.js";
import {
  type DeviceKubernetesConfig,
  type KubernetesProfile,
  type KubernetesRoute,
  kubernetesTransport,
} from "../../src/sandbox/provider-transports/kubernetes.js";
import { clientFor } from "../kubernetes/helpers.js";
export const config: DeviceKubernetesConfig = {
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
export const id = "00000000-0000-4000-8000-000000000001";
export const profile: KubernetesProfile = {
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

export async function kubernetesFixture() {
  const ns = config.namespace;
  const signal = new AbortController().signal;
  const check = async () => signal.throwIfAborted();
  const fake = await startFakeKubernetes();
  const client = await clientFor(fake);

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
      verb === "exec" || verb === "background.start"
        ? {
            accepted: true,
            pid: 1,
            startTime: 1,
            bootId: "boot",
            incarnation: "new",
            startedAt: new Date().toISOString(),
          }
        : verb === "status"
          ? { state: "exited", exitCode: 0 }
          : verb === "tail"
            ? { chunks: [], next: 0, done: true, truncated: false }
            : verb === "file.stat"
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
  const invoke = (op: Parameters<typeof kubernetesTransport>[3], exclusive = true) =>
    withOrgScope(id, () => {
      const fs = op.method === "createFileSystem";
      const bound = {
        exclusive,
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

  return {
    fake,
    client,
    verbs,
    invoke,
    p,
    async close() {
      await client.close();
      await fake.close();
    },
  };
}
