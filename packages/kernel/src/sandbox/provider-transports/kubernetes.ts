import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { FileSystemGoneError, SandboxGoneError, StaleFenceError } from "@capybara-hq/plugin-sdk";
import { KubernetesClient, listAll } from "../../kubernetes/client.js";
import { KubernetesError } from "../../kubernetes/errors.js";
import { loadInClusterConnection } from "../../kubernetes/in-cluster.js";
import type { PodManifest } from "../../kubernetes/types.js";
import { attestDeviceCluster, type DeviceClusterDeps } from "../kubernetes/attest.js";
import {
  type DeviceKubernetesConfig,
  deviceObjects,
  type KubernetesProfile,
  prefix,
} from "../kubernetes/objects.js";
import {
  type AgentSession,
  checkPod,
  exchange,
  fenceOf,
  gracefulDelete,
  insist,
  owned,
  type RuntimePlacement,
  read,
  ready,
  remove,
  stale,
  waitFor,
} from "../kubernetes/session.js";
import { NetworkRepublishRequiredError } from "../network-republish.js";
import type { BoundDeviceCall } from "../provider-dispatch.js";
import type { ExecCredentials } from "./credentials.js";
import {
  deviceAgent as a,
  type DockerRoute,
  type DockerValue,
  type DockerWork,
  dockerNames,
  type dockerTransport,
  followCommand,
  networkOf,
} from "./docker.js";

export { gracefulDelete } from "../kubernetes/session.js";
export { type DeviceKubernetesConfig, deviceObjects, type KubernetesProfile };

export interface KubernetesRoute {
  client: KubernetesClient;
  config: DeviceKubernetesConfig;
  engineId: string;
  deploymentId: string;
  origin: string;
  bind: DockerRoute["bind"];
  verifiedIncarnation: (value: string) => Promise<void>;
  attest(signal: AbortSignal): Promise<RuntimePlacement>;
  close(): Promise<void>;
}
export async function kubernetesRoute(
  deps: DeviceClusterDeps,
  profile: KubernetesProfile,
  bind: DockerRoute["bind"],
  verifiedIncarnation: (value: string) => Promise<void>,
): Promise<KubernetesRoute> {
  const engineId = profile.identity.engineId;
  const deploymentId = deps.deploymentId;
  insist(deploymentId);
  const client = new KubernetesClient(await loadInClusterConnection());
  return {
    client,
    config: deps.config,
    origin: `kubernetes:${deps.config.namespace}`,
    engineId,
    deploymentId,
    bind,
    verifiedIncarnation,
    close: () => client.close(),
    async attest(signal) {
      const facts = await attestDeviceCluster(deps, client, signal, engineId);
      insist(
        profile.image === facts.sandboxImage &&
          profile.egressImage === facts.egressImage &&
          profile.agentDigest === facts.agentDigest,
      );
      return facts.placement;
    },
  };
}

type Call = BoundDeviceCall<DockerWork["method"]>;
export function kubernetesTransport(
  route: KubernetesRoute,
  profile: KubernetesProfile,
  bound: Call,
  work: DockerWork,
  localId: string,
  skillsSync?: true,
): ReturnType<typeof dockerTransport> {
  const p = structuredClone(profile);
  const { secretEnv, secureInput, ...fields } = work as DockerWork & ExecCredentials;
  const credentials = { ...(secretEnv && { secretEnv }), ...(secureInput && { secureInput }) };
  const op = structuredClone(fields) as DockerWork;
  const i = p.identity;
  const fs = a.FILE_SYSTEM_METHODS.has(op.method);
  const n = dockerNames(i.deviceId, i.generation);
  let used = false;
  return {
    async dispatch(call, step) {
      insist(!used && call === bound && op.method === call.method);
      used = true;
      a.exactStep(step, op.method, localId);
      a.validate(route, p, fs, true);
      a.checkWork(op, p, credentials, skillsSync);
      insist(
        call.orgId === i.orgId &&
          call.deviceId === i.deviceId &&
          call.provider === i.provider &&
          call.generation === (fs ? p.fileSystem.allocationId : i.allocationId) &&
          call.instanceId ===
            (fs
              ? n.fileSystem
              : op.method === "create" || op.method === "destroyByName"
                ? n.container
                : i.resourceId),
      );
      const { signal } = call;
      const check = async () => {
        signal.throwIfAborted();
        await call.check();
        insist(performance.now() < call.parentDeadline);
      };
      await check();
      const placement = await route.attest(signal);
      try {
        const value = await perform(route, p, call, op, credentials, check, placement, skillsSync);
        return { value };
      } finally {
        await route.attest(signal);
        await check();
      }
    },
  };
}

