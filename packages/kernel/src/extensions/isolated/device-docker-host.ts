import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  DeviceEngineRoutes,
  DockerRouteOptions,
} from "../../sandbox/device-engine-pairing/routes.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import {
  type DockerProfile,
  type DockerValue,
  type DockerWork,
  decodeDockerServiceBytes,
  dockerNames,
  dockerServiceFrame,
  dockerServiceMethods,
  dockerTransport,
} from "../../sandbox/provider-transports/docker.js";
import { serviceWork } from "./agent-services.js";
import { type DeviceCall, parseDeviceOutcome } from "./codecs/device-provider.js";
import {
  type CloudEngine,
  type DeviceCredentialStore,
  resolveCloudCredentials,
} from "./device-provider-credentials.js";
import { reviewedDockerConfig } from "./docker-config.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function insist(ok: unknown): asserts ok {
  if (!ok) throw new IsolatedRpcError("refused");
}

export interface DockerRowDeps {
  verifiedIncarnation?: (value: string) => Promise<void>;
  service?: {
    run: <T>(fn: () => Promise<T>) => Promise<T>;
    incarnation: string;
    check: () => Promise<void>;
    admission: Parameters<typeof serviceWork>[3];
  };
  open: DeviceEngineRoutes["open"];
  bind: DockerRouteOptions["bind"];
  profile: DockerProfile;
  config: unknown;
  live: readonly string[];
  skillsSync?: true;
  store: DeviceCredentialStore;
}

export function dockerWork(call: DeviceCall, live: readonly string[]): DockerWork {
  const a = call.args;
  const networkFence = () => {
    insist("h" in a && a.h.networkFence);
    return String(a.h.networkFence.token);
  };
  switch (call.method) {
    case "createFileSystem":
    case "destroyFileSystem":
    case "suspend":
      return { method: call.method };
    case "create":
      insist(call.args.image === undefined);
      return { method: call.method, publicNetwork: call.args.rules.publicNetwork };
    case "destroyFileSystemByName":
      return { method: call.method, name: call.args.name };
    case "destroyByName":
      return {
        method: call.method,
        name: call.args.name,
        fence: call.args.fence ? String(call.args.fence.token) : null,
      };
    case "destroy":
      return { method: call.method, fence: call.args.fence ? String(call.args.fence.token) : null };
    case "resume":
      return {
        method: call.method,
        live,
        networkFence: networkFence(),
        publicNetwork: call.args.rules.publicNetwork,
      };
    case "exec":
    case "startBackground":
      return { method: call.method, req: call.args.req, networkFence: networkFence() };
    case "backgroundStatus":
      return { method: call.method, tag: call.args.tag };
    case "backgroundTail":
      return {
        method: call.method,
        tag: call.args.tag,
        fromByte: call.args.fromByte,
        maxBytes: call.args.maxBytes,
      };
    case "kill":
      return { method: call.method, tags: call.args.tags };
    case "readFile":
      return {
        method: call.method,
        path: call.args.path,
        maxBytes: call.args.maxBytes,
        networkFence: networkFence(),
        publicNetwork: call.args.rules.publicNetwork,
      };
    case "stat":
      return {
        method: call.method,
        path: call.args.path,
        networkFence: networkFence(),
        publicNetwork: call.args.rules.publicNetwork,
      };
    case "writeFile":
      return {
        method: call.method,
        path: call.args.path,
        bytes: call.args.bytes,
        writeRoots: call.args.rules.writeRoots,
        networkFence: networkFence(),
        publicNetwork: call.args.rules.publicNetwork,
      };
    case "list":
      return { method: call.method, path: call.args.path, limit: call.args.limit };
    case "scan":
      return { method: call.method, path: call.args.base };
    default:
      throw new IsolatedRpcError("refused");
  }
}

export function dockerOutcome(call: DeviceCall, value: DockerValue) {
  let result: unknown = value;
  if (call.method === "create" || call.method === "createFileSystem") {
    insist(value && typeof value === "object");
    if (call.method === "create") {
      insist("resourceId" in value);
      result = { id: value.resourceId };
    } else {
      insist("name" in value);
      result = { id: value.name };
    }
  }
  return { method: call.method, ok: true, value: result };
}

