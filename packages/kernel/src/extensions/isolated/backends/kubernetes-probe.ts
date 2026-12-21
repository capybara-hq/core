import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { SandboxClusterConfig } from "../../../config/schema.js";
import type { KubernetesClient } from "../../../kubernetes/client.js";
import { KubernetesError } from "../../../kubernetes/errors.js";
import type { OwnerReference, PodManifest, ResourceAttributes } from "../../../kubernetes/types.js";
import { linkSignals } from "../../../linked-signal.js";
import type { SandboxCheck, SandboxProbe } from "../backend.js";
import { removePod, terminal } from "./ownership.js";
import { assertSandboxPod, buildSandboxPod } from "./pod-builder.js";

export const policyName = "capybara-sandbox-shape";
const classes = ["capybara-probe-runc", "capybara-probe-foreign"];
function access({ namespace, runtimeClass }: SandboxClusterConfig) {
  const reviews: ResourceAttributes[] = [
    { resource: "tokenreviews", group: "authentication.k8s.io", verb: "create" },
  ];
  for (const [resource, group, verbs] of [
    ["pods", "", "create get list watch delete"],
    ["leases", "coordination.k8s.io", "create get list update delete"],
    ["resourcequotas", "", "get list watch"],
  ] as const)
    for (const verb of verbs.split(" ")) reviews.push({ resource, group, verb, namespace });
  for (const [resource, group, names] of [
    ["runtimeclasses", "node.k8s.io", [runtimeClass, ...classes]],
    ["namespaces", "", ["kube-system", namespace]],
    ["validatingadmissionpolicies", "admissionregistration.k8s.io", [policyName]],
    ["validatingadmissionpolicybindings", "admissionregistration.k8s.io", [policyName]],
  ] as const)
    for (const name of names) reviews.push({ resource, group, name, verb: "get" });
  return reviews;
}
function requireCheck(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified sandbox");
}
async function admission(
  client: KubernetesClient,
  ns: string,
  pod: PodManifest,
  signal: AbortSignal,
) {
  for (const name of classes)
    requireCheck(
      (await client.runtimeClasses.get(name, { signal })).handler ===
        (name === classes[0] ? "runc" : "runsc"),
    );
  await client.pods.dryRunCreate(ns, pod, { signal });
  const missing = structuredClone(pod);
  delete missing.spec.runtimeClassName;
  const foreign = structuredClone(pod);
  const container = foreign.spec.containers[0];
  requireCheck(container);
  container.image = `invalid.invalid/foreign@${container.image.split("@")[1]}`;
  const host = structuredClone(pod);
  requireCheck(host.spec.volumes);
  host.spec.volumes.push(Object.assign({ name: "host" }, { hostPath: { path: "/" } }));
  for (const bad of [
    missing,
    ...classes.map((runtimeClassName) => ({ ...pod, spec: { ...pod.spec, runtimeClassName } })),
    foreign,
    host,
  ]) {
    try {
      await client.pods.dryRunCreate(ns, bad, { signal });
    } catch (error) {
      requireCheck(
        error instanceof KubernetesError &&
          (error.kind === "invalid" || error.kind === "forbidden"),
      );
      const message = error.details?.message ?? error.message;
      requireCheck(
        (error.status === 422 &&
          error.reason === "Invalid" &&
          message.includes(`ValidatingAdmissionPolicy '${policyName}'`) &&
          message.includes(`binding '${policyName}'`)) ||
          (bad === host &&
            error.status === 403 &&
            error.reason === "Forbidden" &&
            /violates PodSecurity.*hostPath/i.test(message)),
      );
      continue;
    }
    throw Error("Unexpected admission");
  }
}
type Session = { listener: { fingerprint: string }; owner: OwnerReference; signal: AbortSignal };
export function failed(check: SandboxCheck): SandboxProbe {
  return { ok: false, check, message: `Kubernetes isolation check failed: ${check}` };
}
export async function checkCluster(
  client: KubernetesClient,
  config: SandboxClusterConfig,
  image: string,
  session: () => Promise<Session>,
  postgres: () => Promise<void>,
  source: AbortSignal,
  verifyPolicy: () => Promise<void>,
): Promise<SandboxProbe> {
  let check: SandboxCheck = "api_access";
  const linked = linkSignals([source]);
  const { signal } = linked;
  const { namespace: ns, podIp, linkPort } = config;
  let reached = false;
  const counter = createServer((socket) => {
    reached = true;
    socket.destroy();
  });
  try {
    for (const attrs of access(config)) {
      const review = await client.selfSubjectAccessReview(attrs, { signal });
      requireCheck(review.allowed && !review.denied && !review.evaluationError);
    }
    check = "runtime_class";
    requireCheck(
      (await client.runtimeClasses.get(config.runtimeClass, { signal })).handler === "runsc",
    );
    check = "admission_policy";
    await verifyPolicy();
    check = "network_policy";
    const current = await session();
    linked.follow(current.signal);
    signal.throwIfAborted();
    counter.listen(0, podIp);
    await once(counter, "listening", { signal });
    const address = counter.address();
    requireCheck(address && typeof address !== "string");
    const { fingerprint } = current.listener;
    const pod = buildSandboxPod(
      config,
      image,
      current.owner,
      { sandboxId: randomUUID(), laneClass: "standard", priority: "demand" },
      fingerprint,
      "0".repeat(64),
    );
    const { spec } = pod;
    spec.activeDeadlineSeconds = 90;
    const init = spec.initContainers?.[0];
    const main = spec.containers[0];
    requireCheck(init && main?.args);
    init.args = ["probe-init"];
    main.args = [
      ...main.args.slice(0, 5),
      "probe",
      podIp,
      String(linkPort),
      fingerprint,
      String(address.port),
      client.connection.host,
      String(client.connection.port),
    ];
    check = "admission_policy";
    await admission(client, ns, pod, signal);
    check = "network_policy";
    let actual = await client.pods.create(ns, pod, { signal });
    const { uid, name } = actual.metadata;
    requireCheck(name === pod.metadata.name && uid);
    try {
      for (;;) {
        requireCheck(actual.metadata.uid === uid);
        assertSandboxPod(pod, actual);
        if (terminal(actual)) break;
        await delay(500, undefined, { signal });
        actual = await client.pods.get(ns, name, { signal });
      }
      const status = actual.status;
      requireCheck(!reached && status?.phase === "Succeeded");
      check = "image";
      for (const [statuses, expected] of [
        [status.containerStatuses, "extension"],
        [status.initContainerStatuses, "fetch"],
      ] as const) {
        const c = statuses?.[0];
        requireCheck(
          statuses?.length === 1 &&
            c?.name === expected &&
            c.state?.terminated?.exitCode === 0 &&
            (c.imageID === image || c.imageID?.endsWith(`@${image}`)),
        );
      }
    } finally {
      await removePod(client, ns, name, uid);
    }
    check = "postgres_socket";
    await postgres();
    signal.throwIfAborted();
    return { ok: true };
  } catch {
    return failed(check);
  } finally {
    counter.close();
    linked.dispose();
  }
}
export interface ProbeRow {
  checked_at: Date;
  ok: boolean;
  fresh: boolean;
  cluster_uid: string;
  namespace: string;
  policy_digest: string;
  failed_check: SandboxCheck | null;
}
export function probeResult(
  row: ProbeRow | undefined,
  uid: string,
  ns: string,
  digest: string,
): SandboxProbe {
  if (!row || !Number.isFinite(row.checked_at?.getTime())) return failed("network_policy");
  const checkedAt = row.checked_at;
  if (!row.fresh) return { ...failed("network_policy"), checkedAt };
  if (!row.ok) return { ...failed(row.failed_check ?? "network_policy"), checkedAt };
  if (
    row.cluster_uid !== uid ||
    row.namespace !== ns ||
    row.policy_digest !== digest ||
    row.failed_check !== null
  )
    return { ...failed("network_policy"), checkedAt };
  return { ok: true, checkedAt };
}
