import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEVICE_SERVICE_ID_RE, deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { currentScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { assertDockerStopIdentity, type BoundDeviceCall } from "../provider-dispatch.js";
import type {
  DeviceTransport,
  DockerStopIdentity,
  InspectionOrigin,
  StopTarget,
  StopTransport,
} from "./contracts.js";
import { type ExecCredentials, pinCredentials, resolveEnv } from "./credentials.js";

type Volume = { name: string; allocationId: string };
type Role = "workspace" | "skills" | "services";
type Profile = Record<Role, Volume> & {
  identity: DockerStopIdentity;
  network: Volume & { resourceId: string };
  image: string;
  /** The runtime the route forces: always runsc in isolated placement (spec §2.6, S7 (b)). */
  runtime: "runsc" | "runc";
  memory: number;
  nanoCpus: number;
  diskMb: number;
};
export type DockerWork =
  | { method: "createFileSystem" | "create" | "resume" | "suspend" }
  | (ExecCredentials & {
      method: "exec";
      command: string;
      tag: string;
      timeoutMs: number;
      cwd: string;
    })
  | { method: "readFile"; path: string; maxBytes: number }
  | { method: "stat"; path: string }
  | { method: "serviceStatus"; service: string }
  | {
      method: "syncServiceNetwork";
      service: string;
      epoch: string;
      revision: number;
      expiresAt: number;
    };

type Method = DockerWork["method"];
type Step = { step: Method; localIds: readonly string[] };
type Check = () => Promise<void>;
type Route = InspectionOrigin & { origin: string };

/** Supplied only by the host (`DeviceEngineRoutes`). send is bound to one attested connection
 * and never redials. attest measures the Engine through the guard, checks the pairing record and
 * every required fact, and answers the enrolled engine_id, the pinned image and the forced
 * runtime. The profile constants (namespaces, read-only root, capabilities) are checked on the
 * created container by inspect before start (spec §2.3), never claimed by attest.
 * bind commits a new immutable engine identity before it can be used. */
export interface DockerRoute extends Route {
  attest: (signal: AbortSignal) => Promise<
    Route & {
      image: string;
      runtime: "runsc" | "runc";
    }
  >;
  send: (wire: string, signal: AbortSignal) => Promise<unknown>;
  bind: (allocationId: string, resourceId: string, signal: AbortSignal) => Promise<boolean>;
  secret: (key: "registryAuth") => string;
}
interface StopRoute extends Route {
  cleanupCredentialRef: string;
  send: DockerRoute["send"];
  /** Independent durable evidence of admission fencing and descendant exit. */
  verifyStop: (target: StopTarget, signal: AbortSignal) => Promise<boolean>;
}
interface RetirementRoute extends StopRoute {
  authorizeRetirement: (target: StopTarget, signal: AbortSignal) => Promise<boolean>;
}

function requireProof(value: unknown): asserts value {
  if (!value) throw new Error("Docker device request refused");
}
function positive(n: number) {
  requireProof(Number.isSafeInteger(n) && n > 0);
  return n;
}
function resource(value: unknown): string {
  requireProof(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value));
  return value;
}
function record(value: unknown): Record<string, unknown> {
  requireProof(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function workspace(path: string) {
  requireProof(
    (path === "/workspace" || path.startsWith("/workspace/")) &&
      posix.normalize(path) === path &&
      !path.includes("\0"),
  );
  return path;
}
function validate(route: Route, p: Profile) {
  const i = p.identity;
  const scope = currentScope();
  requireProof(
    scope?.kind === "org" &&
      scope.orgId === i.orgId &&
      i.provider === "device-docker" &&
      i.role === "instance" &&
      i.engineId &&
      i.deploymentId &&
      route.engineId === i.engineId &&
      route.deploymentId === i.deploymentId &&
      new URL(route.origin).origin === route.origin &&
      /^https?:/.test(route.origin),
  );
  resource(i.deviceId);
  const ids = [
    i.allocationId,
    i.generation,
    p.workspace.allocationId,
    p.skills.allocationId,
    p.services.allocationId,
    p.network.allocationId,
  ];
  requireProof(
    new Set(ids).size === ids.length &&
      ids.every((id) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id),
      ),
  );
  requireProof(/^(0|[1-9]\d*)$/.test(i.fence) && Number.isSafeInteger(Number(i.fence)));
  requireProof(
    new Set([p.workspace, p.skills, p.services].map((v) => resource(v.name))).size === 3,
  );
  resource(p.network.name);
  requireProof(
    /^[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9][a-z0-9._-]*)+@sha256:[a-f0-9]{64}$/.test(p.image),
  );
  requireProof(p.runtime === "runsc" || p.runtime === "runc");
  positive(p.nanoCpus);
  positive(p.memory);
  positive(p.diskMb);
}
function labels(p: Profile, role: Role | "network" | "instance") {
  const i = p.identity;
  return {
    owner: "kernel",
    device: `cap-device-${i.deviceId}`,
    binding: role === "instance" ? i.allocationId : p[role].allocationId,
    role,
    generation: i.generation,
    fence: i.fence,
  };
}

