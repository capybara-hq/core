import { KubernetesClient } from "../../kubernetes/client.js";
import { loadInClusterConnection } from "../../kubernetes/in-cluster.js";
import { linkSignals } from "../../linked-signal.js";
import type {
  DockerStopIdentity,
  StopTarget,
  StopTransport,
} from "../provider-transports/contracts.js";
import { deviceAgent as a, dockerNames } from "../provider-transports/docker.js";
import { attestDeviceCluster, type DeviceClusterDeps } from "./attest.js";
import { prefix } from "./objects.js";
import { type AgentSession, exchange, insist, read, remove } from "./session.js";

type Route = DockerStopIdentity & { cleanupCredentialRef: string; incarnation: string | null };
export function authorizeRetirement(route: Route, target: StopTarget) {
  const t = target.transport;
  return (
    t.kind === "kubernetes" &&
    route.provider === "device-kubernetes" &&
    target.provider === route.provider &&
    target.deviceId === route.deviceId &&
    target.orgId === route.orgId &&
    target.generation === route.generation &&
    target.instanceId === route.resourceId &&
    t.resourceId === route.resourceId &&
    t.allocationId === route.allocationId &&
    t.engineId === route.engineId &&
    t.deploymentId === route.deploymentId &&
    t.cleanupCredentialRef === route.cleanupCredentialRef &&
    route.cleanupCredentialRef === "" &&
    route.role === "instance" &&
    a.UUID.test(route.resourceId) &&
    a.UUID.test(route.deviceId) &&
    a.UUID.test(route.generation)
  );
}
async function inspect(s: AgentSession) {
  await s.check();
  const pod = await read(s.client.pods.get(s.namespace, s.name, { signal: s.signal }));
  if (pod)
    insist(
      pod.metadata.namespace === s.namespace &&
        pod.metadata.name === s.name &&
        a.UUID.test(pod.metadata.uid),
    );
  await s.check();
  return pod;
}
/** A tombstone alone is insufficient. Re-read the UID and verify terminal status after kill. */
export async function verifyStop(s: AgentSession, tag?: string) {
  const pod = await inspect(s);
  if (!pod || pod.metadata.uid !== s.uid) return true;
  if (pod.metadata.deletionTimestamp || pod.status?.phase !== "Running" || !tag) return false;
  const state = a.statusValue(await exchange(s, "status", {}, [tag]));
  await s.check();
  return state.state === "exited";
}
export function kubernetesStopTransport(deps: DeviceClusterDeps, route: Route): StopTransport {
  return {
    async stop(target, signal, track) {
      insist(authorizeRetirement(route, target) && route.deploymentId === deps.deploymentId);
      const deadline = linkSignals([signal]);
      deadline.deadline(10000);
      async function send() {
        const client = new KubernetesClient(await loadInClusterConnection());
        try {
          const check = async () => {
            deadline.signal.throwIfAborted();
            await target.check();
            const facts = await attestDeviceCluster(deps, client, deadline.signal, route.engineId);
            await target.check();
            return facts.agentDigest;
          };
          const s: AgentSession = {
            client,
            signal: deadline.signal,
            check: async () => {
              await check();
            },
            namespace: deps.config.namespace,
            name: dockerNames(route.deviceId, route.generation).container,
            uid: route.resourceId,
            agentDigest: await check(),
            incarnation: route.incarnation ?? undefined,
            maxConcurrentExecs: deps.config.maxConcurrentExecs,
          };
          const pod = await inspect(s);
          const op = target.obligation;
          if (pod && pod.metadata.uid === s.uid) {
            const m = pod.metadata;
            insist(
              !m.deletionTimestamp &&
                m.labels?.[`${prefix}allocation`] === route.allocationId &&
                m.labels[`${prefix}device`] === target.deviceId &&
                m.labels[`${prefix}deployment`] === route.deploymentId &&
                m.labels[`${prefix}generation`] === target.generation &&
                m.labels[`${prefix}role`] === "instance" &&
                m.labels[`${prefix}owner`] === "kernel" &&
                m.labels[`${prefix}fence`] === route.fence,
            );
            if (op.kind === "shutdown") await remove(s, client.pods, m);
            else {
              insist(op.kind === "kill" && pod.status?.phase === "Running" && s.incarnation);
              const tags = [op.tag];
              insist(
                a
                  .killValue(await exchange(s, "kill", { tags }, tags), tags)
                  .stopped.includes(op.tag),
              );
            }
          }
          insist(await verifyStop(s, op.kind === "kill" ? op.tag : undefined));
          await check();
        } finally {
          await client.close();
        }
      }
      try {
        const pending = send();
        track?.(pending);
        await pending;
        return { target, descendantsExited: true, admissionFenced: true };
      } finally {
        deadline.dispose();
      }
    },
  };
}
