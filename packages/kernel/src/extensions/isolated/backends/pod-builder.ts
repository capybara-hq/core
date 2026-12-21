import { isDeepStrictEqual } from "node:util";
import type { SandboxClusterConfig } from "../../../config/schema.js";
import type {
  ContainerManifest,
  OwnerReference,
  Pod,
  PodManifest,
} from "../../../kubernetes/types.js";
import type { SandboxStartOptions } from "../backend.js";
import { ExtensionSandboxError } from "../sandbox.js";

export const sandboxLabels = { "capybara.dev/sandbox": "true" };
export function buildSandboxPod(
  config: SandboxClusterConfig,
  image: string,
  owner: OwnerReference,
  lane: Pick<SandboxStartOptions, "sandboxId" | "laneClass" | "priority" | "postgres">,
  fingerprint: string,
  digest: string,
): PodManifest {
  const { memory, cpu } = config.classes[lane.laneClass];
  const memoryBytes = Number(memory.slice(0, -2)) * 1048576;
  const millicores = Number(cpu.slice(0, -1));
  const limits = { memory, cpu, "ephemeral-storage": "128Mi" };
  const link = [config.podIp, String(config.linkPort), fingerprint, lane.sandboxId, digest];
  // Entry checks memory against one quarter of the supplied budget and CPU against whole cores.
  const args = [
    String(memoryBytes),
    String(millicores * 1e6),
    String(memoryBytes * 4),
    String(Math.ceil(millicores / 1000)),
    "kubernetes",
    ...link,
    String(lane.postgres?.port ?? 0),
  ];
  const identity = {
    runAsNonRoot: true,
    runAsUser: 10001,
    runAsGroup: 10001,
    seccompProfile: { type: "RuntimeDefault" as const },
  };
  function container(fetch: boolean): ContainerManifest {
    return {
      name: fetch ? "fetch" : "extension",
      image: `${config.imageRepository}@${image}`,
      imagePullPolicy: "IfNotPresent",
      args: fetch ? ["fetch", ...link] : args,
      securityContext: {
        ...identity,
        runAsUser: fetch ? 10002 : 10001,
        capabilities: { drop: ["ALL"] },
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
      },
      resources: { requests: limits, limits },
      volumeMounts: [
        { name: "package", mountPath: "/app/extension", readOnly: !fetch },
        ...(fetch
          ? []
          : [
              { name: "run", mountPath: "/run" },
              { name: "tmp", mountPath: "/tmp" },
            ]),
        // Bookworm links /var/run to /run. Mount the token after its parent.
        { name: "token", mountPath: "/var/run/capybara", readOnly: true },
      ],
    };
  }
  return {
    metadata: {
      name: `capybara-ext-${lane.sandboxId}`,
      labels: { ...sandboxLabels, "capybara.dev/lane": lane.sandboxId },
      annotations: { "capybara.dev/launch-wait-ms": String(config.launchWaitMs) },
      ownerReferences: [owner],
    },
    spec: {
      runtimeClassName: config.runtimeClass,
      priorityClassName: `capybara-sandbox-${lane.priority}`,
      restartPolicy: "Never",
      serviceAccountName: "capybara-sandbox",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      hostname: "extension",
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      terminationGracePeriodSeconds: 1,
      securityContext: { ...identity, fsGroup: 10001 },
      imagePullSecrets: config.imagePullSecrets.map((name) => ({ name })),
      initContainers: [container(true)],
      containers: [container(false)],
      volumes: [
        { name: "package", emptyDir: { sizeLimit: "96Mi" } },
        { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
        { name: "run", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
        {
          name: "token",
          projected: {
            defaultMode: 420,
            sources: [
              {
                serviceAccountToken: {
                  audience: "capybara-sandbox",
                  expirationSeconds: 600,
                  path: "token",
                },
              },
            ],
          },
        },
      ],
    },
  };
}

// Compare the admitted workload including args, mounts and all security fields. Kubernetes
// omits false booleans, canonicalizes quantities and injects scheduling and log defaults.
function canonical(spec: object) {
  const { nodeName, priority, nodeSelector, tolerations, overhead, ...rest } = spec as Record<
    string,
    unknown
  >;
  const json = JSON.stringify(rest, (key, value) => {
    if (value === false && ["hostNetwork", "hostPID", "hostIPC", "readOnly"].includes(key)) return;
    if (key === "imagePullSecrets" && Array.isArray(value) && !value.length) return;
    if (key === "cpu" && typeof value === "string" && /^\d+m?$/.test(value))
      return value.endsWith("m") ? parseInt(value, 10) : Number(value) * 1000;
    if (key === "memory" && typeof value === "string" && /^\d+[MG]i$/.test(value))
      return parseInt(value, 10) * (value.endsWith("Gi") ? 1024 : 1);
    if (
      (key === "schedulerName" && value === "default-scheduler") ||
      (key === "serviceAccount" && value === "capybara-sandbox") ||
      (key === "preemptionPolicy" && value === "Never") ||
      (key === "terminationMessagePath" && value === "/dev/termination-log") ||
      (key === "terminationMessagePolicy" && value === "File")
    )
      return;
    return value;
  });
  return JSON.parse(json);
}
export function assertSandboxPod(expected: PodManifest, pod: Pod) {
  if (
    pod.metadata.name !== expected.metadata.name ||
    pod.metadata.deletionTimestamp ||
    !isDeepStrictEqual(pod.metadata.ownerReferences, expected.metadata.ownerReferences) ||
    !isDeepStrictEqual(pod.metadata.labels, expected.metadata.labels) ||
    !isDeepStrictEqual(canonical(pod.spec), canonical(expected.spec))
  )
    throw new ExtensionSandboxError("Kubernetes changed the sandbox pod");
}