const defaults = { WorkingDir: "/workspace", User: "1000:1000", Env: ["LANG=C.UTF-8"] };
function container(p: Profile) {
  const mount = (role: Role, Target: string) => ({
    Type: "volume",
    Source: p[role].name,
    Target,
    ReadOnly: role === "skills",
  });
  return {
    Image: p.image,
    ...defaults,
    Cmd: ["/opt/cap/init"],
    Labels: labels(p, "instance"),
    HostConfig: {
      Privileged: false,
      CapAdd: [],
      CapDrop: ["ALL"],
      Devices: [],
      NetworkMode: resource(p.network.resourceId),
      PidMode: "",
      IpcMode: "private",
      CgroupnsMode: "private",
      UTSMode: "",
      UsernsMode: "",
      SecurityOpt: ["no-new-privileges", "seccomp=builtin", "apparmor=docker-default"],
      Binds: [],
      Mounts: [
        mount("workspace", "/workspace"),
        mount("skills", "/opt/skills"),
        mount("services", "/var/lib/cap"),
      ],
      PortBindings: {},
      ReadonlyRootfs: true,
      Tmpfs: {
        "/tmp": "size=64m,uid=1000,mode=0700,nosuid,nodev",
        "/run/cap": "size=8m,uid=1000,mode=0700,nosuid,nodev",
      },
      Runtime: p.runtime,
      Init: true,
      NanoCpus: p.nanoCpus,
      Memory: p.memory,
      MemorySwap: p.memory,
      PidsLimit: 128,
      ShmSize: 67108864,
    },
  };
}

function serviceId(value: string) {
  requireProof(typeof value === "string" && DEVICE_SERVICE_ID_RE.test(value));
  return value;
}

function command(op: DockerWork) {
  switch (op.method) {
    case "exec":
      requireProof(deviceExecTagTime(op.tag) !== null && op.command && !op.command.includes("\0"));
      workspace(op.cwd);
      return ["exec", op.tag, String(positive(op.timeoutMs)), op.command];
    case "readFile":
      return ["readFile", workspace(op.path), String(positive(op.maxBytes))];
    case "stat":
      return ["stat", workspace(op.path)];
    case "serviceStatus":
      return ["service.status", serviceId(op.service)];
    // This profile admits only a deny-all snapshot.
    case "syncServiceNetwork":
      return [
        "service.network",
        serviceId(op.service),
        resource(op.epoch),
        String(positive(op.revision)),
        String(positive(op.expiresAt)),
        "[]",
      ];
    default:
      throw new Error("Unsupported Docker operation");
  }
}