function storageMb(quantity: string | undefined) {
  const found = quantity?.match(/^(\d+)(Ki|Mi|Gi|Ti)?$/);
  insist(found);
  const result =
    Number(found[1]) *
    ({ Ki: 1 / 1024, Mi: 1, Gi: 1024, Ti: 1024 ** 2 }[found[2] ?? ""] ?? 1 / 1024 ** 2);
  insist(Number.isFinite(result));
  return result;
}
async function perform(
  route: KubernetesRoute,
  p: KubernetesProfile,
  call: Call,
  op: DockerWork,
  credentials: ExecCredentials,
  check: () => Promise<void>,
  placement: RuntimePlacement,
  skillsSync?: true,
): Promise<DockerValue> {
  const { config, client } = route;
  const { namespace: ns, launchWaitMs } = config;
  const { pods, persistentVolumeClaims: claims, networkPolicies: policies } = client;
  const { signal } = call;
  const options = { signal };
  const i = p.identity;
  const network = networkOf(op, p);
  const {
    instance,
    egress,
    pvc,
    policies: rules,
  } = deviceObjects(
    config,
    p,
    network ?? { publicNetwork: { allowlist: [] }, networkFence: i.fence },
  );
  const name = instance.metadata.name;
  const s: AgentSession = {
    namespace: ns,
    client,
    signal,
    check,
    name,
    uid: i.resourceId,
    agentDigest: p.agentDigest,
    incarnation: p.incarnation,
    maxConcurrentExecs: config.maxConcurrentExecs,
  };
  const agent = (sub: string, fields?: Record<string, unknown>, ids?: readonly string[]) =>
    exchange(s, sub, fields, ids);
  const getPod = async (key: string) => {
    await check();
    return read(pods.get(ns, key, options));
  };
  const getPVC = async () => {
    await check();
    return read(claims.get(ns, pvc.metadata.name, options));
  };
  async function bind(id: string) {
    await check();
    insist(await route.bind(i.allocationId, id, signal));
    await check();
  }
  async function volume(create: boolean) {
    let current = await getPVC();
    if (!current && create) {
      await check();
      current = await claims.create(ns, pvc, options);
    }
    if (!current) throw new FileSystemGoneError("The device claim is missing.");
    owned(current.metadata, pvc.metadata, ns);
    insist(
      !current.metadata.deletionTimestamp &&
        current.spec.storageClassName === config.storageClass &&
        isDeepStrictEqual(current.spec.accessModes, ["ReadWriteOnce"]) &&
        !current.spec.dataSource &&
        !current.spec.dataSourceRef &&
        current.spec.volumeMode === "Filesystem" &&
        ["Bound", "Pending"].includes(current.status?.phase ?? ""),
    );
    const requested = storageMb(pvc.spec.resources.requests.storage);
    insist(storageMb(current.spec.resources?.requests?.storage) >= requested);
    if (current.status?.phase === "Bound")
      insist(storageMb(current.status.capacity?.storage) >= requested);
    return current;
  }
  if (op.method === "createFileSystem") {
    await volume(true);
    await bind(pvc.metadata.name);
    return { name: pvc.metadata.name };
  }
  if (op.method === "destroyFileSystem" || op.method === "destroyFileSystemByName") {
    const current = await getPVC();
    if (current) {
      owned(current.metadata, pvc.metadata, ns);
      await check();
      const all = await listAll(pods, ns, { signal });
      insist(
        !all.some(
          (pod) =>
            Array.isArray(pod.spec.volumes) &&
            pod.spec.volumes.some((v) => v.persistentVolumeClaim?.claimName === pvc.metadata.name),
        ),
      );
      await remove(s, claims, current.metadata);
    }
    return null;
  }
  async function clear(max: string | null, uid?: string) {
    const pod = await getPod(name);
    const proxy = await getPod(egress.metadata.name);
    if (pod) {
      owned(pod.metadata, instance.metadata, ns);
      insist(!uid || pod.metadata.uid === uid);
      if (max !== null && fenceOf(pod.metadata) > Number(max)) stale();
    }
    if (proxy) {
      owned(proxy.metadata, egress.metadata, ns, true);
      if (max !== null && fenceOf(proxy.metadata) > Number(max)) stale();
    }
    if (pod) await remove(s, pods, pod.metadata);
    if (proxy) await remove(s, pods, proxy.metadata);
    for (const rule of rules) {
      await check();
      const current = await read(policies.get(ns, rule.metadata.name, options));
      if (!current) continue;
      owned(current.metadata, rule.metadata, ns);
      await remove(s, policies, current.metadata);
    }
  }
  if (op.method === "destroy" || op.method === "destroyByName" || op.method === "suspend") {
    insist(call.exclusive);
    await clear("fence" in op ? op.fence : null, i.resourceId);
    return null;
  }
  async function ensurePolicies() {
    for (const rule of rules) {
      await check();
      let current = await read(policies.get(ns, rule.metadata.name, options));
      if (!current) {
        insist(call.exclusive);
        await check();
        current = await policies.create(ns, rule, options);
      }
      owned(current.metadata, rule.metadata, ns);
      insist(!current.metadata.deletionTimestamp && isDeepStrictEqual(current.spec, rule.spec));
    }
  }
  async function waitPod(body: PodManifest, uid: string) {
    return waitFor(s, launchWaitMs, async () => {
      const current = await getPod(body.metadata.name);
      insist(current && current.metadata.uid === uid);
      checkPod(current, body, ns, placement);
      return ready(current, body) ? current : undefined;
    });
  }
  async function publish() {
    insist(network);
    const current = await getPod(egress.metadata.name);
    if (current) {
      owned(current.metadata, egress.metadata, ns, true);
      const old = fenceOf(current.metadata);
      if (old > Number(network.networkFence)) stale();
      if (
        old === Number(network.networkFence) &&
        current.metadata.labels?.[`${prefix}rules`] ===
          egress.metadata.labels?.[`${prefix}rules`] &&
        !current.metadata.deletionTimestamp
      ) {
        checkPod(current, egress, ns, placement);
        if (ready(current, egress)) return current;
      }
    }
    if (!call.exclusive)
      throw new NetworkRepublishRequiredError(network.publicNetwork, network.networkFence);
    if (current) await remove(s, pods, current.metadata, true);
    await check();
    const created = await pods.create(ns, egress, options).catch((e) => {
      if (e instanceof KubernetesError && e.kind === "conflict") stale();
      throw e;
    });
    owned(created.metadata, egress.metadata, ns);
    try {
      await check();
      checkPod(created, egress, ns, placement);
      const result = await waitPod(egress, created.metadata.uid);
      await check();
      return result;
    } catch (error) {
      // A lost lease may clean up only the exact proxy this POST created.
      await pods
        .delete(
          ns,
          egress.metadata.name,
          gracefulDelete(created.metadata.uid, AbortSignal.timeout(10000)),
        )
        .catch(() => undefined);
      throw error;
    }
  }
  async function prepare(live: readonly string[]) {
    const settled = a.exactKeys(await agent("settle", { now: Date.now(), live }), [
      "incarnation",
      "swept",
    ]);
    insist(
      typeof settled.incarnation === "string" &&
        settled.incarnation &&
        Number.isSafeInteger(settled.swept),
    );
    s.incarnation = settled.incarnation;
    const hard = a.exactKeys(await agent("harden"), ["incarnation", "hardened"]);
    insist(hard.hardened === true && hard.incarnation === s.incarnation);
    const version = a.exactKeys(await agent("version"), [
      "contract",
      "treeSha256",
      "ptraceScope",
      "workspaceChecked",
      "seccomp",
    ]);
    insist(
      version.contract === 2 &&
        version.treeSha256 === p.agentDigest &&
        version.workspaceChecked === true &&
        version.seccomp === 2 &&
        (version.ptraceScope === "absent" ||
          (Number.isSafeInteger(version.ptraceScope) && Number(version.ptraceScope) >= 1)),
    );
    await check();
    await route.verifiedIncarnation(s.incarnation);
  }
  if (op.method === "create") {
    insist(call.exclusive && !s.incarnation);
    const claim = await volume(false);
    try {
      await ensurePolicies();
      await publish();
      let pod = await getPod(name);
      if (!pod) {
        await check();
        pod = await pods.create(ns, instance, options);
      }
      checkPod(pod, instance, ns, placement);
      s.uid = pod.metadata.uid;
      await bind(s.uid);
      await waitPod(instance, s.uid);
      const mounted = await volume(false);
      insist(mounted.metadata.uid === claim.metadata.uid && mounted.status?.phase === "Bound");
      await prepare([]);
      return { resourceId: s.uid };
    } catch (e) {
      // Interrupted cleanup is retried by the allocation ledger under a new lease.
      if (!(e instanceof StaleFenceError)) await clear(i.fence, s.uid).catch(() => undefined);
      throw e;
    }
  }
  const pod = await getPod(name);
  if (pod)
    insist(
      pod.metadata.name === name && pod.metadata.namespace === ns && a.UUID.test(pod.metadata.uid),
    );
  if (!pod || pod.metadata.uid !== s.uid) {
    if (op.method === "resume") return "gone";
    if (op.method === "kill") return { killed: [], stopped: [...op.tags] };
    throw new SandboxGoneError("The device pod is gone.");
  }
  if (op.method === "resume" && pod.metadata.deletionTimestamp) {
    insist(call.exclusive);
    await clear(op.networkFence, s.uid);
    return "gone";
  }
  checkPod(pod, instance, ns, placement);
  insist(ready(pod, instance) && s.incarnation);
  if (op.method === "kill")
    return a.killValue(await agent("kill", { tags: op.tags }, op.tags), op.tags);
  if (op.method === "backgroundStatus") return a.statusValue(await agent("status", {}, [op.tag]));
  if (op.method === "backgroundTail") {
    const w = a.tailValue(
      await agent("tail", { offset: op.fromByte, maxBytes: op.maxBytes }, [op.tag]),
      op.fromByte,
      op.maxBytes,
    );
    return { stdout: w.stdout, stderr: w.stderr, nextByte: w.next, truncated: w.truncated };
  }
  if (op.method === "exec" || op.method === "startBackground") {
    const frame = a.commandFrame(op, credentials, a.proxyEnv("255.255.255.255"));
    a.requestFrame({ ...frame, v: 2, agentDigest: p.agentDigest, incarnation: s.incarnation });
    const address = (await publish()).status?.podIP;
    insist(address && isIP(address) === 4);
    frame.network.env = a.proxyEnv(address);
    if (op.method === "exec") return (await followCommand(op, frame, agent, signal)).value;
    return {
      startedAt: a.acceptedValue(await agent("background.start", frame, [op.req.tag])).startedAt,
    };
  }
  if (network) await publish();
  if (op.method === "resume") {
    await prepare(op.live);
    return "resumed";
  }
  const [verb, fields] = a.fileFrame(op, skillsSync);
  return a.fileValue(op, await agent(verb, fields));
}
