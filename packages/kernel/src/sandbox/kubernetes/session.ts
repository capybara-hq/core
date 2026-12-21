import { isDeepStrictEqual } from "node:util";
import {
  DeviceRequestNotSentError,
  SandboxOperationOutcomeUnknownError,
  StaleFenceError,
} from "@capybara-hq/plugin-sdk";
import type { KubernetesClient } from "../../kubernetes/client.js";
import { KubernetesError } from "../../kubernetes/errors.js";
import { openExec } from "../../kubernetes/exec.js";
import type {
  ObjectMeta,
  ObjectMetaInput,
  Pod,
  PodManifest,
  RuntimeClass,
} from "../../kubernetes/types.js";
import { linkSignals } from "../../linked-signal.js";
import { AGENT_ENTRY } from "../device-engine-guard/create-body.js";
import { deviceAgent as a, DockerAgentRefusal } from "../provider-transports/docker.js";
import { prefix } from "./objects.js";

export function insist(value: unknown): asserts value {
  if (!value) throw new Error("Kubernetes device unavailable: the device could not be verified");
}
export function gracefulDelete(uid: string, signal: AbortSignal) {
  insist(a.UUID.test(uid));
  return { uid, signal, gracePeriodSeconds: 1, propagationPolicy: "Background" as const };
}
export async function read<T>(result: Promise<T>) {
  try {
    return await result;
  } catch (e) {
    if (
      e instanceof KubernetesError &&
      e.kind === "not_found" &&
      e.status === 404 &&
      e.reason === "NotFound" &&
      e.details?.code === 404
    )
      return undefined;
    throw e;
  }
}
export function stale(): never {
  throw new StaleFenceError("Another holder changed this Kubernetes device.");
}
export function owned(m: ObjectMeta, expected: ObjectMetaInput, ns: string, proxy = false) {
  insist(m.namespace === ns && m.name === expected.name && a.UUID.test(m.uid));
  for (const [key, value] of Object.entries(expected.labels ?? {})) {
    if (proxy && [`${prefix}rules`, `${prefix}fence`].includes(key)) continue;
    insist(m.labels?.[key] === value);
  }
}
export function fenceOf(m: ObjectMeta) {
  const value = m.labels?.[`${prefix}fence`];
  insist(value && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}
export type RuntimePlacement = Pick<RuntimeClass, "scheduling" | "overhead">;
export function checkPod(
  pod: Pod,
  expected: PodManifest,
  ns: string,
  placement: RuntimePlacement = {},
) {
  owned(pod.metadata, expected.metadata, ns);
  insist(!pod.metadata.deletionTimestamp);
  const spec = structuredClone(pod.spec);
  // Only documented API defaults and scheduler-owned values may differ from the submitted body.
  delete spec.nodeName;
  if (spec.schedulerName === "default-scheduler") delete spec.schedulerName;
  if (spec.serviceAccount === expected.spec.serviceAccountName) delete spec.serviceAccount;
  if (isDeepStrictEqual(spec.securityContext, {})) delete spec.securityContext;
  if (typeof spec.priority === "number") delete spec.priority;
  insist(isDeepStrictEqual(spec.nodeSelector, placement.scheduling?.nodeSelector));
  insist(isDeepStrictEqual(spec.overhead, placement.overhead?.podFixed));
  delete spec.nodeSelector;
  delete spec.overhead;
  const injected = spec.tolerations ?? [];
  insist(Array.isArray(injected));
  const actual = injected.filter(
    (t) =>
      !["node.kubernetes.io/not-ready", "node.kubernetes.io/unreachable"].some((key) =>
        isDeepStrictEqual(t, {
          key,
          operator: "Exists",
          effect: "NoExecute",
          tolerationSeconds: 300,
        }),
      ),
  );
  insist(isDeepStrictEqual(actual, placement.scheduling?.tolerations ?? []));
  delete spec.tolerations;
  for (const c of [...spec.containers, ...(spec.initContainers ?? [])]) {
    if (c.terminationMessagePath === "/dev/termination-log") delete c.terminationMessagePath;
    if (c.terminationMessagePolicy === "File") delete c.terminationMessagePolicy;
  }
  insist(isDeepStrictEqual(spec, expected.spec));
}
export function ready(pod: Pod, expected: PodManifest) {
  const status = pod.status;
  if (
    status?.phase === "Failed" ||
    status?.phase === "Succeeded" ||
    [...(status?.containerStatuses ?? []), ...(status?.initContainerStatuses ?? [])].some((c) =>
      ["ErrImagePull", "ImagePullBackOff"].includes(c.state?.waiting?.reason ?? ""),
    )
  )
    throw new Error("Device launch failed. Check the pinned images and storage class.");
  if (
    status?.phase !== "Running" ||
    !status.conditions?.some((c) => c.type === "Ready" && c.status === "True")
  )
    return false;
  for (const c of [...expected.spec.containers, ...(expected.spec.initContainers ?? [])]) {
    const init = c.name === "layout";
    const found = (init ? status.initContainerStatuses : status.containerStatuses)?.find(
      (v) => v.name === c.name,
    );
    insist(
      found?.imageID?.endsWith(c.image.slice(c.image.lastIndexOf("@") + 1)) &&
        (init ? found?.state?.terminated?.exitCode === 0 : found?.ready === true),
    );
  }
  return true;
}
export type Check = () => Promise<void>;
export interface Session {
  client: KubernetesClient;
  namespace: string;
  signal: AbortSignal;
  check: Check;
}
export async function waitFor<T>(
  s: Session,
  ms: number,
  attempt: () => Promise<T | undefined>,
): Promise<T> {
  const end = performance.now() + ms;
  for (let delay = 50; performance.now() < end; delay = Math.min(1000, delay * 2)) {
    await s.check();
    const result = await attempt();
    if (result !== undefined) return result;
    await a.pause(delay, s.signal);
  }
  throw new Error("Kubernetes device capacity or readiness deadline exceeded");
}
export async function remove(
  s: Session,
  resource: Pick<KubernetesClient["pods"], "delete"> & {
    get(ns: string, name: string, o: { signal: AbortSignal }): Promise<{ metadata: ObjectMeta }>;
  },
  m: ObjectMeta,
  strict = false,
) {
  await s.check();
  try {
    await resource.delete(s.namespace, m.name, gracefulDelete(m.uid, s.signal));
  } catch (e) {
    if (!(e instanceof KubernetesError)) throw e;
    if (e.kind === "conflict" || (strict && e.kind === "not_found")) stale();
    if (e.kind !== "not_found") throw e;
  }
  await waitFor(s, 30000, async () => {
    const current = await read(resource.get(s.namespace, m.name, { signal: s.signal }));
    if (!current) return true;
    if (current.metadata.uid !== m.uid) stale();
    return undefined;
  });
}
let streams = 0;
export interface AgentSession extends Session {
  name: string;
  uid: string;
  agentDigest: string;
  incarnation?: string | undefined;
  maxConcurrentExecs: number;
}
export async function exchange(
  s: AgentSession,
  sub: string,
  fields: Record<string, unknown> = {},
  ids: readonly string[] = [],
) {
  insist(ids.every((id) => a.TAG_V7.test(id)) && (s.incarnation || sub === "settle"));
  const input = a.requestFrame({
    ...fields,
    v: 2,
    agentDigest: s.agentDigest,
    ...(s.incarnation ? { incarnation: s.incarnation } : {}),
  });
  if (streams >= s.maxConcurrentExecs)
    throw new DeviceRequestNotSentError("Kubernetes device exec capacity reached.");
  streams++;
  const deadline = linkSignals([s.signal]);
  deadline.deadline(60000);
  const signal = deadline.signal;
  async function verify() {
    await s.check();
    const pod = await s.client.pods.get(s.namespace, s.name, { signal });
    insist(
      pod.metadata.uid === s.uid &&
        pod.metadata.name === s.name &&
        pod.metadata.namespace === s.namespace &&
        !pod.metadata.deletionTimestamp &&
        pod.status?.phase === "Running",
    );
  }
  try {
    await verify();
    const stream = await openExec(s.client.connection, {
      namespace: s.namespace,
      pod: s.name,
      container: "device",
      command: [AGENT_ENTRY, sub, ...ids],
      stdin: true,
      signal,
    }).catch((error) => {
      if (error instanceof KubernetesError && error.status !== undefined && error.status >= 400)
        throw new DeviceRequestNotSentError("The API server refused the device exec upgrade.");
      throw error;
    });
    try {
      async function collect(channel: NodeJS.ReadableStream, limit: number) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const data of channel) {
          const chunk = Buffer.from(data);
          size += chunk.length;
          insist(size <= limit);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      }
      const [stdout] = await Promise.all([
        collect(stream.stdout, a.REPLY_MAX + 4),
        collect(stream.stderr, 65536),
        stream.result,
        stream.write(input).then(() => stream.endStdin()),
      ]);
      await verify();
      return a.agentResult(sub, stdout);
    } finally {
      stream.close();
    }
  } catch (e) {
    if (e instanceof DockerAgentRefusal || e instanceof DeviceRequestNotSentError) throw e;
    throw new SandboxOperationOutcomeUnknownError("Kubernetes device exec could not be confirmed.");
  } finally {
    deadline.dispose();
    streams--;
  }
}