/** Called with the host's admitted arguments. Only the separate in-process entry supplies a grant check. */
async function openDevice(
  deps: DockerRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  noIsolationGranted?: () => Promise<boolean>,
) {
  const profile = structuredClone(deps.profile);
  const i = profile.identity;
  const config = reviewedDockerConfig(deps.config, noIsolationGranted ? "device-only" : "isolated");
  const names = dockerNames(bound.deviceId, i.generation);
  const fs = ["createFileSystem", "destroyFileSystem", "destroyFileSystemByName"].includes(
    call.method,
  );
  const a = call.args;
  insist(
    bound.provider === "device-docker" &&
      i.provider === bound.provider &&
      i.orgId === bound.orgId &&
      i.deviceId === bound.deviceId &&
      bound.method === call.method &&
      !bound.connection &&
      bound.generation === (fs ? profile.fileSystem.allocationId : i.allocationId) &&
      bound.instanceId ===
        (fs
          ? names.fileSystem
          : call.method === "create" || call.method === "destroyByName"
            ? names.container
            : i.resourceId) &&
      (!("h" in a) || a.h.id === bound.instanceId) &&
      (!("fileSystem" in a) || a.fileSystem.id === names.fileSystem) &&
      (!("name" in a) || dockerServiceMethods.has(call.method) || a.name === names.fileSystem) &&
      profile.runtime === config.runtime &&
      profile.volumeDriver === config.volumeDriver &&
      (!config.sandboxImage || profile.image === config.sandboxImage) &&
      profile.egress.network === config.network &&
      profile.egress.refuseOpenNetwork === config.refuseOpenNetwork &&
      isDeepStrictEqual(profile.egress.deniedCidrs, config.deniedCidrs),
  );

  await bound.check();
  if (noIsolationGranted) insist(await noIsolationGranted());
  const opened = await deps.open({
    deviceId: bound.deviceId,
    egressNetwork: profile.egress.network,
    placement: noIsolationGranted
      ? { kind: "device-only", runtime: config.runtime, noIsolationGranted }
      : { kind: "isolated" },
    images: { sandbox: profile.image, egress: profile.egressImage },
    bind: deps.bind,
    secret: () => {
      throw new IsolatedRpcError("refused");
    },
    signal: bound.signal,
  });
  try {
    await bound.check();
    insist(
      opened.runtime === profile.runtime &&
        opened.route.engineId === i.engineId &&
        opened.route.deploymentId === i.deploymentId,
    );
    if (deps.verifiedIncarnation) opened.route.verifiedIncarnation = deps.verifiedIncarnation;
    return { profile, route: opened.route, close: opened.close };
  } catch (error) {
    opened.close();
    throw error;
  }
}

export async function dockerRow(
  deps: DockerRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  noIsolationGranted?: () => Promise<boolean>,
) {
  const work = dockerWork(call, deps.live);
  const { profile, route, close } = await openDevice(deps, bound, call, noIsolationGranted);
  const engine = {
    kind: "device-docker",
    profile,
    work,
    ...(deps.skillsSync === true && { skillsSync: true as const }),
    route,
    call,
  } satisfies CloudEngine;
  return { engine, close };
}

