import type {
  NetworkPolicyManifest,
  PersistentVolumeClaimManifest,
  PodManifest,
} from "../../kubernetes/types.js";
import { EGRESS_HEALTHCHECK } from "../device-engine-guard/create-body.js";
import {
  deviceAgent as agent,
  type DockerNetwork,
  type DockerProfile,
  dockerNames,
} from "../provider-transports/docker.js";

export interface DeviceKubernetesConfig {
  namespace: string;
  runtimeClass: string;
  storageClass: string;
  storageMinimumMb: number;
  egressDeniedCidrs: readonly string[];
  apiServerPublicCidrs: readonly string[];
  imagePullSecret: string;
  launchWaitMs: number;
  maxConcurrentExecs: number;
  serviceAccount: string;
}
export type KubernetesProfile = DockerProfile & { incarnation?: string };
export const prefix = "capybara.dev/";
export function quantity(mib: number) {
  return mib % 1024 === 0 ? `${mib / 1024}Gi` : `${mib}Mi`;
}
export function exclusions(c: DeviceKubernetesConfig) {
  return [
    ...new Set([
      "0.0.0.0/8",
      "10.0.0.0/8",
      "100.64.0.0/10",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "172.16.0.0/12",
      "192.0.0.0/24",
      "192.0.2.0/24",
      "192.88.99.0/24",
      "192.168.0.0/16",
      "198.18.0.0/15",
      "198.51.100.0/24",
      "203.0.113.0/24",
      "224.0.0.0/4",
      "240.0.0.0/4",
      "::/96",
      "::ffff:0:0/96",
      "64:ff9b::/96",
      "64:ff9b:1::/48",
      "100::/64",
      "2001::/23",
      "2001:db8::/32",
      "2002::/16",
      "fc00::/7",
      "fe80::/10",
      "fec0::/10",
      "ff00::/8",
      ...c.egressDeniedCidrs,
      ...c.apiServerPublicCidrs,
    ]),
  ].sort();
}
export function deviceObjects(
  c: DeviceKubernetesConfig,
  profile: KubernetesProfile,
  network: DockerNetwork,
) {
  const i = profile.identity;
  const n = dockerNames(i.deviceId, i.generation);
  const p = {
    ...profile,
    egress: {
      ...profile.egress,
      deniedCidrs: [
        ...new Set([
          ...profile.egress.deniedCidrs,
          ...c.egressDeniedCidrs,
          ...c.apiServerPublicCidrs,
        ]),
      ],
    },
  };
  const rules = agent.egressRules(p, network.publicNetwork);
  const digest = `r${Buffer.from(agent.rulesDigest(p, rules), "hex").toString("base64url")}r`;
  const selector = (role: string) => ({ [`${prefix}device`]: i.deviceId, [`${prefix}role`]: role });
  const metadata = (name: string, role: string) => ({
    name,
    labels: {
      ...selector(role),
      [`${prefix}deployment`]: i.deploymentId,
      [`${prefix}owner`]: "kernel",
      [`${prefix}allocation`]: role === "filesystem" ? p.fileSystem.allocationId : i.allocationId,
      ...(role === "instance" || role === "egress"
        ? {
            [`${prefix}generation`]: i.generation,
            [`${prefix}fence`]: role === "egress" ? network.networkFence : i.fence,
          }
        : {}),
      ...(role === "egress" ? { [`${prefix}rules`]: digest } : {}),
    },
  });
  const pvc: PersistentVolumeClaimManifest = {
    metadata: metadata(n.fileSystem, "filesystem"),
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: c.storageClass,
      volumeMode: "Filesystem",
      resources: {
        requests: {
          storage: quantity(Math.max(c.storageMinimumMb, p.fileSystem.diskMb ?? p.diskMb)),
        },
      },
    },
  };
  const common = {
    runtimeClassName: c.runtimeClass,
    restartPolicy: "Never" as const,
    automountServiceAccountToken: false,
    serviceAccountName: c.serviceAccount,
    enableServiceLinks: false,
    terminationGracePeriodSeconds: 5,
    priorityClassName: "capybara-device",
    preemptionPolicy: "Never",
    ...(c.imagePullSecret ? { imagePullSecrets: [{ name: c.imagePullSecret }] } : {}),
  };
  const ctx = {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    seccompProfile: { type: "RuntimeDefault" as const },
  };
  const { tmpMb, shm } = agent.sizes(p);
  const shmMb = shm / 1024 ** 2;
  const resources = (limits: Record<string, string>) => ({ requests: limits, limits });
  const base = {
    image: p.image,
    imagePullPolicy: "IfNotPresent" as const,
    securityContext: {
      ...ctx,
      privileged: false,
      procMount: "Default",
      runAsUser: 0,
      runAsGroup: 0,
      runAsNonRoot: false,
      capabilities: { drop: ["ALL"], add: ["CHOWN", "KILL", "SETGID", "SETUID"] },
    },
    resources: resources({
      cpu: p.nanoCpus % 1e9 === 0 ? String(p.nanoCpus / 1e9) : `${p.nanoCpus / 1e6}m`,
      memory: quantity(p.memory / 1024 ** 2),
      "ephemeral-storage": quantity(tmpMb + shmMb + 72),
    }),
  };
  const temp = [
    { name: "tmp", mountPath: "/tmp" },
    { name: "runcap", mountPath: "/run/cap" },
  ];
  const instance: PodManifest = {
    metadata: metadata(n.container, "instance"),
    spec: {
      ...common,
      hostname: "device",
      shareProcessNamespace: false,
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      volumes: [
        { name: "fs", persistentVolumeClaim: { claimName: n.fileSystem } },
        ...Object.entries({ tmp: tmpMb, runcap: 8, shm: shmMb }).map(([name, size]) => ({
          name,
          emptyDir: { medium: "Memory" as const, sizeLimit: quantity(size) },
        })),
      ],
      initContainers: [
        {
          ...base,
          name: "layout",
          command: ["/opt/cap/supervisor", "layout", p.agentDigest],
          volumeMounts: [{ name: "fs", mountPath: "/mnt/fs" }, ...temp],
        },
      ],
      containers: [
        {
          ...base,
          name: "device",
          command: ["/opt/cap/init"],
          workingDir: "/workspace",
          env: [{ name: "LANG", value: "C.UTF-8" }],
          volumeMounts: [
            { name: "fs", mountPath: "/workspace", subPath: "ws" },
            { name: "fs", mountPath: "/skills", subPath: "skills", readOnly: true },
            { name: "fs", mountPath: "/opt/capybara/skills", subPath: "skills" },
            { name: "fs", mountPath: "/var/lib/capybara", subPath: "state" },
            ...temp,
            { name: "shm", mountPath: "/dev/shm" },
          ],
        },
      ],
    },
  };
  const proxy = {
    name: "egress",
    image: p.egressImage,
    imagePullPolicy: "IfNotPresent" as const,
    securityContext: {
      ...ctx,
      runAsUser: 1000,
      runAsNonRoot: true,
      capabilities: { drop: ["ALL"] },
    },
    resources: resources({ cpu: "500m", memory: "128Mi" }),
    env: agent
      .egressEnv(p, rules, network.networkFence)
      .map((v) => ({ name: v.slice(0, v.indexOf("=")), value: v.slice(v.indexOf("=") + 1) })),
    readinessProbe: {
      exec: { command: EGRESS_HEALTHCHECK.Test.slice(1) },
      timeoutSeconds: 2,
      periodSeconds: 2,
      successThreshold: 1,
      failureThreshold: 3,
    },
  };
  const egress: PodManifest = {
    metadata: metadata(n.egress, "egress"),
    spec: { ...common, dnsPolicy: "ClusterFirst", containers: [proxy] },
  };
  const peer = (role: string) => ({ podSelector: { matchLabels: selector(role) } });
  const ports = [3128, 1080].map((port) => ({ port, protocol: "TCP" as const }));
  const policies: NetworkPolicyManifest[] = [
    {
      metadata: metadata(n.fileSystem, "policy"),
      spec: {
        ...peer("instance"),
        policyTypes: ["Ingress", "Egress"],
        egress: [{ to: [peer("egress")], ports }],
      },
    },
    {
      metadata: metadata(n.egress, "policy"),
      spec: {
        ...peer("egress"),
        policyTypes: ["Ingress", "Egress"],
        ingress: [{ from: [peer("instance")], ports }],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
                },
                podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
              },
            ],
            ports: [
              { protocol: "TCP", port: 53 },
              { protocol: "UDP", port: 53 },
            ],
          },
          {
            to: ["0.0.0.0/0", "::/0"].map((cidr) => ({
              ipBlock: {
                cidr,
                except: exclusions(c).filter((x) => x.includes(":") === cidr.includes(":")),
              },
            })),
          },
        ],
      },
    },
  ];
  return { pvc, instance, egress, policies };
}