function session(route: StopRoute | DockerRoute, p: Profile, check: Check, signal: AbortSignal) {
  const i = p.identity;
  async function guard() {
    signal.throwIfAborted();
    await check();
    signal.throwIfAborted();
  }
  async function exchange(make: () => unknown) {
    await guard();
    signal.throwIfAborted();
    const result = await route.send(JSON.stringify(make()), signal);
    await guard();
    return result;
  }
  function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: object = {},
    body?: () => object,
    auth?: () => string,
  ) {
    return exchange(() => ({
      origin: route.origin,
      method,
      path: `/v1.44/${path}`,
      query,
      headers: auth
        ? { "X-Registry-Auth": auth() }
        : body
          ? { "Content-Type": "application/json" }
          : {},
      ...(body && { body: body() }),
    }));
  }
  function verifyVolume(role: Role, response: unknown) {
    const v = record(response);
    requireProof(
      v.Name === p[role].name &&
        v.Driver === "local" &&
        isDeepStrictEqual(v.Options, { size: `${p.diskMb}m` }) &&
        isDeepStrictEqual(v.Labels, labels(p, role)),
    );
  }
  async function volume(role: Role) {
    verifyVolume(role, await request("GET", `volumes/${p[role].name}`));
  }
  async function network() {
    const n = record(await request("GET", `networks/${resource(p.network.resourceId)}`));
    requireProof(
      n.Id === p.network.resourceId &&
        n.Name === p.network.name &&
        n.Internal === true &&
        n.Driver === "bridge" &&
        isDeepStrictEqual(n.Labels, labels(p, "network")),
    );
  }
  async function inspect(expected: DockerStopIdentity = i) {
    const info = record(await request("GET", `containers/${resource(p.identity.resourceId)}/json`));
    const Labels = record(record(info.Config).Labels);
    assertDockerStopIdentity(p.identity, expected, {
      engineId: route.engineId,
      deploymentId: route.deploymentId,
      Id: resource(info.Id),
      Config: { Labels },
    });
    const running = record(info.State).Running;
    requireProof(typeof running === "boolean");
    return running;
  }
  async function execute(args: string[], work?: Extract<DockerWork, { method: "exec" }>) {
    const created = await request(
      "POST",
      `containers/${resource(p.identity.resourceId)}/exec`,
      {},
      () => ({
        ...defaults,
        Cmd: ["/opt/cap/supervisor", ...args],
        WorkingDir: work?.cwd ?? defaults.WorkingDir,
        Env: work?.secretEnv
          ? [
              ...defaults.Env,
              ...Object.entries(resolveEnv(work.secretEnv)).map(
                ([key, value]) => `${key}=${value}`,
              ),
            ]
          : defaults.Env,
        AttachStdin: !!work,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Privileged: false,
      }),
    );
    const id = resource(record(created).Id);
    const inspected = record(await request("GET", `exec/${id}/json`));
    requireProof(
      inspected.ID === id &&
        inspected.ContainerID === p.identity.resourceId &&
        inspected.Running === false,
    );
    const reply = await request("POST", `exec/${id}/start`, {}, () => ({
      Detach: false,
      Tty: false,
    }));
    if (work) requireProof(reply === null);
    const stdin = work?.secureInput;
    if (stdin) {
      let bytes = 0;
      const sent = await exchange(() => {
        const data = stdin();
        bytes = Buffer.byteLength(data);
        return { destination: `${id}/stdin`, bytes, data };
      });
      requireProof(isDeepStrictEqual(sent, { bytes }));
    }
    return reply;
  }
  return { request, volume, verifyVolume, network, inspect, execute, guard };
}

// Inspect own data descriptors before any await or JSON serialization can hide an override.
function exactStep(value: Step, method: Method, localId: string) {
  requireProof(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === 2,
  );
  const step = Object.getOwnPropertyDescriptor(value, "step");
  const ids = Object.getOwnPropertyDescriptor(value, "localIds");
  requireProof(
    step?.enumerable && step.value === method && ids?.enumerable && Array.isArray(ids.value),
  );
  const refs: unknown[] = ids.value;
  const count = method === "create" || method === "createFileSystem" ? 0 : 1;
  requireProof(
    Object.getPrototypeOf(refs) === Array.prototype &&
      refs.length === count &&
      Reflect.ownKeys(refs).length === count + 1,
  );
  if (count) {
    const only = Object.getOwnPropertyDescriptor(refs, "0");
    requireProof(localId && only?.enumerable && only.value === localId);
  }
}

