import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KubernetesClient } from "../../kubernetes/client.js";
import { canonicalJson, deviceAgent } from "../provider-transports/docker.js";
import type { DeviceProbeTargets } from "./device-probe.js";
import { deviceShapePolicy, shapeName } from "./device-shape-policy.js";
import type { DeviceKubernetesConfig } from "./objects.js";
import { insist } from "./session.js";
export interface DeviceClusterDeps {
  db: KernelDb;
  config: DeviceKubernetesConfig;
  deploymentId: string | undefined;
}
export interface DevicePins {
  sandboxImage: string;
  egressImage: string;
  agentDigest: string;
}
export function policyDigest(
  c: DeviceKubernetesConfig,
  pins: DevicePins,
  targets: DeviceProbeTargets,
) {
  return createHash("sha256")
    .update(canonicalJson({ c, pins, targets, shape: deviceShapePolicy(c) }))
    .digest("hex");
}
export async function measureDeviceCluster(
  { config: c, deploymentId }: DeviceClusterDeps,
  client: KubernetesClient,
  signal: AbortSignal,
) {
  insist(
    deploymentId &&
      deviceAgent.UUID.test(deploymentId) &&
      !["runc", "capybara-probe-runc", "capybara-probe-foreign"].includes(c.runtimeClass),
  );
  const options = { signal };
  const [system, ns, rc, policy, binding, params] = await Promise.all([
    client.namespaces.get("kube-system", options),
    client.namespaces.get(c.namespace, options),
    client.runtimeClasses.get(c.runtimeClass, options),
    client.validatingAdmissionPolicies.get(shapeName, options),
    client.validatingAdmissionPolicyBindings.get(shapeName, options),
    client.configMaps.get(c.namespace, shapeName, options),
  ]);
  for (const obj of [system, ns, rc, policy, binding, params])
    insist(!obj.metadata.deletionTimestamp);
  insist(
    system.metadata.name === "kube-system" &&
      deviceAgent.UUID.test(system.metadata.uid) &&
      ns.metadata.name === c.namespace &&
      ns.metadata.annotations?.["capybara.dev/deployment"] === deploymentId,
  );
  const psa = (field: string) => ns.metadata.labels?.[`pod-security.kubernetes.io/${field}`];
  insist(
    ["baseline", "restricted"].includes(psa("enforce") ?? "") &&
      psa("warn") === "restricted" &&
      psa("audit") === "restricted",
  );
  insist(rc.metadata.name === c.runtimeClass && rc.handler === "runsc");
  const expected = deviceShapePolicy(c);
  insist(
    policy.metadata.name === shapeName &&
      binding.metadata.name === shapeName &&
      isDeepStrictEqual(policy.spec, expected.policy.spec) &&
      isDeepStrictEqual(binding.spec, expected.binding.spec),
  );
  const { sandboxImage, egressImage, agentDigest } = params.data;
  const image = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
  insist(
    params.metadata.name === shapeName &&
      params.metadata.namespace === c.namespace &&
      sandboxImage &&
      image.test(sandboxImage) &&
      egressImage &&
      image.test(egressImage) &&
      agentDigest &&
      /^[a-f0-9]{64}$/.test(agentDigest),
  );
  const pins = { sandboxImage, egressImage, agentDigest };
  insist(
    isDeepStrictEqual(params.data, {
      ...pins,
      runtimeClass: c.runtimeClass,
      imagePullSecret: c.imagePullSecret,
      serviceAccount: c.serviceAccount,
      storageClass: c.storageClass,
    }),
  );
  return {
    clusterUid: system.metadata.uid,
    namespace: c.namespace,
    placement: { scheduling: rc.scheduling, overhead: rc.overhead },
    ...pins,
  };
}
export async function attestDeviceCluster(
  deps: DeviceClusterDeps,
  client: KubernetesClient,
  signal: AbortSignal,
  engineId?: string,
) {
  const facts = await measureDeviceCluster(deps, client, signal);
  const { clusterUid, namespace, sandboxImage, egressImage, agentDigest } = facts;
  const pins = { sandboxImage, egressImage, agentDigest };
  const { loadDeviceProbeTargets } = await import("../../kubernetes/device-probe-targets.js");
  const digest = policyDigest(deps.config, pins, await loadDeviceProbeTargets());
  const current = await sql`SELECT 1 FROM capybara.device_kubernetes_probe
 WHERE deployment_id=${deps.deploymentId} AND cluster_uid=${clusterUid} AND namespace=${namespace}
 AND ok AND policy_digest=${digest} AND checked_at BETWEEN clock_timestamp()-interval '20 minutes' AND clock_timestamp()
 ${
   engineId === undefined
     ? sql``
     : sql`AND EXISTS (SELECT 1 FROM capybara.device_kubernetes_engines
 WHERE engine_id=${engineId} AND deployment_id=${deps.deploymentId} AND cluster_uid=${clusterUid} AND namespace=${namespace} AND retired_at IS NULL)`
 }`.execute(deps.db.db);
  signal.throwIfAborted();
  insist(current.rows.length === 1);
  return facts;
}