/** Each relay direction owns its own guard connection. Never share an exec tunnel. */
export async function dockerServiceDispatch(
  deps: DockerRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  attempt: () => void,
  noIsolationGranted?: () => Promise<boolean>,
) {
  const backend = deps.service;
  insist(backend && !deps.skillsSync && dockerServiceMethods.has(call.method));
  if (call.method === "ensureService")
    insist(
      !call.args.spec.host &&
        call.args.rules.writeRoots === "instance" &&
        !call.args.rules.privateHosts.length &&
        !call.args.placement,
    );
  if (call.method === "serviceRequest") insist(!call.args.route && !call.args.admission);
  const incarnation = backend.incarnation;
  const check = async () => {
    bound.signal.throwIfAborted();
    await bound.check();
    await backend.check();
    insist(backend.incarnation === incarnation && performance.now() < bound.parentDeadline);
  };
  const agent = async (
    verb: string,
    fields: Record<string, unknown>,
    ids: string[] = [],
    signal = bound.signal,
  ) => {
    await check();
    const { profile, route, close } = await openDevice(
      deps,
      { ...bound, signal },
      call,
      noIsolationGranted,
    );
    try {
      await resolveCloudCredentials(bound, { kind: "device-docker", profile, route }, deps.store);
      attempt();
      return await dockerServiceFrame(
        route,
        profile,
        check,
        signal,
        incarnation,
        verb,
        fields,
        ids,
      );
    } finally {
      close();
    }
  };
  return backend.run(() =>
    serviceWork(
      decodeDockerServiceBytes,
      {
        incarnation,
        check,
        agent,
        renew: check,
        closeRelay: (id) =>
          agent("service.close", { generation: bound.generation }, [id], AbortSignal.timeout(3000)),
      },
      bound,
      backend.admission,
      bound.holder,
      call,
    ),
  );
}

export async function inProcessDocker(
  deps: DockerRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  noIsolationGranted: () => Promise<boolean>,
) {
  if (dockerServiceMethods.has(call.method)) {
    const value = await dockerServiceDispatch(deps, bound, call, () => {}, noIsolationGranted);
    if (call.method === "openStream") return value;
    const outcome = { method: call.method, ok: true, value };
    const checked = parseDeviceOutcome(call, outcome, { call, outcome });
    insist(checked.ok);
    return checked.value;
  }
  const { engine, close } = await dockerRow(deps, bound, call, noIsolationGranted);
  try {
    const auth = await resolveCloudCredentials(bound, engine, deps.store);
    insist(auth.kind === "device-docker");
    const id = randomUUID();
    const { work, profile, route } = engine;
    const owner = { ...bound, method: work.method };
    const result = await dockerTransport(
      { ...route, secret: auth.secret },
      profile,
      owner,
      work,
      id,
      engine.skillsSync,
    ).dispatch(owner, {
      step: work.method,
      localIds: work.method === "create" || work.method === "createFileSystem" ? [] : [id],
    });
    await bound.check();
    const outcome = dockerOutcome(call, result.value);
    const checked = parseDeviceOutcome(call, outcome, { call, outcome });
    insist(checked.ok);
    return checked.value;
  } finally {
    close();
  }
}

// An isolated invocation redeems only the binding the lease point minted for that exact call.
const bindings = new WeakMap<BoundDeviceCall, DockerRowDeps>();
/** Role selection precedes dispatch. Only dispatch consumes this one-call binding. */
export function hasDockerRow(bound: BoundDeviceCall): boolean {
  return bound.provider === "device-docker" && bindings.has(bound);
}
export function takeDockerRow(bound: BoundDeviceCall) {
  const deps = bindings.get(bound);
  bindings.delete(bound);
  return deps;
}
export async function withDockerRow<T>(
  bound: BoundDeviceCall,
  deps: DockerRowDeps,
  invoke: () => Promise<T>,
) {
  insist(!bindings.has(bound));
  bindings.set(bound, deps);
  try {
    return await invoke();
  } finally {
    bindings.delete(bound);
  }
}
export async function deviceEngineRows<T>(
  bound: BoundDeviceCall,
  call: DeviceCall,
  deps: DockerRowDeps | undefined,
  local: () => Promise<T>,
  e2b?: () => Promise<T>,
  kubernetes?: () => Promise<T>,
) {
  const rows = {
    "device-local": local,
    "device-kubernetes": async () => {
      insist(kubernetes);
      return kubernetes();
    },
    "device-e2b": async () => {
      insist(e2b);
      return e2b();
    },
    "device-docker": async () => {
      insist(deps);
      return dockerRow(deps, bound, call);
    },
  };
  insist(Object.hasOwn(rows, bound.provider));
  return rows[bound.provider as keyof typeof rows]();
}