/** A single host-authorized transition consumes its reference synchronously.
 * All intermediate engine steps are private to the transition. */
export function dockerTransport(
  host: DockerRoute,
  profile: Profile,
  bound: BoundDeviceCall<Method>,
  work: DockerWork,
  localId: string,
): DeviceTransport<Method, Step, { accepted: true }> {
  const route = { ...host };
  const p = structuredClone(profile);
  const op = work.method === "exec" ? { ...work, ...pinCredentials(work) } : structuredClone(work);
  const i = p.identity;
  let used = false;
  return {
    async dispatch(call, step) {
      requireProof(!used && bound === call && op.method === call.method);
      exactStep(step, op.method, localId);
      used = true;
      validate(route, p);
      const fs = op.method === "createFileSystem";
      requireProof(
        call.orgId === i.orgId &&
          call.deviceId === i.deviceId &&
          call.provider === i.provider &&
          call.generation === (fs ? p.workspace.allocationId : i.allocationId) &&
          call.instanceId === (fs ? p.workspace.name : i.resourceId),
      );
      const { signal } = call;
      async function check() {
        const proof = await route.attest(signal);
        requireProof(
          proof &&
            proof.engineId === route.engineId &&
            proof.deploymentId === route.deploymentId &&
            proof.origin === route.origin &&
            proof.image === p.image &&
            proof.runtime === p.runtime,
        );
        await call.check();
        requireProof(performance.now() < call.parentDeadline);
      }
      const s = session(route, p, check, signal);
      async function bind(allocation: string, id: string) {
        await s.guard();
        requireProof((await route.bind(allocation, id, signal)) === true);
        await s.guard();
      }
      if (fs) {
        const created = await s.request("POST", "volumes/create", {}, () => ({
          Name: p.workspace.name,
          Labels: labels(p, "workspace"),
          Driver: "local",
          DriverOpts: { size: `${p.diskMb}m` },
        }));
        s.verifyVolume("workspace", created);
        await s.volume("workspace");
        await bind(p.workspace.allocationId, p.workspace.name);
      } else if (op.method === "create") {
        const name = resource(`cap-device-${i.deviceId}-g${i.generation}`);
        const pull = record(
          await s.request("POST", "images/create", { fromImage: p.image }, undefined, () =>
            route.secret("registryAuth"),
          ),
        );
        requireProof(pull.status === "Downloaded");
        const image = record(await s.request("GET", `images/${p.image}/json`));
        requireProof(
          isDeepStrictEqual(image.RepoDigests, [p.image]) &&
            isDeepStrictEqual(image.Config, { Entrypoint: null, Volumes: null }),
        );
        for (const role of ["workspace", "skills", "services"] as const) await s.volume(role);
        const network = await s.request("POST", "networks/create", {}, () => ({
          Name: p.network.name,
          Driver: "bridge",
          Internal: true,
          Labels: labels(p, "network"),
        }));
        p.network.resourceId = resource(record(network).Id);
        await bind(p.network.allocationId, p.network.resourceId);
        await s.network();
        const created = await s.request("POST", "containers/create", { name }, () => container(p));
        const resourceId = resource(record(created).Id);
        await bind(i.allocationId, resourceId);
        p.identity = { ...i, resourceId };
        requireProof(!(await s.inspect(p.identity)));
        await s.request("POST", `containers/${resourceId}/start`);
        requireProof(await s.inspect(p.identity));
      } else {
        const lifecycle = op.method === "suspend" || op.method === "resume";
        const args = lifecycle ? [] : command(op);
        requireProof(await s.inspect());
        if (lifecycle) {
          await s.request(
            "POST",
            `containers/${i.resourceId}/${op.method === "resume" ? "unpause" : "pause"}`,
          );
        } else {
          await s.execute(args, op.method === "exec" ? op : undefined);
        }
      }
      return { accepted: true };
    },
  };
}

function stopAttempt(
  host: StopRoute,
  profile: Profile,
  retirement?: RetirementRoute["authorizeRetirement"],
): StopTransport {
  const route = { ...host };
  const p = structuredClone(profile);
  const i = p.identity;
  return {
    async stop(target, parent, track) {
      const linked = linkSignals([parent]);
      const { signal } = linked;
      linked.deadline(10000);
      const deadline = performance.now() + 10000;
      async function run() {
        validate(route, p);
        const t = target.transport;
        requireProof(
          t.kind === "docker" &&
            t.cleanupCredentialRef === route.cleanupCredentialRef &&
            target.instanceId === i.resourceId &&
            t.resourceId === i.resourceId &&
            target.provider === i.provider &&
            target.generation === i.generation &&
            target.orgId === i.orgId &&
            target.deviceId === i.deviceId &&
            t.allocationId === i.allocationId &&
            t.engineId === i.engineId &&
            t.deploymentId === i.deploymentId,
        );
        const expected = {
          role: i.role,
          fence: i.fence,
          orgId: target.orgId,
          provider: target.provider,
          deviceId: target.deviceId,
          generation: target.generation,
          allocationId: t.allocationId,
          resourceId: t.resourceId,
          engineId: t.engineId,
          deploymentId: t.deploymentId,
        };
        const debt = target.obligation;
        requireProof(
          debt.kind === "shutdown" ||
            (!retirement &&
              (debt.kind === "stopService" ||
                (debt.kind === "kill" &&
                  debt.operationId &&
                  debt.executionId &&
                  deviceExecTagTime(debt.tag) !== null))),
        );
        const control =
          debt.kind === "kill"
            ? ["kill", debt.tag]
            : debt.kind === "stopService"
              ? ["service.stop", serviceId(debt.service)]
              : null;
        const s = session(
          route,
          p,
          async () => {
            if (retirement) requireProof((await retirement(target, signal)) === true);
            await target.check();
            requireProof(performance.now() < deadline);
          },
          signal,
        );
        const filters = {
          label: Object.entries(labels(p, "instance")).map(([k, v]) => `${k}=${v}`),
        };
        const found = await s.request("GET", "containers/json", { all: "1", filters });
        requireProof(
          Array.isArray(found) &&
            found.length === 1 &&
            found[0]?.Id === i.resourceId &&
            isDeepStrictEqual(found[0].Labels, labels(p, "instance")),
        );
        const running = await s.inspect(expected);
        const path = `containers/${i.resourceId}`;
        if (control) {
          requireProof(running);
          const receipt = record(await s.execute(control));
          requireProof(isDeepStrictEqual(receipt.stopped, [control[1]]));
        } else if (running) {
          await s.request("POST", `${path}/stop`, { t: "3" });
          if (await s.inspect(expected)) {
            await s.request("POST", `${path}/kill`);
            requireProof(!(await s.inspect(expected)));
          }
        }
        requireProof((await route.verifyStop(target, signal)) === true);
        await s.guard();
        if (retirement) {
          requireProof(!(await s.inspect(expected)));
          await s.request("DELETE", path, { v: "0" });
          requireProof(isDeepStrictEqual(await s.request("GET", `${path}/json`), { status: 404 }));
          await s.network();
          await s.request("DELETE", `networks/${p.network.resourceId}`);
          for (const role of ["workspace", "skills", "services"] as const) await s.volume(role);
        }
        return { target, descendantsExited: true, admissionFenced: true } as const;
      }
      try {
        signal.throwIfAborted();
        const timeout = new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("Docker stop interrupted")), {
            once: true,
          }),
        );
        const pending = run();
        track?.(pending);
        return await Promise.race([pending, timeout]);
      } finally {
        linked.dispose();
      }
    },
  };
}

export function dockerStopTransport(route: StopRoute, profile: Profile): StopTransport {
  return stopAttempt(route, profile);
}

/** Separate host-only capability. Ordinary stops cannot request retirement. */
export function retireDockerInstance(
  route: RetirementRoute,
  profile: Profile,
  target: StopTarget,
  signal: AbortSignal,
) {
  return stopAttempt(route, profile, route.authorizeRetirement).stop(target, signal);
}
